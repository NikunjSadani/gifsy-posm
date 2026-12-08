import { Controller, Get, Query } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { TeamStatsService } from './team-stats.service';
import { TeamStatsQueryDto } from './team-stats.dto';

/**
 * Auditor team snapshot — docs/plans/MULTI-AUDITOR-PLAN.md §6. Shares the `/v1/audit` prefix with the
 * audit-review controller (no route overlap). AUDITOR_ADMIN + HO (CLIENT_ADMIN; GIFSY_ADMIN passes
 * @Roles); AUDITOR / ASM / vendors → 403. Tenant-pinned; un-assumed GIFSY → 400.
 */
@Controller('audit')
export class TeamStatsController {
  constructor(private readonly stats: TeamStatsService) {}

  /**
   * GET /v1/audit/team-stats?from=YYYY-MM-DD&to=YYYY-MM-DD (IST days, inclusive; default last 30 days;
   * > 366 days → 400) → `{ from, to, unassignedPending, auditors: [{ id, name, isActive, assigned,
   * approved, rejected, elementChangesProposed, pendingNow, avgHoursToDecide|null,
   * oldestPendingHours|null, overruledByHo, daily: [{ date, decided }] }] }`.
   */
  @Roles('AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Get('team-stats')
  teamStats(@CurrentUser() user: JwtPayload, @Query() q: TeamStatsQueryDto) {
    return this.stats.teamStats(user, q);
  }
}
