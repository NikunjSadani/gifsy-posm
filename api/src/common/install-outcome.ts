import { Prisma } from '@prisma/client';

/**
 * THE installation-outcome rule (owner 2026-11-15) — the ONE place every metric, badge and the geo map
 * decide whether an installation counts as AUDITED (approved) or REJECTED:
 *
 *   AUDITED  = status AUDIT_APPROVED
 *              OR (status AUDIT_REJECTED AND hoReviewStatus APPROVED)   ← HO overruled the audit reject
 *   REJECTED = status AUDIT_REJECTED AND hoReviewStatus ≠ APPROVED       ← HO pending, upheld, or never escalated
 *   (SUBMITTED = still awaiting audit — neither.)
 *
 * An AUDIT_REJECTED install awaiting HO (hoReviewStatus PENDING) stays REJECTED, exactly as before
 * this rule; only an HO overrule flips it. The auditor's AUDIT_REJECTED status is never rewritten
 * (owner 2026-09-30), so the rule must be applied at READ time — always via these helpers, never by
 * re-spelling `status: 'AUDIT_APPROVED'`. The outlet execution report deliberately keeps its separate
 * raw Audit-status and Install-HO columns (owner), but uses {@link isInstallHoOverruled} so an overruled
 * install's Audit cell reads "Rejected (overruled by HO)" (non-red) and its "Audit:" remark is marked
 * overruled — never a bare red "Rejected" on a row the Audited tile counts.
 *
 * Forms: a TS predicate (in-memory rows), a Prisma where (counts / lists), and a raw SQL fragment.
 */

export interface InstallOutcomeInput {
  status?: string | null | undefined;
  hoReviewStatus?: string | null | undefined;
}

/** HO overruled the auditor's rejection (final approved). */
export function isInstallHoOverruled(i: InstallOutcomeInput): boolean {
  return i.status === 'AUDIT_REJECTED' && i.hoReviewStatus === 'APPROVED';
}

/** Counts as audited / approved. */
export function isInstallAudited(i: InstallOutcomeInput): boolean {
  return i.status === 'AUDIT_APPROVED' || isInstallHoOverruled(i);
}

/** Counts as rejected (audit reject not overruled — HO pending, upheld, or none). */
export function isInstallRejected(i: InstallOutcomeInput): boolean {
  return i.status === 'AUDIT_REJECTED' && i.hoReviewStatus !== 'APPROVED';
}

/**
 * Prisma where: audited installs. AND-wrapped so it can be spread into a scoped InstallationWhereInput
 * without overwriting (or being overwritten by) the scope's own `OR` / `status` keys. Consumers spread
 * it into a scope that must NOT itself use a top-level `AND` (none do today — resolveScope / installWhere
 * build only clientId / site / recce keys); if a scope ever needs `AND`, combine as `{ AND: [scope, rule] }`.
 */
export function installAuditedWhere(): Prisma.InstallationWhereInput {
  return { AND: [{ OR: [{ status: 'AUDIT_APPROVED' }, { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' }] }] };
}

/**
 * Prisma where: rejected installs (hoReviewStatus is a non-null enum, so `not` keeps every other value).
 * AND-wrapped for the same spread-safety as {@link installAuditedWhere}.
 */
export function installRejectedWhere(): Prisma.InstallationWhereInput {
  return { AND: [{ status: 'AUDIT_REJECTED', hoReviewStatus: { not: 'APPROVED' } }] };
}

/** Raw SQL boolean: audited, for a table alias (literal-only; no user input). */
export function installAuditedSql(alias: string): Prisma.Sql {
  return Prisma.raw(
    `(${alias}."status" = 'AUDIT_APPROVED' OR (${alias}."status" = 'AUDIT_REJECTED' AND ${alias}."hoReviewStatus" = 'APPROVED'))`,
  );
}

/**
 * When the install became final-approved — the end of the turnaround clock: `auditedAt` for an
 * auditor approval; for an HO overrule the HO decision time `hoReviewedAt` (stamped by the HO approve),
 * since that is when it actually became approved (falls back to `auditedAt` if, defensively, unset).
 */
export function installApprovedAt(
  i: InstallOutcomeInput & { auditedAt?: Date | null; hoReviewedAt?: Date | null },
): Date | null {
  if (isInstallHoOverruled(i)) return i.hoReviewedAt ?? i.auditedAt ?? null;
  return i.status === 'AUDIT_APPROVED' ? (i.auditedAt ?? null) : null;
}
