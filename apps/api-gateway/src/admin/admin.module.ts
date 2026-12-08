import { Module } from '@nestjs/common';
import { AdminAuditModule } from './audit/audit.module';
import { AdminBillingModule } from './billing/admin-billing.module';
import { AdminViolationsModule } from './violations/admin-violations.module';
import { AdminProvidersModule } from './providers/admin-providers.module';
import { AdminUsersModule } from './users/admin-users.module';
import { AdminDashboardModule } from './dashboard/admin-dashboard.module';
import { AdminViolationAppealsModule } from './violations/violations.module';
import { AdminContractsModule } from './contracts/admin-contracts.module';
import { AdminServiceReportsModule } from './service-reports/admin-service-reports.module';

@Module({
  imports: [AdminAuditModule, AdminBillingModule, AdminViolationsModule, AdminProvidersModule, AdminUsersModule, AdminDashboardModule, AdminContractsModule, AdminViolationAppealsModule, AdminServiceReportsModule],
})
export class AdminModule { }
