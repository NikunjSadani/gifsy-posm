import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { HoReviewService } from './ho-review.service';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ListHoQueueDto } from './dto/list-ho-queue.dto';
import { HoRejectDto } from './dto/ho-reject.dto';
import { HoReclassifyRejectDto } from './dto/ho-reclassify-reject.dto';

/**
 * HO/Admin escalation console — reviews audit-rejected installations (owner decision 2026-09-30).
 *
 * ONLY the head office (CLIENT_ADMIN) and the platform operator (GIFSY_ADMIN) may act here — the
 * AUDITOR is intentionally excluded, because HO sits ABOVE the auditor in the chain. The global
 * guard chain applies app-wide; tenant confinement is enforced inside the service on every read
 * AND every transition.
 */
@Controller('ho-review')
@Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
export class HoReviewController {
  constructor(private readonly ho: HoReviewService) {}

  /** GET /v1/ho-review/installations — audit-rejected installations awaiting HO review. */
  @Get('installations')
  listQueue(@CurrentUser() user: JwtPayload, @Query() query: ListHoQueueDto) {
    return this.ho.listQueue(user, query);
  }

  /** GET /v1/ho-review/installations/:id — one scoped installation for the HO detail view. */
  @Get('installations/:id')
  getInstallation(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.ho.getInstallation(user, id);
  }

  /** POST /v1/ho-review/installations/:id/approve — hoReviewStatus PENDING → APPROVED. */
  @Post('installations/:id/approve')
  @HttpCode(HttpStatus.OK)
  approve(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.ho.approve(user, id);
  }

  /** POST /v1/ho-review/installations/:id/reject — hoReviewStatus PENDING → REJECTED (terminal). */
  @Post('installations/:id/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: HoRejectDto,
  ) {
    return this.ho.reject(user, id, dto);
  }

  /**
   * POST /v1/ho-review/installations/:id/reclassify/approve — commit the auditor's proposed element
   * type(s), auto-clear dimensions, and return the installation to the auditor (reclassifyStatus
   * PENDING → APPROVED; status stays SUBMITTED). SEPARATE from the audit-reject approve above.
   */
  @Post('installations/:id/reclassify/approve')
  @HttpCode(HttpStatus.OK)
  approveReclassify(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.ho.approveReclassify(user, id);
  }

  /**
   * POST /v1/ho-review/installations/:id/reclassify/reject — FINAL (owner decision 2026-11-07):
   * remarks REQUIRED (`reason`, 400 if blank); discards the proposal (no type change) and REJECTS the
   * whole installation, terminal (status AUDIT_REJECTED + hoReviewStatus REJECTED + reclassifyStatus
   * REJECTED). SEPARATE from the audit-reject reject above.
   */
  @Post('installations/:id/reclassify/reject')
  @HttpCode(HttpStatus.OK)
  rejectReclassify(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: HoReclassifyRejectDto,
  ) {
    return this.ho.rejectReclassify(user, id, dto);
  }
}
