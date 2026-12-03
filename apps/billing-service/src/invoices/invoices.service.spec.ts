import { InvoicesService } from './invoices.service';

// payInvoice da bi vo hieu hoa (billing Phase 2 read-only; thanh toan chuyen sang PayOS) - cac test cho no da bi xoa.

describe('InvoicesService', () => {
  it('limits dashboard invoice reads to the requested provider-owned contracts', async () => {
    const prisma = {
      invoice: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new InvoicesService(prisma as any);

    await service.findInvoices('provider-1', { contractIds: ['contract-1', 'contract-2'] } as any);

    expect(prisma.invoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ providerId: 'provider-1', contractId: { in: ['contract-1', 'contract-2'] } }),
    }));
  });

  it('returns outstanding totals grouped by provider-owned contract', async () => {
    const prisma = {
      invoice: { groupBy: jest.fn().mockResolvedValue([{ contractId: 'contract-1', _sum: { total: 350000 } }]) },
    };
    const service = new InvoicesService(prisma as any);

    await expect(service.findOutstandingTotals('provider-1', ['contract-1'])).resolves.toEqual({ 'contract-1': 350000 });
    expect(prisma.invoice.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: { providerId: 'provider-1', contractId: { in: ['contract-1'] }, status: { in: ['UNPAID', 'OVERDUE'] } },
    }));
  });

  it('calculates invoice aging percentages correctly', async () => {
    const prisma = {
      invoice: {
        groupBy: jest.fn().mockResolvedValue([
          { status: 'PAID', _count: { id: 5 } },
          { status: 'UNPAID', _count: { id: 3 } },
          { status: 'OVERDUE', _count: { id: 2 } }
        ])
      }
    };
    const service = new InvoicesService(prisma as any);

    const result = await service.getInvoiceAging('provider-1');
    expect(result).toEqual({ paid: 50, unpaid: 30, overdue: 20 });
    expect(prisma.invoice.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: { providerId: 'provider-1' }
    }));
  });

  it('handles empty invoice aging correctly', async () => {
    const prisma = {
      invoice: { groupBy: jest.fn().mockResolvedValue([]) }
    };
    const service = new InvoicesService(prisma as any);

    await expect(service.getInvoiceAging('provider-1')).resolves.toEqual({ paid: 0, unpaid: 0, overdue: 0 });
  });

  it('fetches recent payments correctly', async () => {
    const prisma = {
      payment: {
        findMany: jest.fn().mockResolvedValue([
          { id: '1', invoice: { invoiceNumber: 'INV-1' }, createdAt: new Date('2026-10-01') }
        ])
      }
    };
    const service = new InvoicesService(prisma as any);

    const result = await service.getRecentPayments('provider-1');
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(expect.objectContaining({ title: 'Thanh toán thành công', description: 'HĐ số INV-1' }));
  });
});
