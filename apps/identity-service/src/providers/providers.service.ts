import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateProviderProfileDto } from './dto/update-provider-profile.dto';
import { ProviderRpcSummary } from './dto/provider-rpc-summary.dto';
import { CreateLegalDocumentDto } from './dto/create-legal-document.dto';
import { CreateProviderDto } from './dto/create-provider.dto';

@Injectable()
export class ProvidersService {
  private readonly logger = new Logger(ProvidersService.name);
  private bankBinsByNormalizedName?: Map<string, string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Get the entire Provider profile along with legal documents.
   * Search by identityId (foreign key from Identity table).
   */
  async getProviderProfile(identityId: string, providerId?: string) {
    this.logger.log(`Fetching provider profile for identityId: ${identityId}`);

    const provider = await this.prisma.provider.findFirst({
      where: { identityId, ...(providerId ? { id: providerId } : {}) },
      include: { 
        legalDocuments: {
          orderBy: { createdAt: 'desc' },
        },
        identity: {
          select: {
            email: true,
            phone: true,
            status: true,
            isEkycVerified: true,
            role: {
              select: {
                name: true,
              }
            }
          }
        }
      },
    });

    if (!provider) {
      throw new RpcException({
        status: 404,
        message: 'Provider profile not found',
      });
    }

    const systemSettings = {
      distanceWarningKm: parseInt(this.configService.get<string>('EXTERNAL_SERVICE_DISTANCE_WARNING_KM') || '5', 10),
    };

    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);

    const legalDocuments = (provider.legalDocuments || []).map((doc) => {
      if (!doc.expiryDate) {
        return {
          ...doc,
          daysUntilExpiry: null,
          isExpired: false,
          isExpiringSoon: false,
        };
      }
      const expUtc = new Date(doc.expiryDate);
      expUtc.setUTCHours(0, 0, 0, 0);
      const daysUntilExpiry = Math.floor((expUtc.getTime() - todayUtc.getTime()) / (1000 * 60 * 60 * 24));
      return {
        ...doc,
        daysUntilExpiry,
        isExpired: daysUntilExpiry < 0,
        isExpiringSoon: daysUntilExpiry >= 0 && daysUntilExpiry < 30,
      };
    });

