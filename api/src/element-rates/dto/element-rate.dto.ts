import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_RATE_RUPEES } from '../../common/money';

export const ELEMENT_RATE_STATUSES = ['DRAFT', 'SUBMITTED', 'APPROVED'] as const;

/** GET /v1/element-rates filters (all optional; `state` is matched by its normalised key). */
export class ListElementRatesDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  vendorId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  state?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  posmTypeId?: string;

  @IsOptional()
  @IsIn([...ELEMENT_RATE_STATUSES])
  status?: (typeof ELEMENT_RATE_STATUSES)[number];
}

/**
 * PUT /v1/element-rates — create, or edit, the DRAFT rate for one vendor × state × element type.
 * `amount` is in RUPEES (per sq ft for a size-measured element, per piece for a unit element):
 * > 0, at most 2 decimals, ≤ 10,00,000. Stored as integer paise.
 */
export class UpsertElementRateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  vendorId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  state!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  posmTypeId!: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }, { message: 'amount must be a number with at most 2 decimals' })
  @IsPositive({ message: 'amount must be greater than 0' })
  @Max(MAX_RATE_RUPEES, { message: `amount must not exceed ${MAX_RATE_RUPEES}` })
  amount!: number;
}

/** Bulk submit: 1–500 rate ids. */
export class ElementRateIdsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  ids!: string[];
}

/** Send-back / unlock: a required reason (trimmed 1–500 chars; blank → 400 in the service). */
export class ElementRateReasonDto {
  @IsString()
  @MaxLength(500)
  reason!: string;
}

/**
 * Approve "what you saw": the draft amount (paise) the HO was shown. If the draft differs now → 409.
 * Body of POST /element-rates/:id/approve.
 */
export class ApproveRateDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  expectedDraftPaise!: number;
}

/** One bulk-approve item: rate id + the draft amount (paise) the HO saw. */
export class ApproveItemDto extends ApproveRateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  id!: string;
}

/** Body of POST /element-rates/approve — 1–500 `{ id, expectedDraftPaise }` items (replaces the old `{ids}`). */
export class BulkApproveRatesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ApproveItemDto)
  items!: ApproveItemDto[];
}
