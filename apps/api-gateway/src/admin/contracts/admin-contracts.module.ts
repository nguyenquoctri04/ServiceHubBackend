import { Module } from '@nestjs/common';
import { AdminContractsController } from './admin-contracts.controller';
import { AdminContractsService } from './admin-contracts.service';

@Module({
  controllers: [AdminContractsController],
  providers: [AdminContractsService],
  exports: [AdminContractsService],
})
export class AdminContractsModule {}
