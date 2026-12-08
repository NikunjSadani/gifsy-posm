import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { TeamStatsQueryDto } from './team-stats.dto';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** India Standard Time is a fixed +05:30 (no DST), so a plain offset is exact. */
const IST_OFFSET_MS = 5.5 * HOUR_MS;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Roles that may read the team snapshot (plan §6 / O3). The controller's @Roles is the first gate. */
const ALLOWED_ROLES = new Set(['AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN']);
/** HO / Gifsy users can audit too, but they are not part of the auditing team — never a snapshot row. */
const NOT_TEAM_ROLES = new Set(['CLIENT_ADMIN', 'GIFSY_ADMIN']);

/** The IST calendar day (YYYY-MM-DD) an instant falls on. */
export function istDayKey(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 00:00 IST of a YYYY-MM-DD day, as a UTC instant; throws 400 on a malformed / impossible date. */
function istMidnight(day: string, label: string): number {
  if (!DATE_RE.test(day)) throw new BadRequestException(`${label} must be a date in the form YYYY-MM-DD.`);
  const utc = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(utc) || new Date(utc).toISOString().slice(0, 10) !== day) {
    throw new BadRequestException(`${label} is not a real calendar date.`);
  }
  return utc - IST_OFFSET_MS;
}

export interface ResolvedRange {
  from: string;
  to: string;
  /** Inclusive start instant (00:00 IST on `from`). */
  start: Date;
  /** Exclusive end instant (00:00 IST on the day after `to`). */
  end: Date;
  /** Every IST day in the range, oldest first. */
  days: string[];
}

/**
 * Resolve the snapshot's date range. Both ends are IST calendar days, inclusive. Defaults: the 30 days
 * ending today; a lone `from` runs to today; a lone `to` covers the 30 days ending on it. 400 when
 * `from` is after `to` or the range is longer than 366 days.
 */
export function resolveRange(from: string | undefined, to: string | undefined, now: Date): ResolvedRange {
  const toDay = to ?? istDayKey(now);
  const toStart = istMidnight(toDay, 'to');
  const fromStart = from !== undefined ? istMidnight(from, 'from') : toStart - (DEFAULT_DAYS - 1) * DAY_MS;
  if (fromStart > toStart) throw new BadRequestException('The start date must be on or before the end date.');
  const count = Math.round((toStart - fromStart) / DAY_MS) + 1;
  if (count > MAX_DAYS) throw new BadRequestException(`Choose a range of ${MAX_DAYS} days or fewer.`);
  const days: string[] = [];
  for (let i = 0; i < count; i++) days.push(istDayKey(new Date(fromStart + i * DAY_MS)));
  return {
    from: days[0],
    to: days[days.length - 1],
    start: new Date(fromStart),
    end: new Date(toStart + DAY_MS),
    days,
  };
}

export interface TeamAuditorStats {
  id: string;
  name: string;
  isActive: boolean;
  assigned: number;
  approved: number;
  rejected: number;
  elementChangesProposed: number;
  /** SUBMITTED items assigned to them that they can act on now (excludes items waiting with HO). */
  pendingNow: number;
  /** SUBMITTED items assigned to them whose element change is waiting with Kwality HO (reclassifyStatus PENDING). */
  waitingOnHo: number;
  avgHoursToDecide: number | null;
  oldestPendingHours: number | null;
  overruledByHo: number;
  daily: { date: string; decided: number }[];
}

export interface TeamStatsResponse {
  from: string;
  to: string;
  unassignedPending: number;
  auditors: TeamAuditorStats[];
}

interface Acc {
  assigned: number;
  approved: number;
  rejected: number;
  proposed: number;
  pending: number;
  waitingOnHo: number;
  oldestAssignedAt: number | null;
  decideMsSum: number;
  decideMsCount: number;
  overruled: number;
  daily: Map<string, number>;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * TeamStatsService — GET /v1/audit/team-stats (docs/plans/MULTI-AUDITOR-PLAN.md §6). Read-only.
 *
 * Tenant-pinned to the caller's clientId (an assumed GIFSY operator → the assumed tenant; un-assumed
 * GIFSY → 400, like payments). One row per active AUDITOR, plus any other non-HO user (a deactivated
 * auditor, or one whose role changed) with activity in the range — shown `isActive: false`.
 *
 * Element changes proposed are counted from the reclassify AUDIT-LOG rows (`newValues.reclassifyStatus =
 * PENDING`, actor = the auditor, createdAt in range): Installation has no proposal timestamp, and the log
 * row is the exact moment of each proposal (a re-proposal after an HO decision counts again).
 */
@Injectable()
export class TeamStatsService {
  constructor(private readonly prisma: PrismaService) {}

