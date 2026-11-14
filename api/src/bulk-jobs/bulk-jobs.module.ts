import { Module } from '@nestjs/common';
import { BulkJobsController } from './bulk-jobs.controller';
import { BulkJobsService } from './bulk-jobs.service';
import { BulkJobTrigger } from './bulk-job.trigger';
import { BulkJobRunner } from './bulk-job.runner';
import { SiteBulkEngine } from './site-bulk.engine';

/**
 * Background bulk jobs (outlet bulk upload / deactivate). Prisma + Storage are @Global.
 * The worker process (`dist/bulk-worker.js`) uses {@link BulkWorkerModule} — the runner + engine only,
 * no HTTP stack.
 */
@Module({
  controllers: [BulkJobsController],
  providers: [BulkJobsService, BulkJobTrigger, BulkJobRunner, SiteBulkEngine],
  exports: [BulkJobsService],
})
export class BulkJobsModule {}
