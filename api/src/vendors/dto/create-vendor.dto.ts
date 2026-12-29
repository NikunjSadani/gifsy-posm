import { Transform } from 'class-transformer';
import { IsString, IsNotEmpty, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Create a Vendor under the caller's tenant. `clientId` is pinned server-side (never client-supplied). */
export class CreateVendorDto {
  /** Tenant-unique short code (e.g. "VEN-01"). Enforced by @@unique([clientId, code]). Trimmed. */
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  code: string;

  /** Trimmed, so a whitespace-only name is rejected (it would sort/print as a blank vendor). */
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name: string;
}
