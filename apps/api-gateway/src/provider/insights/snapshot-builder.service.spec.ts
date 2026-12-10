import { Test, TestingModule } from '@nestjs/testing';
import { SnapshotBuilderService } from './snapshot-builder.service';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import {
  CatalogPatterns,
  ProviderBillingPatterns,
  ProviderContractPatterns,
} from '@app/common';

describe('SnapshotBuilderService', () => {
  let service: SnapshotBuilderService;
  let proxy: GatewayProxyService;

  const mockGatewayProxyService = {
    send: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SnapshotBuilderService,
        { provide: 'BILLING_SERVICE', useValue: {} },
        { provide: 'CONTRACT_SERVICE', useValue: {} },
        { provide: 'CATALOG_SERVICE', useValue: {} },
        { provide: GatewayProxyService, useValue: mockGatewayProxyService },
      ],
    }).compile();

    service = module.get<SnapshotBuilderService>(SnapshotBuilderService);
    proxy = module.get<GatewayProxyService>(GatewayProxyService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should build complete snapshot and compute SHA-256 hash', async () => {
    mockGatewayProxyService.send.mockImplementation((client: any, pattern: any) => {
      switch (pattern.cmd) {
        case ProviderBillingPatterns.INVOICES_DASHBOARD_STATS:
          return Promise.resolve({ monthlyRevenue: 200000000, unpaidRevenue: 20000000 });
        case ProviderBillingPatterns.INVOICES_REVENUE_GROWTH:
          return Promise.resolve([
            { month: '10/2026', total: 180000000 },
            { month: '11/2026', total: 200000000 },
          ]);
        case ProviderContractPatterns.DASHBOARD_STATS:
          return Promise.resolve({ activeContracts: 20, pendingRequests: 3 });
        case ProviderContractPatterns.EXPIRING:
          return Promise.resolve([
            {
              id: 'c-101',
              contractNumber: 'HD-2026-001',
              roomName: 'Căn hộ 302',
              customerName: 'Secret Person', // should NOT be in snapshot topExpiring
              customerPhone: '0901234567',   // should NOT be in snapshot topExpiring
              daysUntilExpiration: 6,
            },
          ]);
        case ProviderContractPatterns.VIOLATIONS_COUNT:
          return Promise.resolve(1);
        case ProviderContractPatterns.VIOLATIONS_FIND:
          return Promise.resolve([
            {
              id: 'viol-1',
              contractId: 'c-101',
              contractNumber: 'HD-2026-001',
              roomName: 'Căn hộ 302',
              violationType: 'NOISE_DISTURBANCE',
              description: 'Mở nhạc ồn ào sau 23h đêm',
              canProviderProcess: true,
              reportView: 'REPORTED_BY_ME',
            },
          ]);
        case ProviderContractPatterns.STATUS_DISTRIBUTION:
          return Promise.resolve({ active: 80, pending: 10, churn: 10 });
        case CatalogPatterns.ROOMS_COUNT_BY_PROVIDER:
          return Promise.resolve(25);
        case ProviderBillingPatterns.METERS_DASHBOARD_STATS:
          return Promise.resolve({ totalMeters: 25, recordedMeters: 24 });
        default:
          return Promise.resolve(null);
      }
    });

    const snapshot = await service.buildSnapshot('provider-1', '2026-11');

    expect(snapshot).toBeDefined();
    expect(snapshot.providerId).toBe('provider-1');
    expect(snapshot.period).toBe('2026-11');
    expect(snapshot.revenue.currentMonth).toBe(200000000);
    expect(snapshot.revenue.previousMonth).toBe(180000000);
    expect(snapshot.revenue.deltaAmount).toBe(20000000);
    expect(snapshot.revenue.deltaPercent).toBe(11.11);
    expect(snapshot.revenue.paidAmount).toBe(180000000);
    expect(snapshot.revenue.unpaidAmount).toBe(20000000);
    expect(snapshot.revenue.trend6Months).toHaveLength(2);
    expect(snapshot.revenue.status).toBe('COMPLETE');

    // Contracts & Object Reference validation
    expect(snapshot.contracts.activeContracts).toBe(20);
    expect(snapshot.contracts.expiringCount).toBe(1);
    expect(snapshot.contracts.churnPercent).toBe(10);
    expect(snapshot.contracts.violationCount).toBe(1);
    expect(snapshot.contracts.pendingViolationCount).toBe(1);
    expect(snapshot.violations.reportedCount).toBe(1);
    expect(snapshot.violations.pendingCount).toBe(1);
    expect(snapshot.violations.recentViolations).toHaveLength(1);
    expect(snapshot.violations.recentViolations?.[0].violationType).toBe('NOISE_DISTURBANCE');
    expect(snapshot.contracts.topExpiring[0].roomName).toBe('Căn hộ 302');
    expect(snapshot.contracts.topExpiring[0].hasViolation).toBe(true);
    expect(snapshot.contracts.topExpiring[0].violationType).toBe('NOISE_DISTURBANCE');
    expect((snapshot.contracts.topExpiring[0] as any).customerName).toBeUndefined();
    expect((snapshot.contracts.topExpiring[0] as any).customerPhone).toBeUndefined();

    // Occupancy
    expect(snapshot.occupancy.totalRooms).toBe(25);
    expect(snapshot.occupancy.occupiedRooms).toBe(20);
    expect(snapshot.occupancy.occupancyRate).toBe(80.0);

    // Hash exists and is 64 hex characters
    expect(snapshot.snapshotHash).toHaveLength(64);
  });

  it('should handle service errors gracefully and set status PARTIAL', async () => {
    mockGatewayProxyService.send.mockImplementation((client: any, pattern: any) => {
      if (pattern.cmd === ProviderBillingPatterns.INVOICES_DASHBOARD_STATS) {
        return Promise.reject(new Error('Billing down'));
      }
      return Promise.resolve({ activeContracts: 5 });
    });

    const snapshot = await service.buildSnapshot('provider-1');

    expect(snapshot.revenue.status).toBe('PARTIAL');
    expect(snapshot.revenue.currentMonth).toBe(0);
    expect(snapshot.contracts.activeContracts).toBe(5);
    expect(snapshot.snapshotHash).toHaveLength(64);
  });

  it('should set deltaPercent to 100 when previous revenue is 0 and current is positive', async () => {
    mockGatewayProxyService.send.mockImplementation((client: any, pattern: any) => {
      if (pattern.cmd === ProviderBillingPatterns.INVOICES_DASHBOARD_STATS) {
        return Promise.resolve({ monthlyRevenue: 50000000, unpaidRevenue: 0 });
      }
      if (pattern.cmd === ProviderBillingPatterns.INVOICES_REVENUE_GROWTH) {
        return Promise.resolve([]); // No previous growth
      }
      return Promise.resolve({});
    });

    const snapshot = await service.buildSnapshot('provider-new');
    expect(snapshot.revenue.previousMonth).toBe(0);
    expect(snapshot.revenue.currentMonth).toBe(50000000);
    expect(snapshot.revenue.deltaPercent).toBe(100);
  });

  it('should calculate daysUntilExpiration from endDate', async () => {
    const futureDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    mockGatewayProxyService.send.mockImplementation((client: any, pattern: any) => {
      if (pattern.cmd === ProviderContractPatterns.EXPIRING) {
        return Promise.resolve([
          {
            contractNumber: 'HD-999',
            endDate: futureDate,
          },
        ]);
      }
      return Promise.resolve({});
    });

    const snapshot = await service.buildSnapshot('provider-1');
    expect(snapshot.contracts.topExpiring[0].contractNumber).toBe('HD-999');
    expect(snapshot.contracts.topExpiring[0].contractId).toBe('HD-999');
    expect(snapshot.contracts.topExpiring[0].daysUntilExpiration).toBeLessThanOrEqual(6);
    expect(snapshot.contracts.topExpiring[0].daysUntilExpiration).toBeGreaterThanOrEqual(4);
  });

  it('should preserve daysUntilExpiration when it is 0 (expiring today)', async () => {
    mockGatewayProxyService.send.mockImplementation((client: any, pattern: any) => {
      if (pattern.cmd === ProviderContractPatterns.EXPIRING) {
        return Promise.resolve([
          {
            id: 'c-today',
            contractNumber: 'HD-TODAY',
            daysUntilExpiration: 0, // Expiring today!
          },
          {
            id: 'c-nodate',
            contractNumber: 'HD-NODATE',
            endDate: 'invalid-date-string',
          },
        ]);
      }
      return Promise.resolve({});
    });

    const snapshot = await service.buildSnapshot('provider-1');
    expect(snapshot.contracts.topExpiring[0].daysUntilExpiration).toBe(0);
    expect(snapshot.contracts.topExpiring[1].daysUntilExpiration).toBe(30); // fallback for invalid date
  });

  it('classifies occupied, reserved, maintenance/inactive, and active-hierarchy vacant rooms accurately and forwards actorId', async () => {
    mockGatewayProxyService.send.mockImplementation((_client: any, pattern: any, data: any) => {
      if (pattern.cmd === CatalogPatterns.ROOMS_FIND_BY_PROVIDER) {
        return Promise.resolve([
          {
            id: 'r-vacant',
            roomNumber: '101',
            status: 'ACTIVE',
            floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'prop-1', status: 'ACTIVE' } } },
          },
          {
            id: 'r-occupied',
            roomNumber: '102',
            status: 'ACTIVE',
            floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'prop-1', status: 'ACTIVE' } } },
          },
          {
            id: 'r-reserved',
            roomNumber: '103',
            status: 'ACTIVE',
            floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'prop-1', status: 'ACTIVE' } } },
          },
          {
            id: 'r-maint',
            roomNumber: '104',
            status: 'MAINTENANCE',
            floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'prop-1', status: 'ACTIVE' } } },
          },
          {
            id: 'r-inactive-parent',
            roomNumber: '105',
            status: 'ACTIVE',
            floor: { status: 'INACTIVE', block: { status: 'ACTIVE', property: { id: 'prop-1', status: 'ACTIVE' } } },
          },
          {
            id: 'r-other-prop',
            roomNumber: '201',
            status: 'ACTIVE',
            floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'prop-2', status: 'ACTIVE' } } },
          },
        ]);
      }
      if (pattern.cmd === ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS) {
        expect(data.includePending).toBe(true);
        return Promise.resolve([
          { id: 'c-1', roomId: 'r-occupied', status: 'ACTIVE' },
          { id: 'c-2', roomId: 'r-reserved', status: 'PENDING_SIGNATURE' },
        ]);
      }
      if (pattern.cmd === ProviderContractPatterns.VIOLATIONS_COUNT) {
        if (data.type === 'REPORTED_BY_ME') return Promise.resolve(2);
        if (data.type === 'REPORTED_AGAINST_ME') return Promise.resolve(1);
        return Promise.resolve(3);
      }
      if (pattern.cmd === ProviderContractPatterns.VIOLATIONS_FIND) {
        return Promise.resolve([]);
      }
      return Promise.resolve({});
    });

    const snapshot = await service.buildSnapshot('provider-1', '2026-12', 'prop-1', undefined, 'actor-1');

    expect(snapshot.occupancy).toEqual({
      totalRooms: 5,
      occupiedRooms: 1,
      reservedRooms: 1,
      vacantRooms: 1,
      unavailableRooms: 2,
      occupancyRate: 20,
    });
    expect(snapshot.violations.reportedCount).toBe(3);
    expect(snapshot.violations.customerViolationsCount).toBe(2);
    expect(snapshot.violations.providerComplaintsCount).toBe(1);
    expect(mockGatewayProxyService.send).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: ProviderContractPatterns.VIOLATIONS_FIND },
      expect.objectContaining({ providerId: 'provider-1', actorId: 'actor-1' }),
    );
  });
});
