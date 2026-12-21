import { Global, Module } from '@nestjs/common';
import { BillingProjectionService } from './billing-projection.service';
import { BillingProjectionController } from './billing-projection.controller';
import { BillingProjectionProducerService } from './billing-projection-producer.service';

@Global()
@Module({
  controllers: [BillingProjectionController],
  providers: [BillingProjectionService, BillingProjectionProducerService],
  exports: [BillingProjectionService, BillingProjectionProducerService],
})
export class BillingProjectionsModule {}
