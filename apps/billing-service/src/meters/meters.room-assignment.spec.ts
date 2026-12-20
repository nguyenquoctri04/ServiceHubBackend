import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CatalogPatterns } from '@app/common';
import { MetersService } from './meters.service';

describe('MetersService room assignment & scoped meter lifecycle', () => {
  const providerId = '40000000-0000-4000-8000-000000000001';
  const roomId = '6b000000-0000-4000-8000-000000000001';
  const otherRoomId = '6b000000-0000-4000-8000-000000000002';
  const serviceId = '61000000-0000-4000-8000-000000000002';

  const makeSut = () => {
    const tx: any = {
      meter: {
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'meter-new', ...data })),
      },
      meterReading: {
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'reading-init', ...data })),
      },
    };
    const prisma: any = {
      meter: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockImplementation(async ({ where, data }) => ({ id: where.id, ...data })),
      },
      meterReading: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const secureRpc: any = {
      send: jest.fn(),
    };
    const service = new MetersService(prisma, {} as any, {} as any, {} as any, secureRpc);
    return { service, prisma, tx, secureRpc };
  };

  it('creates a room-scoped meter and optional initial reading inside one transaction', async () => {
    const { service, tx, secureRpc } = makeSut();
    secureRpc.send.mockImplementation(async (_client: any, pattern: { cmd: string }) => {
      if (pattern.cmd === CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER) {
        return [{ id: roomId, roomNumber: 'P.101' }];
      }
      if (pattern.cmd === CatalogPatterns.SERVICES_FIND_ONE) {
        return {
          id: serviceId,
          name: 'Điện sinh hoạt',
          status: 'ACTIVE',
          billingRule: { calculationMethod: 'METERED', usageSource: true },
          prices: [{ unit: 'kWh' }],
        };
      }
      return null;
    });

    const created = await service.createMeter(providerId, 'user-1', {
      roomId,
      serviceId,
      initialValue: 120,
    });

    expect(created).toMatchObject({
      id: 'meter-new',
      providerId,
      roomId,
      serviceId,
      name: 'Đồng hồ Điện sinh hoạt - P.101',
      unit: 'kWh',
      status: 'ACTIVE',
    });
    expect(tx.meterReading.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        meterId: 'meter-new',
        roomId,
        value: 120,
        source: 'MANUAL',
        status: 'VALID',
      }),
    });
  });

  it('rejects non-metered services when creating a meter', async () => {
    const { service, secureRpc } = makeSut();
    secureRpc.send.mockImplementation(async (_client: any, pattern: { cmd: string }) => {
      if (pattern.cmd === CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER) {
        return [{ id: roomId, roomNumber: 'P.101' }];
      }
      return {
        id: serviceId,
        name: 'Thuê phòng cố định',
        status: 'ACTIVE',
        billingRule: { calculationMethod: 'FIXED', usageSource: false },
        prices: [{ unit: 'tháng' }],
      };
    });

    await expect(
      service.createMeter(providerId, 'user-1', { roomId, serviceId }),
    ).rejects.toMatchObject({ error: expect.any(BadRequestException) });
  });

  it('rejects duplicate active meter for the same room and service', async () => {
    const { service, prisma, secureRpc } = makeSut();
    secureRpc.send.mockImplementation(async (_client: any, pattern: { cmd: string }) => {
      if (pattern.cmd === CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER) {
        return [{ id: roomId, roomNumber: 'P.101' }];
      }
      return {
        id: serviceId,
        name: 'Điện',
        status: 'ACTIVE',
        billingRule: { calculationMethod: 'METERED' },
        prices: [{ unit: 'kWh' }],
      };
    });
    prisma.meter.findFirst.mockResolvedValueOnce({ id: 'existing-meter' });

    await expect(
      service.createMeter(providerId, 'user-1', { roomId, serviceId }),
    ).rejects.toMatchObject({ error: expect.any(BadRequestException) });
  });

  it('rejects creating a meter for an unowned or missing room', async () => {
    const { service, secureRpc } = makeSut();
    secureRpc.send.mockImplementation(async (_client: any, pattern: { cmd: string }) => {
      if (pattern.cmd === CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER) {
        return [];
      }
      return {
        id: serviceId,
        name: 'Điện',
        status: 'ACTIVE',
        billingRule: { calculationMethod: 'METERED' },
        prices: [{ unit: 'kWh' }],
      };
    });

    await expect(
      service.createMeter(providerId, 'user-1', { roomId, serviceId }),
    ).rejects.toMatchObject({ error: expect.any(NotFoundException) });
  });

  it('groups room-specific meters per room without leaking across rooms', async () => {
    const { service, prisma } = makeSut();
    prisma.meter.findMany.mockResolvedValueOnce([
      { id: 'meter-r1', serviceId, roomId, name: 'Đồng hồ Điện P.101', unit: 'kWh' },
    ]);

    const grouped = await service.findGroupedMeters(providerId, [roomId, otherRoomId], 12, 2026);
    expect(grouped[roomId]).toHaveLength(1);
    expect(grouped[roomId][0].meter).toEqual({
      id: 'meter-r1',
      serviceId,
      serviceName: 'Đồng hồ Điện P.101',
      unit: 'kWh',
      roomId,
    });
    expect(grouped[otherRoomId]).toEqual([]);
  });

  it('rejects recording a reading against a meter assigned to another room', async () => {
    const { service, prisma, secureRpc } = makeSut();
    secureRpc.send.mockResolvedValueOnce([{ id: otherRoomId, roomNumber: 'P.102' }]);
    prisma.meter.findFirst.mockResolvedValueOnce({
      id: 'meter-r1',
      providerId,
      roomId,
      status: 'ACTIVE',
    });

    await expect(
      service.createMeterReading(
        providerId,
        { meterId: 'meter-r1', roomId: otherRoomId, value: 50 },
        'user-1',
        'MANUAL',
      ),
    ).rejects.toMatchObject({ error: expect.any(BadRequestException) });
  });

  it('updates meter name/status and prevents assigning into a room that already has an active meter for the same service', async () => {
    const { service, prisma, secureRpc } = makeSut();
    prisma.meter.findFirst
      .mockResolvedValueOnce({
        id: 'meter-r1',
        providerId,
        roomId,
        serviceId,
        name: 'Old',
        unit: 'kWh',
        status: 'ACTIVE',
      })
      .mockResolvedValueOnce({ id: 'meter-r2' });
    secureRpc.send.mockResolvedValueOnce([{ id: otherRoomId, roomNumber: 'P.102' }]);

    await expect(
      service.updateMeter(providerId, 'meter-r1', { roomId: otherRoomId }),
    ).rejects.toMatchObject({ error: expect.any(BadRequestException) });
  });
});
