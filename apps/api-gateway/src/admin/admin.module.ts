import { Module } from '@nestjs/common';
import { AdminAuditModule } from './audit/audit.module';
import { AdminViolationAppealsModule } from './violations/violations.module';

@Module({
  imports: [AdminAuditModule, AdminViolationAppealsModule],
})
export class AdminModule {}
