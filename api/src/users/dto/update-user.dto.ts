import {
  IsString,
  IsNotEmpty,
  IsMobilePhone,
  IsIn,
  IsOptional,
  IsBoolean,
  IsEmail,
  MinLength,
  MaxLength,
} from 'class-validator';
import { MANAGED_ROLES, ManagedRole } from './create-user.dto';
import { MIN_PASSWORD_LENGTH } from '../../common/password';

/**
 * Partial update. When `role` and/or `vendorId` change, the service re-validates the
 * vendor-linkage invariant against the RESULTING role — a role flip to/from a vendor role
 * must keep vendorId consistent. Passing vendorId as null clears the link.
 */
export class UpdateUserDto {
  /** Re-assign the login email (unique per tenant). Absence = unchanged. */
  @IsOptional()
  @IsEmail({}, { message: 'A valid email is required' })
  @MaxLength(254)
  email?: string;

  /** Admin password reset. Absence = unchanged; when set, clears any lockout. */
  @IsOptional()
  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH, { message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` })
  @MaxLength(200)
  password?: string;

  /**
   * Owner decision 7 (FORGOT-PASSWORD-PLAN, 2026-12-29): with an admin reset (`password` in the SAME
   * request, for someone else) — must the user change it at next sign-in? Default `true` (absent =
   * true). `false` still revokes every session and kills reset links, but leaves
   * `mustChangePassword = false`. WITHOUT `password` in the body this field is IGNORED — it never
   * toggles the flag on its own (kept simple on purpose). Also ignored when an admin edits their OWN
   * password (never forced either way).
   */
  @IsOptional()
  @IsBoolean({ message: 'requirePasswordChange must be true or false' })
  requirePasswordChange?: boolean;

  /** Optional contact number ("" / null clears it). Absence = unchanged. */
  @IsOptional()
  @IsMobilePhone('en-IN', {}, { message: 'Must be a valid 10-digit Indian mobile number' })
  phone?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsIn(MANAGED_ROLES, {
    message: `role must be one of: ${MANAGED_ROLES.join(', ')}`,
  })
  role?: ManagedRole;

  /** Set to a vendor id, or null to clear. Absence (undefined) leaves the link unchanged. */
  @IsOptional()
  @IsString()
  vendorId?: string | null;

  /** Promoter/employee code; "" clears it. Absence (undefined) leaves it unchanged. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  promoterCode?: string;

  /** External ASM identifier ("ASM Id" report column) — optional, non-unique passthrough. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  asmIdCode?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
