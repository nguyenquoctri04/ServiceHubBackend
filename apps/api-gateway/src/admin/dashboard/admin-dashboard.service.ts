import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { AdminIdentityPatterns } from '@app/common/constants/admin.identity.patterns';
import { AuditPatterns } from '@app/common/constants/audit.patterns';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';

@Injectable()
export class AdminDashboardService {
  constructor(
    @Inject('IDENTITY_SERVICE')
    private readonly identityClient: ClientProxy,
    @Inject('BILLING_SERVICE')
    private readonly billingClient: ClientProxy,
    @Inject('AUDIT_SERVICE')
    private readonly auditClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
  ) {}

  async getStats() {
    const [identityStats, billingStats, recentAuditLogs] = await Promise.all([
      this.proxy.send<{
        totalCustomers: number;
        totalProviders: number;
        pendingEkyc: number;
      }>(
        this.identityClient,
        { cmd: AdminIdentityPatterns.ADMIN_USERS_STATS },
        {},
      ),
      this.proxy.send<{
        invoiceStats: { total: number; unpaid: number; overdue: number };
        recentInvoices: Array<{
          id: string;
          invoiceNumber: string;
          total: number;
          status: string;
          createdAt: string;
          customerId: string | null;
          providerId: string;
        }>;
      }>(
        this.billingClient,
        { cmd: ProviderBillingPatterns.ADMIN_INVOICES_STATS },
        {},
      ),
      this.proxy.send<
        Array<{
          id: string;
          action: string;
          entityType: string;
          createdAt: string;
          userId: string | null;
          serviceName: string | null;
        }>
      >(
        this.auditClient,
        { cmd: AuditPatterns.GET_RECENT_LOGS },
        {},
      ),
    ]);

    return {
      totalCustomers: identityStats.totalCustomers,
      totalProviders: identityStats.totalProviders,
      pendingEkyc: identityStats.pendingEkyc,
      invoiceStats: billingStats.invoiceStats,
      recentInvoices: billingStats.recentInvoices,
      recentAuditLogs,
    };
  }
}
