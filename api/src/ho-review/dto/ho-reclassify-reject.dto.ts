import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Body for POST /v1/ho-review/installations/:id/reclassify/reject.
 *
 * Owner decision 2026-11-07: HO rejecting an auditor's element change is FINAL — the whole
 * installation becomes rejected (terminal). HO must therefore say WHY: `reason` (HO's remarks) is
 * REQUIRED, trimmed, non-blank, ≤ 500 chars. It is stored as `Installation.hoRejectionReason` and is
 * what the Outlet Execution Report's Remarks column shows ("Install HO: …").
 */
export class HoReclassifyRejectDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'remarks are required' })
  @MinLength(1, { message: 'remarks are required' })
  @MaxLength(500)
  reason!: string;
}
