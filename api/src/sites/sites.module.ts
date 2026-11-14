import { Module } from '@nestjs/common';
import { SitesController } from './sites.controller';
import { SitesService } from './sites.service';
import { BulkJobsModule } from '../bulk-jobs/bulk-jobs.module';

/**
 * Wave-1 Site master module. Depends on the @Global PrismaModule and on BulkJobsModule (the outlet
 * bulk upload / deactivate POSTs start background jobs). Registered in AppModule's `imports`.
 */
@Module({
  imports: [BulkJobsModule],
  controllers: [SitesController],
  providers: [SitesService],
  exports: [SitesService],
})
export class SitesModule {}
