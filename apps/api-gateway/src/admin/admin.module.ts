import { Module } from '@nestjs/common';
import { AdminAuditModule } from './audit/audit.module';
<<<<<<< HEAD
import { AdminBillingModule } from './billing/admin-billing.module';
import { AdminViolationsModule } from './violations/admin-violations.module';
import { AdminProvidersModule } from './providers/admin-providers.module';
import { AdminUsersModule } from './users/admin-users.module';
import { AdminDashboardModule } from './dashboard/admin-dashboard.module';

@Module({
  imports: [AdminAuditModule, AdminBillingModule, AdminViolationsModule, AdminProvidersModule, AdminUsersModule, AdminDashboardModule],
=======
import { AdminContractsModule } from './contracts/admin-contracts.module';
import { AdminViolationAppealsModule } from './violations/violations.module';

@Module({
  imports: [AdminAuditModule, AdminContractsModule, AdminViolationAppealsModule],
>>>>>>> main
})
export class AdminModule {}
