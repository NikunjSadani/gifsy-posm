import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, StreamableFile } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { PaymentsService } from './payments.service';
import { GeneratePaymentReportDto, PaymentsPreviewDto, PaymentsSummaryQueryDto } from './dto/payments.dto';

/**
 * Payments — /v1/payments (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §5). Money = integer PAISE.
 *
 * Vendor = the INSTALLING vendor (installation submitter's vendor; outlet vendor only as a flagged
 * fallback) for summary rows, the preview/generate vendor filter, lines and held items.
 *
 * Roles (multi-auditor plan, owner rule 11): summary / history / xlsx = AUDITOR_ADMIN + HO (CLIENT_ADMIN;
 * GIFSY_ADMIN passes @Roles). Preview / generate = AUDITOR_ADMIN only (re-checked in the service so
 * GIFSY_ADMIN can't generate either). AUDITOR / VENDOR_HO / VENDOR_FIELD / ASM → 403 everywhere.
 * Tenant-pinned; un-assumed GIFSY → 400.
 *
 * HeldItem = { installPosmId, installationId, recceId, siteId, outletCode, outletName, vendorId|null,
 *   vendorCode|null, vendorName|null, state|null, slotNo, posmTypeId, elementCode, elementName,
 *   reason: 'NO_STATE'|'SIZE_MISSING'|'RATE_MISSING'|'AMOUNT_ZERO', reasonLabel, detail }
 * PaymentReportDto = { id, number, code ('PR-0001'), vendorIds[], vendors: [{id, code, name}],
 *   lineCount, totalPaise, heldCount, generatedById, generatedByName, generatedAt }
 */
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /**
   * GET /v1/payments/summary?vendorId → `{ rows: [{ vendorId|null, vendorCode|null, vendorName,
   * posmTypeId, elementCode, elementName, unit, unpaidCount, unpaidQty, unpaidAmountPaise, paidCount,
   * paidQty, paidAmountPaise, held: {NO_STATE, SIZE_MISSING, RATE_MISSING, AMOUNT_ZERO}, heldCount, notPayableCount }],
   * totals: { unpaidCount, unpaidAmountPaise, paidCount, paidAmountPaise, heldCount, held, notPayableCount } }`.
   */
  @Roles('AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Get('summary')
  summary(@CurrentUser() user: JwtPayload, @Query() q: PaymentsSummaryQueryDto) {
    return this.payments.summary(user, q.vendorId);
  }

  /**
   * POST /v1/payments/preview {vendorIds[] (empty = all)} — NO writes → `{ vendorIds, fingerprint,
   * installPosmIds[], previewToken, previewExpiresAt, lineCount,
   * totalPaise, vendors: [{ vendorId, vendorCode, vendorName, lineCount, totalPaise, fallbackLineCount, elements: [{
   * posmTypeId, elementCode, elementName, unit, lineCount, qty, totalPaise }] }], heldCount,
   * held: HeldItem[], notPayableCount }`.
   */
  @Roles('AUDITOR_ADMIN')
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  preview(@CurrentUser() user: JwtPayload, @Body() dto: PaymentsPreviewDto) {
    return this.payments.preview(user, dto.vendorIds);
  }

  /**
   * POST /v1/payments/reports {vendorIds[], installPosmIds[], previewToken, fingerprint, confirmTotalPaise,
   * confirmLineCount} — all from the preview (owner D-A: pays EXACTLY the previewed elements; the signed
   * previewToken is valid 30 min for this tenant + auditor admin + vendor scope) → 201 `{ report }`. 409
   * `{ error, data: { lineCount, totalPaise, problems: [{ installPosmId, outletCode, elementCode, reason }],
   * problemCount } }` when a previewed element can't be paid as previewed (gone / vendor changed / already
   * paid / not payable / not costable / amount or rate changed); 409 for an invalid / expired preview.
   */
  @Roles('AUDITOR_ADMIN')
  @Post('reports')
  @HttpCode(HttpStatus.CREATED)
  generate(@CurrentUser() user: JwtPayload, @Body() dto: GeneratePaymentReportDto) {
    return this.payments.generate(user, dto);
  }

  /** GET /v1/payments/reports → `{ reports: PaymentReportDto[] }` (newest first). */
  @Roles('AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Get('reports')
  history(@CurrentUser() user: JwtPayload) {
    return this.payments.history(user);
  }

  /** GET /v1/payments/reports/:id.xlsx — sheets Summary / Lines / Held, from the stored snapshot. Audited (EXPORT). */
  @Roles('AUDITOR_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  @Get('reports/:id.xlsx')
  async download(@CurrentUser() user: JwtPayload, @Param('id') id: string): Promise<StreamableFile> {
    const { code, buffer } = await this.payments.reportXlsx(user, id);
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="payment-report-${code}.xlsx"`,
    });
  }
}
