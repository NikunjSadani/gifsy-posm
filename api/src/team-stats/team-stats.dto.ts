import { IsOptional, Matches } from 'class-validator';

/** GET /v1/audit/team-stats?from&to — IST calendar days, inclusive (YYYY-MM-DD). Both optional. */
export class TeamStatsQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be a date in the form YYYY-MM-DD.' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be a date in the form YYYY-MM-DD.' })
  to?: string;
}
