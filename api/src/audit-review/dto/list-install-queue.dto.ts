import { IsOptional, IsString, IsInt, Min, Max, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Query filters for GET /v1/audit/installations (the Auditor review queue). All optional.
 * Site filters are case-insensitive `contains`. `@Type` is explicit so page/limit coerce
 * deterministically before the bounds run.
 */
export class ListInstallQueueDto {
  @IsOptional()
  @IsString()
  siteCode?: string;

  @IsOptional()
  @IsString()
  town?: string;

  /**
   * Multi-auditor (MULTI-AUDITOR-PLAN §4.5): CLIENT_ADMIN / GIFSY_ADMIN / AUDITOR_ADMIN may narrow the
   * queue to one auditor's items (a user id) or to items with no auditor (the literal `unassigned`).
   * Ignored for an AUDITOR, who always sees only their own items.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  assignedAuditorId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
