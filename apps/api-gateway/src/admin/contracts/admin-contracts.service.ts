import { Inject, Injectable, HttpException, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { OperationsPatterns, TriggerRpcPatterns } from '@app/common';
import { ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import { QueryTamperAlertsDto, ResolveTamperDto } from './dto/tamper-alert.dto';

@Injectable()
export class AdminContractsService {
  private readonly logger = new Logger(AdminContractsService.name);

  constructor(
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  async listTamperAlerts(query: QueryTamperAlertsDto) {
    const result = await this.proxy.sendRead<{
      items: any[];
      meta: { total: number; page: number; limit: number; totalPages: number };
    }>(this.contractClient, { cmd: TriggerRpcPatterns.LIST_TAMPER_ALERTS }, query);

    const items = result?.items || [];
    if (items.length === 0) {
      return result;
    }

    const customerIds = [...new Set(items.map((item) => item.customerId).filter(Boolean))];
    const providerIds = [...new Set(items.map((item) => item.providerId).filter(Boolean))];

    const [identities, providers] = await Promise.all([
      customerIds.length > 0
        ? this.proxy
            .send<any[]>(
              this.identityClient,
              { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
              { identityIds: customerIds },
            )
            .catch(() => [])
        : Promise.resolve([]),
      providerIds.length > 0
        ? Promise.all(
            providerIds.map((id) =>
              this.proxy
                .send<any>(this.identityClient, { cmd: ProviderIdentityPatterns.GET_BY_ID }, id)
                .catch(() => null),
            ),
          )
        : Promise.resolve([]),
    ]);

    const identityMap = new Map((identities || []).map((u: any) => [u.id, u]));
    const providerMap = new Map((providers || []).filter(Boolean).map((p: any) => [p.id, p]));

    return {
      ...result,
      items: items.map((item) => {
        const customer = identityMap.get(item.customerId);
        const provider = providerMap.get(item.providerId);
        return {
          ...item,
          customerName: customer?.fullName || customer?.email || 'Khách hàng',
          providerName: provider?.providerName || provider?.companyName || 'Nhà cung cấp',
        };
      }),
    };
  }

  async resolveTamper(contractId: string, adminUserId: string, dto: ResolveTamperDto) {
    const result = await this.proxy.send<{
      resolved: boolean;
      alreadyResolved?: boolean;
      resolution?: string;
      executionId?: string;
      contractId?: string;
      reason?: string;
    }>(this.contractClient, { cmd: TriggerRpcPatterns.RESOLVE_TAMPER }, {
      contractId,
      executionId: dto.executionId,
      adminUserId,
      resolution: dto.resolution,
      reason: dto.reason,
    });

    if (!result?.resolved) {
      if (result?.reason === 'INTEGRITY_EXECUTION_NOT_FOUND') {
        throw new HttpException(
          'Không tìm thấy bản ghi cảnh báo toàn vẹn đang chờ duyệt cho hợp đồng này.',
          404,
        );
      }
      throw new HttpException('Không thể xử lý cảnh báo toàn vẹn hợp đồng.', 400);
    }

    this.auditEmitter.emit({
      userId: adminUserId,
      serviceName: 'contract-service',
      action: dto.resolution === 'TERMINATE' ? 'TERMINATE_CONTRACT' : 'UPDATE',
      entityType: 'Contract',
      entityId: contractId,
      description: `Admin xử lý TRIG_INTEGRITY_TAMPER (${dto.resolution}): ${dto.reason}`,
    });

    this.logger.log(
      `Admin ${adminUserId} resolved tamper for contract ${contractId} with ${dto.resolution}`,
    );

    return result;
  }

  async requestPiiErasure(
    contractId: string,
    adminUserId: string,
    legalBasis: string | undefined,
    idempotencyKey: string,
  ) {
    const accepted = await this.proxy.send<{
      jobId: string;
      location: string;
      status: 'ACCEPTED';
      sagaId: string;
      requestId: string;
    }>(
      this.contractClient,
      { cmd: OperationsPatterns.REQUEST_PII_ERASURE_JOB },
      {
        contractId,
        requestedBy: adminUserId,
        legalBasis,
        idempotencyKey,
      },
      15_000,
    );

    this.auditEmitter.emit({
      userId: adminUserId,
      serviceName: 'contract-service',
      action: 'CREATE',
      entityType: 'RequestJob',
      entityId: accepted.jobId,
      description: `Admin queued async PII erasure job ${accepted.jobId} for contract ${contractId}`,
    });

    return accepted;
  }
}
