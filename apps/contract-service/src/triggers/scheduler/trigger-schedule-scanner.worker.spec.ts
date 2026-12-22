import { ContractStatus } from '@prisma/client-contract';
import { TriggerScheduleScannerWorker } from './trigger-schedule-scanner.worker';

describe('TriggerScheduleScannerWorker (Fake Timers, VN Midnight Boundary & Feature Flags)', () => {
  let worker: TriggerScheduleScannerWorker;
  let mockPrisma: any;
  let mockLedger: any;
  let mockBillingClient: any;
  let mockSecureRpc: any;
  let mockRedis: any;

  const createTriggerDef = (code: string) => ({
    id: `def-${code}`,
    code,
    isActive: true,
    versions: [{ id: `ver-${code}`, version: 1, status: 'EFFECTIVE' }],
  });

  beforeEach(() => {
    delete process.env.TRIGGER_SCANNER_GROUPS;

    mockPrisma = {
      triggerDefinition: {
        findUnique: jest.fn(async ({ where }: any) => createTriggerDef(where.code)),
      },
      contract: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      restriction: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      contractRevision: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      violationCase: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    mockLedger = {
      recordOrGetExecution: jest.fn().mockResolvedValue({ isNew: true, execution: { id: 'exec-1' } }),
    };
    mockBillingClient = {};
    mockSecureRpc = {
      send: jest.fn().mockResolvedValue({ isSettled: true }),
    };
    mockRedis = {
      getClient: () => ({
        set: jest.fn().mockResolvedValue('OK'),
        eval: jest.fn().mockResolvedValue(1),
      }),
    };

    worker = new TriggerScheduleScannerWorker(mockPrisma, mockLedger, mockBillingClient, mockSecureRpc, mockRedis);
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.TRIGGER_SCANNER_GROUPS;
    delete process.env.TRIGGER_SCANNER_ENABLED;
  });

  it('schedules TRIG_PREPAYMENT_EXPIRY and TRIG_RESTRICTION_AUTO_LIFT on minute scan', async () => {
    const now = new Date('2026-12-01T10:00:00+07:00');
    const signedAt = new Date(now.getTime() - 130 * 60 * 1000);
    const expectedThreshold = new Date(now.getTime() - 125 * 60 * 1000);
    mockPrisma.contract.findMany.mockResolvedValueOnce([
      { id: 'c-prepay-1', signedAt },
    ]);
    mockPrisma.restriction.findMany.mockResolvedValueOnce([
      {
        id: 'rest-1',
        providerId: 'prov-1',
        scopeType: 'CUSTOMER',
        endAt: new Date(now.getTime() - 60_000),
        violationAction: { violationCase: { contractId: 'c-rest-1' } },
      },
    ]);

    const summary = await worker.runMinuteScan(now);
    expect(summary.scheduled).toBeGreaterThanOrEqual(2);
    expect(mockPrisma.contract.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: ContractStatus.PENDING_PAYMENT,
          roomId: null,
          isExecutionPaused: false,
          signedAt: { not: null, lte: expectedThreshold },
        }),
        select: { id: true, signedAt: true },
      }),
    );
    const firstFindArgs = mockPrisma.contract.findMany.mock.calls[0][0];
    expect(firstFindArgs.where).not.toHaveProperty('createdAt');
    expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerCode: 'TRIG_PREPAYMENT_EXPIRY',
        contractId: 'c-prepay-1',
        inputSnapshot: expect.objectContaining({ bypassBusinessHours: true, signedAt }),
      }),
    );
    expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
      expect.objectContaining({ triggerCode: 'TRIG_RESTRICTION_AUTO_LIFT', contractId: 'c-rest-1' }),
    );
  });

  it('skips TRIG_PREPAYMENT_EXPIRY enqueue when contract.signedAt is null', async () => {
    const now = new Date('2026-12-01T10:00:00+07:00');
    mockPrisma.contract.findMany.mockResolvedValueOnce([
      { id: 'c-prepay-null-sign', signedAt: null },
    ]);

    const summary = await worker.runMinuteScan(now);
    expect(summary.scheduled).toBe(0);
    expect(mockLedger.recordOrGetExecution).not.toHaveBeenCalledWith(
      expect.objectContaining({ triggerCode: 'TRIG_PREPAYMENT_EXPIRY' }),
    );
  });

  it('skips weekly PII purge on non-Sunday VN time and runs on Sunday VN time (fake timers)', async () => {
    // 2026-12-01 is Tuesday in VN; 2026-12-06 is Sunday in VN
    jest.useFakeTimers();

    const tuesdayMidnightVn = new Date('2026-12-01T00:05:00+07:00');
    jest.setSystemTime(tuesdayMidnightVn);
    mockPrisma.contract.findMany.mockResolvedValue([
      { id: 'c-old-1', updatedAt: new Date('2025-01-01T00:00:00Z'), status: ContractStatus.TERMINATED },
    ]);

    const tuesdayRes = await worker.runWeeklyScan(tuesdayMidnightVn);
    expect(tuesdayRes.scheduled).toBe(0);

    const sundayVn = new Date('2026-12-06T01:00:00+07:00');
    jest.setSystemTime(sundayVn);
    const sundayRes = await worker.runWeeklyScan(sundayVn);
    expect(sundayRes.scheduled).toBe(1);
    expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerCode: 'TRIG_PII_RETENTION_PURGE',
        contractId: 'c-old-1',
      }),
    );
  });

  it('honors TRIGGER_SCANNER_GROUPS feature flag to isolate trigger groups cleanly', async () => {
    process.env.TRIGGER_SCANNER_GROUPS = 'compliance';
    expect(worker.isGroupEnabled('compliance')).toBe(true);
    expect(worker.isGroupEnabled('lifecycle')).toBe(false);
    expect(worker.isGroupEnabled('billing')).toBe(false);

    mockPrisma.contract.findMany.mockResolvedValue([{ id: 'c-1', signedAt: new Date(0) }]);
    await worker.runMinuteScan(new Date('2026-12-01T10:00:00+07:00'));

    const calledCodes = mockLedger.recordOrGetExecution.mock.calls.map((c: any) => c[0].triggerCode);
    expect(calledCodes).not.toContain('TRIG_PREPAYMENT_EXPIRY');
  });

  it('does not overlap or double-execute if distributed Redis lock is already held', async () => {
    const busyRedis: any = {
      getClient: () => ({
        set: jest.fn().mockResolvedValue(null),
        eval: jest.fn(),
      }),
    };
    const busyWorker = new TriggerScheduleScannerWorker(mockPrisma, mockLedger, mockBillingClient, mockSecureRpc, busyRedis);
    const res = await busyWorker.runMinuteScan(new Date());
    expect(res).toEqual({ scheduled: 0, skipped: 0 });
    expect(mockLedger.recordOrGetExecution).not.toHaveBeenCalled();
  });

  it('schedules TRIG_SILENT_ACCEPTANCE in runDailyScan for standalone services past acceptance window', async () => {
    const now = new Date('2026-12-10T10:00:00+07:00');
    const pastEndDate = new Date(now.getTime() - 72 * 3_600_000);
    mockPrisma.contract.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.roomId === null && Array.isArray(where?.status?.in)) {
        return [{ id: 'c-srv-silent-1', endDate: pastEndDate, termsParameters: { silentAcceptanceHours: 48 } }];
      }
      return [];
    });

    await worker.runDailyScan(now);

    expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerCode: 'TRIG_SILENT_ACCEPTANCE',
        contractId: 'c-srv-silent-1',
        occurrenceKey: 'silent_acc_c-srv-silent-1',
      }),
    );
  });
});
