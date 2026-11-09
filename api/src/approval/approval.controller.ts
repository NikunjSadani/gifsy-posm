import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { ApprovalService } from './approval.service';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ListRecceQueueDto } from './dto/list-recce-queue.dto';
import { RejectRecceDto } from './dto/reject-recce.dto';
import { BulkApproveDto } from './dto/bulk-approve.dto';
import { RecordsQueryDto } from './dto/records-query.dto';
import { RecceModeQueryDto } from '../common/recce-mode-filter';

/**
 * ASM approval console — Wave 2 REVIEW lane.
 *
 * The global guard chain (JwtAuth → Roles → Tenant → Permission) is applied app-wide; every
 * route declares an explicit @Roles floor. Cross-tenant AND per-site (ASM-territory)
 * confinement is enforced inside the service on every read AND every state transition.
 */
@Controller('approval')
@Roles('ASM', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
export class ApprovalController {
  constructor(private readonly approval: ApprovalService) {}

  /** GET /v1/approval/recces — the SUBMITTED-recce review queue (scoped). */
  @Get('recces')
  listQueue(@CurrentUser() user: JwtPayload, @Query() query: ListRecceQueueDto) {
    return this.approval.listQueue(user, query);
  }

  /**
   * GET /v1/approval/waterfall?recceMode=ALL|APP|MANUAL — the stage-funnel counts, scoped to the
   * caller. `recceMode` (default ALL) narrows every stage except the outlet universe (D2).
   */
  @Get('waterfall')
  waterfall(@CurrentUser() user: JwtPayload, @Query() query: RecceModeQueryDto) {
    return this.approval.waterfall(user, query?.recceMode);
  }

  /**
   * GET /v1/approval/records?stage=<stage>&afterId=<id>&limit=<n> — the scoped, KEYSET-paged
   * drill-down list behind a dashboard tile (plus its element-type breakdown, first page only).
   * `afterId` is the last row the client holds (omitted for the first page). Same @Roles floor +
   * same scope confinement as the waterfall.
   */
  @Get('records')
  records(@CurrentUser() user: JwtPayload, @Query() query: RecordsQueryDto) {
    return this.approval.records(user, query);
  }

  /**
   * GET /v1/approval/records.xlsx?stage=<stage> — the SAME scoped drill-down as `/records`, full
   * set (no row cap), streamed as an enriched .xlsx attachment. Same @Roles floor + same scope
   * confinement (an ASM export is territory-only).
   */
  @Get('records.xlsx')
  recordsXlsx(
    @CurrentUser() user: JwtPayload,
    @Query() query: RecordsQueryDto,
  ): Promise<StreamableFile> {
    return this.approval.recordsXlsx(user, query);
  }

  /** GET /v1/approval/recces/:id — one scoped recce for the detail view (any status). */
  @Get('recces/:id')
  getRecce(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.approval.getRecce(user, id);
  }

  /** POST /v1/approval/recces/bulk-approve — approve many by id (all scoped; skip out-of-scope). */
  @Post('recces/bulk-approve')
  @HttpCode(HttpStatus.OK)
  bulkApprove(@CurrentUser() user: JwtPayload, @Body() dto: BulkApproveDto) {
    return this.approval.bulkApprove(user, dto);
  }

  /** POST /v1/approval/recces/:id/approve — SUBMITTED → APPROVED (gate that unlocks install). */
  @Post('recces/:id/approve')
  @HttpCode(HttpStatus.OK)
  approve(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.approval.approve(user, id);
  }

  /** POST /v1/approval/recces/:id/reject — SUBMITTED → REJECTED with a required reason code. */
  @Post('recces/:id/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: RejectRecceDto,
  ) {
    return this.approval.reject(user, id, dto);
  }
}
