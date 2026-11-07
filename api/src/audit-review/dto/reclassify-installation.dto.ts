import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * One per-element reclassification instruction: "change the element at slot N to this type".
 * `slotNo` is the recce slot (1 or 2 — a recce holds at most two elements); `posmTypeId` is the
 * NEW element type proposed. Dimensions are NOT carried — the reclassify decision is TYPE-ONLY
 * and dimensions auto-clear on HO commit (owner decision 2026-11-06).
 */
export class ReclassifyChangeDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2)
  slotNo: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  posmTypeId: string;
}

/**
 * Body for POST /v1/audit/installations/:id/reclassify.
 *
 * The auditor proposes a new element TYPE for one or both slots during audit. At least one change
 * is required; at most two (the recce element cap). Each change is validated server-side against
 * tenant membership + active state + the GSB gate before it is staged for install-HO approval.
 */
export class ReclassifyInstallationDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => ReclassifyChangeDto)
  changes: ReclassifyChangeDto[];
}
