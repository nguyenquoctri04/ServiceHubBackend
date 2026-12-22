import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { RpcException } from '@nestjs/microservices';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { LocationService } from '../location/location.service';
import { CreateServiceDto } from './dto/create-service.dto';
import { UpdateServiceDto } from './dto/update-service.dto';
import { Prisma, ServiceStatus } from '@prisma/client-catalog';
import { Cron } from '@nestjs/schedule';
import {
  CatalogSyncEventPatterns,
  hasActiveProjectionRoute,
  OutboxService,
} from '@app/common';

import { ServiceQueryDto } from './dto/service-query.dto';
import { validateAndNormalizeServiceMedia } from './service-media.util';

export interface ProviderInfo {
  id: string;
  providerType: string;
  address?: string;
}

export interface NearestPropertyResult {
  id: string;
  propertyName: string;
  latitude: number;
  longitude: number;
  distance: number;
}

export interface NearestServiceResult {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  distance: number;
}

@Injectable()
export class ServicesService {
  private readonly logger = new Logger(ServicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly locationService: LocationService,
    private readonly configService: ConfigService,
    @Optional() private readonly outboxService?: OutboxService,
  ) { }

  private async enqueueCatalogSyncEvent(
    tx: any,
    eventType: string,
    aggregateType: string,
    aggregateId: string,
    aggregateRevision: number,
    providerId: string,
    payload: Record<string, unknown>,
  ) {
    if (!this.outboxService || !(tx as any)?.outboxMessage || !hasActiveProjectionRoute(eventType)) {
      return;
    }
    await this.outboxService.enqueueEvent(tx, {
      eventType,
      aggregateType,
      aggregateId,
      aggregateRevision,
      correlationId: randomUUID(),
      providerId,
      payload,
    });
  }

  async createService(providerId: string, dto: CreateServiceDto) {
    this.logger.log(`Creating service for provider ${providerId}`);

    // 1. Get Provider info and check Address
    // Note: BFF should now orchestrate this validation or pass the resolved address.
    const isExternalService = false; // Simplified; rely on BFF for business rules

    const finalAddress = dto.address?.trim() || '';
    if (isExternalService && !finalAddress) {
      throw new RpcException({ status: 400, message: 'Address is required to create a service' });
    }

    // 2. Validate distance (only for EXTERNAL_SERVICE)
    let finalLat = 0;
    let finalLng = 0;

    if (isExternalService) {
      const location = await this.validateServiceLocation(finalAddress, dto.confirmDistanceWarning ?? false);
      if (location) {
        finalLat = location.lat;
        finalLng = location.lng;
      }
    }

    if (dto.serviceType !== 'NORMAL' && dto.roomTypeId) {
      throw new RpcException({ status: 400, message: 'Chỉ dịch vụ gói chính mới được gắn loại phòng.' });
    }

    const normalizedMedia = dto.images !== undefined
      ? validateAndNormalizeServiceMedia(dto.images, {
        cloudName: this.configService.get<string>('CLOUDINARY_CLOUD_NAME'),
        cloudinaryUrl: this.configService.get<string>('CLOUDINARY_URL'),
      })
      : undefined;

    // Chỉ lưu dịch vụ sau khi mô hình phân loại nội dung thành công.
    const status = await this.detectToxicity([dto.name, dto.description].filter(Boolean).join('\n'))
      ?? ServiceStatus.PENDING;

    // 4. Save to Database (Prisma Transaction)
    return this.executeCreateServiceTransaction(
      providerId,
      normalizedMedia ? { ...dto, images: normalizedMedia } : dto,
      finalAddress,
      finalLat,
      finalLng,
      status,
    );
  }

  private async detectToxicity(text: string): Promise<ServiceStatus | null> {
    const baseUrl = this.configService.get<string>('TOXIC_DETECTION_URL')?.trim();
    if (!baseUrl) {
      this.logger.warn('TOXIC_DETECTION_URL is not configured; service will remain pending');
      return null;
    }

    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        this.logger.warn(`Toxic detection returned HTTP ${response.status}`);
        return null;
      }

