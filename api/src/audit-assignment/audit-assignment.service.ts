import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * Why an installation's auditor changed — recorded on every AuditLog row this engine writes.
 * LAUNCH is written only by the migration backfill (20261208120000_multi_auditor).
 */
export type AssignReason = 'NEW' | 'REBALANCE_JOIN' | 'AUDITOR_LEFT' | 'RECHECK' | 'LAUNCH';

/** The 409 an auditor gets when acting on an item that is (no longer) theirs. */
export const MOVED_TO_ANOTHER_AUDITOR =
  'This installation was moved to another auditor — refresh your queue.';

/**
 * The 503 a SHORT request path (installation submit, HO reclassify-approve) gets when the tenant's
 * assignment lock is held for longer than {@link REQUEST_LOCK_TIMEOUT} (a big re-share is running).
 * The caller's whole transaction rolls back, so nothing is half-saved — the user simply retries.
 */
export const ASSIGNMENT_BUSY_MESSAGE =
  'Work is being re-shared between auditors — please try again in a moment.';

/** How long a short request path waits for the tenant assignment lock (Postgres interval literal). */
export const REQUEST_LOCK_TIMEOUT = '10s';

/** Interactive-transaction limits for the short request paths that call assignNext / assignRecheck. */
export const REQUEST_TX_OPTIONS = { maxWait: 5_000, timeout: 20_000 } as const;

/** Max ids per guarded UPDATE (well under Postgres' 32 767 bind-parameter limit). */
const MOVE_CHUNK = 5_000;

/**
 * True when `e` is Postgres' "canceling statement due to lock timeout" (SQLSTATE 55P03), however the
 * Prisma driver adapter wraps it (top-level code, Prisma P2010 meta, or a nested cause chain).
 */
export function isAssignmentLockTimeout(e: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (v: unknown, depth: number): boolean => {
    if (!v || typeof v !== 'object' || depth > 6 || seen.has(v)) return false;
    seen.add(v);
    const o = v as Record<string, unknown>;
    if (o.code === '55P03' || o.originalCode === '55P03') return true;
    if (typeof o.message === 'string' && /lock timeout/i.test(o.message)) return true;
    return ['cause', 'meta', 'driverAdapterError'].some((k) => visit(o[k], depth + 1));
  };
  return visit(e, 0);
}

/**
 * True when `e` is Prisma's interactive-transaction timeout / closed-transaction error (P2028) — on the
 * short request paths this means the tenant lock was busy; callers map it to the same retry 503.
 */
export function isTransactionTimeout(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2028';
}

/** Rethrow helper for the short request paths: lock / tx timeout → 503 with the retry message. */
export function busyOr(e: unknown): unknown {
  if (isAssignmentLockTimeout(e) || isTransactionTimeout(e)) {
    return new ServiceUnavailableException(ASSIGNMENT_BUSY_MESSAGE);
  }
  return e;
}

type Tx = Prisma.TransactionClient;

interface Move {
  installationId: string;
  from: string | null;
  to: string | null;
}

interface RotationAuditor {
  id: string;
  createdAt: Date;
}

interface PendingItem {
  id: string;
  assignedAuditorId: string | null;
  reclassifyProposedById: string | null;
  reclassifyStatus: string;
}

interface Change {
  installationId: string;
  from: string | null;
  to: string | null;
}

