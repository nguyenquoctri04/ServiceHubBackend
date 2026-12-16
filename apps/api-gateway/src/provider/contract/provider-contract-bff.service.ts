import { Injectable, Inject, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { ProviderContractPatterns, ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';
import { CatalogPatterns } from '@app/common/constants/catalog.patterns';
import { ViolationQueryDto, RenewalRequestQueryDto } from '../dto/contract.dto';

@Injectable()
export class ProviderContractBffService {
  private readonly logger = new Logger(ProviderContractBffService.name);

  constructor(
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    @Inject('CATALOG_SERVICE') private readonly catalogClient: ClientProxy,
    @Inject('BILLING_SERVICE') private readonly billingClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
  ) {}
  async enrichContracts(providerId: string, contracts: any[]) {
    if (!contracts || contracts.length === 0) return [];
    
    const customerIds = [...new Set(contracts.map((c) => c.customerId).filter(Boolean))];
    const roomIds = [...new Set(contracts.flatMap((c) => c.roomId ? [c.roomId] : []).filter(Boolean))];
    const priceIds = [...new Set(contracts.flatMap((c) => c.services?.map((s: any) => s.servicePriceId) || []).filter(Boolean))];

    const [identities, rooms, prices] = await Promise.all([
      customerIds.length > 0 ? this.proxy.send<any[]>(this.identityClient, { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH }, { identityIds: customerIds }).catch(() => []) : [],
      roomIds.length > 0 ? this.proxy.send<any[]>(this.catalogClient, { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER }, { providerId, roomIds }).catch(() => []) : [],
      priceIds.length > 0 ? this.proxy.send<any[]>(this.catalogClient, { cmd: CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER }, { providerId, priceIds }).catch(() => []) : [],
    ]);

    const identitiesById = new Map((identities || []).map((id: any) => [id.id, id]));
    const roomsById = new Map((rooms || []).map((r: any) => [r.id, r]));
    const pricesById = new Map((prices || []).map((p: any) => [p.id, p]));

    const templateIds = [
      ...new Set([
        ...contracts.map((c) => c.templateId).filter(Boolean),
        ...(prices || []).map((p: any) => p.service?.contractTemplateId).filter(Boolean),
      ]),
    ];

    const templates = templateIds.length > 0
      ? await Promise.all(
          templateIds.map((templateId) =>
            this.proxy.send<any>(this.contractClient, { cmd: ProviderContractPatterns.TEMPLATES_FIND_ONE }, { providerId, templateId }).catch(() => null),
          ),
        )
      : [];
    const templatesById = new Map((templates || []).filter(Boolean).map((t: any) => [t.id, t]));

    return contracts.map((contract) => {
      const customer = contract.customerId ? identitiesById.get(contract.customerId) : null;
      const room = contract.roomId ? roomsById.get(contract.roomId) : null;
      const servicePrices = (contract.services || [])
        .map((s: any) => pricesById.get(s.servicePriceId))
        .filter(Boolean);
      const resolvedTemplateId = contract.templateId ||
        servicePrices.find((p: any) => p?.service?.serviceType !== 'ADDITION' && p?.service?.contractTemplateId)?.service?.contractTemplateId ||
        servicePrices.find((p: any) => p?.service?.contractTemplateId)?.service?.contractTemplateId ||
        null;
      const template = resolvedTemplateId ? (templatesById.get(resolvedTemplateId) || contract.template || null) : (contract.template || null);

      return {
        ...contract,
        customerName: customer?.fullName || customer?.email || customer?.phone || 'Khách hàng',
        customerPhone: customer?.phone || '',
        customerEmail: customer?.email || contract?.customerEmail || '',
        customerCccd: customer?.cccd || customer?.documentNumber || contract?.customerCccd || '',
        customerAddress: customer?.address || customer?.placeOfResidence || contract?.customerAddress || '',
        customerGender: customer?.gender || '',
        customerDob: customer?.dateOfBirth || '',
        isEkycVerified: customer?.isEkycVerified ?? false,
        roomName: room?.roomNumber || (contract.roomId ? 'Chưa xếp phòng' : null),
        propertyName: room?.property?.propertyName || room?.propertyName || null,
        propertyAddress: room?.property?.address || room?.address || null,
        templateId: resolvedTemplateId,
        template,
        services: contract.services?.map((service: any) => {
          const price = pricesById.get(service.servicePriceId);
          return {
            ...service,
            serviceName: price?.service?.name || 'Chưa có tên dịch vụ',
            price: Number(price?.price ?? 0),
            contractTemplateId: price?.service?.contractTemplateId,
          };
        }) || [],
      };
    });
  }

  async getContracts(providerId: string, query: any) {
    const response = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.FIND }, { providerId, ...query });
    if (Array.isArray(response)) {
      const needsEnrich = response.some((c: any) => !c.customerName || c.customerName === 'Khách hàng');
      return needsEnrich ? this.enrichContracts(providerId, response) : response;
    }
    if (response?.data) {
      response.data = await this.enrichContracts(providerId, response.data);
    }
    return response;
  }

  async getContractById(providerId: string, contractId: string) {
    const contract = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.FIND_ONE }, { providerId, contractId });
    if (!contract) return contract;
    const enriched = await this.enrichContracts(providerId, [contract]);
    return enriched[0];
  }

  async getRenewalRequests(providerId: string, query: RenewalRequestQueryDto) {
    const response = await this.proxy.send<{
      data: any[];
      pagination: { page: number; limit: number; total: number; totalPages: number };
    }>(
      this.contractClient,
      { cmd: ProviderContractPatterns.RENEWAL_REQUESTS_FIND },
      { providerId, ...query },
    );

    const items = response?.data || [];
    if (items.length === 0) {
      return response;
    }

    const customerIds = [...new Set(items.map((item) => item.customerId).filter(Boolean))];
    const roomIds = [...new Set(items.map((item) => item.contract?.roomId).filter(Boolean))];

    const [identities, rooms] = await Promise.all([
      customerIds.length > 0
        ? this.proxy
            .send<any[]>(this.identityClient, { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH }, { identityIds: customerIds })
            .catch(() => [])
        : [],
      roomIds.length > 0
        ? this.proxy
            .send<any[]>(this.catalogClient, { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER }, { providerId, roomIds })
            .catch(() => [])
        : [],
    ]);

    const identitiesById = new Map((identities || []).map((id: any) => [id.id, id]));
    const roomsById = new Map((rooms || []).map((r: any) => [r.id, r]));

    return {
      ...response,
      data: items.map((item) => {
        const customer = item.customerId ? identitiesById.get(item.customerId) : null;
        const room = item.contract?.roomId ? roomsById.get(item.contract.roomId) : null;
        return {
          ...item,
          customerName: customer?.fullName || customer?.email || customer?.phone || 'Khách hàng',
          customerPhone: customer?.phone || '',
          customerEmail: customer?.email || '',
          roomName: room?.roomNumber || (item.contract?.roomId ? 'Chưa xếp phòng' : null),
        };
      }),
    };
  }

  async getDraftByRequestNumber(providerId: string, contractNumber: string) {
    const contract = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.FIND_DRAFT_BY_REQUEST_NUMBER }, { providerId, contractNumber });
    if (!contract) return contract;
    const enriched = await this.enrichContracts(providerId, [contract]);
    return enriched[0];
  }
  async getViolations(providerId: string, actorId: string, query: ViolationQueryDto) {
    const violations = await this.proxy.send<any[]>(
      this.contractClient, 
      { cmd: ProviderContractPatterns.VIOLATIONS_FIND }, 
      { providerId, actorId, status: query.status }
    );
    
    if (!violations || !violations.length) return violations;

    const customerIds = [...new Set(violations.map(v => v.customerId).filter(Boolean))];
    const roomIds = [...new Set(violations.map(v => v.roomId).filter(Boolean))];

    const [identities, rooms] = await Promise.all([
      customerIds.length > 0 ? this.proxy.send<any[]>(this.identityClient, { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH }, { identityIds: customerIds }).catch(() => []) : [],
      roomIds.length > 0 ? this.proxy.send<any[]>(this.catalogClient, { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER }, { providerId, roomIds }).catch(() => []) : [],
    ]);

    const identitiesById = new Map((identities || []).map(identity => [identity.id, identity]));
    const roomsById = new Map((rooms || []).map(room => [room.id, room]));

    const mapped = violations.map(v => {
      const identity = v.customerId ? identitiesById.get(v.customerId) : null;
      const room = v.roomId ? roomsById.get(v.roomId) : null;
      return {
        ...v,
        customerName: identity?.fullName || identity?.email || identity?.phone || 'Khách hàng',
        roomName: room?.roomNumber || room?.name || '',
        propertyName: room?.floor?.block?.property?.propertyName || room?.property?.propertyName || '',
      };
    });

    if (query?.type) {
      return mapped.filter(v => v.reportView === query.type);
    }
    return mapped;
  }

  async getCustomers(providerId: string) {
    const rawCustomers = await this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.CUSTOMERS_FIND },
      { providerId, query: { limit: 2000 } },
    ).catch((err) => {
      this.logger.error(`[getCustomers] Contract Service offline: ${err?.message || err}`);
      return [];
    });
    
    if (!rawCustomers || !rawCustomers.length) return rawCustomers;

    const customers = await this.enrichContracts(providerId, rawCustomers);

    const contractIds = customers.map((c: any) => c.id).filter(Boolean);
    let billingDegraded = false;
    const outstandingTotals = contractIds.length > 0 ? await this.proxy.send(
      this.billingClient,
      { cmd: ProviderBillingPatterns.INVOICES_OUTSTANDING_TOTALS },
      { providerId, contractIds },
    ).catch((err) => {
      this.logger.warn(`[getCustomers] Billing Service offline, kích hoạt chế độ degraded: ${err?.message || err}`);
      billingDegraded = true;
      return {};
    }) : {};

    return customers.map((c: any) => ({
      ...c,
      currentDebt: billingDegraded ? null : (outstandingTotals[c.id] || 0),
      _billingDegraded: billingDegraded,
    }));
  }
}
