import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { LegalDocumentExpiryWorker } from './legal-document-expiry.worker';
import { PrismaService } from '../prisma/prisma.service';
import { ComplianceEventPatterns } from '@app/common';

describe('LegalDocumentExpiryWorker', () => {
  let worker: LegalDocumentExpiryWorker;
  let mockPrisma: any;
  let mockContractClient: any;

  beforeEach(async () => {
    mockPrisma = {
      providerLegalDocument: {
        findMany: jest.fn(),
      },
    };

    mockContractClient = {
      emit: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LegalDocumentExpiryWorker,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: 'CONTRACT_SERVICE', useValue: mockContractClient },
        { provide: ConfigService, useValue: { get: () => 'unit-test-hmac-secret' } },
      ],
    }).compile();

    worker = module.get<LegalDocumentExpiryWorker>(LegalDocumentExpiryWorker);
  });

  afterEach(() => {
    worker.onModuleDestroy();
    jest.clearAllMocks();
  });

  it('should scan and detect expired documents, emitting DOCUMENT_EXPIRED', async () => {
    const pastDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000); // 5 days ago
    mockPrisma.providerLegalDocument.findMany.mockResolvedValue([
      {
        id: 'doc-expired-1',
        providerId: 'prov-1',
        documentType: 'BUSINESS_LICENSE',
        documentName: 'Giấy phép ĐKKD',
        documentNumber: 'GP-001',
        verificationStatus: 'VERIFIED',
        expiryDate: pastDate,
        provider: {
          id: 'prov-1',
          providerName: 'Công ty Dịch Vụ A',
          status: 'ACTIVE',
        },
      },
    ]);

    const result = await worker.scanAndProcessLegalDocuments();

    expect(result.scanned).toBe(1);
    expect(result.expiredLocked).toBe(1);
    expect(result.expiringWarned).toBe(0);

    expect(mockContractClient.emit).toHaveBeenCalledWith(
      ComplianceEventPatterns.DOCUMENT_EXPIRED,
      expect.objectContaining({
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/),
        specVersion: '1.0',
        eventType: ComplianceEventPatterns.DOCUMENT_EXPIRED,
        source: 'identity-service',
        payload: expect.objectContaining({
          providerId: 'prov-1',
          documentId: 'doc-expired-1',
          documentType: 'BUSINESS_LICENSE',
        }),
      }),
    );
  });

  it('should scan and detect documents expiring in <= 30 days, emitting DOCUMENT_EXPIRING', async () => {
    const soonDate = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000); // 15 days in future
    mockPrisma.providerLegalDocument.findMany.mockResolvedValue([
      {
        id: 'doc-expiring-1',
        providerId: 'prov-2',
        documentType: 'TAX_CERTIFICATE',
        documentName: 'Chứng nhận Thuế',
        documentNumber: 'TAX-002',
        verificationStatus: 'VERIFIED',
        expiryDate: soonDate,
        provider: {
          id: 'prov-2',
          providerName: 'Hộ KD B',
          status: 'ACTIVE',
        },
      },
    ]);

    const result = await worker.scanAndProcessLegalDocuments();

    expect(result.scanned).toBe(1);
    expect(result.expiringWarned).toBe(1);
    expect(result.expiredLocked).toBe(0);

    expect(mockContractClient.emit).toHaveBeenCalledWith(
      ComplianceEventPatterns.DOCUMENT_EXPIRING,
      expect.objectContaining({
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/),
        specVersion: '1.0',
        eventType: ComplianceEventPatterns.DOCUMENT_EXPIRING,
        source: 'identity-service',
        payload: expect.objectContaining({
          providerId: 'prov-2',
          documentId: 'doc-expiring-1',
          daysRemaining: expect.any(Number),
        }),
      }),
    );
  });

  it('should ignore documents with expiry > 30 days in the future', async () => {
    const farDate = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000); // 120 days in future
    mockPrisma.providerLegalDocument.findMany.mockResolvedValue([
      {
        id: 'doc-valid-1',
        providerId: 'prov-3',
        documentType: 'OTHER',
        documentName: 'Chứng nhận PCCC',
        documentNumber: 'PCCC-003',
        verificationStatus: 'VERIFIED',
        expiryDate: farDate,
        provider: {
          id: 'prov-3',
          providerName: 'Công ty C',
          status: 'ACTIVE',
        },
      },
    ]);

    const result = await worker.scanAndProcessLegalDocuments();

    expect(result.scanned).toBe(1);
    expect(result.expiringWarned).toBe(0);
    expect(result.expiredLocked).toBe(0);
    expect(mockContractClient.emit).not.toHaveBeenCalled();
  });

  it('should deduplicate and not re-emit events for the same document on the same day', async () => {
    const pastDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    mockPrisma.providerLegalDocument.findMany.mockResolvedValue([
      {
        id: 'doc-dedupe-1',
        providerId: 'prov-4',
        documentType: 'BUSINESS_LICENSE',
        verificationStatus: 'VERIFIED',
        expiryDate: pastDate,
        provider: { id: 'prov-4', providerName: 'Test', status: 'ACTIVE' },
      },
    ]);

    // Lần chạy 1
    const res1 = await worker.scanAndProcessLegalDocuments();
    expect(res1.expiredLocked).toBe(1);
    expect(mockContractClient.emit).toHaveBeenCalledTimes(1);

    // Lần chạy 2 ngay sau đó
    const res2 = await worker.scanAndProcessLegalDocuments();
    expect(res2.expiredLocked).toBe(0);
    expect(mockContractClient.emit).toHaveBeenCalledTimes(1); // Vẫn chỉ là 1 lần
  });

  it('should only check the latest document and NOT flag an old expired document if a renewed verified document exists', async () => {
    const pastDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // 30 days ago (expired)
    const futureDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 1 year later (valid)

    // Provider có 2 giấy phép cùng loại: bản cũ (đã hết hạn) và bản mới (còn hạn)
    // Sắp xếp desc theo issueDate / createdAt
    mockPrisma.providerLegalDocument.findMany.mockResolvedValue([
      {
        id: 'doc-new-license',
        providerId: 'prov-multi-1',
        documentType: 'BUSINESS_LICENSE',
        documentName: 'Giấy phép ĐKKD mới',
        verificationStatus: 'VERIFIED',
        expiryDate: futureDate,
        provider: { id: 'prov-multi-1', providerName: 'Test Multi', status: 'ACTIVE' },
      },
      {
        id: 'doc-old-license',
        providerId: 'prov-multi-1',
        documentType: 'BUSINESS_LICENSE',
        documentName: 'Giấy phép ĐKKD cũ',
        verificationStatus: 'VERIFIED',
        expiryDate: pastDate,
        provider: { id: 'prov-multi-1', providerName: 'Test Multi', status: 'ACTIVE' },
      },
    ]);

    const result = await worker.scanAndProcessLegalDocuments();

    // Chỉ scan 1 bản ghi đại diện mới nhất (bản mới còn hạn)
    expect(result.scanned).toBe(1);
    expect(result.expiredLocked).toBe(0);
    expect(result.expiringWarned).toBe(0);
    expect(mockContractClient.emit).not.toHaveBeenCalled();
  });
});
