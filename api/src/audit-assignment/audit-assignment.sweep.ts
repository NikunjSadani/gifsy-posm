import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditAssignmentService } from './audit-assignment.service';

/** Generous limits: the sweep runs once at boot, off any request path. */
const SWEEP_TX = { maxWait: 10_000, timeout: 60_000 } as const;

/**
 * One-shot startup catch-up for the multi-auditor split (MULTI-AUDITOR-PLAN §4.6): installations
 * created by pre-deploy code (between the migration and the new API going live), or left over while a
 * tenant had no auditors, would otherwise sit unassigned until the next join. On boot, for every tenant
 * that has unassigned pending items (SUBMITTED, not reclassify-PENDING) AND ≥1 active AUDITOR, run the
 * engine's rebalance in its own transaction and log the counts.
 *
 * Never crashes boot: every failure (discovery or a tenant's rebalance) is logged as an ERROR and the
 * remaining tenants still run. assignNext's catch-up also places stranded items on the next submit.
 */
@Injectable()
export class AuditAssignmentSweep implements OnApplicationBootstrap {
  private readonly logger = new Logger(AuditAssignmentSweep.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: AuditAssignmentService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    let candidates: { clientId: string; stranded: number }[];
    try {
      const rows = await this.prisma.installation.groupBy({
        by: ['clientId'],
        where: { status: 'SUBMITTED', reclassifyStatus: { not: 'PENDING' }, assignedAuditorId: null },
        _count: { _all: true },
      });
      if (rows.length === 0) return;
      const withAuditors = await this.prisma.user.groupBy({
        by: ['clientId'],
        where: { clientId: { in: rows.map((r) => r.clientId) }, role: 'AUDITOR', isActive: true },
        _count: { _all: true },
      });
      const has = new Set(withAuditors.map((r) => r.clientId));
      candidates = rows
        .filter((r) => has.has(r.clientId))
        .map((r) => ({ clientId: r.clientId, stranded: r._count._all }));
      const skipped = rows.filter((r) => !has.has(r.clientId));
      for (const r of skipped) {
        this.logger.warn(
          `startup sweep: tenant ${r.clientId} has ${r._count._all} unassigned pending installation(s) and NO active auditor — left unassigned (banner shown)`,
        );
      }
    } catch (e) {
      this.logger.error(`startup sweep FAILED to find unassigned audit work: ${String(e)}`);
      return;
    }

    for (const { clientId, stranded } of candidates) {
      try {
        const res = await this.prisma.$transaction((tx) => this.engine.rebalance(tx, clientId, null), SWEEP_TX);
        this.logger.log(
          `startup sweep: tenant ${clientId} — ${stranded} unassigned found, ${res.moved} moved, ${res.unassigned} still unplaced`,
        );
      } catch (e) {
        this.logger.error(
          `startup sweep FAILED for tenant ${clientId} (${stranded} unassigned pending installation(s) stay unassigned until the next submit / auditor change): ${String(e)}`,
        );
      }
    }
  }
}
