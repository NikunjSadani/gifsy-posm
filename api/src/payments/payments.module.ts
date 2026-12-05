import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { ElementCostService } from './element-cost.loader';

/**
 * Element costs + payment reports. Exports ElementCostService so the Recce Report (ReportsModule) can
 * add its cost columns for admin callers. Depends only on the @Global PrismaModule (no cycle).
 */
@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService, ElementCostService],
  exports: [ElementCostService, PaymentsService],
})
export class PaymentsModule {}
