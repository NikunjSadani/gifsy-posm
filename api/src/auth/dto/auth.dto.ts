import { IsString, IsNotEmpty, IsEmail, MaxLength, MinLength } from 'class-validator';
import {
  MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH, PASSWORD_MIN_MESSAGE, PASSWORD_MAX_MESSAGE,
} from '../../common/password';

/**
 * POST /v1/auth/login — email + password (replaced phone + OTP, 2026-10-01). `clientId` is the
 * tenant (the FE supplies it, resolved from NEXT_PUBLIC_CLIENT_ID / host); it scopes the lookup so
 * an email in tenant A can never authenticate against tenant B.
 */
export class LoginDto {
  @IsEmail({}, { message: 'A valid email is required' })
  @MaxLength(254)
  email: string;

  @IsString()
  @IsNotEmpty({ message: 'Password is required' })
  @MaxLength(200)
  password: string;

  @IsString()
  @IsNotEmpty()
  clientId: string;
}

export class RefreshTokenDto {
  @IsString()
  @IsNotEmpty()
  refreshToken: string;
}

/**
 * POST /v1/auth/forgot-password — request a reset link. `email` is NOT format-validated here beyond a
 * string (an invalid address simply gets the same generic answer — no enumeration, no 400 oracle).
 */
export class ForgotPasswordDto {
  @IsString()
  @IsNotEmpty({ message: 'Enter your email' })
  @MaxLength(254)
  email: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  clientId: string;
}

/** POST /v1/auth/reset-password — set a new password from the emailed link's token. */
export class ResetPasswordDto {
  @IsString()
  @IsNotEmpty({ message: 'This reset link is invalid or has expired. Request a new one.' })
  @MaxLength(512)
  token: string;

  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH, { message: PASSWORD_MIN_MESSAGE })
  @MaxLength(MAX_PASSWORD_LENGTH, { message: PASSWORD_MAX_MESSAGE })
  password: string;
}

/** POST /v1/auth/change-password — signed-in change (current + new). */
export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty({ message: 'Enter your current password' })
  @MaxLength(MAX_PASSWORD_LENGTH)
  currentPassword: string;

  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH, { message: PASSWORD_MIN_MESSAGE })
  @MaxLength(MAX_PASSWORD_LENGTH, { message: PASSWORD_MAX_MESSAGE })
  newPassword: string;
}

/** POST /v1/auth/assume-tenant — the GIFSY operator-context switcher. */
export class AssumeTenantDto {
  /** The target tenant's clientId to work inside. */
  @IsString()
  @IsNotEmpty()
  clientId: string;
}