/** (createdAt, id) ordering — the rotation order. */
const cmpAuditor = (a: RotationAuditor, b: RotationAuditor): number => {
  const d = a.createdAt.getTime() - b.createdAt.getTime();
  if (d !== 0) return d;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** A re-check: HO approved the auditor's element change and the installation came back to audit. */
const isRecheck = (i: PendingItem) => i.reclassifyProposedById != null && i.reclassifyStatus === 'APPROVED';

/**
 * AuditAssignmentService — the multi-auditor split engine (docs/plans/MULTI-AUDITOR-PLAN.md §4).
 *
 * Pending installations (status SUBMITTED) are shared EQUALLY by count across the tenant's ACTIVE
 * AUDITOR users, taking turns in rotation order (createdAt, id). `AuditorRotation.lastAuditorId`
 * remembers who received the most recent item.
 *
 * Every public method:
 *  - runs inside the CALLER's transaction (`tx`) so the assignment commits with the write that caused
 *    it (installation create, user create/update/deactivate, HO reclassify approve);
 *  - first takes `pg_advisory_xact_lock(hashtext('audit-assign:' || clientId))`, so two events for the
 *    same tenant can never take the same turn or double-assign (the lock is released at commit);
 *  - writes one AuditLog row per assignment change (action UPDATE, entityType INSTALLATION,
 *    metadata.event INSTALLATION_ASSIGNED / INSTALLATION_REASSIGNED, metadata {from, to, reason}).
 *    The AuditAction enum has no dedicated value, so the event name lives in metadata.event — the same
 *    convention element-rates uses.
 *
 * "No auditor" is a legitimate state (assignedAuditorId = null): it is shown as a banner elsewhere and
 * picked up by the next rebalance. Nothing here throws for it.
 */
@Injectable()
export class AuditAssignmentService {
  private readonly logger = new Logger(AuditAssignmentService.name);

  // ── Public API ─────────────────────────────────────────────────────────────────

  /**
   * Take the tenant's assignment lock in the CALLER's transaction (no lock_timeout — admin paths).
   * The user-write paths call this FIRST, before touching the user row, so lock order is always
   * advisory lock → rows (the engine's own lock call afterwards is re-entrant within the session).
   */
  async lockTenant(tx: Tx, clientId: string): Promise<void> {
    await this.lock(tx, clientId, false);
  }

  /**
   * New work (rules 1, 3): give the installation to the NEXT active auditor in the rotation and move
   * the rotation on. 0 active auditors → left unassigned. Returns the auditor id (or null).
   *
   * Catch-up: when ≥1 auditor is active, any OTHER unassigned pending item of the tenant (e.g. created
   * by pre-deploy code, or left over while there were no auditors) is dealt first, oldest first, in
   * rotation — so nothing stays stranded while auditors exist.
   *
   * Short request path: waits at most {@link REQUEST_LOCK_TIMEOUT} for the lock, then 503s.
   */
  async assignNext(
    tx: Tx,
    clientId: string,
    installationId: string,
    actorId: string | null = null,
  ): Promise<string | null> {
    await this.lock(tx, clientId, true);
    const inst = await this.loadPending(tx, clientId, installationId);
    if (!inst) return null;
    const auditors = await this.activeAuditors(tx, clientId);
    if (auditors.length > 0) await this.placeStranded(tx, clientId, auditors, inst.id, actorId);
    return this.assignNextLocked(tx, clientId, inst, auditors, 'NEW', actorId);
  }

  /**
   * An auditor joined (rule 2): rebalance the MOVABLE pending work so every active auditor holds the
   * same count, moving as FEW items as possible. Movable = SUBMITTED, reclassify not PENDING (those are
   * with HO), and not a re-check held by an active auditor. Unassigned items, and items held by
   * someone who is no longer an active auditor, are placed first (oldest first); over-target auditors
   * then give away their NEWEST items. A re-check an auditor holds still counts toward their total.
   * Moved items get assignedAt = now.
   *
   * The '+1' extras (total % N) go to the auditors who ALREADY hold the most (fewest moves — owner
   * 2026-12-08); rotation order (from after lastAuditorId) only breaks ties. The next new item then
   * goes to the first auditor, in rotation order, who did not get an extra.
   *
   * Moves are SET-BASED (one guarded UPDATE per receiver/source pair, one audit-log insert), so the
   * tenant lock is held briefly even on a big tenant.
   */
  async rebalance(
    tx: Tx,
    clientId: string,
    actorId: string | null = null,
  ): Promise<{ moved: number; unassigned: number }> {
    await this.lock(tx, clientId, false);
    const auditors = await this.activeAuditors(tx, clientId);
    if (auditors.length === 0) {
      const unassigned = await this.pendingItems(tx, clientId, {});
      return { moved: 0, unassigned: unassigned.length };
    }
    const activeIds = new Set(auditors.map((a) => a.id));
    const items = await this.pendingItems(tx, clientId, {}); // oldest first

    const heldCount = new Map<string, number>(auditors.map((a) => [a.id, 0]));
    const movable = new Map<string, PendingItem[]>(auditors.map((a) => [a.id, []]));
    const pool: { item: PendingItem; from: string | null }[] = [];
    for (const it of items) {
      const owner = it.assignedAuditorId && activeIds.has(it.assignedAuditorId) ? it.assignedAuditorId : null;
      if (!owner) {
        // Unassigned, or held by a user who is no longer an active auditor → placed first, oldest first.
        pool.push({ item: it, from: it.assignedAuditorId });
        continue;
      }
      heldCount.set(owner, (heldCount.get(owner) ?? 0) + 1);
      if (!isRecheck(it)) movable.get(owner)!.push(it);
    }

    const n = auditors.length;
    const base = Math.floor(items.length / n);
    const extra = items.length % n;
    const start = await this.nextIndex(tx, clientId, auditors);
    const order = Array.from({ length: n }, (_, k) => auditors[(start + k) % n]);
    // Extras → the biggest current holders (fewest moves); rotation position breaks ties (stable sort).
    const extras = new Set(
      [...order]
        .sort((a, b) => heldCount.get(b.id)! - heldCount.get(a.id)!)
        .slice(0, extra)
        .map((a) => a.id),
    );
    const target = new Map<string, number>(order.map((a) => [a.id, base + (extras.has(a.id) ? 1 : 0)]));

    // Donors: anyone above target gives away their NEWEST movable items (auditors work oldest-first).
    for (const a of order) {
      const surplus = heldCount.get(a.id)! - target.get(a.id)!;
      if (surplus <= 0) continue;
      const mine = movable.get(a.id)!;
      for (let k = 0; k < surplus && mine.length > 0; k++) {
        pool.push({ item: mine.pop()!, from: a.id });
      }
    }

    // Receivers, in rotation order, fill up to target — one set-based batch per receiver. A move that
    // fails (the item was settled concurrently) does NOT use up the receiver's deficit: it draws the
    // next pool item in a follow-up batch.
    const now = new Date();
    const changes: Change[] = [];
    let p = 0;
    for (const a of order) {
      let deficit = target.get(a.id)! - heldCount.get(a.id)!;
      while (deficit > 0 && p < pool.length) {
        const batch = pool.slice(p, p + deficit);
        p += batch.length;
        const ok = await this.applyMoves(
          tx,
          clientId,
          batch.map(({ item, from }) => ({ installationId: item.id, from, to: a.id })),
          now,
        );
        for (const { item, from } of batch) {
          if (!ok.has(item.id)) continue;
          changes.push({ installationId: item.id, from, to: a.id });
          deficit--;
        }
      }
    }

    // The auditors who took the extras had their turn — the next new item goes to the first auditor,
    // in rotation order, who did not get one (lastAuditorId = the auditor just before them).
    if (extra > 0) {
      const nextUp = order.find((a) => !extras.has(a.id))!;
      const i = auditors.findIndex((a) => a.id === nextUp.id);
      await this.saveLast(tx, clientId, auditors[(i - 1 + n) % n].id);
    }
    await this.log(tx, clientId, changes, 'REBALANCE_JOIN', actorId);
    if (p < pool.length) {
      this.logger.warn(`rebalance ${clientId}: ${pool.length - p} item(s) could not be placed`);
    }
    return { moved: changes.length, unassigned: pool.length - p };
  }

  /**
   * An auditor left (rule 5: deactivated, or role changed away from AUDITOR). Their SUBMITTED items
   * (except reclassify-PENDING, which sit with HO for now) are dealt OLDEST first, taking turns, across
   * the remaining active auditors. Nobody left → the items become unassigned (logged).
   */
  async auditorLeft(
    tx: Tx,
    clientId: string,
    userId: string,
    actorId: string | null = null,
  ): Promise<{ moved: number; unassigned: number }> {
    await this.lock(tx, clientId, false);
    const items = await this.pendingItems(tx, clientId, { assignedAuditorId: userId });
    if (items.length === 0) return { moved: 0, unassigned: 0 };
    // Defensive: exclude the leaver even if this runs before their user row is updated.
    const auditors = (await this.activeAuditors(tx, clientId)).filter((a) => a.id !== userId);
    const now = new Date();

    if (auditors.length === 0) {
      const moves = items.map((it) => ({ installationId: it.id, from: userId, to: null }));
      const ok = await this.applyMoves(tx, clientId, moves, now);
      const changes = moves.filter((m) => ok.has(m.installationId));
      await this.log(tx, clientId, changes, 'AUDITOR_LEFT', actorId);
      this.logger.warn(`auditorLeft ${clientId}: no active auditor left — ${changes.length} item(s) now unassigned`);
      return { moved: 0, unassigned: changes.length };
    }

    const changes = await this.deal(tx, clientId, items, auditors, now);
    await this.log(tx, clientId, changes, 'AUDITOR_LEFT', actorId);
    return { moved: changes.length, unassigned: 0 };
  }

  /**
   * Re-check (rule 7): HO approved an element change and the installation is back in audit. It goes
   * back to the auditor who proposed the change when they are still an active AUDITOR. If the proposer
   * was not an auditor (HO / operator) but the item's current assignee is an active auditor, it stays
   * with that assignee. Otherwise it is assigned like new work (next in rotation; none → unassigned).
   * assignedAt is reset either way (the time spent with HO is not the auditor's).
   */
  async assignRecheck(
    tx: Tx,
    clientId: string,
    installationId: string,
    actorId: string | null = null,
  ): Promise<string | null> {
    await this.lock(tx, clientId, true);
    const inst = await this.loadPending(tx, clientId, installationId);
    if (!inst) return null;
    const auditors = await this.activeAuditors(tx, clientId);
    const activeIds = new Set(auditors.map((a) => a.id));

    const keep =
      inst.reclassifyProposedById && activeIds.has(inst.reclassifyProposedById)
        ? inst.reclassifyProposedById
        : inst.assignedAuditorId && activeIds.has(inst.assignedAuditorId)
          ? inst.assignedAuditorId
          : null;
    if (!keep) return this.assignNextLocked(tx, clientId, inst, auditors, 'RECHECK', actorId);

    const from = inst.assignedAuditorId;
    if (await this.move(tx, clientId, inst.id, from, keep, new Date())) {
      if (from !== keep) await this.log(tx, clientId, [{ installationId: inst.id, from, to: keep }], 'RECHECK', actorId);
    }
    return keep;
  }

  // ── Internals ──────────────────────────────────────────────────────────────────

  /**
   * Per-tenant transaction-scoped advisory lock (released automatically at commit / rollback).
   * `short` (installation submit / HO re-check): `SET LOCAL lock_timeout` first, so a request blocked
   * behind a long re-share fails fast with a clean 503 (the caller's transaction rolls back — the
   * submission is not saved and the error reaches the user) instead of a 500 / P2028.
   */
  private async lock(tx: Tx, clientId: string, short: boolean): Promise<void> {
    if (short) await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${REQUEST_LOCK_TIMEOUT}'`);
    try {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('audit-assign:' || ${clientId}::text))`;
    } catch (e) {
      if (isAssignmentLockTimeout(e)) {
        this.logger.warn(`assignment lock busy for ${clientId} — request refused with 503 (retry)`);
        throw new ServiceUnavailableException(ASSIGNMENT_BUSY_MESSAGE);
      }
      throw e;
    }
  }

  /**
   * Deal `items` (already oldest first) in turn across `auditors` starting at the rotation's next
   * index, as set-based moves; saves lastAuditorId = receiver of the last item actually moved.
   * Returns the changes that happened (an item settled concurrently is skipped, not logged).
   */
  private async deal(
    tx: Tx,
    clientId: string,
    items: PendingItem[],
    auditors: RotationAuditor[],
    now: Date,
  ): Promise<Change[]> {
    let idx = await this.nextIndex(tx, clientId, auditors);
    const moves: Move[] = items.map((it) => ({
      installationId: it.id,
      from: it.assignedAuditorId,
      to: auditors[idx++ % auditors.length].id,
    }));
    const ok = await this.applyMoves(tx, clientId, moves, now);
    const changes = moves.filter((m) => ok.has(m.installationId));
    const last = changes.length > 0 ? changes[changes.length - 1].to : null;
    if (last) await this.saveLast(tx, clientId, last);
    return changes;
  }

  /**
   * Catch-up for assignNext: deal every OTHER unassigned pending item of the tenant (oldest first)
   * across the active auditors, logged as NEW. Uses the (clientId, status, assignedAuditorId) index.
   */
  private async placeStranded(
    tx: Tx,
    clientId: string,
    auditors: RotationAuditor[],
    exceptId: string,
    actorId: string | null,
  ): Promise<void> {
    const stranded = await this.pendingItems(tx, clientId, { assignedAuditorId: null, id: { not: exceptId } });
    if (stranded.length === 0) return;
    const changes = await this.deal(tx, clientId, stranded, auditors, new Date());
    await this.log(tx, clientId, changes, 'NEW', actorId);
    this.logger.warn(`assignNext ${clientId}: placed ${changes.length} previously unassigned item(s)`);
  }

  /**
   * SET-BASED guarded moves: one `updateMany` per (from → to) pair (chunked), each keeping the
   * single-row guards — same tenant, still SUBMITTED, not reclassify-PENDING, still held by `from`.
   * Returns the ids that actually moved. When a chunk's count falls short (an item was settled
   * concurrently), the moved ids are re-read: only the engine writes assignedAuditorId, under the lock,
   * so "now held by `to`" identifies exactly the rows this UPDATE changed.
   */
  private async applyMoves(tx: Tx, clientId: string, moves: Move[], now: Date): Promise<Set<string>> {
    const groups = new Map<string, { from: string | null; to: string | null; ids: string[] }>();
    for (const m of moves) {
      const key = `${m.from ?? ''}\u0000${m.to ?? ''}`;
      const g = groups.get(key) ?? { from: m.from, to: m.to, ids: [] };
      g.ids.push(m.installationId);
      groups.set(key, g);
    }
    const ok = new Set<string>();
    for (const { from, to, ids } of groups.values()) {
      for (let k = 0; k < ids.length; k += MOVE_CHUNK) {
        const chunk = ids.slice(k, k + MOVE_CHUNK);
        const res = await tx.installation.updateMany({
          where: {
            id: { in: chunk },
            clientId,
            status: 'SUBMITTED',
            reclassifyStatus: { not: 'PENDING' },
            assignedAuditorId: from,
          },
          data: { assignedAuditorId: to, assignedAt: to ? now : null },
        });
        if (res.count === chunk.length) {
          chunk.forEach((id) => ok.add(id));
          continue;
        }
        if (res.count === 0) continue;
        const moved = await tx.installation.findMany({
          where: { id: { in: chunk }, clientId, assignedAuditorId: to },
          select: { id: true },
        });
        moved.forEach((r) => ok.add(r.id));
      }
    }
    return ok;
  }

  /** Active AUDITOR users of the tenant in rotation order (createdAt, id). */
  private activeAuditors(tx: Tx, clientId: string): Promise<RotationAuditor[]> {
    return tx.user.findMany({
      where: { clientId, role: 'AUDITOR', isActive: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, createdAt: true },
    });
  }

  /** Pending (SUBMITTED, reclassify not PENDING) items of the tenant, oldest first. */
  private pendingItems(
    tx: Tx,
    clientId: string,
    extra: Prisma.InstallationWhereInput,
  ): Promise<PendingItem[]> {
    return tx.installation.findMany({
      where: { clientId, status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' }, ...extra },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, assignedAuditorId: true, reclassifyProposedById: true, reclassifyStatus: true },
    });
  }

  /** The installation, if it is still SUBMITTED in this tenant (else nothing to assign). */
  private async loadPending(tx: Tx, clientId: string, installationId: string): Promise<PendingItem | null> {
    const inst = await tx.installation.findFirst({
      where: { id: installationId, clientId, status: 'SUBMITTED' },
      select: { id: true, assignedAuditorId: true, reclassifyProposedById: true, reclassifyStatus: true },
    });
    if (!inst) this.logger.warn(`assignment skipped: installation ${installationId} is not SUBMITTED in ${clientId}`);
    return inst;
  }

  /** Next-in-rotation assignment for one item, the lock already held. */
  private async assignNextLocked(
    tx: Tx,
    clientId: string,
    inst: PendingItem,
    auditors: RotationAuditor[],
    reason: AssignReason,
    actorId: string | null,
  ): Promise<string | null> {
    const from = inst.assignedAuditorId;
    const now = new Date();
    if (auditors.length === 0) {
      if (from !== null && (await this.move(tx, clientId, inst.id, from, null, now))) {
        await this.log(tx, clientId, [{ installationId: inst.id, from, to: null }], reason, actorId);
      }
      return null;
    }
    const to = auditors[await this.nextIndex(tx, clientId, auditors)].id;
    if (await this.move(tx, clientId, inst.id, from, to, now)) {
      await this.saveLast(tx, clientId, to);
      if (from !== to) await this.log(tx, clientId, [{ installationId: inst.id, from, to }], reason, actorId);
    }
    return to;
  }

  /**
   * Index (into `auditors`) of the auditor whose turn is next: the one after `lastAuditorId`, wrapping
   * round. If lastAuditorId is no longer in the list, start at the first auditor that sorts after where
   * it would be (by its stored createdAt, id); if that user no longer exists, start at 0.
   */
  private async nextIndex(tx: Tx, clientId: string, auditors: RotationAuditor[]): Promise<number> {
    const rot = await tx.auditorRotation.findUnique({ where: { clientId }, select: { lastAuditorId: true } });
    const lastId = rot?.lastAuditorId;
    if (!lastId) return 0;
    const i = auditors.findIndex((a) => a.id === lastId);
    if (i >= 0) return (i + 1) % auditors.length;
    const last = await tx.user.findUnique({ where: { id: lastId }, select: { id: true, createdAt: true } });
    if (!last) return 0;
    const j = auditors.findIndex((a) => cmpAuditor(a, last) > 0);
    return j >= 0 ? j : 0;
  }

  private async saveLast(tx: Tx, clientId: string, lastAuditorId: string): Promise<void> {
    await tx.auditorRotation.upsert({
      where: { clientId },
      create: { clientId, lastAuditorId },
      update: { lastAuditorId },
    });
  }

  /**
   * Guarded single-item move: only a row still SUBMITTED, not reclassify-PENDING, and still held by
   * `from` changes (an auditor may settle it concurrently — then it is simply skipped, not logged).
   */
  private async move(
    tx: Tx,
    clientId: string,
    installationId: string,
    from: string | null,
    to: string | null,
    now: Date,
  ): Promise<boolean> {
    const res = await tx.installation.updateMany({
      where: {
        id: installationId,
        clientId,
        status: 'SUBMITTED',
        reclassifyStatus: { not: 'PENDING' },
        assignedAuditorId: from,
      },
      data: { assignedAuditorId: to, assignedAt: to ? now : null },
    });
    return res.count === 1;
  }

  /** One AuditLog row per assignment change. */
  private async log(
    tx: Tx,
    clientId: string,
    changes: Change[],
    reason: AssignReason,
    actorId: string | null,
  ): Promise<void> {
    if (changes.length === 0) return;
    await tx.auditLog.createMany({
      data: changes.map((c) => ({
        actorId,
        action: 'UPDATE' as const,
        entityType: 'INSTALLATION',
        entityId: c.installationId,
        oldValues: { assignedAuditorId: c.from } as Prisma.InputJsonValue,
        newValues: { assignedAuditorId: c.to } as Prisma.InputJsonValue,
        metadata: {
          clientId,
          event: c.from === null ? 'INSTALLATION_ASSIGNED' : 'INSTALLATION_REASSIGNED',
          from: c.from,
          to: c.to,
          reason,
        } as Prisma.InputJsonValue,
      })),
    });
  }
}
