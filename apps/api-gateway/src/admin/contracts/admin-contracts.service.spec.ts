import { HttpException } from '@nestjs/common';
import { AdminContractsService } from './admin-contracts.service';

describe('AdminContractsService', () => {
  const mockContractClient = {} as any;
  const mockIdentityClient = {} as any;
  const mockProxy = { send: jest.fn(), sendRead: jest.fn() } as any;
  const mockAuditEmitter = { emit: jest.fn() } as any;

  let service: AdminContractsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AdminContractsService(
      mockContractClient,
      mockIdentityClient,
      mockProxy,
      mockAuditEmitter,
    );
  });

  it('enriches tamper alerts with customer and provider names', async () => {
    mockProxy.sendRead
      .mockResolvedValueOnce({
        items: [
          {
            executionId: 'exec-1',
            contractId: 'ctr-1',
            contractNumber: 'HD-TAMPER',
            providerId: 'prov-1',
            customerId: 'cust-1',
            executionStatus: 'AWAITING_APPROVAL',
          },
        ],
        meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
      });
    mockProxy.send
      .mockResolvedValueOnce([{ id: 'cust-1', fullName: 'Nguyễn Văn Khách' }])
      .mockResolvedValueOnce({ id: 'prov-1', providerName: 'Nhà Trọ Xanh' });

    const res = await service.listTamperAlerts({ status: 'AWAITING_APPROVAL' });
    expect(res.items[0].customerName).toBe('Nguyễn Văn Khách');
    expect(res.items[0].providerName).toBe('Nhà Trọ Xanh');
  });

  it('resolves tamper with UNFREEZE and emits audit log using admin JWT userId', async () => {
    mockProxy.send.mockResolvedValueOnce({
      resolved: true,
      resolution: 'UNFREEZE',
      executionId: 'exec-1',
      contractId: 'ctr-1',
    });

    const res = await service.resolveTamper('ctr-1', 'admin-99', {
      resolution: 'UNFREEZE',
      executionId: 'exec-1',
      reason: 'Đã đối chiếu hash file gốc khớp hoàn toàn',
    });

    expect(res.resolved).toBe(true);
    expect(mockProxy.send).toHaveBeenCalledWith(
      mockContractClient,
      { cmd: 'triggers.security.resolveTamper' },
      expect.objectContaining({ adminUserId: 'admin-99', resolution: 'UNFREEZE' }),
    );
    expect(mockAuditEmitter.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-99',
        action: 'UPDATE',
        entityId: 'ctr-1',
      }),
    );
  });

  it('throws 404 HttpException when tamper execution is missing', async () => {
    mockProxy.send.mockResolvedValueOnce({
      resolved: false,
      reason: 'INTEGRITY_EXECUTION_NOT_FOUND',
    });

    await expect(
      service.resolveTamper('ctr-1', 'admin-99', {
        resolution: 'TERMINATE',
        reason: 'Kiểm tra vi phạm toàn vẹn',
      }),
    ).rejects.toThrow(HttpException);
  });

  it('queues async PII erasure 202 RequestJob via OperationsPatterns', async () => {
    mockProxy.send.mockResolvedValueOnce({
      jobId: 'job-pii-1',
      location: '/api/operations/contracts/job-pii-1',
      status: 'ACCEPTED',
      sagaId: 'saga-pii-1',
      requestId: 'req-pii-1',
    });

    const res = await service.requestPiiErasure('ctr-1', 'admin-99', 'ND13/2023/ND-CP', 'idem-pii-1');
    expect(res.status).toBe('ACCEPTED');
    expect(res.location).toBe('/api/operations/contracts/job-pii-1');
    expect(mockProxy.send).toHaveBeenCalledWith(
      mockContractClient,
      { cmd: 'operations.contracts.requestPiiErasureJob' },
      expect.objectContaining({ contractId: 'ctr-1', requestedBy: 'admin-99', idempotencyKey: 'idem-pii-1' }),
      15000,
    );
  });
});