  async teamStats(user: JwtPayload, q: TeamStatsQueryDto, now: Date = new Date()): Promise<TeamStatsResponse> {
    if (!ALLOWED_ROLES.has(user.role)) throw new ForbiddenException('Only the Auditor Admin or HO can view the team snapshot.');
    if (platformWide(user)) throw new BadRequestException('Assume a tenant before viewing the team snapshot.');
    const clientId = user.clientId;
    const range = resolveRange(q.from, q.to, now);
    const inRange = { gte: range.start, lt: range.end };

    const [assignedRows, decidedRows, pendingRows, overruledRows, proposalRows, unassignedPending] = await Promise.all([
      this.prisma.installation.findMany({
        where: { clientId, assignedAuditorId: { not: null }, assignedAt: inRange },
        select: { assignedAuditorId: true },
      }),
      this.prisma.installation.findMany({
        where: {
          clientId,
          auditedById: { not: null },
          auditedAt: inRange,
          status: { in: ['AUDIT_APPROVED', 'AUDIT_REJECTED'] },
        },
        select: { auditedById: true, status: true, auditedAt: true, assignedAt: true },
      }),
      this.prisma.installation.findMany({
        where: { clientId, status: 'SUBMITTED', assignedAuditorId: { not: null } },
        select: { assignedAuditorId: true, assignedAt: true, reclassifyStatus: true },
      }),
      this.prisma.installation.findMany({
        where: {
          clientId,
          auditedById: { not: null },
          status: 'AUDIT_REJECTED',
          hoReviewStatus: 'APPROVED',
          hoReviewedAt: inRange,
        },
        select: { auditedById: true },
      }),
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'INSTALLATION',
          action: 'UPDATE',
          actorId: { not: null },
          createdAt: inRange,
          metadata: { path: ['clientId'], equals: clientId },
          newValues: { path: ['reclassifyStatus'], equals: 'PENDING' },
        },
        select: { actorId: true },
      }),
      this.prisma.installation.count({ where: { clientId, status: 'SUBMITTED', assignedAuditorId: null } }),
    ]);

    const accs = new Map<string, Acc>();
    const acc = (id: string): Acc => {
      let a = accs.get(id);
      if (!a) {
        a = {
          assigned: 0, approved: 0, rejected: 0, proposed: 0, pending: 0, waitingOnHo: 0, oldestAssignedAt: null,
          decideMsSum: 0, decideMsCount: 0, overruled: 0, daily: new Map(),
        };
        accs.set(id, a);
      }
      return a;
    };

    for (const r of assignedRows) if (r.assignedAuditorId) acc(r.assignedAuditorId).assigned++;
    for (const r of decidedRows) {
      if (!r.auditedById || !r.auditedAt) continue;
      const a = acc(r.auditedById);
      if (r.status === 'AUDIT_APPROVED') a.approved++;
      else a.rejected++;
      const day = istDayKey(r.auditedAt);
      a.daily.set(day, (a.daily.get(day) ?? 0) + 1);
      if (r.assignedAt) {
        const ms = r.auditedAt.getTime() - r.assignedAt.getTime();
        if (ms >= 0) {
          a.decideMsSum += ms;
          a.decideMsCount++;
        }
      }
    }
    for (const r of pendingRows) {
      if (!r.assignedAuditorId) continue;
      const a = acc(r.assignedAuditorId);
      // Owner decision 2026-12-08: an element change waiting with Kwality HO is not the auditor's to act
      // on — count it separately and keep it out of "Pending now" and "Oldest pending".
      if (r.reclassifyStatus === 'PENDING') {
        a.waitingOnHo++;
        continue;
      }
      a.pending++;
      if (r.assignedAt) {
        const t = r.assignedAt.getTime();
        if (a.oldestAssignedAt === null || t < a.oldestAssignedAt) a.oldestAssignedAt = t;
      }
    }
    for (const r of overruledRows) if (r.auditedById) acc(r.auditedById).overruled++;
    for (const r of proposalRows) if (r.actorId) acc(r.actorId).proposed++;

    const users = await this.prisma.user.findMany({
      where: {
        clientId,
        OR: [{ role: 'AUDITOR', isActive: true }, { id: { in: [...accs.keys()] } }],
      },
      select: { id: true, name: true, role: true, isActive: true },
    });

    const auditors: TeamAuditorStats[] = users
      .filter((u) => !NOT_TEAM_ROLES.has(u.role))
      .map((u) => {
        const a = accs.get(u.id) ?? acc(u.id);
        return {
          id: u.id,
          name: u.name,
          isActive: u.role === 'AUDITOR' && u.isActive,
          assigned: a.assigned,
          approved: a.approved,
          rejected: a.rejected,
          elementChangesProposed: a.proposed,
          pendingNow: a.pending,
          waitingOnHo: a.waitingOnHo,
          avgHoursToDecide: a.decideMsCount > 0 ? round1(a.decideMsSum / a.decideMsCount / HOUR_MS) : null,
          oldestPendingHours:
            a.oldestAssignedAt !== null ? round1(Math.max(0, now.getTime() - a.oldestAssignedAt) / HOUR_MS) : null,
          overruledByHo: a.overruled,
          daily: range.days.map((date) => ({ date, decided: a.daily.get(date) ?? 0 })),
        };
      })
      .sort((x, y) => Number(y.isActive) - Number(x.isActive) || x.name.localeCompare(y.name) || x.id.localeCompare(y.id));

    return { from: range.from, to: range.to, unassignedPending, auditors };
  }
}
