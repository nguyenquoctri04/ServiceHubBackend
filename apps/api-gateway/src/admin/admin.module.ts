import { Module } from '@nestjs/common';
import { AdminAuditModule } from './audit/audit.module';
import { AdminBillingModule } from './billing/admin-billing.module';
import { AdminViolationsModule } from './violations/admin-violations.module';
import { AdminProvidersModule } from './providers/admin-providers.module';

@Module({
  imports: [AdminAuditModule, AdminBillingModule, AdminViolationsModule, AdminProvidersModule],
})
export class AdminModule {}
