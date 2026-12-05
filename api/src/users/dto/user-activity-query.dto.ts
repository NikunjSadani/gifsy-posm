import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { USER_ACTIVITY_ACTIONS, type UserActivityAction } from '../user-activity';

/** Date filter: `YYYY-MM-DD` only — an IST calendar day. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** GET /v1/users/activity filters. */
export class UserActivityQueryDto {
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

  @IsOptional()
  @IsIn([...USER_ACTIVITY_ACTIONS])
  action?: UserActivityAction;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  targetUserId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  actorId?: string;

  /** Inclusive start: `YYYY-MM-DD` = from 00:00 IST that day. */
  @IsOptional()
  @Matches(DATE_RE, { message: 'from must be a date (YYYY-MM-DD)' })
  from?: string;

  /** Inclusive end: `YYYY-MM-DD` = until 23:59:59.999 IST that day. */
  @IsOptional()
  @Matches(DATE_RE, { message: 'to must be a date (YYYY-MM-DD)' })
  to?: string;
}
