import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { JwtAuthGuard, Roles, RolesGuard } from '@app/common';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';

@Controller('api/admin/billing')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminBillingController {
  constructor(
    @Inject('BILLING_SERVICE')
    private readonly billingClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
  ) {}

  /** GET /api/admin/billing/invoices — danh sách hóa đơn toàn sàn (read-only) */
  @Get('invoices')
  getInvoices(
    @Query('status') status?: string,
    @Query('providerId') providerId?: string,
    @Query('customerId') customerId?: string,
    @Query('contractId') contractId?: string,
    @Query('purpose') purpose?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.proxy.send(
      this.billingClient,
      { cmd: ProviderBillingPatterns.ADMIN_INVOICES_FIND },
      {
        status,
        providerId,
        customerId,
        contractId,
        purpose,
        from,
        to,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      },
    );
  }

  /** GET /api/admin/billing/recurring-invoices/runs — lịch sử chạy cron hóa đơn định kỳ */
  @Get('recurring-invoices/runs')
  getRecurringInvoiceRuns(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.proxy.send(
      this.billingClient,
      { cmd: ProviderBillingPatterns.ADMIN_RECURRING_INVOICE_RUNS },
      {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      },
    );
  }
}
