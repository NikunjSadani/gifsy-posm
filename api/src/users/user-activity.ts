/**
 * user-activity.ts — PURE derivation of the admin "User activity" feed (plan §6b, owner 2026-12-05:
 * "keep a tab of who is changing passwords or creating users") from central AuditLog rows. No
 * Nest/Prisma runtime imports. The service loads the rows + the people/vendors they mention and hands
 * them here; every label, change list and summary is built in ONE place.
 *
 * Sources (all written by users.service / auth.service):
 *   USER  CREATE  — user created (single or bulk; metadata.passwordSet / source)
 *   USER  UPDATE  — old/new PUBLIC snapshots + metadata.passwordReset / sessionsRevoked / source
 *   USER  DELETE  — deactivated (single or via bulk deactivate)
 *   USER  IMPORT  — the bulk upload / bulk deactivate batch row (metadata.event + counts + fileName)
 *   SESSION LOGOUT metadata.event 'logout_all_sessions' — a user logged out of all devices
 *   USER  UPDATE  metadata.event 'password_reset_via_email' / 'password_changed_by_user' — the user set
 *                 their own password (auth/password.service.ts) → PASSWORD_CHANGED_BY_USER
 * Passwords: only the FACT of a set/reset is ever recorded (a boolean) — never a value or hash. An admin
 *   set/reset of someone else also records `passwordChangeRequired` (owner decision 7, 2026-12-29); when
 *   false the summary says "(no change required)". Rows from owner decision 8 also carry
 *   `emailResetAllowed`; when that is false too the note is "(no change required, no email reset)".
 * Note: password resets made before 2026-12-05 were not flagged in the log, so they don't appear.
 */

export const USER_ACTIVITY_ACTIONS = [
  'USER_CREATED',
  'ROLE_CHANGED',
  'VENDOR_CHANGED',
  'PASSWORD_RESET',
  'USER_ACTIVATED',
  'USER_DEACTIVATED',
  'DETAILS_CHANGED',
  'BULK_UPLOAD',
  'BULK_DEACTIVATE',
  'SESSIONS_LOGGED_OUT',
  'PASSWORD_CHANGED_BY_USER',
] as const;
export type UserActivityAction = (typeof USER_ACTIVITY_ACTIONS)[number];

/** Roles whose grant / removal is flagged `sensitive` (owner: auditor + tenant admin; auditor admin
 *  added by the multi-auditor plan §5 — it runs payments). */
export const SENSITIVE_ROLES: readonly string[] = ['AUDITOR', 'AUDITOR_ADMIN', 'CLIENT_ADMIN'];
/** A PASSWORD RESET of one of these accounts is flagged `sensitive` too (owner D-B, 2026-12-05). */
export const SENSITIVE_RESET_ROLES: readonly string[] = ['AUDITOR', 'AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN'];

/** The raw AuditLog shape this module reads. */
export interface ActivityLogRow {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  actorId: string | null;
  oldValues: unknown;
  newValues: unknown;
  metadata: unknown;
  createdAt: Date;
}

export interface PersonRef {
  id: string;
  name: string;
  role: string;
  email: string | null;
}

export interface ActivityChange {
  field: string;
  label: string;
  from: string | null;
  to: string | null;
}

/** One feed item — the `GET /v1/users/activity` item shape. */
export interface UserActivityItem {
  id: string;
  at: Date;
  /** The PRIMARY action (for the badge); `actions` lists every action the row carries. */
  action: UserActivityAction;
  actions: UserActivityAction[];
  actorId: string | null;
  actorName: string | null;
  actorRole: string | null;
  targetUserId: string | null;
  targetName: string | null;
  targetEmail: string | null;
  summary: string;
  changes: ActivityChange[];
  /** A role change INTO or OUT OF AUDITOR / AUDITOR_ADMIN / CLIENT_ADMIN (or a user created in one),
   *  or a password reset of an AUDITOR / AUDITOR_ADMIN / CLIENT_ADMIN / GIFSY_ADMIN account. */
  sensitive: boolean;
  /** 'BULK_UPLOAD' when the change came from the users Excel upload, else null. */
  source: string | null;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  email: 'Email',
  phone: 'Phone',
  role: 'Role',
  vendorId: 'Vendor',
  promoterCode: 'Employee ID',
  asmIdCode: 'ASM Id',
  isActive: 'Status',
};
const DETAIL_FIELDS = ['name', 'email', 'phone', 'promoterCode', 'asmIdCode'];

/**
 * The note for a password set WITHOUT a forced change: "(no change required, no email reset)" when the row
 * says reset emails are off for that login (owner decision 8), else "(no change required)" (older rows).
 */
const passwordNote = (meta: Obj): string =>
  meta.emailResetAllowed === false ? '(no change required, no email reset)' : '(no change required)';

