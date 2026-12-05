import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';

/** GET /v1/payments/summary?vendorId — optional single-vendor filter. */
export class PaymentsSummaryQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  vendorId?: string;
}

/** POST /v1/payments/preview — the vendor scope (empty / omitted = ALL vendors). */
export class PaymentsPreviewDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  vendorIds?: string[];
}

/**
 * POST /v1/payments/reports — generate (FINAL). Everything comes from the preview the auditor confirmed:
 * `installPosmIds`, `previewToken`, `fingerprint`, `confirmTotalPaise` (= totalPaise) and
 * `confirmLineCount` (= lineCount). Generate pays EXACTLY the previewed elements (owner D-A); if any of
 * them can't be paid as previewed → 409 with `data.problems`, nothing saved.
 */
export class GeneratePaymentReportDto extends PaymentsPreviewDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  confirmTotalPaise!: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  confirmLineCount!: number;

  /** The preview's `installPosmIds` — generate pays EXACTLY these (owner D-A). */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100_000)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  installPosmIds!: string[];

  /** The preview's signed `previewToken` (valid 30 min, bound to tenant + auditor + vendor scope + fingerprint). */
  @IsString()
  @MaxLength(2000)
  previewToken!: string;

  /** The preview's `fingerprint` (64 hex chars). */
  @IsString()
  @Length(64, 64)
  @Matches(/^[0-9a-f]{64}$/, { message: 'fingerprint must be the preview fingerprint (64 hex characters)' })
  fingerprint!: string;
}