    return {
      ...provider,
      legalDocuments,
      systemSettings,
    };
  }

  /**
   * Update Provider profile information.
   * Only nullable fields are allowed to be updated - cannot update providerType, status, identityId.
   */
  async updateProviderProfile(
    identityId: string,
    dto: UpdateProviderProfileDto,
    providerId?: string,
  ) {
    this.logger.log(`Updating provider profile for identityId: ${identityId}`);

    // Ensure Provider exists before update
    const existing = await this.prisma.provider.findFirst({
      where: { identityId, ...(providerId ? { id: providerId } : {}) },
    });

    if (!existing) {
      throw new RpcException({
        status: 404,
        message: 'Provider profile not found',
      });
    }

    const updated = await this.prisma.provider.update({
      where: { id: existing.id },
      data: {
        providerName: dto.providerName,
        logoUrl: dto.logoUrl,
        bannerUrl: dto.bannerUrl,
        description: dto.description,
        phone: dto.phone,
        email: dto.email,
        website: dto.website,
        address: dto.address,
        companyName: dto.companyName,
        taxCode: dto.taxCode,
        businessLicenseNumber: dto.businessLicenseNumber,
        representativeName: dto.representativeName,
        representativePosition: dto.representativePosition,
        numberCard: dto.numberCard,
        nameBank: dto.nameBank,
        updatedAt: new Date(),
      },
      include: {
        legalDocuments: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    return updated;
  }

  /**
   * Find Provider by provider.id (PK).
   * Used for cross-service validation RPC from Catalog and Contract Service.
   * Returns ProviderRpcSummary - a compact payload, sufficient for validation.
   */
  async getProviderById(providerId: string): Promise<ProviderRpcSummary> {
    this.logger.log(`[RPC] get.provider.by.id: ${providerId}`);

    const provider = await this.prisma.provider.findUnique({
      where: { id: providerId },
      select: {
        id: true,
        identityId: true,
        providerName: true,
        providerType: true,
        status: true,
        address: true,
        phone: true,
        email: true,
        companyName: true,
        taxCode: true,
        businessLicenseNumber: true,
        representativeName: true,
        representativePosition: true,
        businessType: true,
        numberCard: true,
        nameBank: true,
        bin: true,
      },
    });

    if (!provider) {
      throw new RpcException({
        status: 404,
        message: `Provider ${providerId} not found`,
      });
    }

    return {
      id: provider.id,
      identityId: provider.identityId,
      providerName: provider.providerName,
      providerType: provider.providerType as ProviderRpcSummary['providerType'],
      status: provider.status as ProviderRpcSummary['status'],
      address: provider.address || undefined,
      phone: provider.phone || undefined,
      email: provider.email || undefined,
      companyName: provider.companyName || undefined,
      taxCode: provider.taxCode || undefined,
      businessLicenseNumber: provider.businessLicenseNumber || undefined,
      representativeName: provider.representativeName || undefined,
      representativePosition: provider.representativePosition || undefined,
      businessType: provider.businessType || undefined,
      accountNumber: provider.numberCard || undefined,
      bankName: provider.nameBank || undefined,
      bin: provider.bin || await this.resolveBankBin(provider.nameBank),
    };
  }

  private async resolveBankBin(bankName?: string | null): Promise<string | undefined> {
    if (!bankName?.trim()) return undefined;
    if (!this.bankBinsByNormalizedName) {
      const banks = await this.prisma.bank.findMany({
        select: { name: true, code: true, shortName: true, bin: true },
      });
      const binMap = new Map<string, string>();
      for (const bank of banks) {
        for (const alias of [bank.name, bank.code, bank.shortName]) {
          const key = this.normalizeBankName(alias);
          if (key) binMap.set(key, bank.bin);
        }
      }
      this.bankBinsByNormalizedName = binMap;
    }
    return this.bankBinsByNormalizedName.get(this.normalizeBankName(bankName));
  }

  private normalizeBankName(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  }

  /**
   * Authorize an active provider workspace against the caller's identity.
   * A missing record deliberately returns null so the gateway can map it to 403.
   */
  async getProviderByIdForIdentity(identityId: string, providerId: string) {
    return this.prisma.provider.findFirst({
      where: {
        id: providerId,
        identityId,
      },
      select: {
        id: true,
      },
    });
  }

  /**
   * Add a new legal document for Provider.
   */
  async addLegalDocument(
    identityId: string,
    dto: CreateLegalDocumentDto,
    providerId?: string,
  ) {
    this.logger.log(`Adding legal document for identityId: ${identityId}`);

    const provider = await this.prisma.provider.findFirst({
      where: { identityId, ...(providerId ? { id: providerId } : {}) },
    });

    if (!provider) {
      throw new RpcException({
        status: 404,
        message: 'Provider profile not found',
      });
    }

    return this.prisma.providerLegalDocument.create({
      data: {
        providerId: provider.id,
        documentType: dto.documentType,
        documentName: dto.documentName,
        documentNumber: dto.documentNumber,
        fileUrl: dto.fileUrl,
        issueDate: dto.issueDate ? new Date(dto.issueDate) : null,
        expiryDate: dto.expiryDate ? new Date(dto.expiryDate) : null,
        verificationStatus: 'PENDING',
        createdAt: new Date(),
      },
    });
  }


  /**
   * Get all provider profiles belonging to an identity.
   * Returns a compact list suitable for workspace-switcher UI.
   */
  async getMyProviders(identityId: string) {
    this.logger.log(`Fetching all providers for identityId: ${identityId}`);
    const providers = await this.prisma.provider.findMany({
      where: { identityId },
      select: {
        id: true,
        providerName: true,
        logoUrl: true,
        providerType: true,
        status: true,
        address: true,
        identity: {
          select: {
            verifications: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                documents: {
                  select: { fullName: true }
                }
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'asc' },
    });
    return providers.map(p => {
      const docs = (p as any).identity?.verifications?.[0]?.documents;
      const ownerName = docs && docs.length > 0 ? docs[0].fullName : null;
      return {
        id: p.id,
        providerName: p.providerName,
        logoUrl: p.logoUrl,
        providerType: p.providerType,
        status: p.status,
        address: p.address,
        ownerName: ownerName,
      };
    });
  }

  /**
   * Register a new provider profile under an existing identity.
   * providerType and businessType are required enum values from the schema.
   */
  async createProvider(identityId: string, dto: CreateProviderDto) {
    this.logger.log(`Creating new provider for identityId: ${identityId}, name: ${dto.providerName}`);

    // Ensure identity exists before creating a provider
    const identity = await this.prisma.identity.findUnique({
      where: { id: identityId },
    });

    if (!identity) {
      throw new RpcException({ status: 404, message: 'Identity not found' });
    }

    const now = new Date();
    const provider = await this.prisma.provider.create({
      data: {
        identityId,
        providerName: dto.providerName,
        providerType: dto.providerType,
        businessType: dto.businessType ?? 'INDIVIDUAL',
        address: dto.address,
        status: 'PENDING',
        createdAt: now,
        updatedAt: now,
      },
      select: {
        id: true,
        providerName: true,
        logoUrl: true,
        providerType: true,
        status: true,
        address: true,
      },
    });

    return provider;
  }

  private maskEmail(email: string): string {
    const [local, domain] = email.split('@');
    if (!domain) return '***';
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***@${domain}`;
  }

  private maskPhone(phone: string): string {
    if (!phone) return '';
    if (phone.length <= 4) return '****';
    return `${phone.slice(0, 3)}****${phone.slice(-3)}`;
  }

  /**
   * Tìm kiếm khách hàng trên toàn hệ thống theo từ khóa (email, SĐT hoặc họ tên eKYC)
   * với thông tin tối thiểu đã được che bớt PII để Provider chọn khi tạo hợp đồng mới.
   */
  async lookupCustomers(keyword = '', page = 1, limit = 10) {
    const q = (keyword || '').trim().normalize('NFC');
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 10));
    const skip = (safePage - 1) * safeLimit;

    const where: any = {
      status: 'ACTIVE',
      role: { name: 'CUSTOMER' },
      ...(q
        ? {
            OR: [
              { email: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q, mode: 'insensitive' } },
              {
                verifications: {
                  some: {
                    documents: {
                      some: {
                        fullName: { contains: q, mode: 'insensitive' },
                      },
                    },
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [total, identities] = await Promise.all([
      this.prisma.identity.count({ where }),
      this.prisma.identity.findMany({
        where,
        select: {
          id: true,
          email: true,
          phone: true,
          isEkycVerified: true,
          verifications: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              documents: {
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { fullName: true },
              },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: safeLimit,
      }),
    ]);

    const items = identities.map((u) => ({
      id: u.id,
      fullName: u.verifications?.[0]?.documents?.[0]?.fullName || this.maskEmail(u.email),
      emailMasked: this.maskEmail(u.email),
      phoneMasked: this.maskPhone(u.phone),
      isEkycVerified: u.isEkycVerified,
    }));

    return {
      items,
      total,
      page: safePage,
      limit: safeLimit,
      hasMore: skip + items.length < total,
    };
  }

  // ─── Admin: lấy danh sách tài liệu pháp lý theo trạng thái ────────────────
  async adminGetLegalDocs(status?: string) {
    const where: any = {};
    if (status && status !== 'ALL') {
      where.verificationStatus = status;
    }
    const docs = await this.prisma.providerLegalDocument.findMany({
      where,
      include: {
        provider: {
          select: {
            id: true,
            providerName: true,
            status: true,
            address: true,
            phone: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return docs;
  }

  // ─── Admin: duyệt/từ chối Provider ────────────────────────────────────────
  async adminVerifyProvider(data: {
    providerId: string;
    status: 'ACTIVE' | 'REJECTED';
    reason?: string;
    adminUserId: string;
  }) {
    const provider = await this.prisma.provider.findUnique({
      where: { id: data.providerId },
    });
    if (!provider) {
      throw new RpcException({ status: 404, message: 'Provider not found' });
    }

    const updated = await this.prisma.provider.update({
      where: { id: data.providerId },
      data: {
        status: data.status === 'ACTIVE' ? 'ACTIVE' : ('DISABLE' as any),
        updatedAt: new Date(),
      },
      select: { id: true, providerName: true, status: true },
    });

    return updated;
  }

  // ─── Admin: duyệt/từ chối tài liệu pháp lý ───────────────────────────────
  async adminReviewLegalDoc(data: {
    docId: string;
    status: 'VERIFIED' | 'REJECTED';
    reason: string;
    adminUserId: string;
  }) {
    const doc = await this.prisma.providerLegalDocument.findUnique({
      where: { id: data.docId },
    });
    if (!doc) {
      throw new RpcException({ status: 404, message: 'Document not found' });
    }

    const updated = await this.prisma.providerLegalDocument.update({
      where: { id: data.docId },
      data: {
        verificationStatus: data.status,
        verifiedBy: data.adminUserId,
        verifiedAt: new Date(),
        note: data.reason,
      },
    });

    return updated;
  }
}