const PRIORITY: UserActivityAction[] = [
  'USER_CREATED',
  'USER_DEACTIVATED',
  'USER_ACTIVATED',
  'ROLE_CHANGED',
  'VENDOR_CHANGED',
  'PASSWORD_RESET',
  'DETAILS_CHANGED',
  'BULK_UPLOAD',
  'BULK_DEACTIVATE',
  'SESSIONS_LOGGED_OUT',
  'PASSWORD_CHANGED_BY_USER',
];

const who = (p: { name: string | null; role: string | null } | null | undefined, fallback: string): string =>
  p?.name ? `${p.name}${p.role ? ` (${p.role})` : ''}` : fallback;

/**
 * Turn one AuditLog row into a feed item, or null when it isn't a user-account event the feed shows.
 * `people` resolves actor / target ids; `vendorLabel` turns a vendorId into "CODE — Name".
 */
export function toActivityItem(
  row: ActivityLogRow,
  people: ReadonlyMap<string, PersonRef>,
  vendorLabel: (id: string | null) => string | null,
): UserActivityItem | null {
  const meta = obj(row.metadata);
  const oldV = obj(row.oldValues);
  const newV = obj(row.newValues);
  const actor = row.actorId ? people.get(row.actorId) ?? null : null;
  const source = str(meta.source);
  const viaBulk = source === 'BULK_UPLOAD' ? ' (via bulk upload)' : '';
  const actions: UserActivityAction[] = [];
  const changes: ActivityChange[] = [];
  let sensitive = false;
  let targetId: string | null = null;
  let summary = '';

  if (row.entityType === 'SESSION') {
    if (meta.event !== 'logout_all_sessions') return null;
    targetId = row.entityId;
    actions.push('SESSIONS_LOGGED_OUT');
    const n = Number(meta.revoked ?? 0);
    summary = `${who(actor, 'A user')} logged out of all devices (${n} session${n === 1 ? '' : 's'} ended)`;
  } else if (row.entityType === 'USER') {
    if (row.action === 'IMPORT') {
      const isDeactivate = meta.event === 'USER_BULK_DEACTIVATE';
      actions.push(isDeactivate ? 'BULK_DEACTIVATE' : 'BULK_UPLOAD');
      const file = str(meta.fileName);
      summary =
        `${who(actor, 'Someone')} ${isDeactivate ? 'bulk-deactivated users' : 'bulk-uploaded users'}` +
        `${file ? ` from ${file}` : ''}: ${Number(meta.rowCount ?? 0)} rows, ${Number(meta.successCount ?? 0)} ` +
        `${isDeactivate ? 'processed' : 'saved'}, ${Number(meta.errorCount ?? 0)} rejected`;
    } else {
      targetId = row.entityId;
      const target = people.get(row.entityId);
      const targetName = target?.name ?? str(newV.name) ?? str(oldV.name);
      const targetRole = target?.role ?? str(newV.role) ?? str(oldV.role);
      const t = who({ name: targetName, role: targetRole }, 'a user');
      const a = who(actor, 'Someone');
      const has = (k: string) => Object.prototype.hasOwnProperty.call(newV, k);
      const changed = (k: string) => has(k) && Object.prototype.hasOwnProperty.call(oldV, k) && str(oldV[k]) !== str(newV[k]);
      const show = (k: string, v: unknown) => (k === 'vendorId' ? vendorLabel(str(v)) : k === 'isActive' ? (v === false ? 'Inactive' : v === true ? 'Active' : null) : str(v));

      if (row.action === 'CREATE') {
        actions.push('USER_CREATED');
        const role = str(newV.role);
        sensitive = !!role && SENSITIVE_ROLES.includes(role);
        for (const k of ['name', 'email', 'role', 'vendorId', 'phone', 'promoterCode']) {
          if (has(k) && str(newV[k]) !== null) changes.push({ field: k, label: FIELD_LABELS[k], from: null, to: show(k, newV[k]) });
        }
        // Owner decision 7: `passwordChangeRequired: false` = the admin switched off the forced
        // first-sign-in change. Absent (older rows / no password) or true = the default, said nothing extra.
        const noChange = meta.passwordSet === true && meta.passwordChangeRequired === false;
        const note = passwordNote(meta);
        if (meta.passwordSet === true) {
          changes.push({ field: 'password', label: 'Password', from: null, to: noChange ? `set ${note}` : 'set' });
        }
        // Rows written before 2026-12-05 carry no `passwordSet` at all — say so instead of guessing.
        const pw =
          meta.passwordSet === true
            ? noChange
              ? ` with a password ${note}`
              : ' with a password'
            : meta.passwordSet === false
              ? ' (no password yet — cannot sign in)'
              : ' (password status not recorded)';
        summary = `${a} created ${t}${pw}${viaBulk}`;
      } else if (row.action === 'DELETE') {
        actions.push('USER_DEACTIVATED');
        changes.push({ field: 'isActive', label: FIELD_LABELS.isActive, from: 'Active', to: 'Inactive' });
        summary = `${a} deactivated ${t} (signed out of all devices)`;
      } else if (
        row.action === 'UPDATE' &&
        (meta.event === 'password_reset_via_email' || meta.event === 'password_changed_by_user')
      ) {
        // Self-service (auth/password.service.ts): the user set their OWN password — via the emailed
        // reset link, or Change password while signed in (forced after an admin-set one, or voluntary).
        actions.push('PASSWORD_CHANGED_BY_USER');
        const viaEmail = meta.event === 'password_reset_via_email';
        const role = targetRole;
        // An account-recovery reset of a privileged account is worth a second look (like an admin reset).
        if (viaEmail && role && SENSITIVE_RESET_ROLES.includes(role)) sensitive = true;
        changes.push({ field: 'password', label: 'Password', from: null, to: viaEmail ? 'reset via email link' : 'changed' });
        const how = viaEmail
          ? 'reset their password using the emailed link'
          : meta.forced === true
            ? 'changed the password their administrator set (first sign-in)'
            : 'changed their password';
        summary = `${who({ name: targetName, role: targetRole }, 'A user')} ${how} — signed out of all other devices`;
      } else if (row.action === 'UPDATE') {
        const parts: string[] = [];
        if (changed('isActive')) {
          const nowActive = newV.isActive === true;
          actions.push(nowActive ? 'USER_ACTIVATED' : 'USER_DEACTIVATED');
          parts.push(nowActive ? `reactivated ${t}` : `deactivated ${t}`);
          changes.push({ field: 'isActive', label: FIELD_LABELS.isActive, from: show('isActive', oldV.isActive), to: show('isActive', newV.isActive) });
        }
        if (changed('role')) {
          actions.push('ROLE_CHANGED');
          const from = str(oldV.role);
          const to = str(newV.role);
          sensitive = SENSITIVE_ROLES.includes(from ?? '') || SENSITIVE_ROLES.includes(to ?? '');
          parts.push(`changed the role of ${targetName ?? 'a user'} from ${from} to ${to}`);
          changes.push({ field: 'role', label: FIELD_LABELS.role, from, to });
        }
        if (changed('vendorId')) {
          actions.push('VENDOR_CHANGED');
          const from = vendorLabel(str(oldV.vendorId));
          const to = vendorLabel(str(newV.vendorId));
          parts.push(`moved ${targetName ?? 'a user'} from vendor ${from ?? '(none)'} to ${to ?? '(none)'}`);
          changes.push({ field: 'vendorId', label: FIELD_LABELS.vendorId, from, to });
        }
        if (meta.passwordReset === true) {
          actions.push('PASSWORD_RESET');
          const resetRole = str(newV.role) ?? str(oldV.role) ?? targetRole;
          if (resetRole && SENSITIVE_RESET_ROLES.includes(resetRole)) sensitive = true;
          // Owner decision 7: the admin may have switched off the forced change at next sign-in.
          const noChange = meta.passwordChangeRequired === false;
          const note = passwordNote(meta);
          parts.push(`reset the password of ${t}${noChange ? ` ${note}` : ''}`);
          changes.push({ field: 'password', label: 'Password', from: null, to: noChange ? `reset ${note}` : 'reset' });
        }
        const detailKeys = DETAIL_FIELDS.filter((k) => changed(k));
        if (detailKeys.length > 0) {
          actions.push('DETAILS_CHANGED');
          for (const k of detailKeys) {
            changes.push({ field: k, label: FIELD_LABELS[k], from: show(k, oldV[k]), to: show(k, newV[k]) });
          }
          parts.push(`updated ${detailKeys.map((k) => FIELD_LABELS[k].toLowerCase()).join(', ')} of ${t}`);
        }
        if (actions.length === 0) {
          actions.push('DETAILS_CHANGED');
          // Before 2026-12-05 a password reset left no trace except an UPDATE with no visible change
          // (no `passwordReset` flag existed) — never claim it was nothing.
          parts.push(
            Object.prototype.hasOwnProperty.call(meta, 'passwordReset')
              ? `saved ${t} with no visible change`
              : `saved ${t} with no recorded change (older entry)`,
          );
        }
        summary = `${a} ${parts.join('; ')}${viaBulk}${meta.sessionsRevoked === true && !actions.includes('USER_DEACTIVATED') ? ' — signed out of all devices' : ''}`;
      } else {
        return null;
      }
    }
  } else {
    return null;
  }

  const target = targetId ? people.get(targetId) ?? null : null;
  const ordered = PRIORITY.filter((p) => actions.includes(p));
  return {
    id: row.id,
    at: row.createdAt,
    action: ordered[0],
    actions: ordered,
    actorId: row.actorId,
    actorName: actor?.name ?? null,
    actorRole: actor?.role ?? null,
    targetUserId: targetId,
    targetName: target?.name ?? (str(newV.name) ?? str(oldV.name)),
    targetEmail: target?.email ?? (str(newV.email) ?? str(oldV.email)),
    summary,
    changes,
    sensitive,
    source,
  };
}
