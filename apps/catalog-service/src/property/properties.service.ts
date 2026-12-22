import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { RpcException } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import { LocationService } from '../location/location.service';
import {
  CatalogSyncEventPatterns,
  ContractEventPatterns,
  EventEnvelope,
  hasActiveProjectionRoute,
  InboxConsumerNames,
  InboxService,
  normalizeEventEnvelope,
  OutboxService,
  ServiceEventSources,
} from '@app/common';

@Injectable()
export class PropertiesService {
  private readonly logger = new Logger(PropertiesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly locationService: LocationService,
    private readonly inboxService: InboxService,
    @Optional() private readonly outboxService?: OutboxService,
  ) { }

  private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(fn)
      : fn(this.prisma);
  }

  private async enqueueSyncEventIfActive(
    tx: any,
    eventType: string,
    aggregateType: string,
    aggregateId: string,
    aggregateRevision: number,
    providerId: string,
    payload: Record<string, unknown>,
  ) {
    if (!this.outboxService || !tx?.outboxMessage || !hasActiveProjectionRoute(eventType)) {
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

  private async resolveCoordinates(address: string) {
    const normalizedAddress = address.trim();
    const coordinates = await this.locationService.geocode(normalizedAddress);
    if (!coordinates) {
      throw new RpcException({ statusCode: 422, message: 'Không thể xác định tọa độ từ địa chỉ bất động sản.' });
    }
    return { address: normalizedAddress, latitude: coordinates.lat, longitude: coordinates.lng };
  }

  async createProperty(
    providerId: string,
    dto: {
      propertyName: string;
      address: string;
      description?: string;
      latitude?: number;
      longitude?: number;
      status?: 'ACTIVE' | 'INACTIVE';
    },
  ) {
    const location = (dto.latitude && dto.longitude) 
      ? { address: dto.address.trim(), latitude: dto.latitude, longitude: dto.longitude }
      : await this.resolveCoordinates(dto.address);

    const now = new Date();
    return this.runInTx(async (tx) => {
      const created = await tx.property.create({
        data: {
          providerId,
          propertyName: dto.propertyName.trim(),
          ...location,
          description: dto.description?.trim() || null,
          status: dto.status ?? 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.enqueueSyncEventIfActive(
        tx,
        CatalogSyncEventPatterns.PROPERTY_SYNCED,
        'Property',
        created.id,
        (created as any).revision ?? 1,
        providerId,
        {
          propertyId: created.id,
          providerId,
          propertyName: created.propertyName,
          status: created.status,
          revision: (created as any).revision ?? 1,
          isDeleted: false,
        },
      );
      return created;
    });
  }

  async updateProperty(
    providerId: string,
    propertyId: string,
    dto: {
      propertyName?: string; address?: string;
      description?: string; status?: 'ACTIVE' | 'INACTIVE';
      latitude?: number; longitude?: number;
    },
  ) {
    let location;
    if (dto.latitude && dto.longitude && dto.address) {
        location = { address: dto.address.trim(), latitude: dto.latitude, longitude: dto.longitude };
    } else if (dto.address !== undefined) {
        location = await this.resolveCoordinates(dto.address);
    }

    const data = {
      ...(dto.propertyName !== undefined && { propertyName: dto.propertyName.trim() }),
      ...(location !== undefined && location),
      ...(dto.description !== undefined && { description: dto.description.trim() || null }),
      ...(dto.status !== undefined && { status: dto.status }),
      revision: { increment: 1 },
      updatedAt: new Date(),
    };

    const updated = await this.runInTx(async (tx) => {
      const result = await tx.property.updateMany({
        where: { id: propertyId, providerId },
        data,
      });
      if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Property not found' });
      const latest = await tx.property.findFirst({ where: { id: propertyId, providerId } });
      if (latest) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.PROPERTY_SYNCED,
          'Property',
          latest.id,
          latest.revision ?? 1,
          providerId,
          {
            propertyId: latest.id,
            providerId,
            propertyName: latest.propertyName,
            status: latest.status,
            revision: latest.revision ?? 1,
          },
        );
      }
      return latest;
    });
    return updated;
  }

  async deleteProperty(providerId: string, propertyId: string) {
    const blockCount = await this.prisma.block.count({ where: { propertyId, property: { providerId } } });
    if (blockCount > 0) {
      throw new RpcException({ statusCode: 409, message: 'Không thể xóa bất động sản đang có khu nhà hoặc phòng.' });
    }
    return this.runInTx(async (tx) => {
      const existing =
        this.outboxService && tx?.outboxMessage && tx.property?.findFirst
          ? await tx.property.findFirst({
              where: { id: propertyId, providerId },
              select: { id: true, revision: true },
            })
          : null;
      const result = await tx.property.deleteMany({ where: { id: propertyId, providerId } });
      if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Property not found' });
      if (existing) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.PROPERTY_SYNCED,
          'Property',
          existing.id,
          (existing.revision ?? 1) + 1,
          providerId,
          {
            propertyId: existing.id,
            providerId,
            revision: (existing.revision ?? 1) + 1,
            isDeleted: true,
          },
        );
      }
      return { success: true };
    });
  }

  async createBlock(
    providerId: string,
    propertyId: string,
    dto: { blockName: string; status?: 'ACTIVE' | 'INACTIVE' },
  ) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, providerId },
      select: { id: true },
    });
    if (!property) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy bất động sản.' });
    }

    const now = new Date();
    return this.runInTx(async (tx) => {
      const created = await tx.block.create({
        data: {
          propertyId: property.id,
          blockName: dto.blockName.trim(),
          status: dto.status ?? 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.enqueueSyncEventIfActive(
        tx,
        CatalogSyncEventPatterns.BLOCK_SYNCED,
        'Block',
        created.id,
        (created as any).revision ?? 1,
        providerId,
        {
          blockId: created.id,
          propertyId: created.propertyId,
          blockName: created.blockName,
          status: created.status,
          revision: (created as any).revision ?? 1,
          isDeleted: false,
        },
      );
      return created;
    });
  }

  async deleteBlock(providerId: string, blockId: string) {
    const floorCount = await this.prisma.floor.count({
      where: { blockId, block: { property: { providerId } } },
    });
    if (floorCount > 0) {
      throw new RpcException({ statusCode: 409, message: 'Không thể xóa khu nhà đang có tầng hoặc phòng.' });
    }

    return this.runInTx(async (tx) => {
      const existing =
        this.outboxService && tx?.outboxMessage && tx.block?.findFirst
          ? await tx.block.findFirst({
              where: { id: blockId, property: { providerId } },
              select: { id: true, propertyId: true, revision: true },
            })
          : null;
      const result = await tx.block.deleteMany({
        where: { id: blockId, property: { providerId } },
      });
      if (result.count !== 1) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy khu nhà.' });
      }
      if (existing) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.BLOCK_SYNCED,
          'Block',
          existing.id,
          (existing.revision ?? 1) + 1,
          providerId,
          {
            blockId: existing.id,
            propertyId: existing.propertyId,
            revision: (existing.revision ?? 1) + 1,
            isDeleted: true,
          },
        );
      }
      return { success: true };
    });
  }

  async updateBlock(
    providerId: string,
    blockId: string,
    dto: { blockName?: string; status?: 'ACTIVE' | 'INACTIVE' },
  ) {
    return this.runInTx(async (tx) => {
      const result = await tx.block.updateMany({
        where: { id: blockId, property: { providerId } },
        data: {
          ...(dto.blockName !== undefined && { blockName: dto.blockName.trim() }),
          ...(dto.status !== undefined && { status: dto.status }),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (result.count !== 1) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy khu nhà.' });
      }
      const updated = await tx.block.findFirst({ where: { id: blockId, property: { providerId } } });
      if (updated) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.BLOCK_SYNCED,
          'Block',
          updated.id,
          updated.revision ?? 1,
          providerId,
          {
            blockId: updated.id,
            propertyId: updated.propertyId,
            blockName: updated.blockName,
            status: updated.status,
            revision: updated.revision ?? 1,
          },
        );
      }
      return updated;
    });
  }

  async createFloor(
    providerId: string,
    blockId: string,
    dto: { floorName: string; status?: 'ACTIVE' | 'INACTIVE' },
  ) {
    const block = await this.prisma.block.findFirst({
      where: { id: blockId, property: { providerId } },
      select: { id: true },
    });
    if (!block) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy khu nhà.' });
    }

    const now = new Date();
    return this.runInTx(async (tx) => {
      const created = await tx.floor.create({
        data: {
          blockId: block.id,
          floorName: dto.floorName.trim(),
          status: dto.status ?? 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.enqueueSyncEventIfActive(
        tx,
        CatalogSyncEventPatterns.FLOOR_SYNCED,
        'Floor',
        created.id,
        (created as any).revision ?? 1,
        providerId,
        {
          floorId: created.id,
          blockId: created.blockId,
          floorName: created.floorName,
          status: created.status,
          revision: (created as any).revision ?? 1,
          isDeleted: false,
        },
      );
      return created;
    });
  }

  async deleteFloor(providerId: string, floorId: string) {
    const roomCount = await this.prisma.room.count({
      where: { floorId, floor: { block: { property: { providerId } } } },
    });
    if (roomCount > 0) {
      throw new RpcException({ statusCode: 409, message: 'Không thể xóa tầng đang có phòng.' });
    }

    return this.runInTx(async (tx) => {
      const existing =
        this.outboxService && tx?.outboxMessage && tx.floor?.findFirst
          ? await tx.floor.findFirst({
              where: { id: floorId, block: { property: { providerId } } },
              select: { id: true, blockId: true, revision: true },
            })
          : null;
      const result = await tx.floor.deleteMany({
        where: { id: floorId, block: { property: { providerId } } },
      });
      if (result.count !== 1) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy tầng.' });
      }
      if (existing) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.FLOOR_SYNCED,
          'Floor',
          existing.id,
          (existing.revision ?? 1) + 1,
          providerId,
          {
            floorId: existing.id,
            blockId: existing.blockId,
            revision: (existing.revision ?? 1) + 1,
            isDeleted: true,
          },
        );
      }
      return { success: true };
    });
  }

  async updateFloor(
    providerId: string,
    floorId: string,
    dto: { floorName?: string; status?: 'ACTIVE' | 'INACTIVE' },
  ) {
    return this.runInTx(async (tx) => {
      const result = await tx.floor.updateMany({
        where: { id: floorId, block: { property: { providerId } } },
        data: {
          ...(dto.floorName !== undefined && { floorName: dto.floorName.trim() }),
          ...(dto.status !== undefined && { status: dto.status }),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (result.count !== 1) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy tầng.' });
      }
      const updated = await tx.floor.findFirst({
        where: { id: floorId, block: { property: { providerId } } },
      });
      if (updated) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.FLOOR_SYNCED,
          'Floor',
          updated.id,
          updated.revision ?? 1,
          providerId,
          {
            floorId: updated.id,
            blockId: updated.blockId,
            floorName: updated.floorName,
            status: updated.status,
            revision: updated.revision ?? 1,
          },
        );
      }
      return updated;
    });
  }

  async createRoomType(
    providerId: string,
    propertyId: string,
    dto: {
      typeName: string;
      area: number;
      maxOccupancy: number;
      description?: string;
      status?: 'ACTIVE' | 'INACTIVE';
    },
  ) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, providerId },
      select: { id: true },
    });
    if (!property) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy bất động sản.' });
    }

    const now = new Date();
    return this.runInTx(async (tx) => {
      const created = await tx.roomType.create({
        data: {
          propertyId: property.id,
          typeName: dto.typeName.trim(),
          area: dto.area,
          maxOccupancy: dto.maxOccupancy,
          description: dto.description?.trim() || null,
          status: dto.status ?? 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.enqueueSyncEventIfActive(
        tx,
        CatalogSyncEventPatterns.ROOM_TYPE_SYNCED,
        'RoomType',
        created.id,
        (created as any).revision ?? 1,
        providerId,
        {
          roomTypeId: created.id,
          propertyId: created.propertyId,
          typeName: created.typeName,
          status: created.status,
          revision: (created as any).revision ?? 1,
          isDeleted: false,
        },
      );
      return created;
    });
  }

  async createRoom(
    providerId: string,
    dto: {
      floorId: string;
      roomTypeId: string;
      roomNumber: string;
      status?: 'ACTIVE' | 'MAINTENANCE';
    },
  ) {
    const floor = await this.prisma.floor.findFirst({
      where: { id: dto.floorId, block: { property: { providerId } } },
      select: {
        id: true,
        floorName: true,
        status: true,
        block: {
          select: {
            id: true,
            blockName: true,
            status: true,
            propertyId: true,
            property: { select: { propertyName: true, status: true } },
          },
        },
      },
    });
    if (!floor) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy tầng.' });
    }

    const roomType = await this.prisma.roomType.findFirst({
      where: {
        id: dto.roomTypeId,
        propertyId: floor.block.propertyId,
        property: { providerId },
      },
      select: { id: true, typeName: true },
    });
    if (!roomType) {
      throw new RpcException({ statusCode: 400, message: 'Loại phòng không thuộc bất động sản này.' });
    }

    const now = new Date();
    return this.runInTx(async (tx) => {
      const created = await tx.room.create({
        data: {
          floorId: floor.id,
          roomTypeId: roomType.id,
          roomNumber: dto.roomNumber.trim(),
          status: dto.status ?? 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.enqueueSyncEventIfActive(
        tx,
        CatalogSyncEventPatterns.ROOM_SYNCED,
        'Room',
        created.id,
        (created as any).revision ?? 1,
        providerId,
        {
          roomId: created.id,
          providerId,
          floorId: created.floorId,
          floorName: (floor as any).floorName ?? null,
          floorStatus: (floor as any).status ?? null,
          blockId: (floor as any).block?.id ?? null,
          blockName: (floor as any).block?.blockName ?? null,
          blockStatus: (floor as any).block?.status ?? null,
          propertyId: (floor as any).block?.propertyId ?? null,
          propertyName: (floor as any).block?.property?.propertyName ?? null,
          propertyStatus: (floor as any).block?.property?.status ?? null,
          roomTypeId: created.roomTypeId,
          roomTypeName: (roomType as any).typeName ?? null,
          roomNumber: created.roomNumber,
          status: created.status,
          revision: (created as any).revision ?? 1,
          isDeleted: false,
        },
      );
      return created;
    });
  }

  async updateRoomType(providerId: string, roomTypeId: string, dto: {
    typeName?: string; area?: number; maxOccupancy?: number; description?: string; status?: 'ACTIVE' | 'INACTIVE';
  }) {
    return this.runInTx(async (tx) => {
      const result = await tx.roomType.updateMany({
        where: { id: roomTypeId, property: { providerId } },
        data: {
          ...(dto.typeName !== undefined && { typeName: dto.typeName.trim() }),
          ...(dto.area !== undefined && { area: dto.area }),
          ...(dto.maxOccupancy !== undefined && { maxOccupancy: dto.maxOccupancy }),
          ...(dto.description !== undefined && { description: dto.description.trim() || null }),
          ...(dto.status !== undefined && { status: dto.status }),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy loại phòng.' });
      const updated = await tx.roomType.findFirst({ where: { id: roomTypeId, property: { providerId } } });
      if (updated) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.ROOM_TYPE_SYNCED,
          'RoomType',
          updated.id,
          updated.revision ?? 1,
          providerId,
          {
            roomTypeId: updated.id,
            propertyId: updated.propertyId,
            typeName: updated.typeName,
            status: updated.status,
            revision: updated.revision ?? 1,
          },
        );
      }
      return updated;
    });
  }

  async deleteRoomType(providerId: string, roomTypeId: string) {
    const ownership = { id: roomTypeId, property: { providerId } };
    const [roomCount, serviceCount] = await Promise.all([
      this.prisma.room.count({ where: { roomTypeId, roomType: { property: { providerId } } } }),
      this.prisma.service.count({ where: { roomTypeId, providerId } }),
    ]);
    if (roomCount > 0 || serviceCount > 0) {
      throw new RpcException({ statusCode: 409, message: 'Không thể xóa loại phòng đang được phòng hoặc dịch vụ sử dụng.' });
    }
    return this.runInTx(async (tx) => {
      const existing =
        this.outboxService && tx?.outboxMessage && tx.roomType?.findFirst
          ? await tx.roomType.findFirst({
              where: ownership,
              select: { id: true, propertyId: true, revision: true },
            })
          : null;
      const result = await tx.roomType.deleteMany({ where: ownership });
      if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy loại phòng.' });
      if (existing) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.ROOM_TYPE_SYNCED,
          'RoomType',
          existing.id,
          (existing.revision ?? 1) + 1,
          providerId,
          {
            roomTypeId: existing.id,
            propertyId: existing.propertyId,
            revision: (existing.revision ?? 1) + 1,
            isDeleted: true,
          },
        );
      }
      return { success: true };
    });
  }

  async updateRoom(providerId: string, roomId: string, dto: {
    floorId?: string; roomTypeId?: string; roomNumber?: string; status?: 'ACTIVE' | 'MAINTENANCE';
  }) {
    const room = await this.prisma.room.findFirst({
      where: { id: roomId, floor: { block: { property: { providerId } } } },
      select: { id: true, floorId: true, roomTypeId: true },
    });
    if (!room) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy phòng.' });

    const floorId = dto.floorId ?? room.floorId;
    if (!floorId) throw new RpcException({ statusCode: 400, message: 'Phòng phải thuộc một tầng.' });
    const floor = await this.prisma.floor.findFirst({
      where: { id: floorId, block: { property: { providerId } } },
      select: {
        id: true,
        floorName: true,
        status: true,
        block: {
          select: {
            id: true,
            blockName: true,
            status: true,
            propertyId: true,
            property: { select: { propertyName: true, status: true } },
          },
        },
      },
    });
    if (!floor) throw new RpcException({ statusCode: 400, message: 'Tầng không thuộc bất động sản của bạn.' });

    const roomType = await this.prisma.roomType.findFirst({
      where: { id: dto.roomTypeId ?? room.roomTypeId, propertyId: floor.block.propertyId, property: { providerId } },
      select: { id: true, typeName: true },
    });
    if (!roomType) throw new RpcException({ statusCode: 400, message: 'Loại phòng không thuộc bất động sản của tầng đã chọn.' });

    return this.runInTx(async (tx) => {
      const result = await tx.room.updateMany({
        where: { id: roomId, floor: { block: { property: { providerId } } } },
        data: {
          floorId: floor.id,
          roomTypeId: roomType.id,
          ...(dto.roomNumber !== undefined && { roomNumber: dto.roomNumber.trim() }),
          ...(dto.status !== undefined && { status: dto.status }),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy phòng.' });
      const updated = await tx.room.findFirst({
        where: { id: roomId, floor: { block: { property: { providerId } } } },
        include: { roomType: true },
      });
      if (updated) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.ROOM_SYNCED,
          'Room',
          updated.id,
          updated.revision ?? 1,
          providerId,
          {
            roomId: updated.id,
            providerId,
            floorId: updated.floorId,
            floorName: (floor as any).floorName ?? null,
            floorStatus: (floor as any).status ?? null,
            blockId: (floor as any).block?.id ?? null,
            blockName: (floor as any).block?.blockName ?? null,
            blockStatus: (floor as any).block?.status ?? null,
            propertyId: (floor as any).block?.propertyId ?? null,
            propertyName: (floor as any).block?.property?.propertyName ?? null,
            propertyStatus: (floor as any).block?.property?.status ?? null,
            roomTypeId: updated.roomTypeId,
            roomTypeName: (updated as any).roomType?.typeName ?? (roomType as any).typeName ?? null,
            roomNumber: updated.roomNumber,
            status: updated.status,
            revision: updated.revision ?? 1,
          },
        );
      }
      return updated;
    });
  }

  async deleteRoom(providerId: string, roomId: string) {
    return this.runInTx(async (tx) => {
      const existing =
        this.outboxService && tx?.outboxMessage && tx.room?.findFirst
          ? await tx.room.findFirst({
              where: { id: roomId, floor: { block: { property: { providerId } } } },
              select: { id: true, floorId: true, roomTypeId: true, revision: true },
            })
          : null;
      const result = await tx.room.deleteMany({
        where: { id: roomId, floor: { block: { property: { providerId } } } },
      });
      if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy phòng.' });
      if (existing) {
        await this.enqueueSyncEventIfActive(
          tx,
          CatalogSyncEventPatterns.ROOM_SYNCED,
          'Room',
          existing.id,
          (existing.revision ?? 1) + 1,
          providerId,
          {
            roomId: existing.id,
            floorId: existing.floorId,
            roomTypeId: existing.roomTypeId,
            revision: (existing.revision ?? 1) + 1,
            isDeleted: true,
          },
        );
      }
      return { success: true };
    });
  }

  async getRoomsByIds(roomIds: string[]) {
    const rooms = await this.prisma.room.findMany({
      where: { id: { in: roomIds } },
      include: {
        floor: {
          include: {
            block: {
              include: {
                property: true
              }
            }
          }
        }
      }
    });

    const roomsMap = {};
    for (const room of rooms) {
      roomsMap[room.id] = room;
    }
    return roomsMap;
  }

  async getProperties(providerId: string) {
    const properties = await this.prisma.property.findMany({
      where: {
        providerId
      },
      include: {
        blocks: {
          include: {
            floors: {
              include: {
                rooms: {
                  select: {
                    id: true,
                    status: true
                  }
                }
              }
            }
          }
        }
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    return properties.map(({ blocks, ...property }) => {
      const rooms = blocks.flatMap(block =>
        block.floors.flatMap(floor => floor.rooms)
      );

      return {
        ...property,
        blocks: blocks.map((b) => ({
          id: b.id,
          blockName: b.blockName,
          status: b.status,
          floors: b.floors.map((f) => ({
            id: f.id,
            floorName: f.floorName,
            status: f.status,
            roomCount: f.rooms.length,
            rooms: f.rooms.map((r) => ({ id: r.id, status: r.status })),
          })),
        })),
        totalRooms: rooms.length,

        rooms: blocks.flatMap((b) =>
          b.floors.flatMap((f) =>
            f.rooms.map((room) => ({
              id: room.id,
              status: room.status,
              floorStatus: f.status,
              blockStatus: b.status,
              propertyStatus: property.status,
            })),
          ),
        ),

        emptyRooms: rooms.filter(
          room => room.status === 'ACTIVE'
        ).length
      };
    });
  }

  async getBlocks(providerId: string, propertyId: string) {
    return this.prisma.block.findMany({
      where: {
        propertyId,
        property: { providerId },
      },
    });
  }

  async findRoomsByIdsForProvider(providerId: string, roomIds: string[]) {
    return this.prisma.room.findMany({
      where: { 
        id: { in: roomIds },
        OR: [
          { floor: { block: { property: { providerId } } } },
          { roomType: { property: { providerId } } }
        ]
      },
      select: { 
        id: true, 
        roomNumber: true,
        status: true,
        floorId: true,
        roomTypeId: true,
        floor: {
          select: {
            id: true,
            floorName: true,
            status: true,
            block: {
              select: {
                id: true,
                blockName: true,
                status: true,
                property: {
                  select: {
                    id: true,
                    propertyName: true,
                    status: true,
                  }
                }
              }
            }
          }
        },
        roomType: {
          select: {
            id: true,
            typeName: true,
            property: {
              select: {
                id: true,
                propertyName: true,
                status: true,
              }
            }
          }
        }
      },
    }).then(rooms => rooms.map(room => ({
      id: room.id,
      roomNumber: room.roomNumber,
      status: room.status,
      roomTypeId: room.roomTypeId,
      roomTypeName: room.roomType?.typeName ?? null,
      floorId: room.floorId ?? room.floor?.id ?? null,
      floorName: room.floor?.floorName ?? null,
      floorStatus: room.floor?.status ?? null,
      blockId: room.floor?.block?.id ?? null,
      blockName: room.floor?.block?.blockName ?? null,
      blockStatus: room.floor?.block?.status ?? null,
      propertyId: room.floor?.block?.property?.id ?? room.roomType?.property?.id ?? null,
      propertyStatus: room.floor?.block?.property?.status ?? room.roomType?.property?.status ?? null,
      property: {
        propertyName: room.floor?.block?.property?.propertyName || room.roomType?.property?.propertyName || ''
      }
    })));
  }

  async getFloors(providerId: string, blockId: string) {
    return this.prisma.floor.findMany({
      where: {
        blockId,
        block: {
          property: { providerId },
        },
      },
    });
  }

  async getRooms(providerId: string, floorId: string) {
    return this.prisma.room.findMany({
      where: {
        floorId,
        floor: {
          block: {
            property: { providerId },
          },
        },
      },
      include: {
        roomType: true,
        floor: {
          select: {
            id: true,
            floorName: true,
            status: true,
            block: {
              select: {
                id: true,
                blockName: true,
                status: true,
                property: {
                  select: { id: true, propertyName: true, status: true },
                },
              },
            },
          },
        },
      },
    });
  }

  /** Loads rooms for the active workspace in one query for provider-wide selectors. */
  async getRoomsForProvider(providerId: string) {
    return this.prisma.room.findMany({
      where: { floor: { block: { property: { providerId } } } },
      include: {
        roomType: true,
        floor: {
          select: {
            id: true,
            floorName: true,
            status: true,
            block: {
              select: {
                id: true,
                blockName: true,
                status: true,
                property: {
                  select: { id: true, propertyName: true, status: true },
                },
              },
            },
          },
        },
      },
    });
  }

  /** Bounded provider-scoped room search across roomNumber, roomType, propertyName, and status. */
  async searchRoomsForProvider(providerId: string, query: string, limit = 10, status?: string) {
    const rawQuery = (query || '').trim();
    const boundedLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);

    const isMaintenanceQuery = /(?:bảo trì|bao tri|sua chua|sửa chữa|maintenance)/i.test(rawQuery) || status === 'MAINTENANCE';
    const isInactiveQuery = /(?:ngưng|ngung|inactive)/i.test(rawQuery) || status === 'INACTIVE';
    const effectiveStatus = isMaintenanceQuery
      ? ('MAINTENANCE' as const)
      : isInactiveQuery
        ? ('INACTIVE' as const)
        : status && ['ACTIVE', 'MAINTENANCE', 'INACTIVE'].includes(status.toUpperCase())
          ? (status.toUpperCase() as any)
          : undefined;

    const stripped = rawQuery.replace(/^(?:phòng|phong|p\.?)\s*/i, '').trim();
    const candidateVariants = new Set<string>();
    if (rawQuery && !isMaintenanceQuery && !isInactiveQuery) candidateVariants.add(rawQuery);
    if (stripped && !isMaintenanceQuery && !isInactiveQuery) {
      candidateVariants.add(stripped);
      candidateVariants.add(`P.${stripped}`);
      candidateVariants.add(`P${stripped}`);
      candidateVariants.add(`Phòng ${stripped}`);
    }

    return this.prisma.room.findMany({
      where: {
        OR: [
          { floor: { block: { property: { providerId } } } },
          { roomType: { property: { providerId } } },
        ],
        ...(effectiveStatus ? { status: effectiveStatus } : {}),
        ...(candidateVariants.size > 0
          ? {
              AND: [
                {
                  OR: [
                    ...Array.from(candidateVariants).map((v) => ({
                      roomNumber: { contains: v, mode: 'insensitive' as const },
                    })),
                    { roomType: { typeName: { contains: rawQuery, mode: 'insensitive' as const } } },
                    { floor: { block: { property: { propertyName: { contains: rawQuery, mode: 'insensitive' as const } } } } },
                    { roomType: { property: { propertyName: { contains: rawQuery, mode: 'insensitive' as const } } } },
                  ],
                },
              ],
            }
          : {}),
      },
      orderBy: { roomNumber: 'asc' },
      take: boundedLimit,
      include: {
        roomType: {
          include: {
            property: {
              select: { id: true, propertyName: true, address: true, status: true },
            },
            services: {
              select: {
                id: true,
                name: true,
                prices: {
                  select: { price: true, unit: true },
                  take: 1,
                },
              },
              take: 1,
            },
          },
        },
        floor: {
          select: {
            id: true,
            floorName: true,
            status: true,
            block: {
              select: {
                id: true,
                blockName: true,
                status: true,
                property: {
                  select: { id: true, propertyName: true, address: true, status: true },
                },
              },
            },
          },
        },
      },
    });
  }

  /** Bounded provider-scoped property search across propertyName and address. */
  async searchPropertiesForProvider(providerId: string, query: string, limit = 10) {
    const rawQuery = (query || '').trim();
    const boundedLimit = Math.min(Math.max(Number(limit) || 10, 1), 20);

    return this.prisma.property.findMany({
      where: {
        providerId,
        ...(rawQuery
          ? {
              OR: [
                { propertyName: { contains: rawQuery, mode: 'insensitive' } },
                { address: { contains: rawQuery, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: boundedLimit,
      include: {
        blocks: {
          select: {
            id: true,
            blockName: true,
            status: true,
            floors: {
              select: {
                id: true,
                floorName: true,
                rooms: {
                  select: { id: true, roomNumber: true, status: true },
                },
              },
            },
          },
        },
        roomTypes: {
          select: {
            id: true,
            typeName: true,
            area: true,
            maxOccupancy: true,
          },
        },
      },
    });
  }

  async getAllRooms(providerId: string, propertyId: string) {
    return this.prisma.room.findMany({
      where: {
        floor: {
          block: {
            propertyId,
            property: { providerId },
          }
        }
      },
      include: {
        floor: {
          include: {
            block: {
              include: {
                property: {
                  select: { id: true, propertyName: true, status: true },
                },
              },
            },
          },
        },
        roomType: true
      }
    });
  }

  async getPropertyById(providerId: string, propertyId: string) {
    return this.prisma.property.findFirst({
      where: { id: propertyId, providerId },
    });
  }

  async countRooms(providerId: string) {
    return this.prisma.room.count({
      where: {
        floor: {
          block: {
            property: {
              providerId
            }
          }
        }
      }
    });
  }

  async getRoomTypes(providerId: string, propertyId: string) {
    return this.prisma.roomType.findMany({
      where: {
        propertyId,
        property: { providerId },
      },
      orderBy: {
        typeName: 'asc',
      },
    });
  }

  /**
   * Consumer xử lý sự kiện contract.activated.v1 từ Contract Service
   */
  async handleContractActivatedEvent(rawEnvelope: EventEnvelope<any>) {
    const envelope = normalizeEventEnvelope<any>(rawEnvelope);
    const consumerName = InboxConsumerNames.CATALOG_CONTRACT;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ContractEventPatterns.ACTIVATED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) {
      this.logger.log(`[handleContractActivatedEvent] Event ${envelope.id} đã xử lý hoặc đang claim.`);
      return;
    }

    const { roomId, contractId } = envelope.payload || {};
    if (!roomId) {
      this.logger.log(`[handleContractActivatedEvent] Hợp đồng ${contractId} không gắn với phòng nào.`);
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      await this.runInTx(async (tx) => {
        await tx.room.updateMany({
          where: { id: roomId },
          data: {
            updatedAt: new Date(),
            revision: { increment: 1 },
          },
        });
        if (this.outboxService && tx?.outboxMessage && tx.room?.findUnique) {
          const updatedRoom = await tx.room.findUnique({ where: { id: roomId } });
          if (updatedRoom) {
            await this.enqueueSyncEventIfActive(
              tx,
              CatalogSyncEventPatterns.ROOM_SYNCED,
              'Room',
              updatedRoom.id,
              updatedRoom.revision ?? 1,
              envelope.payload?.providerId || roomId,
              {
                roomId: updatedRoom.id,
                floorId: updatedRoom.floorId,
                roomTypeId: updatedRoom.roomTypeId,
                roomNumber: updatedRoom.roomNumber,
                status: updatedRoom.status,
                revision: updatedRoom.revision ?? 1,
              },
            );
          }
        }
        await this.inboxService.markProcessed(tx, consumerName, envelope.id);
      });
      this.logger.log(`[handleContractActivatedEvent] Đã đồng bộ trạng thái phòng ${roomId} cho hợp đồng ${contractId}.`);
    } catch (err: any) {
      this.logger.error(`[handleContractActivatedEvent] Lỗi cập nhật phòng ${roomId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Consumer xử lý sự kiện contract.cancelled.v1 hoặc contract.terminated.v1
   */
  async handleContractCancelledOrTerminatedEvent(rawEnvelope: EventEnvelope<any>) {
    const envelope = normalizeEventEnvelope<any>(rawEnvelope);
    const consumerName = InboxConsumerNames.CATALOG_CONTRACT;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ContractEventPatterns.CANCELLED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) {
      this.logger.log(`[handleContractCancelledOrTerminatedEvent] Event ${envelope.id} đã xử lý hoặc đang claim.`);
      return;
    }

    const { roomId, contractId } = envelope.payload || {};
    if (!roomId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      await this.runInTx(async (tx) => {
        await tx.room.updateMany({
          where: { id: roomId },
          data: {
            updatedAt: new Date(),
            revision: { increment: 1 },
          },
        });
        if (this.outboxService && tx?.outboxMessage && tx.room?.findUnique) {
          const updatedRoom = await tx.room.findUnique({ where: { id: roomId } });
          if (updatedRoom) {
            await this.enqueueSyncEventIfActive(
              tx,
              CatalogSyncEventPatterns.ROOM_SYNCED,
              'Room',
              updatedRoom.id,
              updatedRoom.revision ?? 1,
              envelope.payload?.providerId || roomId,
              {
                roomId: updatedRoom.id,
                floorId: updatedRoom.floorId,
                roomTypeId: updatedRoom.roomTypeId,
                roomNumber: updatedRoom.roomNumber,
                status: updatedRoom.status,
                revision: updatedRoom.revision ?? 1,
              },
            );
          }
        }
        await this.inboxService.markProcessed(tx, consumerName, envelope.id);
      });
      this.logger.log(`[handleContractCancelledOrTerminatedEvent] Đã giải phóng/cập nhật phòng ${roomId} cho hợp đồng ${contractId}.`);
    } catch (err: any) {
      this.logger.error(`[handleContractCancelledOrTerminatedEvent] Lỗi cập nhật phòng ${roomId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }
}
