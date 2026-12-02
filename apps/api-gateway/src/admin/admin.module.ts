import { Module } from '@nestjs/common';
import { AdminAuditModule } from './audit/audit.module';
import { AdminContractsModule } from './contracts/admin-contracts.module';
import { AdminViolationAppealsModule } from './violations/violations.module';

@Module({
  imports: [AdminAuditModule, AdminContractsModule, AdminViolationAppealsModule],
})
export class AdminModule {}
