import { Injectable, Inject, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { OcrService } from '../ocr/ocr.service';
import { Prisma, Meter } from '@prisma/client-billing';
import {
  CatalogPatterns,
  DegradedMeta,
  MeteringEventPatterns,
  OutboxService,
  ProviderContractPatterns,
  SecureRpcService,
} from '@app/common';
import { BILLING_PROJECTION_NAMES, BillingProjectionService } from '../projections/billing-projection.service';
import { CreateMeterDto } from '@app/common/dto/billing/create-meter.dto';
import { UpdateMeterDto } from '@app/common/dto/billing/update-meter.dto';
import { ExcelRowDto } from './dto/meter.dto';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';

export interface MeterContext {
  meter: Meter;
  room: Record<string, unknown> | null;
  contract: Record<string, unknown> | null;
}

@Injectable()
export class MetersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ocrService: OcrService,
    @Inject('CATALOG_SERVICE') private readonly catalogClient: ClientProxy,
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
    @Optional() private readonly outboxService?: OutboxService,
    @Optional() private readonly projectionService?: BillingProjectionService,
  ) {}

  async findMeters(payload: { providerId: string; page?: string; limit?: string; roomId?: string; status?: 'ACTIVE' | 'INACTIVE' }) {
    const { providerId } = payload;
    const page = payload.page ? Number(payload.page) : 1;
    const limit = payload.limit ? Number(payload.limit) : 10;
    const skip = (page - 1) * limit;

    const where: Prisma.MeterWhereInput = {
      providerId,
      ...(payload.roomId ? { roomId: payload.roomId } : {}),
      ...(payload.status ? { status: payload.status } : {}),
    };

    const [total, data] = await Promise.all([
      this.prisma.meter.count({ where }),
      this.prisma.meter.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit })
    ]);
    return { data, total, page, limit };
  }

  private async assertRoomOwnedByProvider(providerId: string, roomId: string) {
    let rooms: any[] = [];
    try {
      rooms = await this.secureRpc.send<any[]>(
        this.catalogClient,
        { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER },
        { providerId, roomIds: [roomId] },
      );
    } catch {
      throw new RpcException(new BadRequestException('Không thể xác thực thông tin phòng từ Catalog Service'));
    }

    if (!Array.isArray(rooms) || rooms.length === 0) {
      throw new RpcException(new NotFoundException('Phòng không tồn tại hoặc không thuộc quyền quản lý'));
    }

    return rooms[0];
  }

  private async assertMeteredServiceOwnedByProvider(providerId: string, serviceId: string) {
    let service: any = null;
    try {
      service = await this.secureRpc.send<any>(
        this.catalogClient,
        { cmd: CatalogPatterns.SERVICES_FIND_ONE },
        { providerId, serviceId },
      );
    } catch {
      throw new RpcException(new NotFoundException('Dịch vụ không tồn tại hoặc không thuộc quyền quản lý'));
    }

    if (!service || service.status === 'INACTIVE' || service.status === 'REJECT') {
      throw new RpcException(new BadRequestException('Dịch vụ không khả dụng để gán đồng hồ'));
    }

    const billingRule = service.billingRule;
    const isMetered = billingRule?.calculationMethod === 'METERED' || billingRule?.usageSource === true;
    if (!isMetered) {
      throw new RpcException(new BadRequestException('Chỉ dịch vụ tính theo chỉ số công tơ (METERED) mới có thể tạo đồng hồ'));
    }

    return service;
  }

  async createMeter(providerId: string, createdBy: string, dto: CreateMeterDto) {
    const [room, service] = await Promise.all([
      this.assertRoomOwnedByProvider(providerId, dto.roomId),
      this.assertMeteredServiceOwnedByProvider(providerId, dto.serviceId),
    ]);

    const existingActive = await this.prisma.meter.findFirst({
      where: {
        providerId,
        roomId: dto.roomId,
        serviceId: dto.serviceId,
        status: 'ACTIVE',
      },
      select: { id: true },
    });
    if (existingActive) {
      throw new RpcException(new BadRequestException('Phòng này đã có đồng hồ đang hoạt động cho dịch vụ đã chọn'));
    }

    const resolvedUnit = dto.unit?.trim() || service?.prices?.[0]?.unit?.trim() || '';
    if (!resolvedUnit) {
      throw new RpcException(new BadRequestException('Vui lòng nhập đơn vị đo của đồng hồ (VD: kWh, m³)'));
    }

    const resolvedName =
      dto.name?.trim() ||
      `Đồng hồ ${service.name}${room?.roomNumber ? ` - ${room.roomNumber}` : ''}`;

    const hasInitialValue = dto.initialValue !== undefined && dto.initialValue !== null;
    const initialValue = hasInitialValue ? Number(dto.initialValue) : null;
    if (hasInitialValue && (!Number.isFinite(initialValue) || (initialValue as number) < 0 || (initialValue as number) > 999999999)) {
      throw new RpcException(new BadRequestException('Chỉ số ban đầu không hợp lệ'));
    }

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const meter = await tx.meter.create({
        data: {
          providerId,
          serviceId: dto.serviceId,
          roomId: dto.roomId,
          name: resolvedName,
          unit: resolvedUnit,
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        },
      });

      if (initialValue !== null) {
        await tx.meterReading.create({
          data: {
            meterId: meter.id,
            roomId: dto.roomId,
            contractId: null,
            recordedBy: createdBy,
            value: initialValue,
            source: 'MANUAL',
            status: 'VALID',
            createdAt: now,
            updatedAt: now,
          },
        });
      }

      return meter;
    });
  }

  async updateMeter(providerId: string, meterId: string, dto: UpdateMeterDto) {
    const existing = await this.prisma.meter.findFirst({
      where: { id: meterId, providerId },
    });
    if (!existing) {
      throw new RpcException(new NotFoundException('Không tìm thấy đồng hồ'));
    }

    const targetRoomId = dto.roomId !== undefined ? dto.roomId : existing.roomId;
    const targetStatus = dto.status ?? existing.status;

    if (dto.roomId !== undefined && dto.roomId !== existing.roomId) {
      await this.assertRoomOwnedByProvider(providerId, dto.roomId);
    }

    if (targetStatus === 'ACTIVE' && targetRoomId) {
      const duplicate = await this.prisma.meter.findFirst({
        where: {
          id: { not: meterId },
          providerId,
          roomId: targetRoomId,
          serviceId: existing.serviceId,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new RpcException(new BadRequestException('Phòng đích đã có đồng hồ đang hoạt động cho dịch vụ này'));
      }
    }

    const trimmedName = dto.name !== undefined ? dto.name.trim() : undefined;
    const trimmedUnit = dto.unit !== undefined ? dto.unit.trim() : undefined;
    if (trimmedName !== undefined && !trimmedName) {
      throw new RpcException(new BadRequestException('Tên đồng hồ không được để trống'));
    }
    if (trimmedUnit !== undefined && !trimmedUnit) {
      throw new RpcException(new BadRequestException('Đơn vị đo không được để trống'));
    }

    return this.prisma.meter.update({
      where: { id: meterId },
      data: {
        ...(dto.roomId !== undefined && { roomId: dto.roomId }),
        ...(trimmedName !== undefined && { name: trimmedName }),
        ...(trimmedUnit !== undefined && { unit: trimmedUnit }),
        ...(dto.status !== undefined && { status: dto.status }),
        updatedAt: new Date(),
      },
    });
  }

  async findGroupedMeters(providerId: string, roomIds: string[], month: number, year: number, contractIdsByRoom: Record<string, string> = {}) {
    if (roomIds.length === 0) return {};
    const startOfMonth = new Date(year, month - 1, 1);
    const startOfNextMonth = new Date(year, month, 1);
    const readingScope = { roomId: { in: roomIds }, status: 'VALID' as const, meter: { providerId } };
    const [meters, currentReadings, previousReadings] = await Promise.all([
      this.prisma.meter.findMany({ where: { providerId, status: 'ACTIVE' }, select: { id: true, serviceId: true, roomId: true, name: true, unit: true } }),
      this.prisma.meterReading.findMany({
        where: { ...readingScope, createdAt: { gte: startOfMonth, lt: startOfNextMonth } },
        distinct: ['roomId', 'meterId'],
        orderBy: [{ roomId: 'asc' }, { meterId: 'asc' }, { createdAt: 'desc' }],
      }),
      this.prisma.meterReading.findMany({
        where: { ...readingScope, createdAt: { lt: startOfMonth } },
        distinct: ['roomId', 'meterId'],
        orderBy: [{ roomId: 'asc' }, { meterId: 'asc' }, { createdAt: 'desc' }],
      }),
    ]);
    const currentByKey = new Map<string, typeof currentReadings[number]>(
      currentReadings.map((reading) => [`${reading.roomId}:${reading.meterId}`, reading] as const),
    );
    const previousByKey = new Map<string, typeof previousReadings[number]>(
      previousReadings.map((reading) => [`${reading.roomId}:${reading.meterId}`, reading] as const),
    );

    // Prefer the period-linked snapshot so a reading entered late still appears
    // under the month/contract period it represents, not its upload timestamp.
    const readingDate = new Date(Date.UTC(year, month, 0));
    const periodLookups = await Promise.all([...new Set(Object.values(contractIdsByRoom).filter(Boolean))].map(async (contractId) => {
      try {
        const window = await this.secureRpc.send<any>(
          this.contractClient,
          { cmd: CustomerPatterns.GET_RECURRING_BILLING_PERIOD_FOR_DATE },
          { contractId, readingDate: readingDate.toISOString() },
          10_000,
        );
        return [contractId, {
          currentId: window?.billingPeriod?.id as string | undefined,
          previousId: window?.previousBillingPeriod?.id as string | undefined,
        }] as const;
      } catch {
        return [contractId, null] as const;
      }
    }));
    const periodsByContractId = new Map(periodLookups);
    const periodIds = [...new Set([...periodsByContractId.values()].flatMap((periods) => [periods.currentId, periods.previousId]).filter((id): id is string => Boolean(id)))];
    const contractByBillingPeriodId = new Map<string, { kind: 'current' | 'previous'; contractId: string }>();
    for (const [contractId, periods] of periodsByContractId) {
      if (periods.currentId) contractByBillingPeriodId.set(periods.currentId, { kind: 'current', contractId });
      if (periods.previousId) contractByBillingPeriodId.set(periods.previousId, { kind: 'previous', contractId });
    }
    if (periodIds.length > 0) {
      const usageRows = await this.prisma.serviceUsage.findMany({
        where: { billingPeriodId: { in: periodIds } },
        include: { startReading: true, endReading: true },
      });
      for (const usage of usageRows) {
        const period = usage.billingPeriodId ? contractByBillingPeriodId.get(usage.billingPeriodId) : null;
        if (period?.kind === 'current' && usage.endReading.status === 'VALID') currentByKey.set(`${usage.endReading.roomId}:${usage.endReading.meterId}`, usage.endReading);
        if (period?.kind === 'previous' && usage.endReading.status === 'VALID') previousByKey.set(`${usage.endReading.roomId}:${usage.endReading.meterId}`, usage.endReading);
        if (period?.kind === 'current' && usage.startReading.status === 'VALID') previousByKey.set(`${usage.startReading.roomId}:${usage.startReading.meterId}`, usage.startReading);
      }
    }

    // Prefer meters explicitly assigned to each room (`meter.roomId === roomId`),
    // while keeping backward-compatible fallback to legacy shared meters (`roomId === null`)
    // for serviceIds that do not have a dedicated meter on that room.
    const roomMetersMap = new Map<string, typeof meters>();
    const legacySharedMap = new Map<string, typeof meters[number]>();
    for (const meter of meters) {
      if (meter.roomId) {
        const list = roomMetersMap.get(meter.roomId) || [];
        list.push(meter);
        roomMetersMap.set(meter.roomId, list);
      } else {
        const key = meter.serviceId || meter.unit;
        if (!legacySharedMap.has(key)) {
          legacySharedMap.set(key, meter);
        }
      }
    }
    const legacySharedMeters = Array.from(legacySharedMap.values());

    return Object.fromEntries(roomIds.map((roomId) => {
      const assigned = roomMetersMap.get(roomId) || [];
      const assignedServiceKeys = new Set(assigned.map((m) => m.serviceId || m.unit));
      const effectiveMeters = [
        ...assigned,
        ...legacySharedMeters.filter((m) => !assignedServiceKeys.has(m.serviceId || m.unit)),
      ];

      return [roomId, effectiveMeters.map((meter) => {
        const key = `${roomId}:${meter.id}`;
        return {
          meter: {
            id: meter.id,
            serviceId: meter.serviceId,
            serviceName: meter.name,
            unit: meter.unit,
            ...(meter.roomId ? { roomId: meter.roomId } : {}),
          },
          currentReading: currentByKey.get(key) ?? null,
          previousReading: previousByKey.get(key) ?? null,
        };
      })];
    }));
  }

  async processOcr(imgUrl: string) {
    const value = await this.ocrService.processImage(imgUrl);
    return { value };
  }

  private async fetchValidationContext(providerId: string, data: { roomId?: string; contractId?: string; meterId: string }) {
    let room = null;
    let contract = null;

    if (data.roomId) {
      try {
        const rooms = await this.secureRpc.send<any[]>(this.catalogClient, { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER }, { providerId, roomIds: [data.roomId] });
        if (!rooms || rooms.length === 0) throw new RpcException(new NotFoundException('Room not found or unauthorized'));
        room = rooms[0];
      } catch (err) {
        if (err instanceof RpcException) throw err;
        throw new RpcException('Catalog Service failed');
      }
    }
    if (data.contractId) {
      try {
        const contractsMap = await this.secureRpc.send<any>(this.contractClient, { cmd: ProviderContractPatterns.FIND_BY_IDS }, { providerId, contractIds: [data.contractId] });
        contract = contractsMap?.[data.contractId];
        if (!contract || contract.providerId !== providerId) throw new RpcException(new NotFoundException('Contract not found or unauthorized'));
      } catch (err) {
        if (err instanceof RpcException) throw err;
        throw new RpcException('Contract Service failed');
      }
    }

    const meter = await this.prisma.meter.findFirst({ where: { id: data.meterId, providerId, status: 'ACTIVE' } });
    if (!meter) throw new RpcException(new NotFoundException('Meter not found'));

    if (meter.roomId) {
      if (data.roomId && meter.roomId !== data.roomId) {
        throw new RpcException(new BadRequestException('Đồng hồ này được gắn cho phòng khác, không thể ghi chỉ số cho phòng đã chọn'));
      }
      if (contract?.roomId && contract.roomId !== meter.roomId) {
        throw new RpcException(new BadRequestException('Đồng hồ này không thuộc phòng của hợp đồng'));
      }
    }

    return { room, contract, meter };
  }

  async createMeterReadingCore(providerId: string, data: ExcelRowDto | any, recordedBy: string, source: 'MANUAL' | 'IMAGE' | 'EXCEL_IMPORT', context: MeterContext) {
    const { meter, room, contract } = context;
    if (!meter) throw new RpcException(new NotFoundException('Meter missing in context'));

    const numericValue = Number(data.value);
    if (!Number.isFinite(numericValue) || numericValue < 0) {
      throw new RpcException(new BadRequestException('Chỉ số công tơ không hợp lệ'));
    }

    const readingDate = data.readingDate ? new Date(data.readingDate) : new Date();
    if (Number.isNaN(readingDate.getTime())) {
      throw new RpcException(new BadRequestException('Ngày/kỳ ghi chỉ số không hợp lệ'));
    }
    const normalizedReadingDate = new Date(Date.UTC(readingDate.getUTCFullYear(), readingDate.getUTCMonth(), readingDate.getUTCDate()));
    let billingWindow: any = null;
    if (data.contractId) {
      billingWindow = await this.secureRpc.send<any>(
        this.contractClient,
        { cmd: CustomerPatterns.GET_RECURRING_BILLING_PERIOD_FOR_DATE },
        { contractId: data.contractId, readingDate: normalizedReadingDate.toISOString() },
        10_000,
      );
    }

    const scope = {
      meterId: meter.id,
      status: 'VALID' as const,
      ...(data.roomId ? { roomId: data.roomId } : {}),
      ...(data.contractId ? { contractId: data.contractId } : {}),
    };
    let previousReading: any = null;
    if (billingWindow?.previousBillingPeriod?.id) {
      const priorUsage = await this.prisma.serviceUsage.findMany({
        where: { billingPeriodId: billingWindow.previousBillingPeriod.id },
        include: { endReading: true },
      });
      previousReading = priorUsage
        .map((usage) => usage.endReading)
        .filter((reading) => reading.meterId === meter.id && reading.status === 'VALID' &&
          (!data.roomId || reading.roomId === data.roomId) &&
          (!data.contractId || reading.contractId === data.contractId))
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0] ?? null;
    }
    if (!previousReading && billingWindow?.billingPeriod?.periodStart) {
      previousReading = await this.prisma.meterReading.findFirst({
        where: { ...scope, createdAt: { lt: new Date(billingWindow.billingPeriod.periodStart) } },
        orderBy: { createdAt: 'desc' },
      });
    }
    if (!previousReading && !billingWindow) {
      previousReading = await this.prisma.meterReading.findFirst({
        where: scope,
        orderBy: { createdAt: 'desc' },
      });
    }

    const existingPeriodUsage = billingWindow?.billingPeriod?.id
      ? await this.prisma.serviceUsage.findMany({
          where: { billingPeriodId: billingWindow.billingPeriod.id },
          include: { endReading: true },
        })
      : [];
    const duplicatePeriodReading = existingPeriodUsage.some((usage) =>
      usage.endReading.meterId === meter.id && usage.endReading.status === 'VALID' &&
      (!data.roomId || usage.endReading.roomId === data.roomId) &&
      (!data.contractId || usage.endReading.contractId === data.contractId),
    );
    if (duplicatePeriodReading) {
      throw new RpcException(new BadRequestException('Kỳ này đã có chỉ số được gắn với hóa đơn; hãy hủy chỉ số cũ trước khi nhập lại.'));
    }
    if (previousReading && numericValue <= Number(previousReading.value)) {
      throw new RpcException(new BadRequestException(
        `Chỉ số mới (${numericValue}) phải lớn hơn chỉ số kỳ trước (${Number(previousReading.value)})`,
      ));
    }
    const previousValue = previousReading ? Number(previousReading.value) : null;
    const now = new Date();
    const reading = await this.prisma.$transaction(async (tx) => {
      const created = await tx.meterReading.create({
        data: {
          meterId: meter.id,
          roomId: data.roomId ?? null,
          contractId: data.contractId ?? null,
          value: numericValue,
          source,
          imgUrl: data.imgUrl,
          recordedBy,
          status: 'VALID',
          createdAt: now,
          updatedAt: now,
        },
      });
      if (billingWindow?.billingPeriod?.id && previousReading) {
        await tx.serviceUsage.create({
          data: {
            billingPeriodId: billingWindow.billingPeriod.id,
            startReadingId: previousReading.id,
            endReadingId: created.id,
            createdAt: now,
          },
        });
      }

      // W0-04a: Phát hiện đột biến tiêu thụ (>= 200% trung bình 3 kỳ gần nhất) -> ghi Outbox TRONG CÙNG local tx
      if (
        previousValue !== null &&
        data.contractId &&
        this.outboxService &&
        (tx as any).outboxMessage &&
        typeof (tx as any).meterReading?.findMany === 'function'
      ) {
        const recentReadings = await (tx as any).meterReading.findMany({
          where: {
            meterId: meter.id,
            status: 'VALID',
            ...(data.roomId ? { roomId: data.roomId } : { contractId: data.contractId }),
          },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { id: true, value: true },
        });
        const baselineValues = (recentReadings || [])
          .filter((r: any) => r.id !== created.id)
          .map((r: any) => Number(r.value));
        const deltas: number[] = [];
        for (let i = 0; i < baselineValues.length - 1 && deltas.length < 3; i++) {
          const d = baselineValues[i] - baselineValues[i + 1];
          if (d > 0) deltas.push(d);
        }
        const currentConsumption = numericValue - previousValue;
        const avgConsumption =
          deltas.length > 0 ? deltas.reduce((sum, v) => sum + v, 0) / deltas.length : 0;

        if (avgConsumption > 0 && currentConsumption >= avgConsumption * 2) {
          await this.outboxService.publishLocal(tx, {
            aggregateType: 'MeterReading',
            aggregateId: created.id,
            aggregateRevision: 1,
            subject: created.id,
            orderingKey: data.contractId,
            source: 'urn:servicehub:billing-service',
            eventType: MeteringEventPatterns.SPIKE_DETECTED,
            payload: {
              contractId: data.contractId,
              providerId,
              meterId: meter.id,
              roomId: data.roomId || null,
              readingId: created.id,
              currentReading: numericValue,
              previousReading: previousValue,
              currentConsumption,
              averageConsumption: Number(avgConsumption.toFixed(2)),
              ratioPercent: Math.round((currentConsumption / avgConsumption) * 100),
            },
          });
        }
      }

      return created;
    });

    return reading;
  }

  async createMeterReading(providerId: string, data: ExcelRowDto | any, recordedBy: string, source: 'MANUAL' | 'IMAGE' | 'EXCEL_IMPORT') {
    const context = await this.fetchValidationContext(providerId, data);
    return this.createMeterReadingCore(providerId, data, recordedBy, source, context);
  }

  async previewImport(providerId: string, rows: ExcelRowDto[]) {
    const roomIds = [...new Set(rows.map(r => r.roomId).filter(Boolean))];
    const contractIds = [...new Set(rows.map(r => r.contractId).filter(Boolean))];

    const unavailableDependencies: string[] = [];
    let degradedMeta: DegradedMeta | undefined;

    const useRoomProj =
      roomIds.length > 0 &&
      this.projectionService &&
      (await this.projectionService.isProjectionReady(BILLING_PROJECTION_NAMES.ROOM));
    const useContractProj =
      contractIds.length > 0 &&
      this.projectionService &&
      (await this.projectionService.isProjectionReady(BILLING_PROJECTION_NAMES.CONTRACT));

    const [rooms, contractsMap] = await Promise.all([
      roomIds.length > 0
        ? useRoomProj && this.projectionService
          ? this.projectionService.getRoomsByIdsFromProjection(providerId, roomIds).then((res) => {
              if (res._meta) degradedMeta = res._meta;
              return res.data;
            })
          : this.secureRpc.send<any[]>(this.catalogClient, { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER }, { providerId, roomIds }).catch(() => {
              unavailableDependencies.push('catalog-service');
              return [];
            })
        : [],
      contractIds.length > 0
        ? useContractProj && this.projectionService
          ? this.projectionService.getContractsByIdsFromProjection(providerId, contractIds).then((res) => {
              if (res._meta && !degradedMeta) degradedMeta = res._meta;
              return res.data;
            })
          : this.secureRpc.send<any>(this.contractClient, { cmd: ProviderContractPatterns.FIND_BY_IDS }, { providerId, contractIds }).catch(() => {
              unavailableDependencies.push('contract-service');
              return {};
            })
        : {}
    ]);
    if (unavailableDependencies.length > 0 && !degradedMeta) {
      degradedMeta = {
        degraded: true,
        stale: true,
        lastSyncedAt: null,
        unavailableDependencies,
        reason: 'UPSTREAM_VALIDATION_UNAVAILABLE',
      };
    }
    const roomsMap = Object.fromEntries((rooms || []).map((r: any) => [r.id, r]));

    const meterIds = [...new Set(rows.map(r => r.meterId).filter(Boolean))];
    const meters =
      meterIds.length > 0 && this.prisma.meter?.findMany
        ? await this.prisma.meter.findMany({
            where: { id: { in: meterIds }, providerId, status: 'ACTIVE' },
            select: { id: true, roomId: true },
          })
        : [];
    const metersMap = Object.fromEntries(meters.map((m) => [m.id, m]));
    const previousReadings =
      meterIds.length > 0 && this.prisma.meterReading?.findMany
        ? await this.prisma.meterReading.findMany({
            where: {
              meterId: { in: meterIds },
              status: 'VALID',
              OR: [
                ...(roomIds.length > 0 ? [{ roomId: { in: roomIds } }] : []),
                ...(contractIds.length > 0 ? [{ contractId: { in: contractIds } }] : []),
              ],
            },
            orderBy: { createdAt: 'desc' },
            select: { meterId: true, roomId: true, contractId: true, value: true },
          })
        : [];

    const previousByScope = new Map<string, number>();
    for (const r of previousReadings) {
      const key = `${r.meterId}:${r.roomId || r.contractId || ''}`;
      if (!previousByScope.has(key)) {
        previousByScope.set(key, Number(r.value));
      }
    }

    const results = rows.map(row => {
      let isValid = true;
      let errors = [];

      if (!row.meterId) { isValid = false; errors.push('Missing meterId'); }
      if (!row.roomId && !row.contractId) { isValid = false; errors.push('Missing roomId or contractId'); }
      if (row.roomId && !roomsMap[row.roomId]) { isValid = false; errors.push('Invalid roomId or unauthorized'); }
      if (row.meterId && this.prisma.meter?.findMany) {
        const meter = metersMap[row.meterId];
        if (!meter) {
          isValid = false;
          errors.push('Meter not found or inactive');
        } else if (meter.roomId && row.roomId && meter.roomId !== row.roomId) {
          isValid = false;
          errors.push('Meter is assigned to a different room');
        }
      }
      if (row.contractId) {
        const contract = contractsMap?.[row.contractId];
        if (!contract || contract.providerId !== providerId) { isValid = false; errors.push('Invalid contractId or unauthorized'); }
      }
      const numericValue = Number(row.value);
      if (row.value === undefined || row.value === null || !Number.isFinite(numericValue) || numericValue < 0) {
        isValid = false;
        errors.push('Chỉ số mới không hợp lệ');
      } else {
        const scopeKey = `${row.meterId}:${row.roomId || row.contractId || ''}`;
        const prevVal = previousByScope.get(scopeKey);
        if (prevVal !== undefined && numericValue <= prevVal) {
          isValid = false;
          errors.push(`Chỉ số mới (${numericValue}) phải lớn hơn chỉ số cũ (${prevVal})`);
        }
      }
      
      return { row, isValid, errors };
    });

    return {
      preview: results,
      ...(degradedMeta ? { _meta: degradedMeta } : {}),
    };
  }

  async confirmImport(providerId: string, rows: ExcelRowDto[], recordedBy: string) {
    const roomIds = [...new Set(rows.map(r => r.roomId).filter(Boolean))];
    const contractIds = [...new Set(rows.map(r => r.contractId).filter(Boolean))];

    const useRoomProj =
      roomIds.length > 0 &&
      this.projectionService &&
      (await this.projectionService.isProjectionReady(BILLING_PROJECTION_NAMES.ROOM));
    const useContractProj =
      contractIds.length > 0 &&
      this.projectionService &&
      (await this.projectionService.isProjectionReady(BILLING_PROJECTION_NAMES.CONTRACT));

    // 1. Batch fetch validation context (CQRS Projection if COMPLETED, fail-closed RPC otherwise — no silent fallback on write)
    const [rooms, contractsMap] = await Promise.all([
      roomIds.length > 0
        ? useRoomProj && this.projectionService
          ? this.projectionService.getRoomsByIdsFromProjection(providerId, roomIds).then((res) => res.data)
          : this.secureRpc.send<any[]>(this.catalogClient, { cmd: CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER }, { providerId, roomIds })
        : [],
      contractIds.length > 0
        ? useContractProj && this.projectionService
          ? this.projectionService.getContractsByIdsFromProjection(providerId, contractIds).then((res) => res.data)
          : this.secureRpc.send<any>(this.contractClient, { cmd: ProviderContractPatterns.FIND_BY_IDS }, { providerId, contractIds })
        : {}
    ]);
    const roomsMap = Object.fromEntries((rooms || []).map((r: any) => [r.id, r]));

    // 2. Fetch all meters internally
    const meterIds = [...new Set(rows.map(r => r.meterId).filter(Boolean))];
    const meters = await this.prisma.meter.findMany({
      where: { id: { in: meterIds }, providerId, status: 'ACTIVE' },
    });
    const metersMap = Object.fromEntries(meters.map(m => [m.id, m]));

    // 3. Process each row with pre-fetched context in chunks of 50 to prevent connection pool exhaustion & DB lock contention
    const CHUNK_SIZE = 50;
    const results: PromiseSettledResult<any>[] = [];

    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE);
      const chunkPromises = chunk.map(async (row) => {
        const meter = metersMap[row.meterId];
        if (!meter) throw new Error(`Meter ${row.meterId} not found`);
        if (row.roomId && !roomsMap[row.roomId]) throw new Error(`Room ${row.roomId} not found or unauthorized`);
        if (meter.roomId && row.roomId && meter.roomId !== row.roomId) {
          throw new Error(`Meter ${row.meterId} is assigned to a different room`);
        }
        if (row.contractId && (!contractsMap?.[row.contractId] || contractsMap[row.contractId].providerId !== providerId)) {
          throw new Error(`Contract ${row.contractId} not found or unauthorized`);
        }
        if (meter.roomId && row.contractId && contractsMap?.[row.contractId]?.roomId && contractsMap[row.contractId].roomId !== meter.roomId) {
          throw new Error(`Meter ${row.meterId} does not belong to contract room`);
        }

        const context = {
          meter,
          room: row.roomId ? roomsMap[row.roomId] : null,
          contract: row.contractId ? contractsMap[row.contractId] : null,
        };

        return this.createMeterReadingCore(providerId, row, recordedBy, 'EXCEL_IMPORT', context);
      });

      const chunkResults = await Promise.allSettled(chunkPromises);
      results.push(...chunkResults);
    }

    const successCount = results.filter(r => r.status === 'fulfilled').length;
    const failed = results
      .map((r, index) => r.status === 'rejected' ? { row: rows[index], reason: r.reason.message } : null)
      .filter(Boolean);

    return { success: successCount, failed };
  }

  async cancelReading(providerId: string, readingId: string) {
    const reading = await this.prisma.meterReading.findUnique({
      where: { id: readingId },
      include: { meter: true }
    });

    if (!reading) throw new NotFoundException('Không tìm thấy chỉ số');
    if (reading.meter.providerId !== providerId) throw new BadRequestException('Không có quyền thao tác');
    if (reading.status === 'VOID') throw new BadRequestException('Chỉ số đã được hủy từ trước');

    const usages = await this.prisma.serviceUsage.findMany({
      where: {
        OR: [
          { startReadingId: readingId },
          { endReadingId: readingId }
        ]
      }
    });

    const billingPeriodIds = usages.map(u => u.billingPeriodId).filter(Boolean) as string[];

    if (billingPeriodIds.length > 0) {
      const paidInvoices = await this.prisma.invoice.findFirst({
        where: {
          billingPeriodId: { in: billingPeriodIds },
          status: 'PAID'
        }
      });

      if (paidInvoices) {
        throw new BadRequestException('Chỉ số đã được lập hóa đơn và đã thanh toán, không thể hủy.');
      }
    }

    return this.prisma.meterReading.update({
      where: { id: readingId },
      data: { status: 'VOID', updatedAt: new Date() }
    });
  }

  async getMeterDashboardStats(providerId: string) {
    const activeMeters = await this.prisma.meter.findMany({
      where: { providerId, status: 'ACTIVE' },
      select: { id: true, serviceId: true, roomId: true, unit: true },
    });

    const roomSpecificMeters = activeMeters.filter((m) => Boolean(m.roomId));
    const sharedMeters = activeMeters.filter((m) => !m.roomId);

    let totalMeters = roomSpecificMeters.length;
    if (sharedMeters.length > 0) {
      const distinctMetersMap = new Map<string, typeof activeMeters[number]>();
      for (const m of sharedMeters) {
        const key = m.serviceId || m.unit;
        if (!distinctMetersMap.has(key)) {
          distinctMetersMap.set(key, m);
        }
      }
      const metersPerRoom = distinctMetersMap.size || sharedMeters.length;

      let activeRoomsCount = 0;
      try {
        const contractStats = await this.secureRpc.send<{ activeContracts?: number }>(
          this.contractClient,
          { cmd: ProviderContractPatterns.DASHBOARD_STATS },
          { providerId },
          5000,
        );
        activeRoomsCount = contractStats?.activeContracts || 0;
      } catch {
        const previousRooms = await this.prisma.meterReading.findMany({
          where: { meter: { providerId }, status: 'VALID' },
          distinct: ['roomId'],
          select: { roomId: true },
        });
        activeRoomsCount = previousRooms.filter((r) => Boolean(r.roomId)).length;
      }

      totalMeters = activeRoomsCount > 0 ? activeRoomsCount * metersPerRoom : activeMeters.length;
    }

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);

    const readings = await this.prisma.meterReading.findMany({
      where: {
        meter: { providerId },
        createdAt: { gte: startOfMonth, lte: endOfMonth },
        status: 'VALID',
      },
      distinct: ['roomId', 'meterId'],
      select: { id: true, roomId: true },
    });

    const recordedMeters = totalMeters > 0 ? Math.min(readings.length, totalMeters) : readings.length;
    const recordedRoomIds = Array.from(
      new Set(readings.map((r) => r.roomId).filter(Boolean)),
    ) as string[];

    return { totalMeters, recordedMeters, recordedRoomIds };
  }
}
