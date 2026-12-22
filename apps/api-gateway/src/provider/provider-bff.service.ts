import { Injectable, Inject, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { GatewayProxyService } from '../proxy/gateway-proxy.service';
import { ProviderContractPatterns, ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';
import { AggregatedRoomResponseDto } from './dto/aggregated-room.dto';

@Injectable()
export class ProviderBffService {
  private readonly logger = new Logger(ProviderBffService.name);

  constructor(
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Inject('BILLING_SERVICE') private readonly billingClient: ClientProxy,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
  ) {}

  async aggregateRoomData(providerId: string, rooms: any[]): Promise<AggregatedRoomResponseDto[]> {
    if (!rooms || rooms.length === 0) return [];

    const degradedDependencies = new Set<string>();

    const contracts = await this.proxy.send<any[]>(
      this.contractClient,
      { cmd: ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS },
      { providerId, roomIds: rooms.map((room: any) => room.id), includePending: true },
    ).catch((err) => {
      degradedDependencies.add('contract-service');
      this.logger.warn(`[aggregateRoomData] Contract Service offline: ${err?.message || err}`);
      return [];
    });
    const activeContracts = (contracts || []).filter((c: any) => c.status === 'ACTIVE');
    const activeContractIds = activeContracts.map((contract: any) => contract.id);
    const allCustomerIds = [...new Set((contracts || []).map((c: any) => c.customerId).filter(Boolean))];
    const [outstandingTotals, violations, identities] = await Promise.all([
      activeContractIds.length === 0
        ? Promise.resolve({})
        : this.proxy.send(this.billingClient, { cmd: ProviderBillingPatterns.INVOICES_OUTSTANDING_TOTALS }, { providerId, contractIds: activeContractIds })
            .catch((err) => {
              degradedDependencies.add('billing-service');
              this.logger.warn(`[aggregateRoomData] Billing Service offline: ${err?.message || err}`);
              return {};
            }),
      activeContractIds.length === 0
        ? Promise.resolve([])
        : this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.VIOLATIONS_FIND }, { providerId, contractIds: activeContractIds })
            .catch((err) => {
              degradedDependencies.add('contract-service');
              this.logger.warn(`[aggregateRoomData] Violations offline: ${err?.message || err}`);
              return [];
            }),
      allCustomerIds.length === 0
        ? Promise.resolve([])
        : this.proxy.send<any[]>(this.identityClient, { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH }, { identityIds: allCustomerIds })
            .catch(() => {
              degradedDependencies.add('identity-service');
              return [];
            })
    ]);
    const identitiesById = new Map((identities || []).map((id: any) => [id.id, id]));
    const pendingPriority: Record<string, number> = {
      PENDING_PAYMENT: 4,
      PENDING_SIGNATURE: 3,
      WAIT: 2,
      DRAFT: 1,
    };

    const result = rooms.map((room: any) => {
      const activeContract = activeContracts.find((c: any) => c.roomId === room.id);
      const reservedContract = !activeContract
        ? (contracts || [])
            .filter((c: any) => c.roomId === room.id && c.status !== 'ACTIVE' && pendingPriority[c.status])
            .sort((a: any, b: any) => (pendingPriority[b.status] || 0) - (pendingPriority[a.status] || 0))[0]
        : undefined;
      const targetContract = activeContract || reservedContract;
      const hierarchyActive =
        (room.floor?.status ?? 'ACTIVE') === 'ACTIVE' &&
        (room.floor?.block?.status ?? 'ACTIVE') === 'ACTIVE' &&
        (room.floor?.block?.property?.status ?? 'ACTIVE') === 'ACTIVE';

      let rentStatus = degradedDependencies.has('contract-service') ? 'UNKNOWN' : 'EMPTY';
      let debtAmount: number | null =
        degradedDependencies.has('billing-service') || degradedDependencies.has('contract-service')
          ? null
          : 0;
      let issueCount = 0;

      if (activeContract) {
        rentStatus = degradedDependencies.has('contract-service') ? 'UNKNOWN' : 'RENTED';

        const contractViolations = violations?.filter((v: any) => v.contractId === activeContract.id && v.status === 'REPORTED');
        issueCount = contractViolations?.length || 0;

        debtAmount = degradedDependencies.has('billing-service')
          ? null
          : Number(outstandingTotals?.[activeContract.id] || 0);
        const hasDebt = debtAmount !== null && debtAmount > 0;

        if (degradedDependencies.has('contract-service')) {
          rentStatus = 'UNKNOWN';
        } else if (issueCount > 0) {
          rentStatus = 'ISSUE';
        } else if (hasDebt) {
          rentStatus = 'DEBT';
        }
      } else if (reservedContract) {
        rentStatus = 'RESERVED';
      }

      const dto = new AggregatedRoomResponseDto();
      dto.id = room.id;
      dto.roomNumber = room.roomNumber;
      dto.roomTypeId = room.roomTypeId;
      dto.status = room.status;
      dto.roomType = room.roomType ? {
        id: room.roomType.id,
        typeName: room.roomType.typeName
      } : undefined;
      dto.rentStatus = rentStatus;
      const identity = targetContract ? identitiesById.get(targetContract.customerId) : null;
      dto.tenant = targetContract ? {
        id: targetContract.customerId,
        name: identity?.fullName || identity?.email || identity?.phone || 'Khách hàng',
        phone: identity?.phone || ''
      } : undefined;
      dto.debtAmount = debtAmount;
      dto.contract = targetContract ? {
        id: targetContract.id,
        contractNumber: targetContract.contractNumber,
        endDate: targetContract.endDate,
        status: targetContract.status,
      } : undefined;
      dto.floorId = room.floorId;
      dto.floorName = room.floor?.floorName;
      dto.blockId = room.floor?.blockId;
      dto.blockName = room.floor?.block?.blockName;
      dto.hierarchyActive = hierarchyActive;

      return dto;
    });

    // Keep the existing array response shape while allowing the HTTP interceptor
    // to add an explicit degraded-mode header. Callers can also inspect _meta.
    return Object.assign(result, {
      _meta: {
        degraded: degradedDependencies.size > 0,
        unavailableDependencies: [...degradedDependencies],
      },
    });
  }
}