      const result: unknown = await response.json();
      if (
        !result ||
        typeof result !== 'object' ||
        !('success' in result) ||
        result.success !== true ||
        !('result' in result) ||
        !result.result ||
        typeof result.result !== 'object' ||
        !('pred' in result.result) ||
        (result.result.pred !== 0 && result.result.pred !== 1)
      ) {
        this.logger.warn('Toxic detection returned an invalid response');
        return null;
      }

      return result.result.pred === 0 ? ServiceStatus.ACTIVE : ServiceStatus.REJECT;
    } catch (error) {
      this.logger.warn(
        `Toxic detection request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return null;
    }
  }

  @Cron('0 0 2 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async reviewPendingServices() {
    const pendingServices = await this.prisma.service.findMany({
      where: { status: ServiceStatus.PENDING },
      select: { id: true, providerId: true, name: true, description: true },
      orderBy: { createdAt: 'asc' },
    });

    if (pendingServices.length === 0) return;

    this.logger.log(`Rechecking ${pendingServices.length} pending services for toxic content`);

    for (const service of pendingServices) {
      const status = await this.detectToxicity(
        [service.name, service.description].filter(Boolean).join('\n'),
      );

      // Model unavailable: stop this run and leave the remaining services for tomorrow.
      if (status === null) {
        this.logger.warn('Toxic detection is unavailable; remaining services will wait until tomorrow');
        break;
      }

      const runTx =
        typeof (this.prisma as any).$transaction === 'function'
          ? <T>(fn: (tx: any) => Promise<T>) => (this.prisma as any).$transaction(fn)
          : <T>(fn: (tx: any) => Promise<T>) => fn(this.prisma);

      await runTx(async (tx) => {
        const result = await tx.service.updateMany({
          where: { id: service.id, status: ServiceStatus.PENDING },
          data: { status, revision: { increment: 1 }, updatedAt: new Date() },
        });
        if (result.count === 1) {
          const updated = await tx.service.findUnique({ where: { id: service.id } });
          if (updated) {
            await this.enqueueCatalogSyncEvent(
              tx,
              CatalogSyncEventPatterns.SERVICE_SYNCED,
              'Service',
              updated.id,
              updated.revision ?? 1,
              updated.providerId ?? service.providerId,
              {
                serviceId: updated.id,
                providerId: updated.providerId ?? service.providerId,
                name: updated.name,
                status: updated.status,
                revision: updated.revision ?? 1,
              },
            );
          }
        }
      });
    }
  }

  async findCategories() {
    return this.prisma.category.findMany({
      select: { id: true, name: true, description: true },
      orderBy: { name: 'asc' },
    });
  }

  async findServicePricesForProvider(_providerId: string, priceIds: string[]) {
    return this.prisma.servicePrice.findMany({
      where: { id: { in: priceIds } },
      select: {
        id: true,
        price: true,
        service: {
          select: {
            id: true,
            name: true,
            serviceType: true,
            billingRule: { select: { billingFrequency: true } },
            roomTypeId: true,
            roomType: {
              select: {
                id: true,
                typeName: true,
                propertyId: true,
              },
            },
            contractTemplateId: true,
            requirements: {
              where: { status: 'ACTIVE' },
              include: {
                additionalService: {
                  select: {
                    id: true,
                    name: true,
                    prices: {
                      orderBy: { effectiveFrom: 'desc' },
                      take: 1,
                      select: { id: true, price: true, unit: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  // --- Private Helper Methods for Clean Code ---

  private async validateAndGetProviderInfo(providerId: string): Promise<any> {
    // Deprecated: BFF orchestrates this.
    return { providerType: 'UNKNOWN', address: '' };









  }

  private async validateServiceLocation(address: string, confirmWarning: boolean) {
    const location = await this.locationService.geocode(address);
    if (!location) return null;

    // Find the nearest reference point (Property or another Service)
    const nearestProperty = await this.getNearestProperty(location.lat, location.lng);
    let targetLat: number | null = null;
    let targetLng: number | null = null;
    let referenceType = '';
    let referenceName = '';

    if (nearestProperty) {
      targetLat = Number(nearestProperty.latitude);
      targetLng = Number(nearestProperty.longitude);
      referenceType = 'PROPERTY';
      referenceName = nearestProperty.propertyName;
    } else {
      const nearestService = await this.getNearestService(location.lat, location.lng);
      if (nearestService) {
        targetLat = Number(nearestService.latitude);
        targetLng = Number(nearestService.longitude);
        referenceType = 'SERVICE';
        referenceName = nearestService.name;
      }
    }

    // Calculate actual distance and warn if it exceeds the threshold
    if (targetLat !== null && targetLng !== null) {
      const distanceKm = await this.locationService.getDistanceKm(
        { lat: location.lat, lng: location.lng },
        { lat: targetLat, lng: targetLng }
      );

      if (distanceKm !== null) {
        const warningThreshold = parseInt(this.configService.get('EXTERNAL_SERVICE_DISTANCE_WARNING_KM') || '5', 10);
        if (distanceKm > warningThreshold && !confirmWarning) {
          throw new RpcException({
            status: 400,
            message: 'Distance warning triggered',
            error: {
              distance_check: {
                warning: true,
                distanceKm: Math.round(distanceKm * 10) / 10,
                referenceType,
                referenceName,
                reason: `Your service is ${Math.round(distanceKm * 10) / 10} km away from the nearest ${referenceType === 'PROPERTY' ? 'residential area' : 'service area'}. Confirm to continue.`
              }
            }
          });
        }
      }
    }

    return location;
  }

  private resolveNormalizedBillingRule(
    billingRule: CreateServiceDto['billingRule'],
    prices?: CreateServiceDto['prices'],
  ) {
    const calculationMethod = billingRule.calculationMethod;
    const isMetered = calculationMethod === 'METERED';
    const usageSource = isMetered ? true : Boolean(billingRule.usageSource);

    if (calculationMethod === 'FIXED' && usageSource) {
      throw new RpcException({
        status: 400,
        message: 'Dịch vụ tính giá cố định (FIXED) không thể bật ghi chỉ số đồng hồ.',
      });
    }

    if ((isMetered || usageSource) && billingRule.billingFrequency !== 'RECURRING') {
      throw new RpcException({
        status: 400,
        message: 'Dịch vụ ghi chỉ số đồng hồ bắt buộc sử dụng chu kỳ thu định kỳ (RECURRING).',
      });
    }

    const hasTiers = Boolean(prices?.some((p) => Array.isArray(p.tiers) && p.tiers.length > 0));
    if (hasTiers && calculationMethod === 'FIXED' && !usageSource) {
      throw new RpcException({
        status: 400,
        message: 'Bảng giá bậc thang không áp dụng cho dịch vụ giá cố định (FIXED).',
      });
    }

    return {
      calculationMethod,
      billingFrequency: billingRule.billingFrequency,
      billingIntervalValue: billingRule.billingIntervalValue ?? 1,
      billingIntervalUnit: billingRule.billingIntervalUnit,
      usageSource,
    };
  }

  private async executeCreateServiceTransaction(
    providerId: string,
    dto: CreateServiceDto,
    finalAddress: string,
    finalLat: number,
    finalLng: number,
    status: ServiceStatus,
  ) {
    const normalizedRule = this.resolveNormalizedBillingRule(dto.billingRule, dto.prices);

    return this.prisma.$transaction(async (tx) => {
      await this.validateServiceReferences(tx, providerId, dto.categoryId, dto.roomTypeId, dto.requiredServiceIds);
      // Create Billing Rule from DTO
      const rule = await tx.serviceBillingRule.create({
        data: {
          calculationMethod: normalizedRule.calculationMethod,
          billingFrequency: normalizedRule.billingFrequency,
          billingIntervalValue: normalizedRule.billingIntervalValue,
          billingIntervalUnit: normalizedRule.billingIntervalUnit,
          usageSource: normalizedRule.usageSource,
          createdAt: new Date(),
          updatedAt: new Date(),
        }
      });

      const service = await tx.service.create({
        data: {
          providerId,
          name: dto.name,
          categoryId: dto.categoryId,
          description: dto.description || '',
          address: finalAddress,
          latitude: finalLat,
          longitude: finalLng,
          status,
          serviceType: dto.serviceType || 'NORMAL',
          requiresPrepayment: true,
          requiresContract: dto.requiresContract ?? true,
          contractTemplateId: dto.contractTemplateId,
          roomTypeId: dto.roomTypeId,
          billingRuleId: rule.id,
          createdAt: new Date(),
          updatedAt: new Date(),
        }
      });

      if (rule) {
        await this.enqueueCatalogSyncEvent(
          tx,
          CatalogSyncEventPatterns.BILLING_RULE_SYNCED,
          'ServiceBillingRule',
          rule.id,
          (rule as any).revision ?? 1,
          providerId,
          {
            billingRuleId: rule.id,
            serviceId: service.id,
            calculationMethod: normalizedRule.calculationMethod,
            billingFrequency: normalizedRule.billingFrequency,
            billingIntervalValue: normalizedRule.billingIntervalValue,
            billingIntervalUnit: normalizedRule.billingIntervalUnit,
            usageSource: normalizedRule.usageSource,
            revision: (rule as any).revision ?? 1,
          },
        );
      }
      const thumbnailUrl = dto.images?.[0] ?? null;
      const categoryRecord = dto.categoryId && tx.category?.findUnique
        ? await tx.category.findUnique({ where: { id: dto.categoryId }, select: { name: true } }).catch(() => null)
        : null;
      const categoryName = categoryRecord?.name ?? null;

      if (service) {
        await this.enqueueCatalogSyncEvent(
          tx,
          CatalogSyncEventPatterns.SERVICE_SYNCED,
          'Service',
          service.id,
          (service as any).revision ?? 1,
          providerId,
          {
            serviceId: service.id,
            providerId,
            name: service.name,
            serviceType: service.serviceType,
            status: service.status,
            roomTypeId: service.roomTypeId ?? null,
            contractTemplateId: service.contractTemplateId ?? null,
            requiresPrepayment: true,
            requiresContract: service.requiresContract ?? true,
            categoryName,
            thumbnailUrl,
            revision: (service as any).revision ?? 1,
          },
        );
      }

      if (dto.prices && dto.prices.length > 0) {
        for (const p of dto.prices) {
          const createdPrice = await tx.servicePrice.create({
            data: {
              serviceId: service.id,
              createdBy: providerId,
              price: p.price,
              unit: p.unit,
              effectiveFrom: new Date(),
              createdAt: new Date(),
              tiers: p.tiers?.length
                ? {
                  create: p.tiers.map((tier) => ({
                    fromValue: tier.fromValue,
                    toValue: tier.toValue ?? null,
                    price: tier.price,
                  }))
                }
                : undefined,
            }
          });
          if (createdPrice) {
            await this.enqueueCatalogSyncEvent(
              tx,
              CatalogSyncEventPatterns.SERVICE_PRICE_SYNCED,
              'ServicePrice',
              createdPrice.id,
              (createdPrice as any).revision ?? 1,
              providerId,
              {
                servicePriceId: createdPrice.id,
                serviceId: service.id,
                providerId,
                serviceName: service.name,
                serviceType: service.serviceType,
                serviceStatus: service.status,
                price: createdPrice.price,
                unit: createdPrice.unit,
                tiersJson: p.tiers ?? null,
                billingRuleJson: normalizedRule,
                roomTypeId: service.roomTypeId ?? null,
                contractTemplateId: service.contractTemplateId ?? null,
                categoryName,
                thumbnailUrl,
                revision: (createdPrice as any).revision ?? 1,
              },
            );
          }
        }
      }

      if (dto.requiredServiceIds?.length) {
        await tx.serviceRequirement.createMany({
          data: dto.requiredServiceIds.map((additionalServiceId) => ({
            serviceId: service.id,
            additionalServiceId,
            status: 'ACTIVE',
          })),
        });
      }

      if (dto.images && dto.images.length > 0) {
        for (let i = 0; i < dto.images.length; i++) {
          await tx.serviceImage.create({
            data: {
              serviceId: service.id,
              imageUrl: dto.images[i],
              displayOrder: i,
              createdAt: new Date(),
            }
          });
        }
      }

      return service;
    });
  }

  async findServices(providerId: string, query: ServiceQueryDto) {
    const pageNum = Number(query.page || 1);
    const limitNum = Number(query.limit || 10);
    const skip = (pageNum - 1) * limitNum;

    const where: Prisma.ServiceWhereInput = {
      providerId,
      ...(query.search && { name: { contains: query.search, mode: 'insensitive' } }),
      ...(query.categoryId && { categoryId: query.categoryId }),
      ...(query.status && { status: query.status as import('@prisma/client-catalog').ServiceStatus }),
    };

    const [total, data] = await Promise.all([
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        skip: skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        include: {
          category: { select: { id: true, name: true } },
          prices: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: { tiers: { orderBy: { fromValue: 'asc' } } },
          },
          billingRule: {
            select: {
              calculationMethod: true,
              billingFrequency: true,
              billingIntervalValue: true,
              billingIntervalUnit: true,
              usageSource: true,
            },
          },
          requirements: { select: { additionalServiceId: true } },
          roomType: {
            select: {
              id: true,
              typeName: true,
              propertyId: true,
              property: { select: { id: true, propertyName: true } },
            },
          },
          images: {
            orderBy: { displayOrder: 'asc' },
          },
        },
      }),
    ]);

    return {
      total,
      page: pageNum,
      limit: limitNum,
      data: data.map((service) => ({ ...service, requiresPrepayment: true })),
    };
  }

  async findOneService(providerId: string, serviceId: string) {
    const service = await this.prisma.service.findFirst({
      where: { id: serviceId, providerId },
      include: {
        category: true,
        billingRule: true,
        roomType: {
          select: {
            id: true,
            typeName: true,
            propertyId: true,
            property: { select: { id: true, propertyName: true } },
          },
        },
        prices: {
          orderBy: { createdAt: 'desc' },
          include: { tiers: { orderBy: { fromValue: 'asc' } } },
        },
        images: {
          orderBy: { displayOrder: 'asc' },
        },
        requirements: {
          include: {
            additionalService: true
          }
        },
      },
    });

    if (!service) {
      throw new RpcException({ status: 404, message: 'Service not found' });
    }

    return { ...service, requiresPrepayment: true };
  }

  async updateService(providerId: string, serviceId: string, dto: UpdateServiceDto) {
    const existing = await this.prisma.service.findFirst({
      where: { id: serviceId, providerId },
      select: {
        id: true,
        address: true,
        billingRuleId: true,
        name: true,
        description: true,
        serviceType: true,
        status: true,
        billingRule: {
          select: {
            calculationMethod: true,
            billingFrequency: true,
            billingIntervalValue: true,
            billingIntervalUnit: true,
            usageSource: true,
          },
        },
      },
    });
    if (!existing) {
      throw new RpcException({ status: 404, message: 'Service not found' });
    }

    const effectiveServiceType = dto.serviceType ?? existing.serviceType;
    if (effectiveServiceType !== 'NORMAL' && dto.roomTypeId) {
      throw new RpcException({ status: 400, message: 'Chỉ dịch vụ gói chính mới được gắn loại phòng.' });
    }
    const resolvedRoomTypeUpdate =
      effectiveServiceType !== 'NORMAL'
        ? null
        : dto.roomTypeId;

    if (dto.serviceType !== 'NORMAL' && dto.roomTypeId) {
      throw new RpcException({ status: 400, message: 'Chỉ dịch vụ gói chính mới được gắn loại phòng.' });
    }

    const normalizedMedia = dto.images !== undefined
      ? validateAndNormalizeServiceMedia(dto.images, {
        cloudName: this.configService.get<string>('CLOUDINARY_CLOUD_NAME'),
        cloudinaryUrl: this.configService.get<string>('CLOUDINARY_URL'),
      })
      : undefined;

    const contentChanged = dto.name !== undefined || dto.description !== undefined;
    const shouldModerate = contentChanged || dto.status === 'ACTIVE';
    const moderationStatus = shouldModerate
      ? await this.detectToxicity(
        [dto.name ?? existing.name, dto.description ?? existing.description]
          .filter(Boolean)
          .join('\n'),
      ) ?? ServiceStatus.PENDING
      : undefined;
    const nextStatus = existing.status === ServiceStatus.REVIEW
      ? ServiceStatus.REVIEW
      : dto.status === 'INACTIVE'
        ? ServiceStatus.INACTIVE
        : moderationStatus;

    let latitude: number | undefined;
    let longitude: number | undefined;
    if (dto.address !== undefined && dto.address !== existing.address) {
      // BFF orchestration should handle external service validation
      const isExternalService = false;
      if (isExternalService) {
        const location = await this.validateServiceLocation(dto.address, false);
        if (location) {
          latitude = location.lat;
          longitude = location.lng;
        }
      }
    }

    const normalizedRule = dto.billingRule
      ? this.resolveNormalizedBillingRule(dto.billingRule, dto.prices)
      : existing.billingRule
        ? this.resolveNormalizedBillingRule(
          {
            calculationMethod: existing.billingRule.calculationMethod as any,
            billingFrequency: existing.billingRule.billingFrequency as any,
            billingIntervalValue: existing.billingRule.billingIntervalValue,
            billingIntervalUnit: existing.billingRule.billingIntervalUnit as any,
            usageSource: existing.billingRule.usageSource,
          },
          dto.prices,
        )
        : undefined;

    await this.prisma.$transaction(async (tx) => {
      await this.validateServiceReferences(tx, providerId, dto.categoryId, dto.roomTypeId, dto.requiredServiceIds, serviceId);

      if (dto.billingRule && normalizedRule) {
        const updatedRule = await tx.serviceBillingRule.update({
          where: { id: existing.billingRuleId },
          data: {
            calculationMethod: normalizedRule.calculationMethod,
            billingFrequency: normalizedRule.billingFrequency,
            billingIntervalValue: normalizedRule.billingIntervalValue,
            billingIntervalUnit: normalizedRule.billingIntervalUnit,
            usageSource: normalizedRule.usageSource,
            revision: { increment: 1 },
            updatedAt: new Date(),
          },
        });
        if (updatedRule) {
          await this.enqueueCatalogSyncEvent(
            tx,
            CatalogSyncEventPatterns.BILLING_RULE_SYNCED,
            'ServiceBillingRule',
            updatedRule.id,
            updatedRule.revision ?? 1,
            providerId,
            {
              billingRuleId: updatedRule.id,
              serviceId,
              calculationMethod: normalizedRule.calculationMethod,
              billingFrequency: normalizedRule.billingFrequency,
              billingIntervalValue: normalizedRule.billingIntervalValue,
              billingIntervalUnit: normalizedRule.billingIntervalUnit,
              usageSource: normalizedRule.usageSource,
              revision: updatedRule.revision ?? 1,
            },
          );
        }
      }

      const updatedService = await tx.service.update({
        where: { id: serviceId },
        data: {
          ...(dto.name !== undefined && { name: dto.name.trim() }),
          ...(dto.categoryId !== undefined && { categoryId: dto.categoryId }),
          ...(dto.serviceType !== undefined && { serviceType: dto.serviceType }),
          ...(dto.description !== undefined && { description: dto.description.trim() || null }),
          ...(dto.address !== undefined && { address: dto.address.trim() }),
          ...(latitude !== undefined && { latitude }),
          ...(longitude !== undefined && { longitude }),
          ...(resolvedRoomTypeUpdate !== undefined && { roomTypeId: resolvedRoomTypeUpdate }),
          requiresPrepayment: true,
          ...(dto.requiresContract !== undefined && { requiresContract: dto.requiresContract }),
          ...(dto.contractTemplateId !== undefined && { contractTemplateId: dto.contractTemplateId }),
          ...(nextStatus !== undefined && { status: nextStatus }),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      const resolvedThumbnailUrl =
        normalizedMedia !== undefined
          ? (normalizedMedia[0] ?? null)
          : tx.serviceImage?.findFirst
            ? ((await tx.serviceImage.findFirst({
                where: { serviceId },
                orderBy: { displayOrder: 'asc' },
                select: { imageUrl: true },
              }).catch(() => null))?.imageUrl ?? undefined)
            : undefined;
      const updatedCategoryName = updatedService?.categoryId && tx.category?.findUnique
        ? ((await tx.category.findUnique({ where: { id: updatedService.categoryId }, select: { name: true } }).catch(() => null))?.name ?? undefined)
        : undefined;

      if (updatedService) {
        await this.enqueueCatalogSyncEvent(
          tx,
          CatalogSyncEventPatterns.SERVICE_SYNCED,
          'Service',
          updatedService.id,
          updatedService.revision ?? 1,
          providerId,
          {
            serviceId: updatedService.id,
            providerId,
            name: updatedService.name,
            serviceType: updatedService.serviceType,
            status: updatedService.status,
            roomTypeId: updatedService.roomTypeId ?? null,
            contractTemplateId: updatedService.contractTemplateId ?? null,
            ...(updatedCategoryName !== undefined ? { categoryName: updatedCategoryName } : {}),
            ...(resolvedThumbnailUrl !== undefined ? { thumbnailUrl: resolvedThumbnailUrl } : {}),
            revision: updatedService.revision ?? 1,
          },
        );
      }

      if (dto.prices?.length) {
        for (const price of dto.prices) {
          const createdPrice = await tx.servicePrice.create({
            data: {
              serviceId,
              createdBy: providerId,
              price: price.price,
              unit: price.unit.trim(),
              effectiveFrom: new Date(),
              createdAt: new Date(),
              tiers: price.tiers?.length
                ? {
                  create: price.tiers.map((tier) => ({
                    fromValue: tier.fromValue,
                    toValue: tier.toValue ?? null,
                    price: tier.price,
                  }))
                }
                : undefined,
            },
          });
          if (createdPrice) {
            await this.enqueueCatalogSyncEvent(
              tx,
              CatalogSyncEventPatterns.SERVICE_PRICE_SYNCED,
              'ServicePrice',
              createdPrice.id,
              (createdPrice as any).revision ?? 1,
              providerId,
              {
                servicePriceId: createdPrice.id,
                serviceId,
                providerId,
                serviceName: updatedService?.name ?? existing.name,
                serviceType: updatedService?.serviceType ?? existing.serviceType,
                serviceStatus: updatedService?.status ?? existing.status,
                price: createdPrice.price,
                unit: createdPrice.unit,
                tiersJson: price.tiers ?? null,
                billingRuleJson: normalizedRule ?? null,
                ...(updatedCategoryName !== undefined ? { categoryName: updatedCategoryName } : {}),
                ...(resolvedThumbnailUrl !== undefined ? { thumbnailUrl: resolvedThumbnailUrl } : {}),
                revision: (createdPrice as any).revision ?? 1,
              },
            );
          }
        }
      }

      if (dto.requiredServiceIds !== undefined) {
        await tx.serviceRequirement.deleteMany({ where: { serviceId } });
        if (dto.requiredServiceIds.length) {
          await tx.serviceRequirement.createMany({
            data: dto.requiredServiceIds.map((additionalServiceId) => ({
              serviceId,
              additionalServiceId,
              status: 'ACTIVE',
            })),
          });
        }
      }

      if (normalizedMedia !== undefined) {
        await tx.serviceImage.deleteMany({ where: { serviceId } });
        if (normalizedMedia.length > 0) {
          const now = new Date();
          for (let i = 0; i < normalizedMedia.length; i++) {
            await tx.serviceImage.create({
              data: {
                serviceId,
                imageUrl: normalizedMedia[i],
                displayOrder: i,
                createdAt: now,
              },
            });
          }
        }
      }
    });

    return this.findOneService(providerId, serviceId);
  }

  private async validateServiceReferences(
    tx: Prisma.TransactionClient,
    providerId: string,
    categoryId?: string,
    roomTypeId?: string | null,
    requiredServiceIds?: string[],
    serviceId?: string,
  ) {
    if (categoryId) {
      const category = await tx.category.findUnique({ where: { id: categoryId }, select: { id: true } });
      if (!category) throw new RpcException({ status: 400, message: 'Danh mục dịch vụ không hợp lệ.' });
    }

    if (roomTypeId) {
      const roomType = await tx.roomType.findFirst({
        where: { id: roomTypeId, property: { providerId } },
        select: { id: true },
      });
      if (!roomType) throw new RpcException({ status: 400, message: 'Loại phòng không thuộc nhà cung cấp.' });
    }

    if (requiredServiceIds !== undefined) {
      const uniqueIds = [...new Set(requiredServiceIds)];
      if (uniqueIds.length !== requiredServiceIds.length || (serviceId && uniqueIds.includes(serviceId))) {
        throw new RpcException({ status: 400, message: 'Dịch vụ đính kèm không hợp lệ.' });
      }
      if (uniqueIds.length) {
        const matched = await tx.service.count({ where: { id: { in: uniqueIds }, providerId } });
        if (matched !== uniqueIds.length) {
          throw new RpcException({ status: 400, message: 'Dịch vụ đính kèm không thuộc nhà cung cấp.' });
        }
      }
    }
  }

  async getServiceById(id: string) {
    const service = await this.prisma.service.findUnique({
      where: { id },
    });
    return service ? { ...service, requiresPrepayment: true } : null;
  }

  async getServicePriceById(id: string) {
    const price = await this.prisma.servicePrice.findUnique({
      where: { id },
      include: { service: true }
    });
    return price ? { ...price, service: { ...price.service, requiresPrepayment: true } } : null;
  }

  // Find nearest ACTIVE Property across entire system using Haversine
  private async getNearestProperty(lat: number, lng: number): Promise<NearestPropertyResult | null> {
    const properties = await this.prisma.$queryRaw<NearestPropertyResult[]>`
      SELECT id, property_name as "propertyName", latitude, longtitude as "longitude",
      (6371 * acos(cos(radians(${lat}::float)) * cos(radians(latitude::float)) * cos(radians(longtitude::float) - radians(${lng}::float)) + sin(radians(${lat}::float)) * sin(radians(latitude::float)))) AS distance
      FROM property
      WHERE status = 'ACTIVE'
      ORDER BY distance ASC
      LIMIT 1
    `;
    return properties.length > 0 ? properties[0] : null;
  }

  // Find nearest ACTIVE Service across entire system
  private async getNearestService(lat: number, lng: number): Promise<NearestServiceResult | null> {
    const services = await this.prisma.$queryRaw<NearestServiceResult[]>`
      SELECT id, name, latitude, longtitude as "longitude",
      (6371 * acos(cos(radians(${lat}::float)) * cos(radians(latitude::float)) * cos(radians(longtitude::float) - radians(${lng}::float)) + sin(radians(${lat}::float)) * sin(radians(latitude::float)))) AS distance
      FROM service
      WHERE status = 'ACTIVE'
      ORDER BY distance ASC
      LIMIT 1
    `;
    return services.length > 0 ? services[0] : null;
  }
}
