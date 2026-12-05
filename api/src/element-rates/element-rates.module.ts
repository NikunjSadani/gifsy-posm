import { Module } from '@nestjs/common';
import { ElementRatesController } from './element-rates.controller';
import { ElementRatesService } from './element-rates.service';

/** Element rates (vendor × state × element type) — entry, approval, locking, history, Excel upload. */
@Module({
  controllers: [ElementRatesController],
  providers: [ElementRatesService],
  exports: [ElementRatesService],
})
export class ElementRatesModule {}
