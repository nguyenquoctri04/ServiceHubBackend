import { MetersService } from './meters.service';
import { MeteringEventPatterns } from '@app/common';

describe('MetersService.createMeterReadingCore SPIKE_DETECTED Outbox Emission (Boundary & Faults)', () => {
  let service: MetersService;
  let mockPrisma: any;
  let mockSecureRpc: any;
  let mockOutbox: any;

  const baseContext: any = {
    meter: { id: 'meter-1', providerId: 'prov-1', serviceType: 'ELECTRIC' },
    room: null,
    contract: { id: 'c-1', providerId: 'prov-1' },
  };

  beforeEach(() => {
    mockPrisma = {
      meterReading: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'reading-new', ...data })),
      },
      outboxMessage: {},
      $transaction: jest.fn((cb: any) => cb(mockPrisma)),
    };
    mockSecureRpc = {
      send: jest.fn().mockResolvedValue(null),
    };
    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue({ id: 'outbox-spike-1' }),
    };

    service = new MetersService(mockPrisma, {} as any, {} as any, {} as any, mockSecureRpc, mockOutbox);
  });

  it('emits metering.spike_detected.v1 when currentConsumption >= 2x 3-period average', async () => {
    mockPrisma.meterReading.findFirst.mockResolvedValueOnce({ value: 130 });
    mockPrisma.meterReading.findMany.mockResolvedValueOnce([
      { id: 'reading-new', value: 155 },
      { id: 'r-4', value: 130 },
      { id: 'r-3', value: 120 },
      { id: 'r-2', value: 110 },
      { id: 'r-1', value: 100 },
    ]);

    await service.createMeterReadingCore(
      'prov-1',
      { meterId: 'meter-1', contractId: 'c-1', value: 155 },
      'prov-1',
      'MANUAL',
      baseContext,
    );

    expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({
        eventType: MeteringEventPatterns.SPIKE_DETECTED,
        payload: expect.objectContaining({
          contractId: 'c-1',
          currentConsumption: 25,
          averageConsumption: 10,
          ratioPercent: 250,
        }),
      }),
    );
  });

  it('does NOT emit SPIKE_DETECTED below 200% boundary (19 vs avg 10) or when avgConsumption == 0', async () => {
    mockPrisma.meterReading.findFirst.mockResolvedValueOnce({ value: 130 });
    mockPrisma.meterReading.findMany.mockResolvedValueOnce([
      { id: 'reading-new', value: 149 },
      { id: 'r-4', value: 130 },
      { id: 'r-3', value: 120 },
      { id: 'r-2', value: 110 },
      { id: 'r-1', value: 100 },
    ]);

    await service.createMeterReadingCore(
      'prov-1',
      { meterId: 'meter-1', contractId: 'c-1', value: 149 },
      'prov-1',
      'MANUAL',
      baseContext,
    );

    mockPrisma.meterReading.findFirst.mockResolvedValueOnce({ value: 100 });
    mockPrisma.meterReading.findMany.mockResolvedValueOnce([
      { id: 'reading-new', value: 150 },
      { id: 'r-1', value: 100 },
    ]);

    await service.createMeterReadingCore(
      'prov-1',
      { meterId: 'meter-1', contractId: 'c-1', value: 150 },
      'prov-1',
      'MANUAL',
      baseContext,
    );

    expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
  });

  it('aborts meter reading transaction if outboxService.publishLocal throws (W0-04a atomic TX)', async () => {
    mockPrisma.meterReading.findFirst.mockResolvedValueOnce({ value: 130 });
    mockPrisma.meterReading.findMany.mockResolvedValueOnce([
      { id: 'r-4', value: 130 },
      { id: 'r-3', value: 120 },
      { id: 'r-2', value: 110 },
      { id: 'r-1', value: 100 },
    ]);
    mockOutbox.publishLocal.mockRejectedValueOnce(new Error('Outbox write error'));

    await expect(
      service.createMeterReadingCore(
        'prov-1',
        { meterId: 'meter-1', contractId: 'c-1', value: 160 },
        'prov-1',
        'MANUAL',
        baseContext,
      ),
    ).rejects.toThrow('Outbox write error');
  });
});
