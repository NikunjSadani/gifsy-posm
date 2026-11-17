import { Module } from '@nestjs/common';
import { ApprovalController } from './approval.controller';
import { ApprovalService } from './approval.service';
import { ReportsModule } from '../reports/reports.module';

/**
 * Wave-2 ASM approval module (recce review; an approval hands the recce to HO review, and only HO approval unlocks installation).
 * Depends on the @Global PrismaModule and imports ReportsModule so the records drill-down .xlsx
 * export can reuse the shared full-column Outlet Execution Report builder. Register it in
 * AppModule's `imports` to expose /v1/approval.
 */
@Module({
  imports: [ReportsModule],
  controllers: [ApprovalController],
  providers: [ApprovalService],
  exports: [ApprovalService],
})
export class ApprovalModule {}
