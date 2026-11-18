import {
  IsString, IsNotEmpty, IsOptional, IsNumber, Min, Max, IsEnum, MaxLength, IsBoolean,
} from 'class-validator';

/** Mirrors the Prisma `SiteStatus` enum (avoids importing the generated enum into a DTO). */
export enum SiteStatusInput {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE',
}

/**
 * Create-site payload. `code` (Outlet ID) is stored trimmed and is unique per tenant
 * CASE-INSENSITIVELY (pre-checked in the service + the DB functional unique on
 * (clientId, lower(code)); a collision surfaces as a 409). lat/lng are
 * range-checked to valid Earth coordinates — they are the authoritative geo-fence
 * reference, so a bad value must never persist.
 */
export class CreateSiteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  code: string;

  // 300 / 30 = the manual walk-in recce's outletName / outletPhone limits, so a walk-in outlet can
  // always be re-saved from the admin form (never reject existing data).
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  name: string;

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

  // RS code + Beat are MANDATORY for a new outlet (the field RS/Beat filter relies on every
  // outlet carrying both). Required + non-empty here; the bulk upload enforces the same on
  // new-site rows.
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  rsCode: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  beatName: string;

  /** Display name for the RS (distributor) — paired with rsCode. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  rsName?: string;

  /**
   * External ASM identifier (the report's "ASM Id" column). A plain, OPTIONAL, NON-UNIQUE
   * passthrough label — owner-supplied, not an identity key (no collision / uniqueness check).
   */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  asmIdCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  channel?: string;

  // 500 = the manual walk-in recce's outletAddress limit, so an outlet created from a walk-in can
  // always be re-saved from the admin form (never reject existing data).
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  /** Outlet postal PIN code. */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  pincode?: string;

  /** Per-outlet allow-list for the GSB element type (default false). */
  @IsOptional()
  @IsBoolean()
  gsbAllowed?: boolean;

  /** A Vendor id in THIS tenant (validated server-side); the fleet servicing this site. */
  @IsOptional()
  @IsString()
  vendorId?: string;

  /** An ASM User id in THIS tenant (validated server-side); the approving ASM. */
  @IsOptional()
  @IsString()
  asmUserId?: string;

  @IsOptional()
  @IsEnum(SiteStatusInput)
  status?: SiteStatusInput;
}
