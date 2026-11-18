import {
  IsString, IsOptional, IsNumber, Min, Max, IsEnum, MaxLength, IsNotEmpty, IsBoolean,
} from 'class-validator';
import { SiteStatusInput } from './create-site.dto';

/**
 * Partial site update. Every field is optional; `code` may be re-assigned but stays
 * unique per tenant case-insensitively (trimmed; a collision surfaces as a 409). Written manually rather than via
 * PartialType so the module has no @nestjs/mapped-types dependency.
 */
export class UpdateSiteDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  code?: string;

  // 300 / 30 match the manual walk-in recce limits (see CreateSiteDto.name).
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 8 }, { message: 'lat must be a number' })
  @Min(-90, { message: 'lat must be between -90 and 90' })
  @Max(90, { message: 'lat must be between -90 and 90' })
  lat?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 8 }, { message: 'lng must be a number' })
  @Min(-180, { message: 'lng must be between -180 and 180' })
  @Max(180, { message: 'lng must be between -180 and 180' })
  lng?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  region?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  state?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  cluster?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  town?: string;

  // RS code + Beat stay OPTIONAL on edit (omit = unchanged) but, if provided, cannot be
  // cleared to empty — an existing outlet must never lose its mandatory RS/Beat.
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  rsCode?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  beatName?: string;

  /** Display name for the RS (distributor) — paired with rsCode. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  rsName?: string;

  /** External ASM identifier ("ASM Id" report column) — optional, non-unique passthrough. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  asmIdCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  channel?: string;

  // 500 = the manual walk-in recce's outletAddress limit (see CreateSiteDto.address).
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  /** Outlet postal PIN code. */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  pincode?: string;

  /** Per-outlet allow-list for the GSB element type. */
  @IsOptional()
  @IsBoolean()
  gsbAllowed?: boolean;

  @IsOptional()
  @IsString()
  vendorId?: string;

  @IsOptional()
  @IsString()
  asmUserId?: string;

  @IsOptional()
  @IsEnum(SiteStatusInput)
  status?: SiteStatusInput;
}
