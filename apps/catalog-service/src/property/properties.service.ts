import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import { LocationService } from '../location/location.service';
import { InboxService, EventEnvelope } from '@app/common';

@Injectable()
export class PropertiesService {
  private readonly logger = new Logger(PropertiesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly locationService: LocationService,
    private readonly inboxService: InboxService,
  ) { }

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
    return this.prisma.property.create({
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
      updatedAt: new Date(),
    };
    const result = await this.prisma.property.updateMany({
      where: { id: propertyId, providerId }, data,
    });
    if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Property not found' });
    return this.getPropertyById(providerId, propertyId);
  }

  async deleteProperty(providerId: string, propertyId: string) {
    const blockCount = await this.prisma.block.count({ where: { propertyId, property: { providerId } } });
    if (blockCount > 0) {
      throw new RpcException({ statusCode: 409, message: 'Không thể xóa bất động sản đang có khu nhà hoặc phòng.' });
    }
    const result = await this.prisma.property.deleteMany({ where: { id: propertyId, providerId } });
    if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Property not found' });
    return { success: true };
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
    return this.prisma.block.create({
      data: {
        propertyId: property.id,
        blockName: dto.blockName.trim(),
        status: dto.status ?? 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      },
    });
  }

  async deleteBlock(providerId: string, blockId: string) {
    const floorCount = await this.prisma.floor.count({
      where: { blockId, block: { property: { providerId } } },
    });
    if (floorCount > 0) {
      throw new RpcException({ statusCode: 409, message: 'Không thể xóa khu nhà đang có tầng hoặc phòng.' });
    }

    const result = await this.prisma.block.deleteMany({
      where: { id: blockId, property: { providerId } },
    });
    if (result.count !== 1) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy khu nhà.' });
    }
    return { success: true };
  }

  async updateBlock(
    providerId: string,
    blockId: string,
    dto: { blockName?: string; status?: 'ACTIVE' | 'INACTIVE' },
  ) {
    const result = await this.prisma.block.updateMany({
      where: { id: blockId, property: { providerId } },
      data: {
        ...(dto.blockName !== undefined && { blockName: dto.blockName.trim() }),
        ...(dto.status !== undefined && { status: dto.status }),
        updatedAt: new Date(),
      },
    });
    if (result.count !== 1) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy khu nhà.' });
    }
    return this.prisma.block.findFirst({ where: { id: blockId, property: { providerId } } });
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
    return this.prisma.floor.create({
      data: {
        blockId: block.id,
        floorName: dto.floorName.trim(),
        status: dto.status ?? 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      },
    });
  }

  async deleteFloor(providerId: string, floorId: string) {
    const roomCount = await this.prisma.room.count({
      where: { floorId, floor: { block: { property: { providerId } } } },
    });
    if (roomCount > 0) {
      throw new RpcException({ statusCode: 409, message: 'Không thể xóa tầng đang có phòng.' });
    }

    const result = await this.prisma.floor.deleteMany({
      where: { id: floorId, block: { property: { providerId } } },
    });
    if (result.count !== 1) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy tầng.' });
    }
    return { success: true };
  }

  async updateFloor(
    providerId: string,
    floorId: string,
    dto: { floorName?: string; status?: 'ACTIVE' | 'INACTIVE' },
  ) {
    const result = await this.prisma.floor.updateMany({
      where: { id: floorId, block: { property: { providerId } } },
      data: {
        ...(dto.floorName !== undefined && { floorName: dto.floorName.trim() }),
        ...(dto.status !== undefined && { status: dto.status }),
        updatedAt: new Date(),
      },
    });
    if (result.count !== 1) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy tầng.' });
    }
    return this.prisma.floor.findFirst({
      where: { id: floorId, block: { property: { providerId } } },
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
    return this.prisma.roomType.create({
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
      select: { id: true, block: { select: { propertyId: true } } },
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
      select: { id: true },
    });
    if (!roomType) {
      throw new RpcException({ statusCode: 400, message: 'Loại phòng không thuộc bất động sản này.' });
    }

    const now = new Date();
    return this.prisma.room.create({
      data: {
        floorId: floor.id,
        roomTypeId: roomType.id,
        roomNumber: dto.roomNumber.trim(),
        status: dto.status ?? 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      },
    });
  }

  async updateRoomType(providerId: string, roomTypeId: string, dto: {
    typeName?: string; area?: number; maxOccupancy?: number; description?: string; status?: 'ACTIVE' | 'INACTIVE';
  }) {
    const result = await this.prisma.roomType.updateMany({
      where: { id: roomTypeId, property: { providerId } },
      data: {
        ...(dto.typeName !== undefined && { typeName: dto.typeName.trim() }),
        ...(dto.area !== undefined && { area: dto.area }),
        ...(dto.maxOccupancy !== undefined && { maxOccupancy: dto.maxOccupancy }),
        ...(dto.description !== undefined && { description: dto.description.trim() || null }),
        ...(dto.status !== undefined && { status: dto.status }),
        updatedAt: new Date(),
      },
    });
    if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy loại phòng.' });
    return this.prisma.roomType.findFirst({ where: { id: roomTypeId, property: { providerId } } });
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
    const result = await this.prisma.roomType.deleteMany({ where: ownership });
    if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy loại phòng.' });
    return { success: true };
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
      select: { id: true, block: { select: { propertyId: true } } },
    });
    if (!floor) throw new RpcException({ statusCode: 400, message: 'Tầng không thuộc bất động sản của bạn.' });

    const roomType = await this.prisma.roomType.findFirst({
      where: { id: dto.roomTypeId ?? room.roomTypeId, propertyId: floor.block.propertyId, property: { providerId } },
      select: { id: true },
    });
    if (!roomType) throw new RpcException({ statusCode: 400, message: 'Loại phòng không thuộc bất động sản của tầng đã chọn.' });

    const result = await this.prisma.room.updateMany({
      where: { id: roomId, floor: { block: { property: { providerId } } } },
      data: {
        floorId: floor.id,
        roomTypeId: roomType.id,
        ...(dto.roomNumber !== undefined && { roomNumber: dto.roomNumber.trim() }),
        ...(dto.status !== undefined && { status: dto.status }),
        updatedAt: new Date(),
      },
    });
    if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy phòng.' });
    return this.prisma.room.findFirst({ where: { id: roomId, floor: { block: { property: { providerId } } } }, include: { roomType: true } });
  }

  async deleteRoom(providerId: string, roomId: string) {
    const result = await this.prisma.room.deleteMany({
      where: { id: roomId, floor: { block: { property: { providerId } } } },
    });
    if (result.count !== 1) throw new RpcException({ statusCode: 404, message: 'Không tìm thấy phòng.' });
    return { success: true };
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
  async handleContractActivatedEvent(envelope: EventEnvelope<any>) {
    const consumerName = 'catalog-contract-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType ?? envelope.type ?? '',
      producer: envelope.source,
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
      await this.prisma.room.updateMany({
        where: { id: roomId },
        data: {
          updatedAt: new Date(),
          revision: { increment: 1 },
        },
      });
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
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
  async handleContractCancelledOrTerminatedEvent(envelope: EventEnvelope<any>) {
    const consumerName = 'catalog-contract-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType ?? envelope.type ?? '',
      producer: envelope.source,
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
      await this.prisma.room.updateMany({
        where: { id: roomId },
        data: {
          updatedAt: new Date(),
          revision: { increment: 1 },
        },
      });
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      this.logger.log(`[handleContractCancelledOrTerminatedEvent] Đã giải phóng/cập nhật phòng ${roomId} cho hợp đồng ${contractId}.`);
    } catch (err: any) {
      this.logger.error(`[handleContractCancelledOrTerminatedEvent] Lỗi cập nhật phòng ${roomId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }
}
