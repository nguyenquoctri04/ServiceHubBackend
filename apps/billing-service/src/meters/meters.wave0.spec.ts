import { MeteringEventPatterns } from '@app/common';
import { MetersService } from './meters.service';

describe('Wave 0 Hotfix Gate (W0-04a: MetersService Outbox inside local TX)', () => {
  it('calls outboxService.publishLocal with tx (not this.prisma) inside $transaction', async () => {
    const tx: any = {
      meterReading: {
        create: jest.fn().mockResolvedValue({ id: 'reading-new', value: 155 }),
        findMany: jest.fn().mockResolvedValue([
          { id: 'reading-new', value: 155 },
          { id: 'r-4', value: 130 },
          { id: 'r-3', value: 120 },
          { id: 'r-2', value: 110 },
          { id: 'r-1', value: 100 },
        ]),
      },
      serviceUsage: { create: jest.fn() },
      outboxMessage: {},
    };
    const prisma: any = {
      meterReading: {
        findFirst: jest.fn().mockResolvedValue({ value: 130 }),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const secureRpc: any = { send: jest.fn().mockResolvedValue(null) };
    const outboxService: any = { publishLocal: jest.fn().mockResolvedValue({ id: 'out-1' }) };

    const service = new MetersService(prisma, {} as any, {} as any, {} as any, secureRpc, outboxService);
    await service.createMeterReadingCore(
      'prov-1',
      { meterId: 'meter-1', contractId: 'c-1', value: 155 },
      'prov-1',
      'MANUAL',
      { meter: { id: 'meter-1', providerId: 'prov-1', serviceType: 'ELECTRIC' }, room: null, contract: { id: 'c-1' } } as any,
    );

    expect(outboxService.publishLocal).toHaveBeenCalledTimes(1);
    expect(outboxService.publishLocal).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: MeteringEventPatterns.SPIKE_DETECTED,
        aggregateId: 'reading-new',
      }),
    );
  });
});
