import { Module } from '@nestjs/common';
import { TeamStatsController } from './team-stats.controller';
import { TeamStatsService } from './team-stats.service';

/** Auditor team snapshot (docs/plans/MULTI-AUDITOR-PLAN.md §6). Depends only on the @Global PrismaModule. */
@Module({
  controllers: [TeamStatsController],
  providers: [TeamStatsService],
})
export class TeamStatsModule {}
