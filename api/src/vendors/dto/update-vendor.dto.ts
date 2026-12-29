import { Transform } from 'class-transformer';
import { IsString, IsNotEmpty, IsOptional, IsBoolean, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Partial update of a Vendor. Every field optional; `clientId` can never be changed. */
export class UpdateVendorDto {
  /** Trimmed; a whitespace-only code is rejected. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  code?: string;

  /** Trimmed; a whitespace-only name is rejected. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name?: string;

  /** Reactivate (true) or deactivate (false). A dedicated DELETE endpoint also soft-deactivates. */
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
