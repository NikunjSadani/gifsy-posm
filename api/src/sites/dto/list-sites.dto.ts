import {
  IsOptional, IsString, IsInt, Min, Max, IsEnum, IsBoolean, IsArray, IsNumber,
  registerDecorator, type ValidationOptions,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { SiteStatus } from '@prisma/client';
import { NEARBY_MAX_RADIUS_KM, NEARBY_MIN_RADIUS_KM } from '../sites.constants';

/**
 * Query filters for GET /v1/sites. All optional. `name` / `code` / `town` are case-insensitive
 * `contains`; `rsCode` / `beatName` are EXACT case-insensitive matches (the field app's
 * dependent RS-code + Beat drop-down filter picks a single value, not a substring). `vendorId`
 * is applied ONLY for non-vendor callers — a vendor-role caller is already hard-pinned to its
 * own vendor by the service scope, so this filter can never widen a vendor's view.
 */
export class ListSitesDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsString()
  town?: string;

  @IsOptional()
  @IsString()
  rsCode?: string;

  @IsOptional()
  @IsString()
  beatName?: string;

  // Optional MULTI-select Beat filter. A repeated query param `?beatNames=A&beatNames=B`
  // parses to `['A','B']`; a single `?beatNames=A` to `['A']`. When present+non-empty it
  // filters by EXACT membership (the values come from the server's own beat-options list,
  // i.e. canonical stored strings). Back-compat: the single `beatName` above is kept.
  @IsOptional()
  @Transform(({ value }) => (value === undefined ? undefined : Array.isArray(value) ? value : [value]))
  @IsArray()
  @IsString({ each: true })
  beatNames?: string[];

  @IsOptional()
  @IsString()
  vendorId?: string;

  // Optional status filter. Validated against the SiteStatus enum (ACTIVE / INACTIVE);
  // absent = all statuses. An unknown value is rejected (400) rather than silently ignored.
  @IsOptional()
  @IsEnum(SiteStatus)
  status?: SiteStatus;

  // "Recce to do" filter: when true, only outlets with NO recce yet (a fresh recce is still
  // owed) are returned. Explicit transform (NOT enableImplicitConversion) so only the literal
  // 'true' enables it — any other value is false, never fail-open.
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  pendingRecce?: boolean;

  // @Type is explicit (not relying on enableImplicitConversion) so a query string coerces
  // to a number deterministically before the @IsInt/@Min bounds run.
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

  // ── Nearby query (the field Nearby map) ────────────────────────────────────────
  // `near=<lat>,<lng>` switches the list to "outlets within `radiusKm` of this point, nearest
  // first" (see SitesService.list → nearby). Every other filter + the caller's scope still apply;
  // `page`/`limit` are ignored (the result is capped at NEARBY_MAX_RESULTS with `truncated`).
  @IsOptional()
  @IsString()
  @IsLatLngPair({ message: 'near must be "<lat>,<lng>" with lat in -90..90 and lng in -180..180' })
  near?: string;

  // Search radius in km — only meaningful with `near` (sent without it → 400 in the service).
  // Default NEARBY_DEFAULT_RADIUS_KM (2 km).
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(NEARBY_MIN_RADIUS_KM)
  @Max(NEARBY_MAX_RADIUS_KM)
  radiusKm?: number;
}

/** Parse a `"<lat>,<lng>"` string to numbers, or null when malformed / out of range. */
export function parseLatLngPair(value: unknown): { lat: number; lng: number } | null {
  if (typeof value !== 'string') return null;
  const m = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(value);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

/** class-validator decorator: the value is a valid `"<lat>,<lng>"` pair (see {@link parseLatLngPair}). */
function IsLatLngPair(options?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isLatLngPair',
      target: object.constructor,
      propertyName,
      options,
      validator: { validate: (value: unknown) => parseLatLngPair(value) !== null },
    });
  };
}
