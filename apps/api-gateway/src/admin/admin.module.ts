import { Module } from '@nestjs/common';
import { AdminAuditModule } from './audit/audit.module';
import { AdminContractsModule } from './contracts/admin-contracts.module';

@Module({
  imports: [AdminAuditModule, AdminContractsModule],
})
export class AdminModule {}
