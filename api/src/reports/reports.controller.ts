import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put, Query, StreamableFile } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ReportsService } from './reports.service';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { UpdateEmailReportsConfigDto } from './dto/update-email-reports-config.dto';
import { ListOutletReportDto } from './dto/list-outlet-report.dto';
import { canSeeElementCosts } from './outlet-execution.helper';

/**
 * Reports console — per-tenant automated email digest configuration + preview + manual test send.
 *
 * The global guard chain (Throttler → JwtAuth → Roles → Tenant → Permission) is app-wide; every
 * route is pinned to CLIENT_ADMIN / GIFSY_ADMIN by default. AUDITOR_ADMIN (auditing-agency lead,
 * owner O2: "the same reports as Kwality HO, including the cost columns") is added on the outlet-
 * execution report routes (JSON / xlsx / pptx). The whole email digest (config read + write, preview,
 * send-now) stays HO-only — owner 2026-12-08: "auditor admin cannot see the email; the recipients
 * will be decided by Kwality HO". All operations are TENANT-SCOPED by the caller's clientId inside the
 * service (config read/write + counts) — a digest only ever reflects ONE tenant's rows.
 */
@Controller('reports')
@Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /** GET /v1/reports/config — the tenant's emailReports config (defaults when unset). HO-only. */
  @Get('config')
  getConfig(@CurrentUser() user: JwtPayload) {
    return this.reports.getConfig(user);
  }

  /** PUT /v1/reports/config — validate + merge the emailReports config, return the saved value. */
  @Put('config')
  putConfig(@CurrentUser() user: JwtPayload, @Body() dto: UpdateEmailReportsConfigDto) {
    return this.reports.putConfig(user, dto);
  }

  /** GET /v1/reports/preview — { html, counts } for THIS tenant, WITHOUT sending. HO-only. */
  @Get('preview')
  preview(@CurrentUser() user: JwtPayload) {
    return this.reports.preview(user);
  }

  /**
   * POST /v1/reports/send-now — build + email the digest to configured recipients NOW (admin
   * test; exempt from the once-per-day idempotency ledger). 400 when no recipients configured.
   *
   * Tightly throttled (3/min per user, well under the generic 300/min) so this manual test-send
   * can't be looped into a bulk relay through the shared SMTP domain. Recipients are still the
   * admin-configured list (capped at 50) — a legitimately-external ops list is inherent to the
   * feature; the throttle bounds the abuse rate.
   */
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('send-now')
  @HttpCode(HttpStatus.OK)
  sendNow(@CurrentUser() user: JwtPayload) {
    return this.reports.sendNow(user);
  }

  /**
   * GET /v1/reports/outlet-execution — one paginated page of the Outlet Execution Report
   * ({ columns, rows, total, page, limit }) for the on-screen table. Tenant-scoped in the service;
   * a VENDOR_HO is additionally fleet-confined (fail-closed) to their own outlets.
   *
   * Element costs (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md §5): for a CLIENT_ADMIN / GIFSY_ADMIN /
   * AUDITOR_ADMIN caller `columns` additionally holds the 4 cost columns (group `cost`: el1Cost, el2Cost,
   * installCost, paymentStatus — inserted after `remarks`) and every row carries those cells. A
   * VENDOR_HO never receives the columns or the cells (commercial data).
   */
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN', 'AUDITOR_ADMIN', 'VENDOR_HO')
  @Get('outlet-execution')
  outletExecution(@CurrentUser() user: JwtPayload, @Query() query: ListOutletReportDto) {
    return this.reports.outletExecution(user, query, { includeCosts: canSeeElementCosts(user.role) });
  }

  /**
   * GET /v1/reports/outlet-execution.xlsx — the same report as a downloadable .xlsx, EVERY matching
   * row (no row cap). The service streams rows in batches straight into the response, so a large
   * tenant export never materialises the whole workbook in memory. Returned as a StreamableFile
   * (passed through the global interceptor unwrapped) with an attachment disposition. Fleet-scoped
   * for a VENDOR_HO (fail-closed) on EVERY streamed batch — the same `where` as the JSON view.
   */
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN', 'AUDITOR_ADMIN', 'VENDOR_HO')
  @Get('outlet-execution.xlsx')
  outletExecutionXlsx(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListOutletReportDto,
  ): StreamableFile {
    // Cost columns (Element 1/2 Cost, Installation Cost, Payment Status) only for an admin caller —
    // never in a VENDOR_HO download.
    const stream = this.reports.outletExecutionXlsxStream(user, query, {
      includeCosts: canSeeElementCosts(user.role),
    });
    // IST date (en-CA → YYYY-MM-DD) so the fallback filename matches the IST dates in the report.
    // In the real FE flow the blob's `a.download` overrides this; it only surfaces on a direct hit.
    const stamp = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    return new StreamableFile(stream, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="recce-report-${stamp}.xlsx"`,
    });
  }

  /**
   * GET /v1/reports/outlet-execution.pptx?outletCodes=CODE1,CODE2,CODE3 — the Recce Report as a
   * PowerPoint, ONE SLIDE PER OUTLET (1–20 outlets; a 0/21+ selection 400s in the service). Tenant-
   * scoped + role-gated like the rest of the report, and fleet-confined (fail-closed) for a
   * VENDOR_HO — the deck's Site `where` carries the same vendor pin, so a vendor can never
   * PPT-export a sibling fleet's outlet by code. Photo bytes are read server-side through the
   * media driver and embedded; the whole (bounded) deck is built in memory and returned as a
   * StreamableFile attachment.
   */
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN', 'AUDITOR_ADMIN', 'VENDOR_HO')
  @Get('outlet-execution.pptx')
  async outletExecutionPptx(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListOutletReportDto,
  ): Promise<StreamableFile> {
    const buf = await this.reports.outletExecutionPptx(
      user,
      query.outletCodes,
      // DTO-validated (all | recce | installed; omitted → all). Only `installed` changes the slide
      // layout (before/after); `all` + `recce` render the recce slide. The deck is built from the
      // explicitly selected outlet codes, so the mode never narrows WHICH outlets get a slide.
      query.mode ?? 'all',
    );
    const stamp = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    return new StreamableFile(buf, {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      disposition: `attachment; filename="recce-report-${stamp}.pptx"`,
    });
  }
}
