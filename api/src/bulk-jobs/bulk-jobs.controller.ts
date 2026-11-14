import { Controller, Get, Param, Query, StreamableFile } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { BulkJobsService } from './bulk-jobs.service';
import { XLSX_MIME } from './bulk-jobs.constants';

/**
 * Background bulk jobs — status, recent list, report download. Started by
 * POST /v1/sites/bulk-upload and /v1/sites/bulk-deactivate (SitesController → 202 { jobId }).
 * Tenant-scoped in the service (a cross-tenant id is a 404); admin roles only.
 */
@Controller('bulk-jobs')
export class BulkJobsController {
  constructor(private readonly jobs: BulkJobsService) {}

  /** GET /v1/bulk-jobs?kind=SITE_UPLOAD|SITE_DEACTIVATE&limit=10 — newest first. */
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @Get()
  list(
    @CurrentUser() user: JwtPayload,
    @Query('kind') kind?: string,
    @Query('limit') limit?: string,
  ) {
    return this.jobs.list(user, kind, limit);
  }

  /** GET /v1/bulk-jobs/:id/result — the report .xlsx (attachment). Declared before `:id`. */
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @Get(':id/result')
  async result(@CurrentUser() user: JwtPayload, @Param('id') id: string): Promise<StreamableFile> {
    const { bytes, fileName } = await this.jobs.result(user, id);
    return new StreamableFile(bytes, {
      type: XLSX_MIME,
      disposition: `attachment; filename="${fileName}"`,
      length: bytes.length,
    });
  }

  /** GET /v1/bulk-jobs/:id — status / progress / counts. */
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @Get(':id')
  get(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.jobs.get(user, id);
  }
}
