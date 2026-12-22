import { Inject, Injectable } from '@nestjs/common';
import { GatewayProxyService } from '../../../proxy/gateway-proxy.service';
import { ClientProxy } from '@nestjs/microservices';
import { CustomerBillingPatterns } from '@app/common/constants/customer.billing.patterns';
import type { Webhook } from '@payos/node';
import { AuditEmitterService } from '../../../shared/audit-emitter.service';

@Injectable()
export class CustomerPaymentsService {
    constructor(
        @Inject('BILLING_SERVICE')
        private readonly billingClient: ClientProxy,
        private readonly proxy: GatewayProxyService,
        private readonly auditEmitter: AuditEmitterService,
    ) {}

    /** Forward PayOS webhook to billing-service. */
    async handlePayOsWebhook(body: Webhook) {
        const result = await this.proxy.send(
            this.billingClient,
            { cmd: CustomerBillingPatterns.PAYMENTS_PAYOS_WEBHOOK },
            body,
        );

        // Fire-and-forget audit emit sau khi webhook thanh toán được xử lý thành công
        if (result && typeof result === 'object') {
            const res = result as any;
            const paid = res.success === true
                || res.status === 'PAID'
                || res.paid === true
                || res.code === '00';
            if (paid) {
                this.auditEmitter.emit({
                    userId: res.userId ?? res.customerId ?? undefined,
                    serviceName: 'billing-service',
                    action: 'PAY_INVOICE',
                    entityType: 'Invoice',
                    entityId:
                        res.invoiceId ??
                        res.data?.invoiceId ??
                        (body?.data?.orderCode != null ? String(body.data.orderCode) : undefined),
                    description: `Thanh toán hóa đơn qua PayOS (orderCode: ${body?.data?.orderCode ?? '—'})`,
                });
            }
        }

        return result;
    }
}
