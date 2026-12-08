import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ElementRatesService } from './element-rates.service';
import {
  ApproveRateDto,
  BulkApproveRatesDto,
  ElementRateIdsDto,
  ElementRateReasonDto,
  ListElementRatesDto,
  UpsertElementRateDto,
} from './dto/element-rate.dto';
import { MAX_RATE_UPLOAD_BYTES } from './element-rates.constants';

/**
 * Element rates — /v1/element-rates (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §5).
 *
 * Roles: reads = AUDITOR + AUDITOR_ADMIN + HO (CLIENT_ADMIN; GIFSY_ADMIN passes every @Roles check).
 * Enter / edit / submit / upload / template = AUDITOR + AUDITOR_ADMIN (owner rule 10, multi-auditor
 * plan). Approve / send back / unlock = HO only (AUDITOR_ADMIN → 403). VENDOR_HO / VENDOR_FIELD / ASM →
 * 403 on every route. The service RE-CHECKS the maker / HO-only split itself (GIFSY_ADMIN would
 * otherwise pass the auditor routes too — maker = checker on a money path), and pins every query to the
 * caller's tenant (un-assumed GIFSY_ADMIN → 400 "Assume a tenant").
 *
 * Response shapes (inside the global `{ success, data }` envelope) — money is integer PAISE:
 *   ElementRateDto = { id, vendorId, vendorCode, vendorName, state, stateKey, posmTypeId, elementCode,
 *     elementName, measurement: 'DIMENSION'|'UNIT', unit: 'SQFT'|'PIECE', draftPaise: number|null,
 *     approvedPaise: number|null, approvedUnit: 'SQFT'|'PIECE'|null, approvedVersion, status: 'DRAFT'|'SUBMITTED'|'APPROVED',
 *     hasPendingChange, submittedAt, submittedByName, approvedAt, approvedByName, updatedAt,
 *     updatedByName, createdAt }
 */
@Controller('element-rates')
export class ElementRatesController {
  constructor(private readonly rates: ElementRatesService) {}

  /** GET /v1/element-rates?vendorId&state&posmTypeId&status → `{ rates: ElementRateDto[] }`. */
  @Roles('AUDITOR', 'AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Get()
  list(@CurrentUser() user: JwtPayload, @Query() q: ListElementRatesDto) {
    return this.rates.list(user, q);
  }

  /**
   * GET /v1/element-rates/vendors → `{ vendors: [{ id, code, name, isActive }] }` sorted by name: ACTIVE
   * vendors + any inactive vendor that already has a rate (isActive:false). The element-type list comes
   * from GET /v1/posm-types (readable by AUDITOR + AUDITOR_ADMIN; active types, with `measurement`).
   */
  @Roles('AUDITOR', 'AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Get('vendors')
  vendors(@CurrentUser() user: JwtPayload) {
    return this.rates.vendors(user);
  }

  /** GET /v1/element-rates/template.xlsx — the upload template (header row + "How to fill" sheet). */
  @Roles('AUDITOR', 'AUDITOR_ADMIN')
  @Get('template.xlsx')
  template(): StreamableFile {
    return new StreamableFile(this.rates.buildTemplate(), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: 'attachment; filename="element-rate-template.xlsx"',
    });
  }

  /**
   * PUT /v1/element-rates {vendorId, state, posmTypeId, amount (₹, ≤ 2 dp)} — create / edit the DRAFT.
   * → `{ rate: ElementRateDto, warning: string | null }` (warning = no outlet of that vendor has that
   * state — likely a typo). 409 when the rate is SUBMITTED or APPROVED (locked).
   */
  @Roles('AUDITOR', 'AUDITOR_ADMIN')
  @Put()
  upsert(@CurrentUser() user: JwtPayload, @Body() dto: UpsertElementRateDto) {
    return this.rates.upsertDraft(user, dto);
  }

  /**
   * POST /v1/element-rates/upload (multipart `file`, .xlsx ≤ 5 MB, ≤ 5,000 rows) →
   * `{ batchId, rowCount, successCount, errorCount, created, updated, unchanged, warningCount,
   *    errorFileBase64: string|null, successFileBase64: string|null }`.
   */
  @Roles('AUDITOR', 'AUDITOR_ADMIN')
  @Post('upload')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_RATE_UPLOAD_BYTES } }))
  upload(@CurrentUser() user: JwtPayload, @UploadedFile() file: Express.Multer.File) {
    return this.rates.upload(user, file);
  }

  /** POST /v1/element-rates/submit {ids[]} → `{ succeeded: ElementRateDto[], failed: {id, error}[] }`. */
  @Roles('AUDITOR', 'AUDITOR_ADMIN')
  @Post('submit')
  @HttpCode(HttpStatus.OK)
  bulkSubmit(@CurrentUser() user: JwtPayload, @Body() dto: ElementRateIdsDto) {
    return this.rates.bulkSubmit(user, dto.ids);
  }

  /**
   * POST /v1/element-rates/approve {items: [{id, expectedDraftPaise}]} → `{ succeeded: ElementRateDto[],
   * failed: {id, error}[] }`. An item whose draft no longer equals `expectedDraftPaise` is in `failed`
   * ("The amount changed since you viewed it …") and is NOT approved.
   */
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Post('approve')
  @HttpCode(HttpStatus.OK)
  bulkApprove(@CurrentUser() user: JwtPayload, @Body() dto: BulkApproveRatesDto) {
    return this.rates.bulkApprove(user, dto.items);
  }

  /**
   * GET /v1/element-rates/:id/history → `{ rate: ElementRateDto, events: [{ id, action, fromPaise,
   * toPaise, reason, actorId, actorName, actorRole, createdAt }] }` (oldest first).
   */
  @Roles('AUDITOR', 'AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Get(':id/history')
  history(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.rates.history(user, id);
  }

  /** POST /v1/element-rates/:id/submit — DRAFT → SUBMITTED → `{ rate }`. */
  @Roles('AUDITOR', 'AUDITOR_ADMIN')
  @Post(':id/submit')
  @HttpCode(HttpStatus.OK)
  submit(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.rates.submit(user, id);
  }

  /**
   * POST /v1/element-rates/:id/approve {expectedDraftPaise} — SUBMITTED → APPROVED (locked) → `{ rate }`;
   * 409 when the draft amount is no longer `expectedDraftPaise`.
   */
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  approve(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: ApproveRateDto) {
    return this.rates.approve(user, id, dto.expectedDraftPaise);
  }

  /** POST /v1/element-rates/:id/send-back {reason} — SUBMITTED → DRAFT → `{ rate }`. */
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Post(':id/send-back')
  @HttpCode(HttpStatus.OK)
  sendBack(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: ElementRateReasonDto) {
    return this.rates.sendBack(user, id, dto.reason);
  }

  /** POST /v1/element-rates/:id/unlock {reason} — APPROVED → DRAFT (approved amount stays in force) → `{ rate }`. */
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Post(':id/unlock')
  @HttpCode(HttpStatus.OK)
  unlock(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: ElementRateReasonDto) {
    return this.rates.unlock(user, id, dto.reason);
  }
}
