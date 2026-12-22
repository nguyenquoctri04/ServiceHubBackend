import { Injectable, Inject, Logger, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { ContractStatus, Contract, ContractTemplate, Term, Prisma, RestrictionScopeType, RenewalRequestStatus } from '@prisma/client-contract';
import { BillingEventPatterns, CatalogPatterns, CommandPatterns, DEFAULT_TENANT_SCOPE, deriveCommandIdempotencyKey, InboxConsumerNames, NotificationPatterns, ProviderBillingPatterns, ProviderIdentityPatterns, SecureRpcService, ServiceEventSources, OutboxService, InboxService, ContractEventPatterns, EventEnvelope, RedisService, tryAcquireRedisLock, releaseRedisLock, canonicalizeJson, normalizeEventEnvelope, ServiceHubErrorCode } from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { createHash, randomUUID } from 'node:crypto';
import { ContractPdfRendererService } from './contract-pdf-renderer.service';
import { ContractRealtimeService } from './contract-realtime.service';
import {
  CONTRACT_PROJECTION_NAMES,
  ContractProjectionService,
} from '../projections/contract-projection.service';
import { ContractProjectionProducerService } from '../projections/contract-projection-producer.service';
import { PenaltyCapValidatorService } from '../triggers/validators/penalty-cap-validator.service';
import { SagaOrchestratorService } from '../sagas/saga-orchestrator.service';
import {
  findTermOverlapWithTemplate,
  normalizeClauseText,
  parseTermTitleAndBody,
} from './contract-clause-dedup.util';
/**
 * Payload interface for creating a contract.
 */
export interface CreateContractPayload {
  templateId?: string;
  customerId: string;
  roomId?: string;
  startDate?: string;
  endDate?: string;
  requireSignature?: boolean;
  services: { servicePriceId: string; quantity?: number }[];
  termIds?: string[];
  depositAmount?: number;
  termsParameters?: Record<string, any>;
}

/**
 * Payload interface for updating a contract.
 */
export interface UpdateContractPayload {
  templateId?: string;
  roomId?: string;
  startDate?: string;
  endDate?: string;
  requireSignature?: boolean;
  services?: { servicePriceId: string; quantity?: number }[];
  termIds?: string[];
  depositAmount?: number;
  termsParameters?: Record<string, any>;
}

/**
 * Payload interface for querying contracts.
 */
export interface ContractQueryPayload {
  providerId: string;
  status?: string;
  page?: string | number;
  limit?: string | number;
}

export interface CustomerIdentity {
  id: string;
  fullName?: string | null;
  email?: string;
  phone?: string;
}

export interface RenewalRequestQueryPayload {
  providerId: string;
  status?: string;
  contractId?: string;
  page?: string | number;
  limit?: string | number;
}

export interface ApproveRenewalRequestPayload {
  approvedEndDate?: string;
  depositAmount?: number;
  requireSignature?: boolean;
  decisionNote?: string;
  expectedContractRevision?: number;
  idempotencyKey?: string;
}

export interface RejectRenewalRequestPayload {
  decisionNote: string;
}

export interface CreateProactiveRenewalPayload {
  newEndDate?: string;
  extensionMonths?: number;
  depositAmount?: number;
  requireSignature?: boolean;
  note?: string;
  idempotencyKey?: string;
}

export interface InvoiceSettlementSummary {
  contractId?: string;
  providerId?: string;
  customerId?: string;
  totalInvoices: number;
  paidInvoices: number;
  unsettledInvoices: number;
  isSettled: boolean;
}

export interface EnrichedContract extends Contract {
  customerName: string;
  customerPhone: string;
  customerCccd?: string;
  customerAddress?: string;
  customerEmail?: string;
  roomName: string;
  services: any[];
  terms?: any[];
  files?: Array<{ id: string; pdfUrl: string; hashContract: string | null }>;
}

type ContractWithRelations = Contract & {
  services: Array<{ servicePriceId: string;[key: string]: unknown }>;
  terms?: Array<{ term: Term | null }>;
  files?: Array<{ id: string; pdfUrl: string; hashContract: string | null }>;
};

interface ServicePriceReference {
  id: string;
  price: unknown;
  service?: { name?: string | null } | null;
}

interface RoomReference {
  id: string;
  roomNumber?: string | null;
}

@Injectable()
export class ProviderContractsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProviderContractsService.name);
  private signingExpiryTimeout?: NodeJS.Timeout;
  private signingExpiryInterval?: NodeJS.Timeout;
  private isExpiringSigning = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    @Inject('CATALOG_SERVICE') private readonly catalogClient: ClientProxy,
    @Inject('NOTIFICATION_SERVICE') private readonly notificationClient: ClientProxy,
    @Inject('SIGNATURE_SERVICE') private readonly signatureClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
    private readonly configService: ConfigService,
    private readonly pdfRenderer: ContractPdfRendererService,
    private readonly contractRealtime: ContractRealtimeService,
    private readonly outboxService: OutboxService,
    private readonly inboxService: InboxService,
    private readonly penaltyCapValidator: PenaltyCapValidatorService,
    @Optional() private readonly redisService?: RedisService,
    @Optional() @Inject('BILLING_SERVICE') private readonly billingClient?: ClientProxy,
    @Optional() private readonly syncProducer?: ContractProjectionProducerService,
    @Optional() private readonly sagaOrchestrator?: SagaOrchestratorService,
    @Optional() private readonly projectionService?: ContractProjectionService,
  ) { }

  private async resolveProviderRooms(providerId: string, roomIds: string[]): Promise<any[]> {
    const uniqueIds = [...new Set(roomIds.filter(Boolean))];
    if (!uniqueIds.length) return [];

    const byId = new Map<string, any>();
    if (
      this.projectionService &&
      (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.ROOM))
    ) {
      const projRooms = await this.projectionService.getRoomsByIdsFromProjection(uniqueIds);
      for (const r of projRooms) {
        if (r.providerId === providerId) {
          byId.set(r.id, r);
        }
      }
    }

    const missingIds = uniqueIds.filter((id) => !byId.has(id));
    if (missingIds.length > 0) {
      const rpcRooms = await this.secureRpc
        .send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER },
          { providerId, roomIds: missingIds },
        )
        .catch(() => []);
      for (const r of rpcRooms || []) {
        if (r?.id) byId.set(r.id, r);
      }
    }
    return uniqueIds.map((id) => byId.get(id)).filter(Boolean);
  }

  private async resolveUserDisplayIdentities(identityIds: string[]): Promise<CustomerIdentity[]> {
    const uniqueIds = [...new Set(identityIds.filter(Boolean))];
    if (!uniqueIds.length) return [];

    const byId = new Map<string, CustomerIdentity>();
    if (
      this.projectionService &&
      (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.USER_DISPLAY))
    ) {
      const projUsers = await this.projectionService.getUserDisplaysByIdsFromProjection(uniqueIds);
      for (const u of projUsers) {
        byId.set(u.id, { id: u.id, fullName: u.fullName });
      }
    }

    const missingIds = uniqueIds.filter((id) => !byId.has(id));
    if (missingIds.length > 0) {
      const rpcUsers = await this.secureRpc
        .send<CustomerIdentity[]>(
          this.identityClient,
          { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
          { identityIds: missingIds },
        )
        .catch(() => []);
      for (const u of rpcUsers || []) {
        if (u?.id) byId.set(u.id, u);
      }
    }
    return uniqueIds.map((id) => byId.get(id)).filter((u): u is CustomerIdentity => Boolean(u));
  }

  private async resolveProviderCatalogPrices(
    providerId: string,
    priceIds: string[],
    options?: { throwOnRpcError?: boolean },
  ): Promise<any[]> {
    const uniqueIds = [...new Set(priceIds.filter(Boolean))];
    if (!uniqueIds.length) return [];

    const byId = new Map<string, any>();
    if (
      this.projectionService &&
      (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.CATALOG_PRICE))
    ) {
      const projRes = await this.projectionService.getCatalogPricesFromProjection(uniqueIds);
      for (const row of projRes.data || []) {
        if (row.providerId === providerId) {
          byId.set(row.id, {
            id: row.id,
            price: row.price,
            unit: row.unit,
            service: {
              id: row.serviceId,
              name: row.serviceName,
              serviceType: row.serviceType,
              status: row.serviceStatus,
              roomTypeId: row.roomTypeId,
              contractTemplateId: row.contractTemplateId,
              billingRule: row.billingRuleJson ?? null,
              requirements: Array.isArray(row.requirementsJson) ? row.requirementsJson : [],
            },
          });
        }
      }
    }

    const missingIds = uniqueIds.filter((id) => !byId.has(id));
    if (missingIds.length > 0) {
      const rpcPromise = this.secureRpc.send<any[]>(
        this.catalogClient,
        { cmd: CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER },
        { providerId, priceIds: missingIds },
        10_000,
      );
      const rpcPrices = options?.throwOnRpcError
        ? await rpcPromise
        : await rpcPromise.catch(() => []);
      for (const p of rpcPrices || []) {
        if (p?.id) byId.set(p.id, p);
      }
    }
    return uniqueIds.map((id) => byId.get(id)).filter(Boolean);
  }

  private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.syncProducer ? this.syncProducer.runInTx(fn) : fn(this.prisma);
  }

  private async dispatchInAppNotificationCommand(
    contractId: string,
    payload: { userId: string; providerId?: string; title: string; content: string; type?: string },
    operationKey: string,
  ): Promise<void> {
    if (
      typeof (this.outboxService as any)?.enqueueCommand === 'function' &&
      (this.prisma as any)?.outboxMessage?.create &&
      typeof (this.prisma as any)?.$transaction === 'function'
    ) {
      await this.prisma.$transaction(async (tx: any) => {
        await this.outboxService.enqueueCommand(tx, {
          commandId: randomUUID(),
          commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
          targetService: 'notification-service',
          idempotencyKey: deriveCommandIdempotencyKey({
            operationScope: 'CONTRACT_IN_APP_V1',
            commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
            actorId: payload.providerId || payload.userId,
            tenantScope: DEFAULT_TENANT_SCOPE,
            rawKey: operationKey,
          }),
          correlationId: randomUUID(),
          aggregateType: 'Contract',
          aggregateId: contractId,
          payload,
        });
      });
      return;
    }

    await this.secureRpc.send(
      this.notificationClient,
      { cmd: NotificationPatterns.CREATE_IN_APP },
      payload,
    );
  }

  async onModuleInit() {
    this.reconcileBrokenContractFiles().catch((err) => {
      this.logger.error(`Failed to reconcile broken contract files: ${err?.message || err}`);
    });

    // P-1: Quét và tự động hủy các hợp đồng quá hạn 48h chờ ký số (tắt nếu TriggerScheduleScannerWorker đang bật)
    if (process.env.TRIGGER_SCANNER_ENABLED !== 'true') {
      this.signingExpiryTimeout = setTimeout(() => {
        void this.expirePendingSignatureContracts();
      }, 10 * 1000); // Lần đầu sau 10s khởi động

      this.signingExpiryInterval = setInterval(() => {
        void this.expirePendingSignatureContracts();
      }, 15 * 60 * 1000); // Định kỳ mỗi 15 phút
      this.signingExpiryInterval.unref();
    }
  }

  onModuleDestroy() {
    if (this.signingExpiryTimeout) clearTimeout(this.signingExpiryTimeout);
    if (this.signingExpiryInterval) clearInterval(this.signingExpiryInterval);
  }

  private async reconcileBrokenContractFiles() {
    const lockKey = 'sh:lock:contract:reconcile-files';
    const lockToken = await tryAcquireRedisLock(this.redisService, lockKey, 120);
    if (!lockToken) return;

    try {
      const BATCH_SIZE = 25;
      const MAX_FILES_PER_STARTUP = 200;
      let cursor: string | undefined = undefined;
      let totalChecked = 0;

      while (totalChecked < MAX_FILES_PER_STARTUP) {
        const queryOptions: any = {
          where: {
            // Cloudinary là nơi lưu trữ hợp lệ khi tải được; chỉ quét URL storage cũ hoặc bản ghi thiếu hash/URL.
            OR: [
              { pdfUrl: { contains: 'storage.servicehub.vn' } },
              { pdfUrl: '' },
              { hashContract: null },
            ],
          },
          include: {
            contract: {
              include: { services: true, terms: { include: { term: true } }, files: { orderBy: { id: 'desc' }, take: 1 } },
            },
          },
          take: BATCH_SIZE,
          orderBy: { id: 'asc' },
        };

        if (cursor) {
          queryOptions.skip = 1;
          queryOptions.cursor = { id: cursor };
        }

        const brokenFiles: any[] = await this.prisma.contractFile.findMany(queryOptions);
        if (!brokenFiles || brokenFiles.length === 0) break;

        // Không ghi đè file đã ký: chữ ký được tạo trên hash của đúng phiên bản PDF hiện tại.
        // Nếu thay file, chữ ký sẽ không còn khớp và nhà cung cấp phải ký lại.
        const signatures = await this.secureRpc.send<any[]>(
          this.signatureClient,
          { cmd: CustomerPatterns.GET_SIGNATURES_BY_CONTRACT_FILE_IDS },
          { contractFileIds: brokenFiles.map((file) => file.id) },
          15000,
        ).catch((err) => {
          this.logger.warn(`Could not check signatures before file reconciliation; skipping this batch: ${err?.message || err}`);
          return null;
        });

        if (!signatures) {
          cursor = brokenFiles[brokenFiles.length - 1].id;
          if (brokenFiles.length < BATCH_SIZE) break;
          continue;
        }

        const signedFileIds = new Set(signatures.map((signature) => signature.contractFileId));
        this.logger.log(`Found ${brokenFiles.length} legacy contract files; reconciling unsigned files only.`);

        for (const file of brokenFiles) {
          totalChecked++;
          if (signedFileIds.has(file.id)) {
            this.logger.warn(`Skipping legacy file reconciliation for signed contract file ${file.id} to preserve its signatures.`);
            continue;
          }
          if (file.contract) {
            try {
              await this.createSigningFile(file.contract.providerId, file.contract.id, file.contract);
              this.logger.log(`Reconciled contract file for contract ${file.contract.id} (${file.contract.contractNumber})`);
            } catch (err: any) {
              this.logger.warn(`Failed to reconcile file for contract ${file.contract.id}: ${err?.message || err}`);
            }
          }
        }

        cursor = brokenFiles[brokenFiles.length - 1].id;
        if (brokenFiles.length < BATCH_SIZE) break;
      }
    } catch (err: any) {
      this.logger.warn(`Error during reconcileBrokenContractFiles: ${err?.message || err}`);
    } finally {
      await releaseRedisLock(this.redisService, lockKey, lockToken);
    }
  }

  /**
   * Validates if a customer exists by calling Identity Service via RPC.
   */
  private async checkCustomer(customerId: string): Promise<CustomerIdentity> {
    try {
      const response = await this.secureRpc.send<CustomerIdentity>(
        this.identityClient,
        { cmd: ProviderIdentityPatterns.GET_CUSTOMER_BY_ID },
        { customerId }
      );
      if (!response) {
        throw new RpcException({ statusCode: 404, message: 'Customer not found' });
      }
      return response;
    } catch (error) {
      this.logger.error(`Failed to validate customer ID: ${customerId}`, error.stack);
      throw new RpcException({ statusCode: 400, message: 'Failed to validate customer' });
    }
  }

  /**
   * Generates a unique contract number.
   */
  private async generateContractNumber(): Promise<string> {
    const timestamp = Date.now().toString().slice(-6);
    const random = Math.floor(1000 + Math.random() * 9000);
    return `HD-${timestamp}-${random}`;
  }

  /**
   * Kiểm tra xem Nhà cung cấp có đang bị áp dụng Lệnh hạn chế (Restriction) hay không.
   * Chặn các hành vi: Tạo mới, cập nhật, hoặc gửi hợp đồng khi đang bị áp dụng chế tài.
   */
  private async assertProviderNotRestricted(providerId: string): Promise<void> {
    if (this.prisma.restriction?.findFirst) {
      const now = new Date();
      // Chỉ chặn khi chính Provider bị khóa (customerId = null), không nhầm với lệnh Provider chặn Customer (customerId != null)
      const activeRestriction = await this.prisma.restriction.findFirst({
        where: {
          providerId,
          customerId: null,
          isDeleted: false,
          startAt: { lte: now },
          OR: [{ endAt: null }, { endAt: { gt: now } }],
          scopeType: { in: [RestrictionScopeType.PLATFORM, RestrictionScopeType.PROVIDER] },
        },
        select: { id: true, reason: true },
      });

      if (activeRestriction) {
        throw new RpcException({
          statusCode: 403,
          message: `Tài khoản nhà cung cấp đang bị áp dụng lệnh hạn chế: ${activeRestriction.reason}`,
        });
      }
    }
  }

  /**
   * Creates a new contract with associated services and terms.
   */
  async createContract(providerId: string, dto: CreateContractPayload): Promise<Contract> {
    this.logger.log(`Creating new contract for customer: ${dto.customerId}`);
    await this.assertProviderNotRestricted(providerId);

    await this.checkCustomer(dto.customerId);

    let targetRoom: {
      id: string;
      status?: string;
      roomTypeId?: string | null;
      propertyId?: string | null;
      floorStatus?: string;
      blockStatus?: string;
      propertyStatus?: string;
    } | null = null;

    if (dto.roomId) {
      try {
        const rooms = await this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER },
          { providerId, roomIds: [dto.roomId] },
        );
        if (!Array.isArray(rooms) || rooms.length === 0 || rooms[0].id !== dto.roomId) {
          throw new RpcException({ statusCode: 404, message: 'Room not found' });
        }
        targetRoom = rooms[0];
      } catch (error) {
        if (error instanceof RpcException) throw error;
        throw new RpcException({ statusCode: 400, message: 'Invalid room ID' });
      }

      const effectiveStartDate = dto.startDate ? new Date(dto.startDate) : new Date();
      const effectiveEndDate = dto.endDate ? new Date(dto.endDate) : null;
      const conflictingContract = await this.prisma.contract.findFirst({
        where: {
          providerId,
          roomId: dto.roomId,
          status: {
            in: [
              ContractStatus.DRAFT,
              ContractStatus.PENDING_SIGNATURE,
              ContractStatus.PENDING_PAYMENT,
              ContractStatus.WAIT,
              ContractStatus.ACTIVE,
            ],
          },
          ...(effectiveEndDate ? { startDate: { lt: effectiveEndDate } } : {}),
          OR: [{ endDate: null }, { endDate: { gt: effectiveStartDate } }],
        },
        select: { id: true, contractNumber: true, status: true },
      });

      if (conflictingContract) {
        throw new RpcException({
          statusCode: 400,
          message: `Phòng này đang được gán cho hợp đồng khác (${conflictingContract.contractNumber}) ở trạng thái ${conflictingContract.status}.`,
        });
      }
    }

    let finalServices = dto.services || [];
    let resolvedPrices: any[] = [];
    if (dto.services && dto.services.length > 0) {
      const ids = [...new Set(dto.services.map((s) => s.servicePriceId))];
      try {
        const prices = await this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER },
          { providerId, priceIds: ids },
          10000,
        );
        if (!prices || prices.length !== ids.length) {
          throw new RpcException({ statusCode: 400, message: 'Có dịch vụ không hợp lệ hoặc không thuộc nhà cung cấp.' });
        }
        resolvedPrices = prices;

        const currentPriceIds = new Set(ids);
        const resolvedServices = [...dto.services];

        for (const priceItem of prices) {
          for (const req of priceItem.service?.requirements || []) {
            const additionalPrice = req.additionalService?.prices?.[0];
            if (additionalPrice && !currentPriceIds.has(additionalPrice.id)) {
              currentPriceIds.add(additionalPrice.id);
              resolvedServices.push({
                servicePriceId: additionalPrice.id,
                quantity: 1,
              });
              this.logger.log(
                `[createContract] Tự động bổ sung dịch vụ đi kèm bắt buộc: "${req.additionalService.name}" (${additionalPrice.id}) cho dịch vụ "${priceItem.service.name}"`,
              );
            }
          }
        }
        finalServices = resolvedServices;
        if (targetRoom) {
          this.assertRoomMatchesServiceRoomType(targetRoom, resolvedPrices);
        }
        const restrictedServiceIds = [...new Set(
          resolvedPrices.map((price) => price.service?.id).filter((id): id is string => !!id),
        )];
        if (restrictedServiceIds.length > 0) {
          const serviceRestriction = await this.prisma.restriction.findFirst({
            where: {
              providerId,
              customerId: null,
              scopeType: RestrictionScopeType.SERVICE,
              serviceId: { in: restrictedServiceIds },
              isDeleted: false,
              startAt: { lte: new Date() },
              OR: [{ endAt: null }, { endAt: { gt: new Date() } }],
            },
            select: { reason: true },
          });
          if (serviceRestriction) {
            throw new RpcException({
              statusCode: 403,
              message: `Dịch vụ đang bị hạn chế nhận yêu cầu mới: ${serviceRestriction.reason}`,
            });
          }
        }
      } catch (error: any) {
        if (error instanceof RpcException) throw error;
        this.logger.warn(`Could not validate/resolve accompanying services: ${error?.message || error}`);
      }
    }

    const contractNumber = await this.generateContractNumber();
    const startDate = dto.startDate
      ? this.toUtcDateOnly(dto.startDate)
      : this.getVnTodayDateUtc();
    if (dto.templateId) await this.ensureTemplateAvailable(providerId, dto.templateId);

    if (dto.termIds !== undefined) {
      const effectiveTemplate = dto.termIds.length > 0
        ? await this.resolveEffectiveTemplateForContract(providerId, {
            templateId: dto.templateId,
            priceList: resolvedPrices,
          })
        : null;
      await this.validateTermSelection(dto.termIds, effectiveTemplate);
    }

    if (Number(dto.depositAmount ?? 0) > 0) {
      await this.assertDepositAllowedForServices(providerId, finalServices);
    }

    if (dto.depositAmount !== undefined || dto.termsParameters !== undefined) {
      const valResult = this.penaltyCapValidator.validateClauseParameters({
        parameters: {
          ...(dto.termsParameters || {}),
          ...(dto.depositAmount !== undefined ? { depositAmount: Number(dto.depositAmount) } : {}),
        },
      });
      if (!valResult.isValid) {
        throw new RpcException({
          statusCode: 400,
          message: valResult.errors.join(' '),
        });
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const contract = await tx.contract.create({
        data: {
          contractNumber,
          providerId,
          customerId: dto.customerId,
          roomId: dto.roomId,
          status: ContractStatus.DRAFT,
          startDate,
          endDate: dto.endDate ? new Date(dto.endDate) : undefined,
          requireSignature: dto.requireSignature ?? false,
          depositAmount: dto.depositAmount ?? null,
          termsParameters: dto.termsParameters ?? undefined,
          createdAt: new Date(),
          updatedAt: new Date(),
          services: finalServices.length ? {
            create: finalServices.map(s => ({
              servicePriceId: s.servicePriceId,
              quantity: s.quantity || 1,
              createdAt: new Date()
            }))
          } : undefined,
          terms: dto.termIds?.length ? {
            create: dto.termIds.map((termId, idx) => ({ termId, createdAt: new Date(Date.now() + idx) }))
          } : undefined
        },
        include: { services: true, terms: true }
      });

      if (this.syncProducer && contract) {
        await this.syncProducer.enqueueContractSynced(tx, contract, contract.services);
      }

      return contract;
    });
  }

  /**
   * Updates an existing draft contract.
   */
  async updateContract(
    providerId: string,
    contractId: string,
    dto: UpdateContractPayload,
    providerType?: 'PROPERTY_MANAGER' | 'EXTERNAL_SERVICE',
  ): Promise<ContractWithRelations & { hasChanges?: boolean }> {
    this.logger.log(`Updating contract: ${contractId}`);
    await this.assertProviderNotRestricted(providerId);
    const existing = await this.prisma.contract.findFirst({
      where: { id: contractId, providerId },
      include: { services: true, terms: { include: { term: true } }, files: { orderBy: { id: 'desc' }, take: 1 } },
    });

    if (!existing) {
      throw new RpcException({ statusCode: 404, message: 'Contract not found' });
    }
    if (existing.status !== ContractStatus.DRAFT && existing.status !== ContractStatus.PENDING_SIGNATURE) {
      throw new RpcException({ statusCode: 400, message: 'Chỉ có thể chỉnh sửa hợp đồng ở trạng thái bản nháp hoặc chờ ký.' });
    }

    const resolvedRoomId = dto.roomId !== undefined ? dto.roomId : existing.roomId;
    if (providerType === 'PROPERTY_MANAGER' && !resolvedRoomId) {
      throw new RpcException({ statusCode: 400, message: 'Nhà cung cấp quản lý bất động sản bắt buộc phải chọn phòng.' });
    }

    let targetRoom: {
      id: string;
      status?: string;
      roomTypeId?: string | null;
      propertyId?: string | null;
      floorStatus?: string;
      blockStatus?: string;
      propertyStatus?: string;
    } | null = null;

    if (dto.roomId) {
      const rooms = await this.secureRpc.send<Array<{
        id: string;
        status?: string;
        roomTypeId?: string | null;
        propertyId?: string | null;
        floorStatus?: string;
        blockStatus?: string;
        propertyStatus?: string;
      }>>(
        this.catalogClient, { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER }, { providerId, roomIds: [dto.roomId] },
      );
      if (rooms.length !== 1) throw new RpcException({ statusCode: 400, message: 'Phòng không thuộc nhà cung cấp.' });
      targetRoom = rooms[0];
      if (targetRoom.status && targetRoom.status !== 'ACTIVE') {
        throw new RpcException({ statusCode: 400, message: 'Phòng đã chọn không ở trạng thái hoạt động hoặc đang bảo trì.' });
      }
      if (
        (targetRoom.floorStatus && targetRoom.floorStatus !== 'ACTIVE') ||
        (targetRoom.blockStatus && targetRoom.blockStatus !== 'ACTIVE') ||
        (targetRoom.propertyStatus && targetRoom.propertyStatus !== 'ACTIVE')
      ) {
        throw new RpcException({ statusCode: 400, message: 'Bất động sản, khu nhà hoặc tầng của phòng không ở trạng thái hoạt động.' });
      }

      const excludedIds = [contractId, (existing as any).renewedFromContractId].filter(Boolean) as string[];
      const effectiveStartDate = dto.startDate ? new Date(dto.startDate) : existing.startDate;
      const effectiveEndDate = dto.endDate !== undefined
        ? (dto.endDate ? new Date(dto.endDate) : null)
        : existing.endDate;

      const conflictingContract = await this.prisma.contract.findFirst({
        where: {
          providerId,
          roomId: dto.roomId,
          id: { notIn: excludedIds },
          status: {
            in: [
              ContractStatus.DRAFT,
              ContractStatus.PENDING_SIGNATURE,
              ContractStatus.PENDING_PAYMENT,
              ContractStatus.WAIT,
              ContractStatus.ACTIVE,
            ],
          },
          ...(effectiveEndDate ? { startDate: { lt: effectiveEndDate } } : {}),
          ...(effectiveStartDate ? { OR: [{ endDate: null }, { endDate: { gt: effectiveStartDate } }] } : {}),
        },
        select: { id: true, contractNumber: true, status: true },
      });

      if (conflictingContract) {
        throw new RpcException({
          statusCode: 400,
          message: `Phòng này đang được gán cho hợp đồng khác (${conflictingContract.contractNumber}) ở trạng thái ${conflictingContract.status}.`,
        });
      }
    }
    let finalServices = dto.services;
    let resolvedPrices: any[] | undefined;
    if (dto.services !== undefined) {
      const ids = [...new Set(dto.services.map((service) => service.servicePriceId))];
      if (!ids.length || ids.length !== dto.services.length) throw new RpcException({ statusCode: 400, message: 'Dịch vụ hợp đồng không hợp lệ.' });

      // Tự động kiểm tra và thêm các dịch vụ đi kèm bắt buộc từ catalog-service
      try {
        const prices = await this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER },
          { providerId, priceIds: ids },
          10000,
        );
        resolvedPrices = prices || [];

        const currentPriceIds = new Set(ids);
        const resolvedServices = [...dto.services];

        for (const priceItem of prices || []) {
          for (const req of priceItem.service?.requirements || []) {
            const additionalPrice = req.additionalService?.prices?.[0];
            if (additionalPrice && !currentPriceIds.has(additionalPrice.id)) {
              currentPriceIds.add(additionalPrice.id);
              resolvedServices.push({
                servicePriceId: additionalPrice.id,
                quantity: 1,
              });
              this.logger.log(
                `[updateContract] Tự động bổ sung dịch vụ đi kèm bắt buộc: "${req.additionalService.name}" (${additionalPrice.id}) cho dịch vụ "${priceItem.service.name}"`,
              );
            }
          }
        }
        finalServices = resolvedServices;
      } catch (err: any) {
        if (err instanceof RpcException) throw err;
        this.logger.warn(`Could not resolve required accompanying services: ${err?.message || err}`);
      }
    }

    const effectiveRoomIdForValidation = dto.roomId !== undefined ? dto.roomId : existing.roomId;
    if (effectiveRoomIdForValidation) {
      let roomForTypeCheck = targetRoom;
      let pricesForTypeCheck = resolvedPrices;

      if (!pricesForTypeCheck && existing.services?.length) {
        pricesForTypeCheck = await this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER },
          { providerId, priceIds: existing.services.map((s) => s.servicePriceId) },
          10000,
        ).catch(() => []);
      }

      const hasRoomTypeConstraint = Array.isArray(pricesForTypeCheck)
        && pricesForTypeCheck.some((p) => Boolean(p?.service?.roomTypeId));

      if (!roomForTypeCheck && hasRoomTypeConstraint) {
        const rooms = await this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER },
          { providerId, roomIds: [effectiveRoomIdForValidation] },
        ).catch(() => []);
        if (Array.isArray(rooms) && rooms.length === 1) {
          roomForTypeCheck = rooms[0];
        }
      }

      if (roomForTypeCheck && Array.isArray(pricesForTypeCheck) && pricesForTypeCheck.length > 0) {
        this.assertRoomMatchesServiceRoomType(roomForTypeCheck, pricesForTypeCheck);
      }
    }
    if (dto.templateId !== undefined) await this.ensureTemplateAvailable(providerId, dto.templateId);

    const shouldResolveTemplateForTerms =
      (dto.termIds !== undefined && dto.termIds.length > 0) ||
      (dto.termIds === undefined && (finalServices !== undefined || dto.templateId !== undefined) && existing.terms.length > 0);

    let effectiveTemplateForTerms: ContractTemplate | null = null;
    if (shouldResolveTemplateForTerms) {
      const priceIdsForTemplate = (finalServices ?? existing.services).map((s) => s.servicePriceId);
      if (resolvedPrices === undefined && !dto.templateId && priceIdsForTemplate.length > 0) {
        resolvedPrices = await this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER },
          { providerId, priceIds: priceIdsForTemplate },
          10000,
        ).catch(() => []);
      }
      effectiveTemplateForTerms = await this.resolveEffectiveTemplateForContract(providerId, {
        templateId: dto.templateId,
        priceList: resolvedPrices,
      });
    }

    if (dto.termIds !== undefined) {
      await this.validateTermSelection(dto.termIds, effectiveTemplateForTerms);
    }

    let prunedTermIdsOnTemplateChange: string[] | undefined;
    if (dto.termIds === undefined && effectiveTemplateForTerms?.content && existing.terms.length > 0) {
      const remaining = existing.terms
        .filter((item) => {
          const content = item.term?.content;
          if (!content) return true;
          return !findTermOverlapWithTemplate(
            { id: item.termId, content },
            effectiveTemplateForTerms!.content,
          );
        })
        .map((item) => item.termId);

      if (remaining.length !== existing.terms.length) {
        prunedTermIdsOnTemplateChange = remaining;
        this.logger.log(
          `[updateContract] Tự động loại bỏ ${existing.terms.length - remaining.length} điều khoản đã có trong mẫu hợp đồng mới cho ${contractId}`,
        );
      }
    }

    // Kiểm tra xem nội dung hợp đồng có thay đổi hay không so với bản hiện tại
    const normalizeDate = (d: any) => {
      if (!d) return null;
      const dateObj = new Date(d);
      return isNaN(dateObj.getTime()) ? null : dateObj.toISOString().slice(0, 10);
    };

    const isRequestDraft = existing.contractNumber.startsWith('YCDV-') || existing.contractNumber.startsWith('CTR-');
    const roomIdChanged = dto.roomId !== undefined && (dto.roomId || null) !== (existing.roomId || null);
    const startDateChanged = dto.startDate !== undefined && normalizeDate(dto.startDate) !== normalizeDate(existing.startDate);
    const endDateChanged = dto.endDate !== undefined && normalizeDate(dto.endDate) !== normalizeDate(existing.endDate);
    const requireSignatureChanged = dto.requireSignature !== undefined && dto.requireSignature !== existing.requireSignature;
    const templateChanged = dto.templateId !== undefined && (dto.templateId || null) !== ((existing as any).templateId || null);

    let servicesChanged = false;
    if (finalServices !== undefined) {
      if (finalServices.length !== existing.services.length) {
        servicesChanged = true;
      } else {
        const existingMap = new Map(existing.services.map((s) => [s.servicePriceId, Number(s.quantity ?? 1)]));
        servicesChanged = finalServices.some((s) => existingMap.get(s.servicePriceId) !== Number(s.quantity ?? 1));
      }
    }

    let termsChanged = false;
    const effectiveNextTermIds = dto.termIds !== undefined ? dto.termIds : prunedTermIdsOnTemplateChange;
    if (effectiveNextTermIds !== undefined) {
      const newTermIds = [...new Set(effectiveNextTermIds)];
      const existingTermIds = existing.terms.map((t) => t.termId);
      if (newTermIds.length !== existingTermIds.length) {
        termsChanged = true;
      } else {
        const existingSet = new Set(existingTermIds);
        termsChanged = newTermIds.some((id) => !existingSet.has(id));
      }
    }

    const depositAmountChanged = dto.depositAmount !== undefined && Number(dto.depositAmount) !== Number(existing.depositAmount || 0);
    const termsParametersChanged = dto.termsParameters !== undefined && JSON.stringify(dto.termsParameters) !== JSON.stringify(existing.termsParameters || {});

    if (Number(dto.depositAmount ?? existing.depositAmount ?? 0) > 0) {
      await this.assertDepositAllowedForServices(providerId, finalServices ?? existing.services);
    }

    // Thẩm định an toàn tham số hợp đồng theo luật định (PenaltyCapValidatorService)
    if (dto.depositAmount !== undefined || dto.termsParameters !== undefined) {
      const valResult = this.penaltyCapValidator.validateClauseParameters({
        parameters: {
          ...(dto.termsParameters || {}),
          ...(dto.depositAmount !== undefined ? { depositAmount: Number(dto.depositAmount) } : {}),
        },
      });
      if (!valResult.isValid) {
        throw new RpcException({
          statusCode: 400,
          message: valResult.errors.join(' '),
        });
      }
    }

    const hasChanged = isRequestDraft || roomIdChanged || startDateChanged || endDateChanged || requireSignatureChanged || templateChanged || servicesChanged || termsChanged || depositAmountChanged || termsParametersChanged;
    const latestFile = existing.files?.[0];
    const hasExistingSigningFile = Boolean(latestFile) && !(await this.isSigningFileBrokenOrIncomplete(latestFile));

    // Nếu không có bất kỳ thông tin nào thay đổi và đã có sẵn file hợp đồng
    // -> Giữ nguyên file snapshot PDF và giữ nguyên toàn bộ chữ ký số, không bắt ký lại
    if (!hasChanged && hasExistingSigningFile) {
      this.logger.log(`[updateContract] Hợp đồng ${contractId} không có bất kỳ thay đổi nào. Giữ nguyên snapshot PDF và chữ ký số.`);
      return {
        ...existing,
        hasChanges: false,
      } as any;
    }

    const contractNumber = isRequestDraft
      ? await this.generateContractNumber()
      : existing.contractNumber;

    const executeUpdate = async (tx: any) => {
      // P-3: Khóa bi quan row-level lock chống ghi đè/gán trùng phòng đồng thời từ cùng provider (theo dải ngày [startDate, endDate))
      if (dto.roomId) {
        if (typeof tx.$queryRaw === 'function') {
          const effectiveStartParam = dto.startDate
            ? new Date(dto.startDate)
            : (existing.startDate ? new Date(existing.startDate) : null);
          const effectiveEndParam = dto.endDate !== undefined
            ? (dto.endDate ? new Date(dto.endDate) : null)
            : (existing.endDate ? new Date(existing.endDate) : null);

          const lockedConflicting = await tx.$queryRaw<Array<{ id: string; contractNumber: string; status: string }>>`
            SELECT id, "contract_number" AS "contractNumber", status
            FROM contract
            WHERE "provider_id" = ${providerId}::uuid
              AND "room_id" = ${dto.roomId}::uuid
              AND id != ${contractId}::uuid
              AND status IN ('DRAFT', 'PENDING_SIGNATURE', 'PENDING_PAYMENT', 'WAIT', 'ACTIVE')
              AND (${effectiveStartParam}::date IS NULL OR "end_date" IS NULL OR "end_date" > ${effectiveStartParam}::date)
              AND (${effectiveEndParam}::date IS NULL OR "start_date" < ${effectiveEndParam}::date)
            FOR UPDATE
          `;
          if (lockedConflicting && lockedConflicting.length > 0) {
            throw new RpcException({
              statusCode: 400,
              message: `Phòng này đang được gán cho hợp đồng khác (${lockedConflicting[0].contractNumber}) ở trạng thái ${lockedConflicting[0].status}.`,
            });
          }
        }
      }

      const updatedRow = await tx.contract.update({
        where: { id: contractId },
        data: {
          ...(dto.roomId !== undefined && { roomId: dto.roomId }),
          ...(dto.startDate !== undefined && { startDate: this.toUtcDateOnly(dto.startDate) }),
          ...(dto.endDate !== undefined && { endDate: dto.endDate ? new Date(dto.endDate) : null }),
          ...(dto.requireSignature !== undefined && { requireSignature: dto.requireSignature }),
          ...(contractNumber !== existing.contractNumber && { contractNumber }),
          revision: { increment: 1 },
          updatedAt: new Date(),
          ...(finalServices !== undefined && {
            services: {
              deleteMany: {},
              create: finalServices.map((service) => ({
                servicePriceId: service.servicePriceId,
                quantity: service.quantity ?? 1,
                createdAt: new Date(),
              })),
            },
          }),
          ...(effectiveNextTermIds !== undefined && {
            terms: {
              deleteMany: {},
              create: effectiveNextTermIds.map((termId, idx) => ({
                termId,
                createdAt: new Date(Date.now() + idx),
              })),
            },
          }),
          ...(dto.depositAmount !== undefined && { depositAmount: dto.depositAmount }),
          ...(dto.termsParameters !== undefined && { termsParameters: dto.termsParameters }),
        },
        include: { services: true, terms: { include: { term: true } }, files: { orderBy: { id: 'desc' }, take: 1 } },
      });
      await this.syncProducer?.enqueueContractSynced(tx, updatedRow, updatedRow.services);
      return updatedRow;
    };

    const updated = typeof this.prisma.$transaction === 'function'
      ? await this.prisma.$transaction(executeUpdate, {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 10000,
      })
      : await executeUpdate(this.prisma);

    // Khi có thay đổi thực sự: Tự động tạo file PDF snapshot và băm SHA-256 mới
    const hasServicesAfterUpdate =
      (finalServices !== undefined && finalServices.length > 0) ||
      (Array.isArray(updated?.services) && updated.services.length > 0);
    if (hasServicesAfterUpdate) {
      try {
        const file = await this.createSigningFile(providerId, contractId, updated);
        return {
          ...updated,
          hasChanges: true,
          files: file ? [file] : updated.files,
        } as any;
      } catch (err: any) {
        this.logger.error(`Error finalizing contract PDF snapshot: ${err?.message || err}`);
        try {
          await this.prisma.contractFile?.updateMany?.({
            where: { contractId },
            data: { hashContract: null },
          });
        } catch (invalidateErr: any) {
          this.logger.warn(`Failed to invalidate stale contract file hash for ${contractId}: ${invalidateErr?.message || invalidateErr}`);
        }
      }
    }

    return {
      ...updated,
      hasChanges: true,
    } as any;
  }

  /**
   * Transitions a contract to PENDING_SIGNATURE or ACTIVE depending on requireSignature.
   * Generates real PDF snapshot and computes cryptographic SHA-256 hash.
   */
  async sendContract(providerId: string, contractId: string): Promise<Contract> {
    this.logger.log(`Sending contract: ${contractId}`);
    await this.assertProviderNotRestricted(providerId);
    const existing = await this.prisma.contract.findFirst({
      where: { id: contractId, providerId },
      include: {
        services: true,
        terms: { include: { term: true } },
        files: { orderBy: { id: 'desc' }, take: 1 },
      },
    });

    if (!existing) throw new RpcException({ statusCode: 404, message: 'Contract not found' });
    if (existing.status !== ContractStatus.DRAFT) {
      throw new RpcException({ statusCode: 400, message: 'Invalid status for send' });
    }
    const isRequestDraft = existing.contractNumber.startsWith('YCDV-') || existing.contractNumber.startsWith('CTR-');
    if (isRequestDraft) {
      throw new RpcException({ statusCode: 400, message: 'Cần hoàn thiện bản nháp trước khi gửi hợp đồng.' });
    }

    const servicesCount = await this.prisma.contractService.count({ where: { contractId } });
    if (servicesCount === 0) {
      throw new RpcException({ statusCode: 400, message: 'Hợp đồng chưa có dịch vụ nào. Vui lòng hoàn thiện bản nháp trước khi gửi.' });
    }

    // Kiểm tra và xử lý file ký hợp đồng
    let file = await this.prisma.contractFile.findFirst({
      where: { contractId, contract: { providerId } },
      orderBy: { id: 'desc' },
    });

    const needsRegenerateFile = await this.isSigningFileBrokenOrIncomplete(file);

    if (existing.requireSignature) {
      if (needsRegenerateFile) {
        // Chỉ tạo lại snapshot khi thiếu file, thiếu hash, hoặc URL không thể tải (storage cũ / 401).
        file = await this.createSigningFile(providerId, contractId, existing);
      }
      // Kiểm tra chữ ký của Provider qua signature-service
      const verification = await this.secureRpc.send<any>(
        this.signatureClient,
        { cmd: CustomerPatterns.VERIFY_CONTRACT },
        { contractFileId: file.id },
        15000,
      ).catch((err) => {
        this.logger.warn(`Could not verify contract signatures: ${err?.message || err}`);
        return null;
      });

      if (!verification?.providerSigned) {
        throw new RpcException({
          statusCode: 400,
          message: 'Hợp đồng này yêu cầu chữ ký điện tử. Nhà cung cấp phải ký hợp đồng trước khi gửi cho khách hàng.',
        });
      }
    } else if (needsRegenerateFile) {
      await this.createSigningFile(providerId, contractId, existing);
    }

    const nextStatus = ContractStatus.PENDING_SIGNATURE;

    const contract = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.contract.update({
        where: { id: contractId },
        data: { status: nextStatus, updatedAt: new Date(), revision: { increment: 1 } },
        include: { services: true, terms: true, files: true }
      });

      await this.outboxService.publishLocal(tx, {
        aggregateType: 'Contract',
        aggregateId: updated.id,
        aggregateRevision: updated.revision,
        eventType: ContractEventPatterns.SENT_FOR_SIGNING,
        payload: {
          contractId: updated.id,
          contractNumber: updated.contractNumber,
          providerId: updated.providerId,
          customerId: updated.customerId,
          roomId: updated.roomId,
          requireSignature: updated.requireSignature,
          status: nextStatus,
        },
      });

      if (this.syncProducer && updated) {
        await this.syncProducer.enqueueContractSynced(tx, updated, updated.services);
      }

      return updated;
    });

    void this.dispatchInAppNotificationCommand(
      contractId,
      {
        userId: contract.customerId,
        providerId,
        title: existing.requireSignature
          ? 'Nhà cung cấp đã ký và gửi hợp đồng'
          : 'Nhà cung cấp đã gửi hợp đồng dịch vụ',
        content: existing.requireSignature
          ? `Nhà cung cấp đã hoàn thiện và ký hợp đồng. Số hợp đồng: ${contract.contractNumber}. Vui lòng kiểm tra và ký hợp đồng.`
          : `Nhà cung cấp đã hoàn thiện hợp đồng. Số hợp đồng: ${contract.contractNumber}. Vui lòng kiểm tra và xác nhận điều khoản hợp đồng.`,
      },
      `send:${contractId}:${contract.revision ?? 1}`,
    ).catch((err) => {
      this.logger.warn(`Notification Service offline, bỏ qua thông báo in-app gửi hợp đồng: ${err?.message || err}`);
    });

    this.contractRealtime.emitStatusChanged({
      contractId,
      status: nextStatus,
      recipientUserIds: [providerId, contract.customerId],
    });

    return contract;
  }

  /**
   * Checks whether a ContractFile record is missing, incomplete, pointing to legacy storage,
   * or referencing a restricted/unavailable Cloudinary asset.
   */
  private async isSigningFileBrokenOrIncomplete(
    file?: { pdfUrl?: string | null; hashContract?: string | null } | null,
  ): Promise<boolean> {
    if (!file || !file.pdfUrl || !file.hashContract) {
      return true;
    }
    if (file.pdfUrl.includes('storage.servicehub.vn')) {
      return true;
    }
    if (file.pdfUrl.startsWith('data:application/pdf;base64,')) {
      return file.pdfUrl.slice('data:application/pdf;base64,'.length).length === 0;
    }
    if (file.pdfUrl.includes('res.cloudinary.com')) {
      try {
        const response = await fetch(file.pdfUrl, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
        return !response.ok;
      } catch {
        // Avoid invalidating existing signed files on transient network timeouts.
        return false;
      }
    }
    return false;
  }

  async findSigningFile(providerId: string, contractId: string) {
    const file = await this.prisma.contractFile.findFirst({
      where: { contractId, contract: { providerId } },
      orderBy: { id: 'desc' },
      select: { id: true, pdfUrl: true, hashContract: true },
    });
    if (await this.isSigningFileBrokenOrIncomplete(file)) {
      const existing = await this.prisma.contract.findFirst({
        where: { id: contractId, providerId },
        include: { services: true, terms: { include: { term: true } }, files: { orderBy: { id: 'desc' }, take: 1 } },
      });
      if (!existing) throw new RpcException({ statusCode: 404, message: 'Contract not found' });
      const created = await this.createSigningFile(providerId, contractId, existing);
      return { id: created.id, pdfUrl: created.pdfUrl, hashContract: created.hashContract };
    }
    return file;
  }

  private async createSigningFile(providerId: string, contractId: string, existingContract?: any) {
    const hasRequiredRelations =
      existingContract &&
      Array.isArray(existingContract.services) &&
      Array.isArray(existingContract.terms) &&
      existingContract.terms.every((t: any) => t?.term !== undefined);

    const contract = hasRequiredRelations
      ? existingContract
      : await this.prisma.contract.findFirst({
          where: { id: contractId, providerId },
          include: { services: true, terms: { include: { term: true } }, files: { orderBy: { id: 'desc' }, take: 1 } },
        });
    if (!contract) throw new RpcException({ statusCode: 404, message: 'Contract not found' });

    // 1. Chạy song song các RPC calls để tải đầy đủ thông tin bên A, bên B, phòng và giá dịch vụ
    const priceIds = contract.services.map((s) => s.servicePriceId);
    const [priceList, providerInfo, customerBatch, customerDetail, rooms] = await Promise.all([
      priceIds.length > 0
        ? this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER },
          { providerId, priceIds },
          20000,
        ).catch((err) => {
          this.logger.warn(`Could not load price info via findForProvider: ${err?.message || err}`);
          return [];
        })
        : Promise.resolve([]),
      this.secureRpc.send<any>(
        this.identityClient,
        { cmd: ProviderIdentityPatterns.GET_BY_ID },
        providerId,
        20000,
      ).catch((err) => {
        this.logger.warn(`Could not fetch provider profile: ${err?.message || err}`);
        return {};
      }),
      this.secureRpc.send<any[]>(
        this.identityClient,
        { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
        { identityIds: [contract.customerId] },
        20000,
      ).catch((err) => {
        this.logger.warn(`Could not fetch customer identity batch: ${err?.message || err}`);
        return [];
      }),
      this.secureRpc.send<any>(
        this.identityClient,
        { cmd: CustomerPatterns.GET_CUSTOMER_INFORMATION },
        { customerId: contract.customerId },
        20000,
      ).catch((err) => {
        this.logger.warn(`Could not fetch customer info: ${err?.message || err}`);
        return {};
      }),
      contract.roomId
        ? this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER },
          { providerId, roomIds: [contract.roomId] },
          20000,
        ).catch((err) => {
          this.logger.warn(`Could not fetch room info: ${err?.message || err}`);
          return [];
        })
        : Promise.resolve([]),
    ]);

    const customerIdentity = Array.isArray(customerBatch) && customerBatch.length > 0 ? customerBatch[0] : null;

    const priceMap = new Map((priceList || []).map((p: any) => [p.id, p]));

    const serviceItems: Array<{
      name: string;
      quantity: number | string;
      unitPrice: number | string;
      totalPrice: number | string;
      serviceType?: string | null;
      contractTemplateId?: string | null;
    }> = [];
    let totalMonthlyPrice = 0;

    contract.services.forEach((s) => {
      const priceInfo = priceMap.get(s.servicePriceId);
      const qty = s.quantity ? Number(s.quantity) : 1;
      const unitPrice = Number(priceInfo?.price || 0);
      const lineTotal = unitPrice * qty;
      totalMonthlyPrice += lineTotal;
      serviceItems.push({
        name: priceInfo?.service?.name || 'Dịch vụ',
        quantity: qty,
        unitPrice,
        totalPrice: lineTotal,
        serviceType: priceInfo?.service?.serviceType,
        contractTemplateId: priceInfo?.service?.contractTemplateId,
      });
    });

    const roomInfo = rooms && rooms.length > 0 ? {
      roomNumber: rooms[0].roomNumber || rooms[0].name,
      propertyName: rooms[0].property?.propertyName || rooms[0].propertyName,
      address: rooms[0].property?.address || rooms[0].address,
    } : null;

    // 2. Xác định ContractTemplate được gán cho dịch vụ hoặc mặc định theo loại
    const templateId =
      serviceItems.find((s) => s.serviceType !== 'ADDITION' && s.contractTemplateId)?.contractTemplateId ||
      serviceItems.find((s) => s.contractTemplateId)?.contractTemplateId;
    let template: any = null;
    if (templateId) {
      template = await this.prisma.contractTemplate.findUnique({ where: { id: templateId } });
    }
    if (!template) {
      if (contract.roomId) {
        template = await this.prisma.contractTemplate.findFirst({
          where: {
            OR: [
              { name: { contains: 'nhà ở', mode: 'insensitive' } },
              { name: { contains: 'thuê', mode: 'insensitive' } },
            ],
            status: 'ACTIVE',
          },
        });
      } else {
        template = await this.prisma.contractTemplate.findFirst({
          where: {
            OR: [
              { name: { contains: 'dịch vụ', mode: 'insensitive' } },
            ],
            status: 'ACTIVE',
          },
        });
      }
      if (!template) {
        template = await this.prisma.contractTemplate.findFirst({ where: { status: 'ACTIVE' } });
      }
    }

    // 6. Render file PDF thực sự theo template JSON và dữ liệu động
    const pdfBuffer = await this.pdfRenderer.renderContractPdf({
      contract: {
        id: contract.id,
        contractNumber: contract.contractNumber,
        startDate: contract.startDate,
        endDate: contract.endDate,
        requireSignature: contract.requireSignature,
        roomId: contract.roomId,
        status: contract.status,
        createdAt: contract.createdAt,
        updatedAt: contract.updatedAt,
        signedAt: contract.signedAt,
      },
      template: template ? {
        id: template.id,
        name: template.name,
        content: template.content,
      } : null,
      provider: {
        id: providerId,
        name: providerInfo?.companyName || providerInfo?.providerName || 'Nhà cung cấp',
        businessType: providerInfo?.businessType,
        companyName: providerInfo?.companyName,
        taxCode: providerInfo?.taxCode || providerInfo?.businessLicenseNumber,
        businessLicenseNumber: providerInfo?.businessLicenseNumber,
        representativeName: providerInfo?.representativeName,
        representativePosition: providerInfo?.representativePosition,
        address: providerInfo?.address,
        phone: providerInfo?.phone,
        email: providerInfo?.email,
        accountNumber: providerInfo?.accountNumber,
        bankName: providerInfo?.bankName,
      },
      customer: {
        id: contract.customerId,
        name:
          customerIdentity?.fullName ||
          customerDetail?.personalInfo?.fullName ||
          customerDetail?.fullName ||
          customerIdentity?.phone ||
          customerDetail?.contactInfo?.phone ||
          customerIdentity?.email ||
          customerDetail?.contactInfo?.email ||
          'Khách hàng',
        cccd:
          customerIdentity?.cccd ||
          customerIdentity?.documentNumber ||
          customerDetail?.identityVerification?.documentNumber ||
          customerDetail?.personalInfo?.documentNumber ||
          customerDetail?.cccd ||
          '',
        address:
          customerIdentity?.address ||
          customerIdentity?.placeOfResidence ||
          customerDetail?.personalInfo?.permanentAddress ||
          customerDetail?.address ||
          '',
        phone:
          customerIdentity?.phone ||
          customerDetail?.contactInfo?.phone ||
          customerDetail?.phone ||
          '',
        email:
          customerIdentity?.email ||
          customerDetail?.contactInfo?.email ||
          customerDetail?.email ||
          '',
      },
      services: serviceItems,
      terms: this.sortContractTermEntries(contract.terms || [])
        .filter((item): item is { term: { id: string; content: string } } => Boolean(item?.term?.id && item?.term?.content))
        .map((item) => ({ id: item.term.id, content: item.term.content })),
      room: roomInfo,
      totalMonthlyPrice,
      depositAmount: (contract as any).depositAmount ? Number((contract as any).depositAmount) : 0,
      termsParameters: (contract as any).termsParameters || null,
    });

    // 7. Tính mã băm cryptographic SHA-256 trên buffer file PDF thật sự
    const hashContract = createHash('sha256').update(pdfBuffer).digest('hex');

    // 8. Định dạng tên file theo tiêu chuẩn hợp đồng điện tử thông dụng: HopDong_[SoHopDong]_[TenKhachHang].pdf
    const safeContractNumber = (contract.contractNumber || 'HD').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeCustomerName = (
      customerIdentity?.fullName ||
      customerDetail?.personalInfo?.fullName ||
      customerDetail?.fullName ||
      ''
    )
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .replace(/[^a-zA-Z0-9]/g, '_')
      .replace(/_+/g, '_')
      .trim();

    const standardFileName = safeCustomerName
      ? `HopDong_${safeContractNumber}_${safeCustomerName}.pdf`
      : `HopDong_${safeContractNumber}.pdf`;

    const pdfUrl = await this.uploadContractSnapshot(standardFileName, pdfBuffer);

    // 9. Lưu bản ghi ContractFile
    // Luôn cập nhật bản ghi mới nhất một cách xác định; quan hệ files không có thứ tự mặc định.
    const existingFile = await this.prisma.contractFile.findFirst({
      where: { contractId },
      orderBy: { id: 'desc' },
    });

    if (existingFile) {
      return this.runInTx(async (tx) => {
        const updatedFile = await tx.contractFile.update({
          where: { id: existingFile.id },
          data: { pdfUrl, hashContract, revision: { increment: 1 } },
        });
        if (this.syncProducer && updatedFile) {
          await this.syncProducer.enqueueContractFileSynced(tx, updatedFile);
        }
        return updatedFile;
      });
    }

    return this.runInTx(async (tx) => {
      const createdFile = await tx.contractFile.create({ data: { contractId, pdfUrl, hashContract } });
      if (this.syncProducer && createdFile) {
        await this.syncProducer.enqueueContractFileSynced(tx, createdFile);
      }
      return createdFile;
    });
  }

  private async uploadContractSnapshot(contractFileName: string, content: Buffer): Promise<string> {
    const creds = this.getCloudinaryCredentials();
    if (creds) {
      try {
        const { cloudName, apiKey, apiSecret } = creds;
        const timestamp = Math.floor(Date.now() / 1000);
        const nameWithoutExt = contractFileName.replace(/\.pdf$/i, '');
        const publicId = `servicehub/contracts/${nameWithoutExt}-${timestamp}.pdf`;
        const signature = createHash('sha1').update(`public_id=${publicId}&timestamp=${timestamp}${apiSecret}`).digest('hex');
        const form = new FormData();
        form.set('file', new Blob([Uint8Array.from(content)], { type: 'application/pdf' }), contractFileName);
        form.set('public_id', publicId);
        form.set('timestamp', String(timestamp));
        form.set('api_key', apiKey);
        form.set('signature', signature);
        form.set('resource_type', 'raw');

        const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/raw/upload`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(10000),
        });
        if (response.ok) {
          const payload = await response.json() as { secure_url?: string };
          if (payload.secure_url) {
            try {
              const testDelivery = await fetch(payload.secure_url, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
              if (testDelivery.ok) {
                return payload.secure_url;
              }
              this.logger.warn(`Cloudinary raw file delivery returned status ${testDelivery.status} (raw/PDF delivery restricted), falling back to Data URI`);
            } catch {
              this.logger.warn(`Cloudinary raw file delivery check failed, falling back to Data URI`);
            }
          }
        } else {
          this.logger.warn(`Cloudinary upload returned status ${response.status}, falling back to Data URI`);
        }
      } catch (err: any) {
        this.logger.warn(`Cloudinary upload failed: ${err?.message || err}, falling back to Data URI`);
      }
    }
    // Fallback: return base64 Data URI for the generated PDF document
    return `data:application/pdf;base64,${content.toString('base64')}`;
  }

  private getCloudinaryCredentials(): { cloudName: string; apiKey: string; apiSecret: string } | null {
    const cloudinaryUrl = this.configService.get<string>('CLOUDINARY_URL');
    if (!cloudinaryUrl) {
      return null;
    }

    try {
      const parsed = new URL(cloudinaryUrl);
      if (parsed.protocol !== 'cloudinary:' || !parsed.hostname || !parsed.username || !parsed.password) {
        return null;
      }

      return {
        cloudName: parsed.hostname,
        apiKey: decodeURIComponent(parsed.username),
        apiSecret: decodeURIComponent(parsed.password),
      };
    } catch {
      return null;
    }
  }

  /**
   * Transitions a contract from PENDING_SIGNATURE back to DRAFT.
   */
  async revokeContract(providerId: string, contractId: string, reason?: string): Promise<Contract> {
    this.logger.log(`Revoking contract: ${contractId}. Reason: ${reason}`);
    const existing = await this.prisma.contract.findFirst({ where: { id: contractId, providerId } });

    if (!existing) throw new RpcException({ statusCode: 404, message: 'Contract not found' });
    if (existing.status !== ContractStatus.PENDING_SIGNATURE) {
      throw new RpcException({ statusCode: 400, message: 'Invalid status for revoke' });
    }

    const updated = await this.runInTx(async (tx) => {
      const next = await tx.contract.update({
        where: { id: contractId },
        data: { status: ContractStatus.DRAFT, revision: { increment: 1 }, updatedAt: new Date() },
      });
      if (this.syncProducer && next) {
        await this.syncProducer.enqueueContractSynced(tx, next);
      }
      return next;
    });

    this.contractRealtime.emitStatusChanged({
      contractId,
      status: ContractStatus.DRAFT,
      recipientUserIds: [providerId, existing.customerId],
    });

    return updated;
  }

  /**
   * Cancels a contract regardless of its state.
   */
  async cancelContract(providerId: string, contractId: string, reason?: string): Promise<Contract> {
    this.logger.log(`Cancelling contract: ${contractId}. Reason: ${reason}`);
    const normalizedReason = reason?.trim();
    if (!normalizedReason) {
      throw new RpcException({ statusCode: 400, message: 'Vui lòng nhập lý do từ chối cung cấp dịch vụ.' });
    }
    if (normalizedReason.length > 2000) {
      throw new RpcException({ statusCode: 400, message: 'Lý do từ chối không được vượt quá 2000 ký tự.' });
    }
    const existing = await this.prisma.contract.findFirst({ where: { id: contractId, providerId } });
    if (!existing) throw new RpcException({ statusCode: 404, message: 'Contract not found' });
    if (existing.status !== ContractStatus.DRAFT) {
      throw new RpcException({ statusCode: 400, message: 'Chỉ có thể từ chối yêu cầu dịch vụ đang ở trạng thái nháp.' });
    }

    const contract = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const existingRenewedFromId = (existing as any).renewedFromContractId ?? null;
      const mergedTermsParameters =
        existingRenewedFromId
          ? {
              ...((existing.termsParameters as Record<string, any>) || {}),
              cancelledRenewedFromContractId: existingRenewedFromId,
            }
          : undefined;

      const updated = await tx.contract.update({
        where: { id: contractId },
        data: {
          status: ContractStatus.CANCELLED,
          updatedAt: now,
          revision: { increment: 1 },
          ...(existingRenewedFromId
            ? {
                renewedFromContractId: null,
                termsParameters: mergedTermsParameters,
              }
            : {}),
        },
      });

      if (tx.contractRenewalRequest?.updateMany) {
        await tx.contractRenewalRequest.updateMany({
          where: {
            contractId,
            status: RenewalRequestStatus.PENDING,
          },
          data: {
            status: RenewalRequestStatus.CANCELLED,
            reviewedAt: now,
            decisionNote: 'Hợp đồng gốc đã bị hủy.',
          },
        });
      }
      if (this.syncProducer && updated) {
        await this.syncProducer.enqueueContractSynced(tx, updated);
      }

      await this.outboxService.publishLocal(tx, {
        aggregateType: 'Contract',
        aggregateId: updated.id,
        aggregateRevision: updated.revision,
        eventType: ContractEventPatterns.CANCELLED,
        payload: {
          contractId: updated.id,
          contractNumber: updated.contractNumber,
          providerId: updated.providerId,
          customerId: updated.customerId,
          roomId: updated.roomId,
          reason: normalizedReason,
        },
      });

      return updated;
    });
    void this.dispatchInAppNotificationCommand(
      contractId,
      {
        userId: contract.customerId,
        providerId,
        title: 'Nhà cung cấp từ chối cung cấp dịch vụ',
        content: `Yêu cầu dịch vụ ${contract.contractNumber} đã bị từ chối. Lý do: ${normalizedReason}`,
      },
      `cancel:${contractId}:${contract.revision ?? 1}`,
    ).catch((err) => {
      this.logger.warn(`Notification Service offline, bỏ qua thông báo từ chối dịch vụ: ${err?.message || err}`);
    });

    this.contractRealtime.emitStatusChanged({
      contractId,
      status: ContractStatus.CANCELLED,
      recipientUserIds: [providerId, contract.customerId],
    });

    return contract;
  }

  /** Enriches an entire page with bounded, provider-scoped RPC calls. */
  private async enrichContractsData(
    contracts: ContractWithRelations[],
    preloadedIdentities?: any[],
  ): Promise<EnrichedContract[]> {
    if (contracts.length === 0) return [];

    const providerId = contracts[0].providerId;
    const customerIds = [...new Set(contracts.map((contract) => contract.customerId))];
    const roomIds = [...new Set(contracts.flatMap((contract) => contract.roomId ? [contract.roomId] : []))];
    const priceIds = [...new Set(contracts.flatMap((contract) => contract.services.map((service) => service.servicePriceId)))];

    const preloadedMap = new Map((preloadedIdentities || []).map((id: any) => [id.id, id]));
    const missingCustomerIds = customerIds.filter((id) => !preloadedMap.has(id));

    const [fetchedIdentities, rooms, prices] = await Promise.all([
      missingCustomerIds.length > 0
        ? this.secureRpc.send<any[]>(
          this.identityClient,
          { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
          { identityIds: missingCustomerIds },
        ).catch(() => [])
        : [],
      roomIds.length > 0 ? this.resolveProviderRooms(providerId, roomIds) : [],
      priceIds.length > 0 ? this.resolveProviderCatalogPrices(providerId, priceIds) : [],
    ]);
    const identitiesById = new Map<string, any>([
      ...preloadedMap.entries(),
      ...(fetchedIdentities || []).map((identity: any) => [identity.id, identity] as const),
    ]);
    const roomsById = new Map((rooms || []).map((room) => [room.id, room] as const));
    const pricesById = new Map((prices || []).map((price) => [price.id, price] as const));

    return contracts.map((contract) => {
      const customer = identitiesById.get(contract.customerId);
      const room = contract.roomId ? roomsById.get(contract.roomId) : undefined;
      return {
        ...contract,
        renewedToContract: (contract as any).renewedToContract ?? (contract as any).renewedToContracts?.[0] ?? null,
        customerName: customer?.fullName || customer?.email || customer?.phone || 'Khách hàng',
        customerPhone: customer?.phone || '',
        customerCccd: customer?.cccd || customer?.documentNumber || '',
        customerAddress: customer?.address || customer?.placeOfResidence || '',
        customerEmail: customer?.email || '',
        roomName: room?.roomNumber || (contract.roomId ? 'Chưa xếp phòng' : null),
        services: contract.services.map((service) => {
          const price = pricesById.get(service.servicePriceId);
          return {
            ...service,
            serviceName: price?.service?.name || 'Chưa có tên dịch vụ',
            price: Number(price?.price ?? 0),
          };
        }),
        terms: this.sortContractTermEntries(contract.terms || [])
          .map((item) => item.term)
          .filter((term): term is Term => term !== null && term !== undefined),
      } as EnrichedContract;
    });
  }

  /**
   * Finds contracts based on query parameters.
   */
  async findContracts(query: ContractQueryPayload): Promise<EnrichedContract[]> {
    this.logger.log(`Fetching contracts with query: ${JSON.stringify(query)}`);
    const { providerId, status, page = 1, limit = 500 } = query;
    const contracts = await this.prisma.contract.findMany({
      where: {
        providerId,
        ...(status ? { status: status as ContractStatus } : {})
      },
      orderBy: { createdAt: 'desc' },
      take: Number(limit),
      skip: (Number(page) - 1) * Number(limit),
      include: {
        services: true,
        terms: { include: { term: true } },
        files: { orderBy: { id: 'desc' }, take: 1 },
        renewedFromContract: { select: { id: true, contractNumber: true, status: true, startDate: true, endDate: true } },
        renewedToContracts: { take: 1, orderBy: { createdAt: 'desc' }, select: { id: true, contractNumber: true, status: true, startDate: true, endDate: true } },
        renewalRequests: { orderBy: { createdAt: 'desc' }, take: 5 },
      }
    });

    return this.enrichContractsData(contracts as ContractWithRelations[]);
  }

  /**
   * Lightweight provider-scoped search across all contracts (not capped to recent N rows).
   */
  async searchContracts(payload: { providerId: string; query: string; limit?: number }) {
    const providerId = payload.providerId;
    const rawQuery = (payload.query || '').trim();
    const boundedLimit = Math.min(Math.max(Number(payload.limit) || 10, 1), 20);

    if (!rawQuery) {
      return this.prisma.contract.findMany({
        where: { providerId },
        orderBy: { createdAt: 'desc' },
        take: boundedLimit,
        include: {
          services: true,
          terms: { include: { term: true } },
        },
      });
    }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawQuery);

    const directMatches = await this.prisma.contract.findMany({
      where: {
        providerId,
        OR: [
          { contractNumber: { contains: rawQuery, mode: 'insensitive' } },
          ...(isUuid ? [{ id: rawQuery }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: boundedLimit,
      include: {
        services: true,
        terms: { include: { term: true } },
      },
    });

    const combinedMap = new Map(directMatches.map((c) => [c.id, c]));

    // Collect customer IDs for direct matches or, if room for more matches, search provider customers by name/phone/email
    let preloadedIdentities: CustomerIdentity[] = [];
    if (combinedMap.size < boundedLimit && rawQuery.length >= 2) {
      const distinctCustomers = await this.prisma.contract.findMany({
        where: { providerId },
        distinct: ['customerId'],
        orderBy: { createdAt: 'desc' },
        take: 150,
        select: { customerId: true },
      });
      const candidateCustomerIds = [
        ...new Set([
          ...directMatches.map((c) => c.customerId),
          ...distinctCustomers.map((c) => c.customerId),
        ].filter(Boolean)),
      ];

      if (candidateCustomerIds.length > 0) {
        const chunks: string[][] = [];
        for (let i = 0; i < candidateCustomerIds.length; i += 100) {
          chunks.push(candidateCustomerIds.slice(i, i + 100));
        }
        const batchResults = await Promise.all(
          chunks.map((chunk) =>
            this.secureRpc
              .send<CustomerIdentity[]>(
                this.identityClient,
                { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
                { identityIds: chunk },
                5000,
              )
              .catch(() => []),
          ),
        );
        preloadedIdentities = batchResults.flat();
        const identities = preloadedIdentities;

        const normalizeVn = (s: string) =>
          s
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/đ/g, 'd')
            .replace(/Đ/g, 'D')
            .toLowerCase();

        const normalizedQuery = normalizeVn(rawQuery);
        const matchedCustomerIds = identities
          .filter((id) => {
            const normName = normalizeVn(id.fullName || '');
            const normPhone = normalizeVn(id.phone || '');
            const normEmail = normalizeVn(id.email || '');

            const nameWords = normName.split(/\s+/).filter(Boolean);
            const matchesWords =
              nameWords.length >= 2 &&
              (normalizedQuery.includes(nameWords.slice(-2).join(' ')) ||
                normalizedQuery.includes(nameWords.slice(1).join(' ')));

            const matchesName =
              normName.length >= 2 &&
              (normName.includes(normalizedQuery) ||
                normalizedQuery.includes(normName) ||
                matchesWords ||
                (normName.length >= 4 && normalizedQuery.includes(normName.slice(1))));

            const matchesPhone =
              normPhone.length >= 4 &&
              (normPhone.includes(normalizedQuery) || normalizedQuery.includes(normPhone));

            const matchesEmail =
              normEmail.length >= 4 &&
              (normEmail.includes(normalizedQuery) || normalizedQuery.includes(normEmail));

            return matchesName || matchesPhone || matchesEmail;
          })
          .map((id) => id.id);

        if (matchedCustomerIds.length > 0) {
          const customerContracts = await this.prisma.contract.findMany({
            where: { providerId, customerId: { in: matchedCustomerIds } },
            orderBy: { createdAt: 'desc' },
            take: boundedLimit,
            include: {
              services: true,
              terms: { include: { term: true } },
            },
          });
          for (const c of customerContracts) {
            if (!combinedMap.has(c.id)) combinedMap.set(c.id, c);
          }
        }
      }
    }

    const contractsToEnrich = [...combinedMap.values()].slice(0, boundedLimit) as ContractWithRelations[];
    return this.enrichContractsData(contractsToEnrich, preloadedIdentities);
  }

  /**
   * Retrieves a specific contract and enriches it.
   */
  async findOneContract(providerId: string, contractId: string): Promise<EnrichedContract & { signaturesStatus?: any; pendingRenewalRequest?: any; invoiceSettlementSummary?: InvoiceSettlementSummary | null }> {
    this.logger.log(`Fetching contract details for ID: ${contractId}`);
    const contract = await this.prisma.contract.findFirst({
      where: { id: contractId, providerId },
      include: {
        services: true,
        terms: { include: { term: true } },
        files: { orderBy: { id: 'desc' }, take: 1 },
        renewedFromContract: { select: { id: true, contractNumber: true, status: true, startDate: true, endDate: true } },
        renewedToContracts: { take: 1, orderBy: { createdAt: 'desc' }, select: { id: true, contractNumber: true, status: true, startDate: true, endDate: true } },
        renewalRequests: { orderBy: { createdAt: 'desc' }, take: 10 },
      }
    });

    if (!contract) throw new RpcException({ statusCode: 404, message: 'Contract not found' });

    const enriched = (await this.enrichContractsData([contract as ContractWithRelations]))[0] as EnrichedContract & {
      pendingRenewalRequest?: any;
      invoiceSettlementSummary?: InvoiceSettlementSummary | null;
    };

    const pendingRenewalRequest =
      (contract as any).renewalRequests?.find((req: any) => req.status === RenewalRequestStatus.PENDING) ?? null;
    enriched.pendingRenewalRequest = pendingRenewalRequest;

    const shouldFetchSettlementSummary =
      Boolean(pendingRenewalRequest) ||
      (contract.status === ContractStatus.ACTIVE && Boolean(contract.endDate)) ||
      contract.status === ContractStatus.EXPIRED;
    enriched.invoiceSettlementSummary = shouldFetchSettlementSummary
      ? await this.getCustomerInvoiceSettlementSummarySafe(providerId, contract.customerId, contract.id)
      : null;

    if (contract.requireSignature && contract.files?.[0]?.id) {
      try {
        const verifyResult = await this.secureRpc.send<any>(
          this.signatureClient,
          { cmd: CustomerPatterns.VERIFY_CONTRACT },
          { contractFileId: contract.files[0].id },
          10000,
        );
        return {
          ...enriched,
          signaturesStatus: {
            providerSigned: !!verifyResult?.providerSigned,
            customerSigned: !!verifyResult?.customerSigned,
            fullySigned: !!verifyResult?.fullySigned,
            providerSignedAt: verifyResult?.provider?.signedAt ?? null,
            customerSignedAt: verifyResult?.customer?.[0]?.signedAt ?? null,
          },
        };
      } catch (err: any) {
        this.logger.warn(`Could not verify contract signatures for contract ${contractId}: ${err?.message || err}`);
      }
    }

    return enriched;
  }

  async findDraftByRequestNumber(providerId: string, contractNumber: string): Promise<EnrichedContract> {
    const contract = await this.prisma.contract.findFirst({
      where: { providerId, contractNumber, status: ContractStatus.DRAFT },
      include: { services: true, terms: { include: { term: true } }, files: { orderBy: { id: 'desc' }, take: 1 } },
    });
    if (!contract) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy yêu cầu dịch vụ.' });
    return (await this.enrichContractsData([contract]))[0];
  }

  /**
   * Retrieves all templates for a provider.
   */
  async findTemplates(providerId: string): Promise<ContractTemplate[]> {
    return this.prisma.contractTemplate.findMany({
      where: {
        OR: [{ providerId }, { providerId: null }],
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Retrieves a specific template.
   */
  async findTemplate(providerId: string, templateId: string): Promise<ContractTemplate> {
    const template = await this.prisma.contractTemplate.findFirst({
      where: {
        id: templateId,
        OR: [{ providerId }, { providerId: null }],
      }
    });
    if (!template) throw new RpcException({ statusCode: 404, message: 'Template not found' });
    return template;
  }

  private async ensureTemplateAvailable(providerId: string, templateId: string): Promise<void> {
    const template = await this.prisma.contractTemplate.findFirst({
      where: { id: templateId, OR: [{ providerId }, { providerId: null }] },
      select: { id: true },
    });
    if (!template) throw new RpcException({ statusCode: 400, message: 'Mẫu hợp đồng không thuộc nhà cung cấp.' });
  }

  private async resolveEffectiveTemplateForContract(
    providerId: string,
    options: { templateId?: string | null; priceList?: any[] },
  ): Promise<ContractTemplate | null> {
    const priceList = Array.isArray(options.priceList) ? options.priceList : [];
    const resolvedTemplateId =
      options.templateId ||
      priceList.find((p) => p?.service?.serviceType !== 'ADDITION' && p?.service?.contractTemplateId)?.service?.contractTemplateId ||
      priceList.find((p) => p?.service?.contractTemplateId)?.service?.contractTemplateId ||
      null;

    if (!resolvedTemplateId) {
      return null;
    }

    if (this.prisma.contractTemplate?.findFirst) {
      return this.prisma.contractTemplate.findFirst({
        where: {
          id: resolvedTemplateId,
          OR: [{ providerId }, { providerId: null }],
        },
      });
    }
    if (this.prisma.contractTemplate?.findUnique) {
      return this.prisma.contractTemplate.findUnique({ where: { id: resolvedTemplateId } });
    }
    return null;
  }

  private async validateTermSelection(
    termIds: string[],
    template: ContractTemplate | null,
  ): Promise<void> {
    if (!Array.isArray(termIds)) {
      throw new RpcException({ statusCode: 400, message: 'Điều khoản hợp đồng không hợp lệ.' });
    }
    const ids = [...new Set(termIds)];
    if (ids.length !== termIds.length) {
      throw new RpcException({ statusCode: 400, message: 'Điều khoản hợp đồng không hợp lệ.' });
    }
    if (ids.length === 0) {
      return;
    }

    if (this.prisma.term?.findMany) {
      const foundTerms = await this.prisma.term.findMany({
        where: { id: { in: ids }, status: 'ACTIVE' },
        select: { id: true, content: true },
      });
      if (foundTerms.length !== ids.length) {
        throw new RpcException({ statusCode: 400, message: 'Có điều khoản không còn hiệu lực.' });
      }

      const seenContents = new Set<string>();
      for (const term of foundTerms) {
        const normContent = normalizeClauseText(
          (term.content || '').trim().replace(/^ĐIỀU\s+\d+[\.:\s\-]*/i, ''),
        );
        if (normContent && seenContents.has(normContent)) {
          throw new RpcException({
            statusCode: 400,
            message: 'Danh sách điều khoản bổ sung có nội dung bị trùng lặp.',
          });
        }
        if (normContent) seenContents.add(normContent);

        if (template?.content) {
          const overlap = findTermOverlapWithTemplate(term, template.content);
          if (overlap) {
            const parsed = parseTermTitleAndBody(term.content);
            const termLabel = parsed.title || 'đã chọn';
            throw new RpcException({
              statusCode: 400,
              message: `Điều khoản "${termLabel}" đã có trong mẫu hợp đồng gắn với dịch vụ (${overlap.matchedSectionHeading}), không thể chọn trùng.`,
            });
          }
        }
      }
      return;
    }

    if (this.prisma.term?.count) {
      const count = await this.prisma.term.count({ where: { id: { in: ids }, status: 'ACTIVE' } });
      if (count !== ids.length) {
        throw new RpcException({ statusCode: 400, message: 'Có điều khoản không còn hiệu lực.' });
      }
    }
  }

  private sortContractTermEntries<
    T extends {
      termId?: string;
      createdAt?: Date | string | null;
      term?: (Partial<Term> & { id?: string; content?: string; createdAt?: Date | string | null }) | null;
    },
  >(entries: T[]): T[] {
    return [...entries].sort((a, b) => {
      const aTime = a?.createdAt ? new Date(a.createdAt).getTime() : 0;
      const bTime = b?.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (aTime !== bTime) return aTime - bTime;
      const aTermTime = a?.term?.createdAt ? new Date(a.term.createdAt).getTime() : 0;
      const bTermTime = b?.term?.createdAt ? new Date(b.term.createdAt).getTime() : 0;
      if (aTermTime !== bTermTime) return aTermTime - bTermTime;
      const aId = a?.termId ?? a?.term?.id ?? '';
      const bId = b?.termId ?? b?.term?.id ?? '';
      return aId.localeCompare(bId);
    });
  }

  /**
   * Retrieves all active terms (globally available).
   */
  async findTerms(_providerId: string): Promise<Term[]> {
    return this.prisma.term.findMany({
      where: { status: 'ACTIVE' },
      orderBy: { createdAt: 'asc' },
    });
  }

  async getContractsByIds(contractIds: string[]) {
    const contracts = await this.prisma.contract.findMany({
      where: { id: { in: contractIds } }
    });
    const map = {};
    for (const c of contracts) {
      map[c.id] = c;
    }
    return map;
  }

  async getContractsByIdsForProvider(providerId: string, contractIds: string[]) {
    if (contractIds.length === 0) return {};

    const contracts = await this.prisma.contract.findMany({
      where: { providerId, id: { in: contractIds } },
      select: { id: true, customerId: true, roomId: true, contractNumber: true },
    });
    const customerIds = contracts.map((contract) => contract.customerId);
    const roomIds = contracts.flatMap((contract) => contract.roomId ? [contract.roomId] : []);
    const [identities, rooms] = await Promise.all([
      customerIds.length > 0 ? this.resolveUserDisplayIdentities(customerIds) : [],
      roomIds.length > 0 ? this.resolveProviderRooms(providerId, roomIds) : [],
    ]);
    const identitiesById = new Map<string, CustomerIdentity>(
      identities.map((identity) => [identity.id, identity] as const),
    );
    const roomsById = new Map<string, any>(rooms.map((room: any) => [room.id, room] as const));

    return Object.fromEntries(contracts.map((contract) => {
      const identity = identitiesById.get(contract.customerId);
      const room = contract.roomId ? roomsById.get(contract.roomId) : undefined;
      return [contract.id, {
        ...contract,
        customerName: identity?.fullName || identity?.email || identity?.phone || 'Khách hàng',
        roomName: room?.roomNumber || (contract.roomId ? 'Chưa xếp phòng' : null),
      }];
    }));
  }

  async findActiveContractsByRoomIds(providerId: string, roomIds: string[], includePending = false) {
    if (roomIds.length === 0) return [];
    const statuses: ContractStatus[] = includePending
      ? [
          ContractStatus.ACTIVE,
          ContractStatus.DRAFT,
          ContractStatus.PENDING_PAYMENT,
          ContractStatus.PENDING_SIGNATURE,
          ContractStatus.WAIT,
        ]
      : [ContractStatus.ACTIVE];
    const contracts = await this.prisma.contract.findMany({
      where: { providerId, status: { in: statuses }, roomId: { in: roomIds } },
      select: { id: true, contractNumber: true, roomId: true, customerId: true, status: true, endDate: true, services: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    const customerIds = [...new Set(contracts.map((c) => c.customerId))];
    const identities = customerIds.length > 0 ? await this.resolveUserDisplayIdentities(customerIds) : [];
    const identitiesById = new Map(identities.map((identity) => [identity.id, identity] as const));
    return contracts.map((contract) => {
      const customer = identitiesById.get(contract.customerId);
      return {
        ...contract,
        renewedToContract: (contract as any).renewedToContract ?? (contract as any).renewedToContracts?.[0] ?? null,
        customerName: customer?.fullName || customer?.email || customer?.phone || 'Khách hàng',
        customerPhone: customer?.phone || '',
      };
    });
  }

  async findOccupiedRoomIds(providerId: string, roomIds: string[], excludeContractId?: string): Promise<string[]> {
    if (roomIds.length === 0) return [];
    const excludedIds: string[] = [];
    if (excludeContractId) {
      excludedIds.push(excludeContractId);
      const currentContract = await this.prisma.contract.findFirst({
        where: { id: excludeContractId, providerId },
        select: { renewedFromContractId: true },
      });
      if (currentContract?.renewedFromContractId) {
        excludedIds.push(currentContract.renewedFromContractId);
      }
    }

    const contracts = await this.prisma.contract.findMany({
      where: {
        providerId,
        roomId: { in: roomIds },
        ...(excludedIds.length > 0 ? { id: { notIn: excludedIds } } : {}),
        status: {
          in: [
            ContractStatus.ACTIVE,
            ContractStatus.DRAFT,
            ContractStatus.PENDING_PAYMENT,
            ContractStatus.PENDING_SIGNATURE,
            ContractStatus.WAIT,
          ],
        },
      },
      select: { roomId: true },
      distinct: ['roomId'],
    });
    return contracts.map((c) => c.roomId).filter((id): id is string => Boolean(id));
  }

  async hasRoomReferences(providerId: string, roomId: string) {
    const count = await this.prisma.contract.count({
      where: {
        providerId,
        roomId,
        status: { in: [ContractStatus.DRAFT, ContractStatus.PENDING_SIGNATURE, ContractStatus.PENDING_PAYMENT, ContractStatus.WAIT, ContractStatus.ACTIVE] },
      },
    });
    return { hasReferences: count > 0 };
  }

  async findRestrictions(providerId: string, status?: 'ACTIVE' | 'LIFTED') {
    const restrictions = await this.prisma.restriction.findMany({
      where: {
        providerId,
        scopeType: 'PROVIDER',
        isDeleted: false,
        ...(status === 'ACTIVE' ? { endAt: null } : status === 'LIFTED' ? { endAt: { not: null } } : {}),
      },
      select: {
        id: true,
        customerId: true,
        reason: true,
        startAt: true,
        endAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const customerIds = [...new Set(restrictions.flatMap((restriction) => restriction.customerId ? [restriction.customerId] : []))];
    const identities = customerIds.length > 0 ? await this.resolveUserDisplayIdentities(customerIds) : [];
    const identitiesById = new Map(identities.map((identity) => [identity.id, identity]));

    return restrictions.map((restriction) => {
      const identity = restriction.customerId ? identitiesById.get(restriction.customerId) : undefined;
      return {
        ...restriction,
        status: restriction.endAt ? 'LIFTED' : 'ACTIVE',
        customerName: identity?.fullName || identity?.email || identity?.phone || 'Khách hàng',
        customerPhone: identity?.phone || '',
      };
    });
  }

  async liftRestriction(providerId: string, restrictionId: string) {
    const now = new Date();
    return this.runInTx(async (tx) => {
      const result = await tx.restriction.updateMany({
        where: {
          id: restrictionId,
          providerId,
          scopeType: 'PROVIDER',
          isDeleted: false,
          endAt: null,
        },
        data: { endAt: now, revision: { increment: 1 }, updatedAt: now },
      });
      if (result.count !== 1) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy lệnh chặn đang hiệu lực' });
      }
      if (this.syncProducer && tx.restriction?.findUnique) {
        const latest = await tx.restriction.findUnique({ where: { id: restrictionId } });
        if (latest) {
          await this.syncProducer.enqueueRestrictionSynced(tx, { ...latest, isDeleted: true });
        }
      }
      return { success: true };
    });
  }

  async blockCustomer(payload: { providerId: string; customerId: string; reason: string; blockBy: string; contractId?: string }) {
    this.logger.log(`Provider ${payload.providerId} blocking customer ${payload.customerId} with reason: ${payload.reason}`);

    return this.prisma.$transaction(async (tx) => {
      // Find contract to link the violation
      let targetContract;
      if (payload.contractId) {
        targetContract = await tx.contract.findFirst({
          where: { id: payload.contractId, providerId: payload.providerId, customerId: payload.customerId }
        });
      } else {
        targetContract = await tx.contract.findFirst({
          where: { providerId: payload.providerId, customerId: payload.customerId },
          orderBy: { createdAt: 'desc' },
        });
      }

      if (!targetContract) {
        throw new RpcException({ statusCode: 400, message: 'Customer has no matching contracts with this provider' });
      }

      // Check if already restricted
      const existingRestriction = await tx.restriction.findFirst({
        where: {
          providerId: payload.providerId,
          customerId: payload.customerId,
          scopeType: 'PROVIDER',
          isDeleted: false,
          OR: [
            { endAt: null },
            { endAt: { gt: new Date() } }
          ]
        }
      });

      if (existingRestriction) {
        throw new RpcException({ statusCode: 400, message: 'Customer is already blocked' });
      }

      let rule = await tx.violationRule.findFirst({
        where: { name: 'Không còn hợp đồng hiệu lực - Provider tự chặn' }
      });

      if (!rule) {
        rule = await tx.violationRule.create({
          data: {
            name: 'Không còn hợp đồng hiệu lực - Provider tự chặn',
            targetType: 'CUSTOMER',
            createdAt: new Date(),
            updatedAt: new Date(),
          }
        });
      }

      const violationCase = await tx.violationCase.create({
        data: {
          violationRuleId: rule.id,
          contractId: targetContract.id,
          providerId: payload.providerId,
          reportedBy: payload.blockBy,
          status: 'RESOLVED',
          description: payload.reason,
          occurredAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
          actions: {
            create: {
              performedBy: payload.blockBy,
              actionType: 'RESTRICT',
              reason: payload.reason,
              createdAt: new Date(),
              restrictions: {
                create: {
                  providerId: payload.providerId,
                  customerId: payload.customerId,
                  scopeType: 'PROVIDER',
                  reason: payload.reason,
                  startAt: new Date(),
                  createdBy: payload.blockBy,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                }
              }
            }
          }
        }
      });
      if (this.syncProducer && tx.restriction?.findFirst) {
        const createdRestriction = await tx.restriction.findFirst({
          where: {
            providerId: payload.providerId,
            customerId: payload.customerId,
            scopeType: 'PROVIDER',
            isDeleted: false,
          },
          orderBy: { createdAt: 'desc' },
        });
        if (createdRestriction) {
          await this.syncProducer.enqueueRestrictionSynced(tx, createdRestriction);
        }
      }
      return { success: true, violationCase };
    }, { isolationLevel: 'Serializable' });
  }

  async getDashboardStats(providerId: string) {
    const [activeContracts, pendingRequests] = await Promise.all([
      this.prisma.contract.count({
        where: { providerId, status: 'ACTIVE' }
      }),
      this.prisma.contract.count({
        where: { providerId, status: { in: ['PENDING_SIGNATURE', 'PENDING_PAYMENT'] } }
      })
    ]);

    return { activeContracts, pendingRequests };
  }

  async getStatusDistribution(providerId: string) {
    const stats = await this.prisma.contract.groupBy({
      by: ['status'],
      where: { providerId },
      _count: { id: true },
    });

    const counts: Record<string, number> = {
      DRAFT: 0,
      PENDING_SIGNATURE: 0,
      PENDING_PAYMENT: 0,
      ACTIVE: 0,
      EXPIRED: 0,
      TERMINATED: 0,
      CANCELLED: 0,
    };
    stats.forEach((s) => {
      counts[s.status] = s._count.id;
    });

    const active = counts.ACTIVE;
    const pending = counts.PENDING_SIGNATURE + counts.DRAFT + counts.PENDING_PAYMENT;
    const churn = counts.EXPIRED + counts.TERMINATED + counts.CANCELLED;
    const total = active + pending + churn;

    return {
      active: total > 0 ? Math.round((active / total) * 100) : 0,
      pending: total > 0 ? Math.round((pending / total) * 100) : 0,
      churn: total > 0 ? Math.round((churn / total) * 100) : 0,
      counts,
      totalCount: total,
      DRAFT: counts.DRAFT,
      PENDING_SIGNATURE: counts.PENDING_SIGNATURE,
      PENDING_PAYMENT: counts.PENDING_PAYMENT,
      ACTIVE: counts.ACTIVE,
      EXPIRED: counts.EXPIRED,
      TERMINATED: counts.TERMINATED,
      CANCELLED: counts.CANCELLED,
    };
  }

  async getExpiringContracts(providerId: string) {
    const now = new Date();
    const nextMonth = new Date();
    nextMonth.setMonth(nextMonth.getMonth() + 1);

    const expiring = await this.prisma.contract.findMany({
      where: {
        providerId,
        status: 'ACTIVE',
        endDate: {
          gte: now,
          lte: nextMonth,
        },
      },
      orderBy: { endDate: 'asc' },
      include: {
        services: true,
        terms: { include: { term: true } },
      },
      take: 10,
    });
    return this.enrichContractsData(expiring as any);
  }

  async getRecentContracts(providerId: string) {
    const [contracts, violations, appeals] = await Promise.all([
      this.prisma.contract.findMany({
        where: { providerId },
        orderBy: { updatedAt: 'desc' },
        take: 5,
        select: {
          id: true,
          contractNumber: true,
          status: true,
          roomId: true,
          startDate: true,
          endDate: true,
          signedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.violationCase.findMany({
        where: { providerId },
        orderBy: { createdAt: 'desc' },
        take: 2,
        select: {
          id: true,
          description: true,
          status: true,
          createdAt: true,
          violationRule: { select: { name: true } },
        },
      }),
      this.prisma.violationAppeal.findMany({
        where: { violationCase: { providerId } },
        orderBy: { createdAt: 'desc' },
        take: 2,
        select: {
          id: true,
          reason: true,
          status: true,
          createdAt: true,
        },
      }),
    ]);

    const contractActivities = contracts.map((c) => {
      let title = 'Hợp đồng mới khởi tạo';
      let color = '#3B82F6';
      let timestamp = c.createdAt;

      if (c.status === 'ACTIVE') {
        title = c.signedAt ? 'Khách hàng đã ký số hợp đồng' : 'Hợp đồng có hiệu lực';
        color = '#10B981';
        timestamp = c.signedAt || c.updatedAt || c.createdAt;
      } else if (c.status === 'PENDING_SIGNATURE') {
        title = c.roomId ? 'Hợp đồng chờ ký số' : 'Yêu cầu dịch vụ chờ ký';
        color = '#F59E0B';
        timestamp = c.updatedAt || c.createdAt;
      } else if (c.status === 'PENDING_PAYMENT') {
        title = 'Hợp đồng chờ thanh toán cọc';
        color = '#8B5CF6';
        timestamp = c.updatedAt || c.createdAt;
      } else if (c.status === 'CANCELLED' || c.status === 'TERMINATED') {
        title = 'Hợp đồng đã chấm dứt';
        color = '#6B7280';
        timestamp = c.updatedAt || c.createdAt;
      } else if (c.status === 'EXPIRED') {
        title = 'Hợp đồng đã kết thúc thời hạn';
        color = '#9CA3AF';
        timestamp = c.endDate || c.updatedAt || c.createdAt;
      }

      return {
        id: c.id,
        type: 'CONTRACT',
        title,
        description: `HĐ ${c.contractNumber}${c.roomId ? ' • Phòng ' + c.roomId.slice(-3) : ' • Dịch vụ ngoài'}`,
        timestamp,
        color,
        actionUrl: '/provider/contracts',
        customerName: 'Khách hàng',
        roomName: c.roomId ? 'Phòng ' + c.roomId.slice(-3) : 'Dịch vụ ngoài',
        startDate: c.startDate ? c.startDate.toISOString().split('T')[0] : 'N/A',
        status: c.status,
      };
    });

    const violationActivities = violations.map((v) => ({
      id: v.id,
      type: 'VIOLATION',
      title: 'Sự cố / Vi phạm mới ghi nhận',
      description: v.violationRule?.name || v.description,
      timestamp: v.createdAt,
      color: '#EF4444',
      actionUrl: '/provider/violations',
      customerName: 'Khách hàng',
      roomName: 'Vi phạm',
      startDate: v.createdAt.toISOString().split('T')[0],
      status: v.status,
    }));

    const appealActivities = appeals.map((a) => ({
      id: a.id,
      type: 'APPEAL',
      title: 'Khách hàng gửi đơn khiếu nại',
      description: a.reason ? `Khiếu nại: ${a.reason.slice(0, 45)}...` : 'Khiếu nại vụ vi phạm',
      timestamp: a.createdAt,
      color: '#D97706',
      actionUrl: '/provider/violations',
      customerName: 'Khách hàng',
      roomName: 'Khiếu nại',
      startDate: a.createdAt.toISOString().split('T')[0],
      status: a.status,
    }));

    return [...contractActivities, ...violationActivities, ...appealActivities]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 5);
  }

  async findCustomersByProvider(providerId: string, options?: { status?: string; page?: number; limit?: number; search?: string }) {
    const page = options?.page || 1;
    const limit = options?.limit || 10;

    const contracts = await this.prisma.contract.findMany({
      where: { providerId },
      distinct: ['customerId'],
      orderBy: [
        { customerId: 'asc' },
        { createdAt: 'desc' },
      ],
      select: {
        id: true,
        contractNumber: true,
        customerId: true,
        roomId: true,
        status: true,
        startDate: true,
        endDate: true,
      },
    });

    let results = contracts.map((contract) => ({
      id: contract.customerId,
      name: 'Khách hàng',
      phone: '',
      contractId: contract.id,
      room: contract.roomId ? 'Phòng ' + contract.roomId.slice(-3) : 'Chưa xếp phòng',
      status: contract.status,
      joinDate: contract.startDate,
    }));

    if (options?.search) {
      const search = options.search.toLowerCase();
      results = results.filter((r) => r.name.toLowerCase().includes(search) || r.phone.includes(search));
    }

    if (options?.status && options.status !== 'ALL') {
      results = results.filter((r) => r.status === options.status);
    }

    const total = results.length;
    const paginated = results.slice((page - 1) * limit, page * limit);

    return {
      data: paginated,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Consumer xử lý sự kiện billing.invoice_paid.v1 từ Billing Service theo Saga Choreography
   * Đảm bảo Idempotency qua Inbox Pattern và tự động chuyển hợp đồng sang ACTIVE khi đủ điều kiện chữ ký
   */
  async handleInvoicePaidEvent(rawEnvelope: EventEnvelope<any>) {
    const envelope = normalizeEventEnvelope<any>(rawEnvelope);
    const consumerName = InboxConsumerNames.CONTRACT_INVOICE_PAID;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || BillingEventPatterns.INVOICE_PAID,
      producer: envelope.source || ServiceEventSources.BILLING,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) {
      this.logger.log(`[handleInvoicePaidEvent] Event ${envelope.id} đã xử lý hoặc đang xử lý. Bỏ qua.`);
      return;
    }

    const { contractId, invoiceId, requiredPaymentsComplete } = envelope.payload || {};
    if (requiredPaymentsComplete !== true) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }
    if (!contractId) {
      this.logger.log(`[handleInvoicePaidEvent] Hóa đơn ${invoiceId} không gắn với contractId. Bỏ qua.`);
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const contract = await this.prisma.contract.findUnique({
        where: { id: contractId },
        include: { files: true },
      });

      if (!contract) {
        this.logger.warn(`[handleInvoicePaidEvent] Không tìm thấy hợp đồng ${contractId}`);
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      if (contract.status === ContractStatus.ACTIVE) {
        this.logger.log(`[handleInvoicePaidEvent] Hợp đồng ${contractId} đã ACTIVE từ trước.`);
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }
      if (contract.status === ContractStatus.WAIT) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      // Kiểm tra chữ ký số nếu hợp đồng yêu cầu ký
      let fullySigned = true;
      if (contract.requireSignature) {
        const file = contract.files?.[0];
        if (file) {
          const verification = await this.secureRpc.send<any>(
            this.signatureClient,
            { cmd: CustomerPatterns.VERIFY_CONTRACT },
            { contractFileId: file.id },
            15000,
          ).catch(() => null);
          fullySigned = Boolean(verification?.providerSigned && verification?.customerSigned);
        } else {
          fullySigned = false;
        }
      }

      const now = new Date();
      if (!fullySigned) {
        this.logger.warn(`[handleInvoicePaidEvent] Hợp đồng ${contractId} đã thanh toán nhưng chưa đủ chữ ký số.`);
        await this.prisma.$transaction(async (tx) => {
          await this.outboxService.publishLocal(tx, {
            aggregateType: 'Contract',
            aggregateId: contract.id,
            aggregateRevision: contract.revision,
            orderingKey: contract.id,
            eventType: ContractEventPatterns.ACTIVATION_FAILED,
            payload: {
              contractId: contract.id,
              invoiceId,
              reason: 'Chưa hoàn tất chữ ký số 2 bên trước khi kích hoạt.',
            },
          });
        });
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now);
      const nextStatus = contract.startDate.toISOString().slice(0, 10) > today
        ? ContractStatus.WAIT
        : ContractStatus.ACTIVE;

      if (nextStatus === ContractStatus.ACTIVE && contract.renewedFromContractId) {
        if (
          this.sagaOrchestrator &&
          (this.prisma as any)?.sagaInstance &&
          (this.prisma as any)?.outboxMessage
        ) {
          await this.prisma.$transaction(async (tx) => {
            await tx.contract.updateMany({
              where: { id: contract.id, status: ContractStatus.PENDING_PAYMENT },
              data: { status: ContractStatus.WAIT, updatedAt: now, revision: { increment: 1 } },
            });
          });
          await this.sagaOrchestrator.startContractRenewalFinalizationSaga({
            contractId: contract.id,
            renewalRequestId: contract.renewedFromContractId,
            providerId: contract.providerId,
            previousContractId: contract.renewedFromContractId,
          });
          await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
          return;
        }
        const renewalCheck = await this.secureRpc.send<{
          canActivate: boolean;
          cancelled: boolean;
        }>(
          this.billingClient,
          { cmd: CustomerPatterns.FINALIZE_CONTRACT_RENEWAL },
          { renewalContractId: contract.id, previousContractId: contract.renewedFromContractId },
          30_000,
        );
        if (!renewalCheck?.canActivate) {
          const cancelledCount = await this.prisma.$transaction(async (tx) => {
            const cancelled = await tx.contract.updateMany({
              where: { id: contract.id, status: { in: [ContractStatus.PENDING_PAYMENT, ContractStatus.WAIT] } },
              data: { status: ContractStatus.CANCELLED, updatedAt: now, revision: { increment: 1 } },
            });
            if (cancelled.count > 0 && this.syncProducer && tx.contract?.findUnique) {
              const latest = await tx.contract.findUnique({
                where: { id: contract.id },
                include: { services: { select: { servicePriceId: true, quantity: true } } },
              });
              if (latest) {
                await this.syncProducer.enqueueContractSynced(tx, latest, latest.services);
              }
            }
            return cancelled.count;
          });
          if (cancelledCount) {
            this.contractRealtime.emitStatusChanged({
              contractId: contract.id,
              status: ContractStatus.CANCELLED,
              recipientUserIds: [contract.providerId, contract.customerId],
            });
          }
          await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
          return;
        }
      }

      // Đã đủ điều kiện: Chỉ chuyển PENDING_PAYMENT -> ACTIVE/WAIT (CAS tránh event trễ ghi đè CANCELLED)
      const updated = await this.prisma.$transaction(async (tx) => {
        const transitioned = await tx.contract.updateMany({
          where: {
            id: contractId,
            status: ContractStatus.PENDING_PAYMENT,
          },
          data: {
            status: nextStatus,
            signedAt: contract.signedAt || now,
            updatedAt: now,
            revision: { increment: 1 },
          },
        });
        if (transitioned.count !== 1) {
          return null;
        }

        const c = await tx.contract.findUnique({ where: { id: contractId } });
        if (!c) {
          return null;
        }

        if (nextStatus === ContractStatus.ACTIVE) await this.outboxService.publishLocal(tx, {
          aggregateType: 'Contract',
          aggregateId: c.id,
          aggregateRevision: c.revision,
          orderingKey: c.id,
          eventType: ContractEventPatterns.ACTIVATED,
          payload: {
            contractId: c.id,
            contractNumber: c.contractNumber,
            providerId: c.providerId,
            customerId: c.customerId,
            roomId: c.roomId,
            activatedAt: now.toISOString(),
          },
        });
        if (this.syncProducer && c) {
          await this.syncProducer.enqueueContractSynced(tx, c);
        }

        return c;
      });

      if (!updated) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      // Phát Socket Invalidation Realtime cho hai bên giao diện
      this.contractRealtime.emitStatusChanged({
        contractId: updated.id,
        status: nextStatus,
        recipientUserIds: [updated.providerId, updated.customerId],
      });

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      this.logger.log(`[handleInvoicePaidEvent] Đã cập nhật hợp đồng ${contractId} sang ${nextStatus} sau thanh toán.`);
    } catch (err: any) {
      this.logger.error(`[handleInvoicePaidEvent] Lỗi xử lý event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * P-1: Quét và tự động hủy các hợp đồng PENDING_SIGNATURE quá hạn 7 ngày ký số để giải phóng phòng (đồng bộ TRIG_SIGN_EXPIRY)
   * Đồng thời phát Outbox contract.cancelled.v1 và bắn socket realtime cho Provider & Customer.
   */
  async expirePendingSignatureContracts(): Promise<number> {
    if (this.isExpiringSigning) return 0;

    const lockKey = 'sh:lock:contract:pending-signature-expiry';
    const lockToken = await tryAcquireRedisLock(this.redisService, lockKey, 120);
    if (!lockToken) return 0;

    this.isExpiringSigning = true;

    try {
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const expiredContracts = await this.prisma.contract.findMany({
        where: {
          status: ContractStatus.PENDING_SIGNATURE,
          updatedAt: { lte: sevenDaysAgo },
        },
        take: 50,
        select: {
          id: true,
          contractNumber: true,
          providerId: true,
          customerId: true,
          roomId: true,
          revision: true,
        },
      });

      if (!expiredContracts || expiredContracts.length === 0) return 0;
      this.logger.log(
        `[expirePendingSignatureContracts] Tìm thấy ${expiredContracts.length} hợp đồng PENDING_SIGNATURE quá hạn 7 ngày ký số. Tiến hành hủy...`,
      );

      let processedCount = 0;
      for (const contract of expiredContracts) {
        try {
          const now = new Date();
          const nextRevision = (contract.revision || 1) + 1;

          const updated = await this.prisma.$transaction(async (tx) => {
            const updateResult = await tx.contract.updateMany({
              where: {
                id: contract.id,
                status: ContractStatus.PENDING_SIGNATURE,
              },
              data: {
                status: ContractStatus.CANCELLED,
                updatedAt: now,
                revision: nextRevision,
              },
            });

            if (updateResult.count === 0) return null;

            await this.outboxService.publishLocal(tx, {
              aggregateType: 'Contract',
              aggregateId: contract.id,
              aggregateRevision: nextRevision,
              orderingKey: contract.id,
              eventType: ContractEventPatterns.CANCELLED,
              payload: {
                contractId: contract.id,
                contractNumber: contract.contractNumber,
                providerId: contract.providerId,
                customerId: contract.customerId,
                roomId: contract.roomId,
                reason: 'EXPIRED_48H_NO_SIGNATURE',
                source: 'cron',
                cancelledAt: now.toISOString(),
              },
            });

            return contract;
          });

          if (updated) {
            processedCount++;
            this.contractRealtime.emitStatusChanged({
              contractId: contract.id,
              status: ContractStatus.CANCELLED,
              recipientUserIds: [contract.providerId, contract.customerId],
            });
            this.logger.log(
              `[expirePendingSignatureContracts] Hợp đồng ${contract.contractNumber} (${contract.id}) đã tự động hủy do quá hạn 7 ngày ký số.`,
            );
          }
        } catch (itemErr: any) {
          this.logger.error(
            `[expirePendingSignatureContracts] Lỗi khi xử lý hủy quá hạn hợp đồng ${contract.id}: ${itemErr?.message || itemErr}`,
          );
        }
      }

      return processedCount;
    } catch (err: any) {
      this.logger.error(`[expirePendingSignatureContracts] Lỗi quét hợp đồng quá hạn 48h: ${err?.message || err}`);
      return 0;
    } finally {
      this.isExpiringSigning = false;
      await releaseRedisLock(this.redisService, lockKey, lockToken);
    }
  }

  /**
   * Trả về lịch sử TriggerExecution thật và trạng thái LegalHold của hợp đồng (server-side scoped theo providerId).
   */
  async findContractTriggers(providerId: string, contractId: string) {
    const contract = await this.prisma.contract.findFirst({
      where: { id: contractId, providerId },
      select: {
        id: true,
        contractNumber: true,
        status: true,
        revision: true,
        isExecutionPaused: true,
      },
    });

    if (!contract) {
      throw new RpcException({ statusCode: 404, message: 'Contract not found' });
    }

    const [executions, legalHolds] = await Promise.all([
      this.prisma.triggerExecution.findMany({
        where: { contractId },
        include: {
          triggerVersion: {
            include: {
              triggerDefinition: {
                select: {
                  code: true,
                  name: true,
                  triggerClass: true,
                  defaultAction: true,
                  riskLevel: true,
                },
              },
            },
          },
          contractRevision: {
            select: {
              revisionNumber: true,
            },
          },
        },
        orderBy: [{ executedAt: 'desc' }, { createdAt: 'desc' }],
        take: 100,
      }),
      this.prisma.legalHold.findMany({
        where: { contractId },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      contractId: contract.id,
      contractNumber: contract.contractNumber,
      contractStatus: contract.status,
      contractRevision: contract.revision,
      isExecutionPaused: contract.isExecutionPaused,
      legalHolds: legalHolds.map((hold) => ({
        id: hold.id,
        violationCaseId: hold.violationCaseId,
        reason: hold.reason,
        issuedBy: hold.issuedBy,
        status: hold.status,
        createdAt: hold.createdAt,
        releasedAt: hold.releasedAt,
      })),
      executions: executions.map((exec) => ({
        id: exec.id,
        executionKey: exec.executionKey,
        triggerCode: exec.triggerVersion?.triggerDefinition?.code || 'UNKNOWN',
        triggerName: exec.triggerVersion?.triggerDefinition?.name || 'Trigger',
        triggerClass: exec.triggerVersion?.triggerDefinition?.triggerClass || 'LIFECYCLE',
        actionType: exec.triggerVersion?.triggerDefinition?.defaultAction || null,
        riskLevel: exec.triggerVersion?.triggerDefinition?.riskLevel || 'LOW',
        triggerVersion: exec.triggerVersion?.version ?? 1,
        revisionNumber: exec.contractRevision?.revisionNumber ?? null,
        status: exec.status,
        attemptCount: exec.attemptCount,
        nextAttemptAt: exec.nextAttemptAt,
        executedAt: exec.executedAt,
        createdAt: exec.createdAt,
        resultPayload: exec.resultPayload,
      })),
    };
  }

  // =========================================================================
  // CONTRACT RENEWAL (PROVIDER APPROVAL & PROACTIVE RENEWAL)
  // =========================================================================

  private getVnTodayDateUtc(now = new Date()): Date {
    const todayVnStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    return new Date(`${todayVnStr}T00:00:00.000Z`);
  }

  private toUtcDateOnly(value: Date | string): Date {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new RpcException({ statusCode: 400, message: 'Ngày gia hạn không hợp lệ.' });
    }
    const isoDate = parsed.toISOString().slice(0, 10);
    return new Date(`${isoDate}T00:00:00.000Z`);
  }

  private addMonthsUtcDate(baseDate: Date, months: number): Date {
    const year = baseDate.getUTCFullYear();
    const month = baseDate.getUTCMonth();
    const day = baseDate.getUTCDate();
    const targetMonthIndex = month + months;
    const targetYear = year + Math.floor(targetMonthIndex / 12);
    const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
    const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
    return new Date(Date.UTC(targetYear, normalizedMonth, Math.min(day, lastDayOfTargetMonth)));
  }

  private async getContractIdsByCustomerIdsSafe(
    providerId: string,
    customerIds: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (!customerIds.length || !this.prisma.contract?.findMany) {
      return result;
    }
    try {
      const contracts = await this.prisma.contract.findMany({
        where: {
          providerId,
          customerId: { in: customerIds },
        },
        select: { id: true, customerId: true },
      });
      for (const c of contracts || []) {
        if (!c?.customerId || !c?.id) continue;
        const existing = result.get(c.customerId) ?? [];
        existing.push(c.id);
        result.set(c.customerId, existing);
      }
    } catch (err: any) {
      this.logger.warn(
        `[getContractIdsByCustomerIdsSafe] Không thể đọc danh sách hợp đồng của khách hàng thuộc provider ${providerId}: ${err?.message || err}`,
      );
    }
    return result;
  }

  private async fetchCustomerInvoiceSettlementStatus(
    providerId: string,
    customerId: string,
    contractId?: string,
    preloadedContractIds?: string[],
  ): Promise<InvoiceSettlementSummary> {
    if (!this.billingClient) {
      throw new RpcException({
        statusCode: 503,
        message: 'Không thể xác minh tình trạng công nợ hóa đơn từ hệ thống thanh toán. Vui lòng thử lại sau.',
      });
    }

    const contractIds =
      preloadedContractIds ??
      (await this.getContractIdsByCustomerIdsSafe(providerId, [customerId])).get(customerId) ??
      (contractId ? [contractId] : []);

    let summary: InvoiceSettlementSummary | null = null;
    try {
      summary = await this.secureRpc.send<InvoiceSettlementSummary>(
        this.billingClient,
        { cmd: ProviderBillingPatterns.CUSTOMER_INVOICE_SETTLEMENT_STATUS },
        { providerId, customerId, contractIds },
        5000,
      );
    } catch (err: any) {
      this.logger.warn(
        `[fetchCustomerInvoiceSettlementStatus] Lỗi kiểm tra công nợ khách hàng ${customerId} (provider ${providerId}): ${err?.message || err}`,
      );
      throw new RpcException({
        statusCode: 503,
        message: 'Không thể xác minh tình trạng công nợ hóa đơn từ hệ thống thanh toán. Vui lòng thử lại sau.',
      });
    }

    if (!summary || typeof summary.unsettledInvoices !== 'number') {
      throw new RpcException({
        statusCode: 503,
        message: 'Dữ liệu công nợ hóa đơn trả về không hợp lệ. Vui lòng thử lại sau.',
      });
    }

    return {
      ...summary,
      ...(contractId ? { contractId } : {}),
    };
  }

  private async getCustomerInvoiceSettlementSummarySafe(
    providerId: string,
    customerId: string,
    contractId?: string,
    preloadedContractIds?: string[],
  ): Promise<InvoiceSettlementSummary | null> {
    if (!this.billingClient || !providerId || !customerId) return null;
    try {
      return await this.fetchCustomerInvoiceSettlementStatus(
        providerId,
        customerId,
        contractId,
        preloadedContractIds,
      );
    } catch {
      return null;
    }
  }

  private async assertContractCustomerHasNoUnsettledInvoices(
    providerId: string,
    contractId: string,
  ): Promise<InvoiceSettlementSummary> {
    const targetContract = await this.prisma.contract.findFirst({
      where: { id: contractId, providerId },
      select: { id: true, customerId: true },
    });
    if (!targetContract) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy hợp đồng.' });
    }
    return this.assertCustomerHasNoUnsettledInvoices(providerId, targetContract.customerId, contractId);
  }

  private async assertCustomerHasNoUnsettledInvoices(
    providerId: string,
    customerId: string,
    contractId?: string,
  ): Promise<InvoiceSettlementSummary> {
    const summary = await this.fetchCustomerInvoiceSettlementStatus(providerId, customerId, contractId);

    if (summary.unsettledInvoices > 0) {
      throw new RpcException({
        statusCode: 400,
        message: `Không thể gia hạn: Khách hàng còn ${summary.unsettledInvoices} hóa đơn chưa thanh toán với nhà cung cấp. Vui lòng tất toán hết trước khi gia hạn.`,
      });
    }

    return summary;
  }

  private async runWithIdempotency<T>(
    scope: string,
    idempotencyKey: string | undefined,
    actorId: string,
    payload: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    const normalizedKey = idempotencyKey?.trim();
    if (!normalizedKey || !this.prisma.idempotencyRecord?.findUnique) {
      return fn();
    }

    const requestHash = createHash('sha256')
      .update(canonicalizeJson(payload ?? {}))
      .digest('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    const tenantScope = '__NONE__';
    const normalizedActorId = actorId || '__ANONYMOUS__';
    const existing = await this.prisma.idempotencyRecord.findUnique({
      where: { scope_actorId_tenantScope_key: { scope, actorId: normalizedActorId, tenantScope, key: normalizedKey } },
    });

    if (existing) {
      if (existing.expiresAt > now) {
        if (existing.actorId && existing.actorId !== normalizedActorId) {
          throw new RpcException({ statusCode: 409, message: 'Khóa idempotency không thuộc tài khoản hiện tại.' });
        }
        if (existing.requestHash !== requestHash) {
          throw new RpcException({ statusCode: 422, errorCode: ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED, message: 'Idempotency-Key was already used with a different request payload.', retryable: false });
        }
        if (existing.status === 'COMPLETED' && existing.responseSnapshot != null) {
          return existing.responseSnapshot as unknown as T;
        }
        if (existing.status === 'PROCESSING' || existing.status === 'IN_PROGRESS') {
          throw new RpcException({ statusCode: 409, errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS, message: 'The request with this Idempotency-Key is still processing.', retryable: true, retryAfterMs: 1000 });
        }
        if (existing.status === 'UNKNOWN') {
          throw new RpcException({ statusCode: 503, errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN, message: 'The previous renewal request may have completed. Check its result before retrying.', outcome: 'UNKNOWN', retryable: false });
        }
        await this.prisma.idempotencyRecord.update({
          where: { scope_actorId_tenantScope_key: { scope, actorId: normalizedActorId, tenantScope, key: normalizedKey } },
          data: { status: 'IN_PROGRESS', expiresAt },
        });
      } else {
        await this.prisma.idempotencyRecord.update({
          where: { scope_actorId_tenantScope_key: { scope, actorId: normalizedActorId, tenantScope, key: normalizedKey } },
          data: {
            actorId: normalizedActorId,
            requestHash,
            status: 'IN_PROGRESS',
            responseSnapshot: Prisma.JsonNull,
            expiresAt,
          },
        });
      }
    } else {
      try {
        await this.prisma.idempotencyRecord.create({
          data: {
            scope,
            key: normalizedKey,
            actorId: normalizedActorId,
            tenantScope,
            requestHash,
            status: 'IN_PROGRESS',
            expiresAt,
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          throw new RpcException({ statusCode: 409, errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS, message: 'The request with this Idempotency-Key is still processing.', retryable: true, retryAfterMs: 1000 });
        }
        throw err;
      }
    }

    let result: T;
    try {
      result = await fn();
    } catch (error) {
      await this.prisma.idempotencyRecord.update({
        where: { scope_actorId_tenantScope_key: { scope, actorId: normalizedActorId, tenantScope, key: normalizedKey } },
        data: { status: 'FAILED_FINAL' },
      }).catch(() => undefined);
      throw error;
    }

    try {
      await this.prisma.idempotencyRecord.update({
        where: { scope_actorId_tenantScope_key: { scope, actorId: normalizedActorId, tenantScope, key: normalizedKey } },
        data: {
          status: 'COMPLETED',
          responseSnapshot: JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue,
        },
      });
    } catch (err: any) {
      await this.prisma.idempotencyRecord.update({
        where: { scope_actorId_tenantScope_key: { scope, actorId: normalizedActorId, tenantScope, key: normalizedKey } },
        data: { status: 'UNKNOWN', lastErrorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN },
      }).catch((markErr) => this.logger.error(`[runWithIdempotency] Could not mark outcome UNKNOWN (${scope}): ${markErr?.message || err}`));
      this.logger.error(`[runWithIdempotency] Business operation completed but response snapshot could not be saved (${scope}): ${err?.message || err}`);
      throw new RpcException({ statusCode: 503, errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN, message: 'The renewal operation may have completed. Check the contract list before retrying.', outcome: 'UNKNOWN', retryable: false });
    }
    return result;
  }

  private async createRenewalDraftInTransaction(
    tx: any,
    params: {
      providerId: string;
      contract: any;
      newEndDate: Date;
      depositAmount?: number;
      requireSignature?: boolean;
      initiatedBy: 'CUSTOMER_REQUEST' | 'PROVIDER';
      renewalRequestId?: string;
      now: Date;
    },
  ): Promise<ContractWithRelations> {
    const { providerId, contract, newEndDate, depositAmount, requireSignature, initiatedBy, renewalRequestId, now } = params;

    if (contract.status !== ContractStatus.ACTIVE) {
      throw new RpcException({
        statusCode: 409,
        message: 'Chỉ có thể gia hạn hợp đồng đang ở trạng thái còn hiệu lực (ACTIVE).',
      });
    }
    if (!contract.endDate) {
      throw new RpcException({
        statusCode: 400,
        message: 'Hợp đồng vô thời hạn không cần gia hạn.',
      });
    }
    if (contract.isExecutionPaused) {
      throw new RpcException({
        statusCode: 409,
        message: 'Hợp đồng đang bị tạm đóng băng xử lý, không thể gia hạn.',
      });
    }

    if (tx.legalHold?.findFirst) {
      const activeHold = await tx.legalHold.findFirst({
        where: { contractId: contract.id, status: 'ACTIVE' },
        select: { id: true },
      });
      if (activeHold) {
        throw new RpcException({
          statusCode: 409,
          message: 'Hợp đồng đang có lệnh bảo lưu chứng cứ pháp lý (Legal Hold), không thể gia hạn.',
        });
      }
    }

    if (tx.restriction?.findFirst) {
      const customerRestriction = await tx.restriction.findFirst({
        where: {
          customerId: contract.customerId,
          isDeleted: false,
          startAt: { lte: now },
          OR: [{ endAt: null }, { endAt: { gt: now } }],
          AND: [
            {
              OR: [
                { scopeType: RestrictionScopeType.PLATFORM },
                { scopeType: RestrictionScopeType.PROVIDER, providerId },
              ],
            },
          ],
        },
        select: { id: true, reason: true },
      });
      if (customerRestriction) {
        throw new RpcException({
          statusCode: 403,
          message: `Khách hàng đang bị áp dụng lệnh hạn chế: ${customerRestriction.reason}`,
        });
      }
    }

    const existingRenewal = await tx.contract.findFirst({
      where: { renewedFromContractId: contract.id },
      select: { id: true, contractNumber: true, status: true },
    });
    if (existingRenewal) {
      throw new RpcException({
        statusCode: 409,
        message: `Hợp đồng gốc đã có hợp đồng gia hạn (${existingRenewal.contractNumber}) ở trạng thái ${existingRenewal.status}.`,
      });
    }

    const todayVnUtc = this.getVnTodayDateUtc(now);
    const oldEndDateUtc = this.toUtcDateOnly(contract.endDate);
    const newStartDate = oldEndDateUtc.getTime() >= todayVnUtc.getTime() ? oldEndDateUtc : todayVnUtc;
    const normalizedNewEndDate = this.toUtcDateOnly(newEndDate);

    if (normalizedNewEndDate.getTime() <= newStartDate.getTime()) {
      throw new RpcException({
        statusCode: 400,
        message: 'Ngày kết thúc hợp đồng gia hạn phải lớn hơn ngày bắt đầu gia hạn.',
      });
    }

    if (contract.roomId) {
      if (typeof tx.$queryRaw === 'function') {
        const lockedConflicting = await tx.$queryRaw<Array<{ id: string; contractNumber: string; status: string }>>`
          SELECT id, "contract_number" AS "contractNumber", status
          FROM contract
          WHERE "provider_id" = ${providerId}::uuid
            AND "room_id" = ${contract.roomId}::uuid
            AND id != ${contract.id}::uuid
            AND status IN ('DRAFT', 'PENDING_SIGNATURE', 'PENDING_PAYMENT', 'WAIT', 'ACTIVE')
            AND ("end_date" IS NULL OR "end_date" > ${newStartDate}::date)
            AND "start_date" < ${normalizedNewEndDate}::date
          FOR UPDATE
        `;
        if (lockedConflicting && lockedConflicting.length > 0) {
          throw new RpcException({
            statusCode: 409,
            message: `Phòng này đang trùng lịch với hợp đồng khác (${lockedConflicting[0].contractNumber}) trong giai đoạn gia hạn.`,
          });
        }
      } else {
        const conflicting = await tx.contract.findFirst({
          where: {
            providerId,
            roomId: contract.roomId,
            id: { not: contract.id },
            status: {
              in: [
                ContractStatus.DRAFT,
                ContractStatus.PENDING_SIGNATURE,
                ContractStatus.PENDING_PAYMENT,
                ContractStatus.WAIT,
                ContractStatus.ACTIVE,
              ],
            },
            startDate: { lt: normalizedNewEndDate },
            OR: [{ endDate: null }, { endDate: { gt: newStartDate } }],
          },
          select: { id: true, contractNumber: true, status: true },
        });
        if (conflicting) {
          throw new RpcException({
            statusCode: 409,
            message: `Phòng này đang trùng lịch với hợp đồng khác (${conflicting.contractNumber}) trong giai đoạn gia hạn.`,
          });
        }
      }
    }

    const resolvedDepositAmount =
      depositAmount !== undefined
        ? depositAmount
        : (contract.depositAmount !== null && contract.depositAmount !== undefined ? Number(contract.depositAmount) : undefined);

    const baseTermsParams =
      contract.termsParameters && typeof contract.termsParameters === 'object'
        ? { ...(contract.termsParameters as Record<string, any>) }
        : {};
    delete baseTermsParams.cancelledRenewedFromContractId;

    if (resolvedDepositAmount !== undefined || Object.keys(baseTermsParams).length > 0) {
      const valResult = this.penaltyCapValidator.validateClauseParameters({
        parameters: {
          ...baseTermsParams,
          ...(resolvedDepositAmount !== undefined ? { depositAmount: Number(resolvedDepositAmount) } : {}),
        },
      });
      if (!valResult.isValid) {
        throw new RpcException({
          statusCode: 400,
          message: valResult.errors.join(' '),
        });
      }
    }

    const activeTermIds = (contract.terms || [])
      .filter((ct: any) => ct?.term?.status === 'ACTIVE' && ct?.termId)
      .map((ct: any) => ct.termId as string);

    const resolvedRequireSignature =
      requireSignature !== undefined ? Boolean(requireSignature) : Boolean(contract.requireSignature);

    const mergedTermsParams = {
      ...baseTermsParams,
      renewedFromContractId: contract.id,
      renewedFromContractNumber: contract.contractNumber,
      renewalInitiatedBy: initiatedBy,
      ...(renewalRequestId ? { renewalRequestId } : {}),
      depositCarriedOver: Number(resolvedDepositAmount || 0) > 0,
    };

    const newContractNumber = await this.generateContractNumber();
    const servicesToCopy = (contract.services || []).map((svc: any) => ({
      servicePriceId: svc.servicePriceId,
      quantity: svc.quantity ?? 1,
      createdAt: now,
    }));

    const createdRenewal = await tx.contract.create({
      data: {
        contractNumber: newContractNumber,
        providerId,
        customerId: contract.customerId,
        roomId: contract.roomId,
        startDate: newStartDate,
        endDate: normalizedNewEndDate,
        status: ContractStatus.DRAFT,
        requireSignature: resolvedRequireSignature,
        depositAmount: resolvedDepositAmount !== undefined ? resolvedDepositAmount : null,
        termsParameters: mergedTermsParams,
        renewedFromContractId: contract.id,
        createdAt: now,
        updatedAt: now,
        ...(servicesToCopy.length > 0
          ? { services: { create: servicesToCopy } }
          : {}),
        ...(activeTermIds.length > 0
          ? {
              terms: {
                create: activeTermIds.map((termId: string) => ({ termId, createdAt: now })),
              },
            }
          : {}),
      },
      include: { services: true, terms: { include: { term: true } }, files: true },
    });
    await this.syncProducer?.enqueueContractSynced(tx, createdRenewal, createdRenewal.services);
    return createdRenewal;
  }

  /**
   * Lấy danh sách yêu cầu gia hạn hợp đồng thuộc nhà cung cấp (server-side scoped theo providerId).
   */
  async findRenewalRequests(query: RenewalRequestQueryPayload) {
    const providerId = query.providerId;
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const status = query.status && query.status !== 'ALL' ? (query.status as RenewalRequestStatus) : undefined;

    const where: Prisma.ContractRenewalRequestWhereInput = {
      providerId,
      ...(status ? { status } : {}),
      ...(query.contractId ? { contractId: query.contractId } : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.contractRenewalRequest.findMany({
        where,
        include: {
          contract: {
            select: {
              id: true,
              contractNumber: true,
              roomId: true,
              customerId: true,
              startDate: true,
              endDate: true,
              status: true,
              depositAmount: true,
              revision: true,
              requireSignature: true,
            },
          },
          resultingContract: {
            select: {
              id: true,
              contractNumber: true,
              status: true,
              startDate: true,
              endDate: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: (page - 1) * limit,
      }),
      this.prisma.contractRenewalRequest.count({ where }),
    ]);

    const uniqueCustomerIds = [
      ...new Set(
        items
          .map((item) => item.customerId || item.contract?.customerId)
          .filter((cid): cid is string => Boolean(cid)),
      ),
    ];
    const contractIdsByCustomerId = await this.getContractIdsByCustomerIdsSafe(providerId, uniqueCustomerIds);
    const settlementEntries = await Promise.all(
      uniqueCustomerIds.map(async (cid) => [
        cid,
        await this.getCustomerInvoiceSettlementSummarySafe(
          providerId,
          cid,
          undefined,
          contractIdsByCustomerId.get(cid) ?? [],
        ),
      ] as const),
    );
    const settlementByCustomerId = new Map<string, InvoiceSettlementSummary | null>(settlementEntries);

    return {
      data: items.map((item) => {
        const cid = item.customerId || item.contract?.customerId;
        const summary = cid ? (settlementByCustomerId.get(cid) ?? null) : null;
        return {
          ...item,
          invoiceSettlementSummary: summary ? { ...summary, contractId: item.contractId } : null,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Provider duyệt yêu cầu gia hạn của khách hàng:
   * Chặn cứng nếu còn hóa đơn chưa thanh toán -> Tạo HĐ gia hạn mới ở trạng thái DRAFT -> Render PDF snapshot -> Outbox.
   */
  async approveRenewalRequest(
    providerId: string,
    contractId: string,
    requestId: string,
    dto: ApproveRenewalRequestPayload = {},
  ) {
    await this.assertProviderNotRestricted(providerId);

    return this.runWithIdempotency(
      'CONTRACT_RENEWAL_APPROVE',
      dto.idempotencyKey,
      providerId,
      { contractId, requestId, ...dto, idempotencyKey: undefined },
      async () => {
        await this.assertContractCustomerHasNoUnsettledInvoices(providerId, contractId);

        const now = new Date();
        const txResult = await (
          typeof this.prisma.$transaction === 'function'
            ? this.prisma.$transaction(
                async (tx) => this.executeApproveRenewalTx(tx, providerId, contractId, requestId, dto, now),
                { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10000 },
              )
            : this.executeApproveRenewalTx(this.prisma, providerId, contractId, requestId, dto, now)
        );

        let signingFile = null;
        try {
          signingFile = await this.createSigningFile(providerId, txResult.newContract.id, txResult.newContract);
        } catch (err: any) {
          this.logger.warn(
            `[approveRenewalRequest] Không thể tạo sẵn PDF snapshot cho HĐ gia hạn ${txResult.newContract.id}: ${err?.message || err}`,
          );
        }

        this.contractRealtime.emitStatusChanged({
          contractId: txResult.originalContract.id,
          status: txResult.originalContract.status,
          recipientUserIds: [providerId, txResult.originalContract.customerId],
        });
        this.contractRealtime.emitStatusChanged({
          contractId: txResult.newContract.id,
          status: txResult.newContract.status,
          recipientUserIds: [providerId, txResult.newContract.customerId],
        });

        return {
          renewalRequest: txResult.updatedRequest,
          contract: {
            ...txResult.newContract,
            ...(signingFile ? { files: [signingFile] } : {}),
          },
        };
      },
    );
  }

  private async executeApproveRenewalTx(
    tx: any,
    providerId: string,
    contractId: string,
    requestId: string,
    dto: ApproveRenewalRequestPayload,
    now: Date,
  ) {
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`
        SELECT id FROM contract
        WHERE id = ${contractId}::uuid AND "provider_id" = ${providerId}::uuid
        FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT id FROM contract_renewal_request
        WHERE id = ${requestId}::uuid AND "contract_id" = ${contractId}::uuid
        FOR UPDATE
      `;
    }

    const [contract, request] = await Promise.all([
      tx.contract.findFirst({
        where: { id: contractId, providerId },
        include: { services: true, terms: { include: { term: true } } },
      }),
      tx.contractRenewalRequest.findFirst({
        where: { id: requestId, contractId, providerId },
      }),
    ]);

    if (!contract) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy hợp đồng.' });
    }
    if (!request) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy yêu cầu gia hạn.' });
    }
    if (request.status !== RenewalRequestStatus.PENDING) {
      throw new RpcException({
        statusCode: 409,
        message: `Yêu cầu gia hạn đã ở trạng thái ${request.status}, không thể duyệt lại.`,
      });
    }
    if (
      contract.revision !== request.expectedContractRevision ||
      (dto.expectedContractRevision !== undefined && contract.revision !== dto.expectedContractRevision)
    ) {
      throw new RpcException({
        statusCode: 409,
        message: 'Hợp đồng gốc đã thay đổi kể từ lúc gửi yêu cầu gia hạn. Vui lòng tải lại dữ liệu mới nhất.',
      });
    }

    const approvedEndDate = dto.approvedEndDate
      ? this.toUtcDateOnly(dto.approvedEndDate)
      : this.toUtcDateOnly(request.requestedEndDate);

    const newContract = await this.createRenewalDraftInTransaction(tx, {
      providerId,
      contract,
      newEndDate: approvedEndDate,
      depositAmount: dto.depositAmount,
      requireSignature: dto.requireSignature,
      initiatedBy: 'CUSTOMER_REQUEST',
      renewalRequestId: request.id,
      now,
    });

    const updatedRequest = await tx.contractRenewalRequest.update({
      where: { id: request.id },
      data: {
        status: RenewalRequestStatus.APPROVED,
        resultingContractId: newContract.id,
        resultingContractRevision: newContract.revision,
        reviewedAt: now,
        decisionNote: dto.decisionNote?.trim() || null,
      },
    });

    await this.outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      subject: request.id,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.RENEWAL_APPROVED,
      payload: {
        renewalRequestId: request.id,
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        newContractId: newContract.id,
        newContractNumber: newContract.contractNumber,
        providerId,
        customerId: contract.customerId,
        newStartDate: newContract.startDate,
        newEndDate: newContract.endDate,
        initiatedBy: 'CUSTOMER_REQUEST',
        approvedAt: now.toISOString(),
      },
    });

    return { originalContract: contract, newContract, updatedRequest };
  }

  /**
   * Provider từ chối yêu cầu gia hạn hợp đồng của khách hàng.
   */
  async rejectRenewalRequest(
    providerId: string,
    contractId: string,
    requestId: string,
    dto: RejectRenewalRequestPayload,
  ) {
    await this.assertProviderNotRestricted(providerId);

    const decisionNote = dto.decisionNote?.trim();
    if (!decisionNote || decisionNote.length < 5) {
      throw new RpcException({
        statusCode: 400,
        message: 'Vui lòng nhập lý do từ chối gia hạn tối thiểu 5 ký tự.',
      });
    }
    if (decisionNote.length > 1000) {
      throw new RpcException({
        statusCode: 400,
        message: 'Lý do từ chối không được vượt quá 1000 ký tự.',
      });
    }

    const now = new Date();
    const executeReject = async (tx: any) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`
          SELECT id FROM contract_renewal_request
          WHERE id = ${requestId}::uuid AND "contract_id" = ${contractId}::uuid AND "provider_id" = ${providerId}::uuid
          FOR UPDATE
        `;
      }

      const [contract, request] = await Promise.all([
        tx.contract.findFirst({
          where: { id: contractId, providerId },
          select: { id: true, contractNumber: true, customerId: true, status: true, revision: true },
        }),
        tx.contractRenewalRequest.findFirst({
          where: { id: requestId, contractId, providerId },
        }),
      ]);

      if (!contract) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy hợp đồng.' });
      }
      if (!request) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy yêu cầu gia hạn.' });
      }
      if (request.status !== RenewalRequestStatus.PENDING) {
        throw new RpcException({
          statusCode: 409,
          message: `Yêu cầu gia hạn đã ở trạng thái ${request.status}, không thể từ chối.`,
        });
      }

      const updatedRequest = await tx.contractRenewalRequest.update({
        where: { id: request.id },
        data: {
          status: RenewalRequestStatus.REJECTED,
          reviewedAt: now,
          decisionNote,
        },
      });

      await this.outboxService.publishLocal(tx, {
        aggregateType: 'Contract',
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        subject: request.id,
        orderingKey: contract.id,
        eventType: ContractEventPatterns.RENEWAL_REJECTED,
        payload: {
          renewalRequestId: request.id,
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          providerId,
          customerId: contract.customerId,
          decisionNote,
          rejectedAt: now.toISOString(),
        },
      });

      return { contract, updatedRequest };
    };

    const txResult =
      typeof this.prisma.$transaction === 'function'
        ? await this.prisma.$transaction(executeReject, {
            isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
            timeout: 10000,
          })
        : await executeReject(this.prisma);

    this.contractRealtime.emitStatusChanged({
      contractId: txResult.contract.id,
      status: txResult.contract.status,
      recipientUserIds: [providerId, txResult.contract.customerId],
    });

    return txResult.updatedRequest;
  }

  /**
   * Provider chủ động tạo hợp đồng gia hạn (nối thẳng với AI Insights / nút gia hạn trên ContractDetail).
   */
  async createProactiveRenewalContract(
    providerId: string,
    contractId: string,
    dto: CreateProactiveRenewalPayload = {},
  ) {
    await this.assertProviderNotRestricted(providerId);

    return this.runWithIdempotency(
      'CONTRACT_RENEW_PROACTIVE',
      dto.idempotencyKey,
      providerId,
      { contractId, ...dto, idempotencyKey: undefined },
      async () => {
        await this.assertContractCustomerHasNoUnsettledInvoices(providerId, contractId);

        const now = new Date();
        const txResult = await (
          typeof this.prisma.$transaction === 'function'
            ? this.prisma.$transaction(
                async (tx) => this.executeProactiveRenewalTx(tx, providerId, contractId, dto, now),
                { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10000 },
              )
            : this.executeProactiveRenewalTx(this.prisma, providerId, contractId, dto, now)
        );

        let signingFile = null;
        try {
          signingFile = await this.createSigningFile(providerId, txResult.newContract.id, txResult.newContract);
        } catch (err: any) {
          this.logger.warn(
            `[createProactiveRenewalContract] Không thể tạo sẵn PDF snapshot cho HĐ gia hạn ${txResult.newContract.id}: ${err?.message || err}`,
          );
        }

        this.contractRealtime.emitStatusChanged({
          contractId: txResult.originalContract.id,
          status: txResult.originalContract.status,
          recipientUserIds: [providerId, txResult.originalContract.customerId],
        });
        this.contractRealtime.emitStatusChanged({
          contractId: txResult.newContract.id,
          status: txResult.newContract.status,
          recipientUserIds: [providerId, txResult.newContract.customerId],
        });

        return {
          ...txResult.newContract,
          ...(signingFile ? { files: [signingFile] } : {}),
        };
      },
    );
  }

  private async executeProactiveRenewalTx(
    tx: any,
    providerId: string,
    contractId: string,
    dto: CreateProactiveRenewalPayload,
    now: Date,
  ) {
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`
        SELECT id FROM contract
        WHERE id = ${contractId}::uuid AND "provider_id" = ${providerId}::uuid
        FOR UPDATE
      `;
    }

    const contract = await tx.contract.findFirst({
      where: { id: contractId, providerId },
      include: { services: true, terms: { include: { term: true } } },
    });
    if (!contract) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy hợp đồng.' });
    }

    if (tx.contractRenewalRequest?.findFirst) {
      const pendingRequest = await tx.contractRenewalRequest.findFirst({
        where: { contractId: contract.id, status: RenewalRequestStatus.PENDING },
        select: { id: true },
      });
      if (pendingRequest) {
        throw new RpcException({
          statusCode: 409,
          message: 'Hợp đồng này đang có yêu cầu gia hạn từ khách hàng chờ duyệt. Vui lòng duyệt trực tiếp yêu cầu đó.',
        });
      }
    }

    if (!contract.endDate) {
      throw new RpcException({
        statusCode: 400,
        message: 'Hợp đồng vô thời hạn không cần gia hạn.',
      });
    }

    let resolvedNewEndDate: Date;
    if (dto.newEndDate) {
      resolvedNewEndDate = this.toUtcDateOnly(dto.newEndDate);
    } else if (dto.extensionMonths && Number.isInteger(dto.extensionMonths) && dto.extensionMonths > 0) {
      const todayVnUtc = this.getVnTodayDateUtc(now);
      const oldEndDateUtc = this.toUtcDateOnly(contract.endDate);
      const baseStart = oldEndDateUtc.getTime() >= todayVnUtc.getTime() ? oldEndDateUtc : todayVnUtc;
      resolvedNewEndDate = this.addMonthsUtcDate(baseStart, dto.extensionMonths);
    } else {
      throw new RpcException({
        statusCode: 400,
        message: 'Vui lòng cung cấp ngày kết thúc mới hoặc số tháng gia hạn hợp lệ.',
      });
    }

    const newContract = await this.createRenewalDraftInTransaction(tx, {
      providerId,
      contract,
      newEndDate: resolvedNewEndDate,
      depositAmount: dto.depositAmount,
      requireSignature: dto.requireSignature,
      initiatedBy: 'PROVIDER',
      now,
    });

    await this.outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      subject: newContract.id,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.RENEWAL_APPROVED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        newContractId: newContract.id,
        newContractNumber: newContract.contractNumber,
        providerId,
        customerId: contract.customerId,
        newStartDate: newContract.startDate,
        newEndDate: newContract.endDate,
        initiatedBy: 'PROVIDER',
        note: dto.note?.trim() || null,
        approvedAt: now.toISOString(),
      },
    });

    return { originalContract: contract, newContract };
  }

  /**
   * Ensures the selected room belongs to the exact roomType and property linked
   * to the lodging service(s) in the contract.
   */
  private assertRoomMatchesServiceRoomType(
    targetRoom: {
      roomTypeId?: string | null;
      propertyId?: string | null;
    },
    priceList: Array<{
      service?: {
        id?: string;
        name?: string;
        roomTypeId?: string | null;
        roomType?: { id?: string; typeName?: string; propertyId?: string | null } | null;
      } | null;
    }>,
  ): void {
    const roomTypeServices = (priceList || [])
      .map((item) => item?.service)
      .filter((svc): svc is NonNullable<typeof svc> & { roomTypeId: string } => Boolean(svc?.roomTypeId));

    if (roomTypeServices.length === 0) return;

    const distinctRoomTypeIds = [...new Set(roomTypeServices.map((svc) => svc.roomTypeId))];
    if (distinctRoomTypeIds.length > 1) {
      throw new RpcException({
        statusCode: 400,
        message: 'Không thể chọn nhiều dịch vụ gắn với các loại phòng khác nhau trong cùng một hợp đồng.',
      });
    }

    const requiredService = roomTypeServices[0];
    const requiredRoomTypeId = requiredService.roomTypeId;
    const requiredPropertyId = requiredService.roomType?.propertyId ?? null;

    if (targetRoom.roomTypeId && targetRoom.roomTypeId !== requiredRoomTypeId) {
      throw new RpcException({
        statusCode: 400,
        message: `Phòng đã chọn không khớp với loại phòng của dịch vụ "${requiredService.name || 'lưu trú'}".`,
      });
    }

    if (requiredPropertyId && targetRoom.propertyId && targetRoom.propertyId !== requiredPropertyId) {
      throw new RpcException({
        statusCode: 400,
        message: `Phòng đã chọn không thuộc bất động sản của dịch vụ "${requiredService.name || 'lưu trú'}".`,
      });
    }
  }

  private async assertDepositAllowedForServices(
    providerId: string,
    services: Array<{ servicePriceId: string }>,
  ): Promise<void> {
    const priceIds = [...new Set((services ?? []).map((service) => service.servicePriceId).filter(Boolean))];
    if (priceIds.length === 0) {
      throw new RpcException({
        statusCode: 400,
        message: 'Chỉ dịch vụ định kỳ mới được phép khai báo tiền đặt cọc.',
      });
    }

    let prices: Array<{ id: string; service?: { billingRule?: { billingFrequency?: string } | null } | null }>;
    try {
      prices = await this.resolveProviderCatalogPrices(providerId, priceIds, {
        throwOnRpcError: true,
      });
    } catch (error) {
      this.logger.warn(`Could not verify billing frequency for deposit validation: ${(error as any)?.message || error}`);
      throw new RpcException({
        statusCode: 503,
        message: 'Không thể xác minh chu kỳ thanh toán của dịch vụ để kiểm tra tiền đặt cọc.',
      });
    }

    if (
      !Array.isArray(prices) ||
      prices.length !== priceIds.length ||
      prices.some((price) => price.service?.billingRule?.billingFrequency !== 'RECURRING')
    ) {
      throw new RpcException({
        statusCode: 400,
        message: 'Chỉ hợp đồng gồm các dịch vụ định kỳ mới được phép khai báo tiền đặt cọc.',
      });
    }
  }
}
