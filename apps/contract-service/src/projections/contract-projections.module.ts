import { Global, Module } from '@nestjs/common';
import { ContractProjectionService } from './contract-projection.service';
import { ContractProjectionController } from './contract-projection.controller';
import { ContractProjectionProducerService } from './contract-projection-producer.service';

@Global()
@Module({
  controllers: [ContractProjectionController],
  providers: [ContractProjectionService, ContractProjectionProducerService],
  exports: [ContractProjectionService, ContractProjectionProducerService],
})
export class ContractProjectionsModule {}
