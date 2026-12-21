import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityProjectionProducerService } from '../projections/identity-projection-producer.service';
import { UpdateProviderProfileDto } from './dto/update-provider-profile.dto';
import { ProviderRpcSummary } from './dto/provider-rpc-summary.dto';
import { CreateLegalDocumentDto } from './dto/create-legal-document.dto';
import { CreateProviderDto } from './dto/create-provider.dto';
import { RedisService } from '@app/common';
import { createHash } from 'node:crypto';

@Injectable()
export class ProvidersService {
  private readonly logger = new Logger(ProvidersService.name);
  private bankBinsByNormalizedName?: Map<string, string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    @Optional() private readonly syncProducer?: IdentityProjectionProducerService,
  ) {}

  private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.syncProducer ? this.syncProducer.runInTx(fn) : fn(this.prisma);
  }

  async lookupBankAccount(payload: {
    identityId: string;
    providerId?: string;
    bankId: number;
    numberCard: string;
  }): Promise<{ accountName: string }> {
    const numberCard = String(payload.numberCard ?? '').trim();
    if (!/^\d{6,19}$/.test(numberCard)) {
      throw new RpcException({ statusCode: 400, message: 'Sá»‘ tÃ i khoáº£n pháº£i gá»“m tá»« 6 Ä‘áº¿n 19 chá»¯ sá»‘.' });
    }

    const identity = await this.prisma.identity.findUnique({
      where: { id: payload.identityId },
      select: { status: true, role: { select: { name: true } } },
    });
    if (!identity || identity.status !== 'ACTIVE' || !['CUSTOMER', 'PROVIDER'].includes(identity.role.name)) {
      throw new RpcException({ statusCode: 403, message: 'Tài khoản không đủ quyền tra cứu tài khoản ngân hàng.' });
    }

    if (payload.providerId) {
      const provider = await this.prisma.provider.findFirst({
        where: { id: payload.providerId, identityId: payload.identityId },
        select: { id: true },
      });
      if (!provider) {
        throw new RpcException({ statusCode: 404, message: 'Không tìm thấy hồ sơ nhà cung cấp thuộc tài khoản này.' });
      }
    }

    const bank = await this.prisma.bank.findUnique({
      where: { id: payload.bankId },
      select: { id: true, bin: true },
    });
    if (!bank || !/^\d{6}$/.test(bank.bin)) {
      throw new RpcException({ statusCode: 400, message: 'NgÃ¢n hÃ ng khÃ´ng há»£p lá»‡.' });
    }

    const accountName = await this.lookupExternalBankAccount(bank.bin, numberCard);

    if (payload.providerId) {
      try {
        await this.redisService.set(this.getVerifiedBankLookupKey(payload.providerId, bank.id, numberCard), '1', 600);
      } catch {
        throw new RpcException({ statusCode: 503, message: 'KhÃ´ng thá»ƒ lÆ°u káº¿t quáº£ xÃ¡c minh tÃ i khoáº£n. Vui lÃ²ng thá»­ láº¡i.' });
      }
    }

    return { accountName };
  }

  private async lookupExternalBankAccount(bankBin: string, numberCard: string): Promise<string> {
    const clientId = this.configService.get<string>('LOOKUP_CLIENT_ID');
    const apiKey = this.configService.get<string>('LOOKUP_API_KEY');
    if (!clientId || !apiKey) {
      throw new RpcException({ statusCode: 503, message: 'Chưa cấu hình thông tin tra cứu tài khoản ngân hàng.' });
    }

    let response: Response;
    try {
      response = await fetch('https://api.vietqr.io/v2/lookup', {
        method: 'POST',
        headers: {
          'x-client-id': clientId,
          'x-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ bin: Number(bankBin), accountNumber: numberCard }),
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new RpcException({ statusCode: 502, message: 'Không thể kết nối dịch vụ tra cứu tài khoản ngân hàng.' });
    }

    const body = await response.json().catch(() => null);
    if (!response.ok) {
      throw new RpcException({
        statusCode: response.status === 400 ? 400 : 502,
        message: body?.desc || 'Dịch vụ tra cứu tài khoản ngân hàng đang gặp sự cố.',
      });
    }
    if (body?.code !== '00') {
      throw new RpcException({ statusCode: 422, message: body?.desc || 'Không tìm thấy tài khoản ngân hàng.' });
    }

    const accountName = String(body?.data?.accountName ?? '').trim();
    if (!accountName) {
      throw new RpcException({ statusCode: 502, message: 'Dịch vụ tra cứu không trả về tên chủ tài khoản.' });
    }
    return accountName;
  }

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

    const selectedBank = dto.bankId
      ? await this.prisma.bank.findUnique({
          where: { id: dto.bankId },
          select: { id: true, bin: true, name: true },
        })
      : null;
    if (dto.bankId && !selectedBank) {
      throw new RpcException({ statusCode: 400, message: 'Ngân hàng không hợp lệ.' });
    }

    const requestedNumberCard = dto.numberCard?.trim();
    const bankDetailsChanged =
      (dto.numberCard !== undefined && requestedNumberCard !== (existing.numberCard ?? '')) ||
      (dto.nameBank !== undefined && dto.nameBank !== (existing.nameBank ?? '')) ||
      (selectedBank !== null && selectedBank.bin !== (existing.bin ?? ''));

    let verificationKey: string | undefined;
    if (bankDetailsChanged) {
      if (!selectedBank || !requestedNumberCard || !/^\d{6,19}$/.test(requestedNumberCard)) {
        throw new RpcException({
          statusCode: 400,
          message: 'Hãy chọn ngân hàng và tra cứu số tài khoản trước khi cập nhật.',
        });
      }

      verificationKey = this.getVerifiedBankLookupKey(
        existing.id,
        selectedBank.id,
        requestedNumberCard,
      );
      let verified: string | null;
      try {
        verified = await this.redisService.get(verificationKey);
      } catch {
        throw new RpcException({
          statusCode: 503,
          message: 'Không thể xác minh trạng thái tài khoản. Vui lòng thử lại.',
        });
      }
      if (verified !== '1') {
        throw new RpcException({
          statusCode: 409,
          message: 'Vui lòng tra cứu tên chủ tài khoản trước khi lưu thay đổi.',
        });
      }
    }

    const nextDestinationRef =
      bankDetailsChanged && selectedBank && requestedNumberCard
        ? `dest:v${(existing.payoutProfileVersion ?? 1) + 1}:${createHash('sha256')
            .update(`${existing.id}:${selectedBank.bin}:${requestedNumberCard}`)
            .digest('hex')
            .slice(0, 24)}`
        : undefined;

    const updated = await this.runInTx(async (tx) => {
      const next = await tx.provider.update({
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
          numberCard: requestedNumberCard ?? dto.numberCard,
          nameBank: selectedBank?.name ?? dto.nameBank,
          bin: selectedBank?.bin,
          revision: { increment: 1 },
          ...(bankDetailsChanged
            ? {
                payoutProfileVersion: { increment: 1 },
                payoutDestinationRef: nextDestinationRef,
              }
            : {}),
          updatedAt: new Date(),
        },
        include: {
          legalDocuments: {
            orderBy: { createdAt: 'desc' },
          },
        },
      });
      if (this.syncProducer && next) {
        await this.syncProducer.enqueueProviderSynced(tx, next);
      }
      return next;
    });

    if (verificationKey) {
      await this.redisService.del(verificationKey).catch(() => undefined);
    }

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

  private getVerifiedBankLookupKey(providerId: string, bankId: number, accountNumber: string) {
    const accountHash = createHash('sha256').update(accountNumber).digest('hex');
    return `provider:lookup_verified:${providerId}:${bankId}:${accountHash}`;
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
        status: true,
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

    const identity = await this.prisma.identity.findUnique({
      where: { id: identityId },
      include: { role: { select: { name: true } } },
    });

    if (!identity) {
      throw new RpcException({ status: 404, message: 'Identity not found' });
    }
    if (identity.status !== 'ACTIVE') {
      throw new RpcException({ statusCode: 403, message: 'Tài khoản chưa ở trạng thái hoạt động.' });
    }
    if (![dto.providerName, dto.phone, dto.email, dto.address].every((value) => String(value ?? '').trim())) {
      throw new RpcException({ statusCode: 400, message: 'Vui lòng nhập đầy đủ tên nhà cung cấp, số điện thoại, email và địa chỉ.' });
    }
    if (!['CUSTOMER', 'PROVIDER'].includes(identity.role.name)) {
      throw new RpcException({ statusCode: 403, message: 'Chỉ tài khoản khách hàng hoặc nhà cung cấp mới được đăng ký hồ sơ.' });
    }

    const businessType = dto.businessType;
    if (businessType !== 'INDIVIDUAL' && !dto.taxCode?.trim()) {
      throw new RpcException({ statusCode: 400, message: 'Vui lòng nhập mã số thuế/mã hộ kinh doanh.' });
    }
    if (businessType === 'COMPANY' && (!dto.companyName?.trim() || !dto.representativeName?.trim() || !dto.representativePosition?.trim())) {
      throw new RpcException({ statusCode: 400, message: 'Hồ sơ công ty cần tên công ty, người đại diện và chức vụ.' });
    }

    const [bank, providerRole] = await Promise.all([
      this.prisma.bank.findUnique({ where: { id: dto.bankId }, select: { id: true, name: true, bin: true } }),
      this.prisma.role.findUnique({ where: { name: 'PROVIDER' }, select: { id: true } }),
    ]);
    if (!bank || !/^\d{6}$/.test(bank.bin)) {
      throw new RpcException({ statusCode: 400, message: 'Vui lòng chọn ngân hàng hợp lệ.' });
    }
    if (!providerRole) {
      throw new RpcException({ statusCode: 500, message: 'Chưa cấu hình role nhà cung cấp trong hệ thống.' });
    }

    const numberCard = String(dto.numberCard ?? '').trim();
    if (!/^\d{6,19}$/.test(numberCard)) {
      throw new RpcException({ statusCode: 400, message: 'Số tài khoản phải gồm từ 6 đến 19 chữ số.' });
    }
    const accountName = await this.lookupExternalBankAccount(bank.bin, numberCard);
    const now = new Date();

    const provider = await this.prisma.$transaction(async (tx) => {
      const updatedIdentity = await tx.identity.update({
        where: { id: identityId },
        data: { roleId: providerRole.id, revision: { increment: 1 }, updatedAt: now },
      });

      const created = await tx.provider.create({
        data: {
          identityId,
          providerName: dto.providerName.trim(),
          providerType: dto.providerType as any,
          businessType: businessType as any,
          phone: dto.phone.trim(),
          email: dto.email.trim().toLowerCase(),
          address: dto.address.trim(),
          companyName: dto.companyName?.trim() || null,
          taxCode: dto.taxCode?.trim() || null,
          businessLicenseNumber: dto.businessLicenseNumber?.trim() || null,
          representativeName: dto.representativeName?.trim() || null,
          representativePosition: dto.representativePosition?.trim() || null,
          numberCard,
          nameBank: bank.name,
          bin: bank.bin,
          payoutDestinationRef: `dest:v1:${createHash('sha256')
            .update(`${identityId}:${bank.bin}:${numberCard}`)
            .digest('hex')
            .slice(0, 24)}`,
          status: 'PENDING',
          createdAt: now,
          updatedAt: now,
        },
        select: {
          id: true,
          identityId: true,
          providerName: true,
          logoUrl: true,
          providerType: true,
          businessType: true,
          companyName: true,
          taxCode: true,
          address: true,
          phone: true,
          representativeName: true,
          status: true,
          revision: true,
          updatedAt: true,
        },
      });
      if (this.syncProducer && created) {
        await this.syncProducer.enqueueProviderSynced(tx, created);
        if (updatedIdentity) {
          await this.syncProducer.enqueueUserDisplaySynced(tx, {
            ...updatedIdentity,
            providerId: created.id,
          });
        }
        return {
          id: created.id,
          providerName: created.providerName,
          logoUrl: created.logoUrl,
          providerType: created.providerType,
          status: created.status,
          address: created.address,
        };
      }
      return created;
    });

    return { ...provider, accountName };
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
      role: { name: { in: ['CUSTOMER', 'PROVIDER'] } },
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

    const updated = await this.runInTx(async (tx) => {
      const next = await tx.provider.update({
        where: { id: data.providerId },
        data: {
          status: data.status === 'ACTIVE' ? 'ACTIVE' : ('DISABLE' as any),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
        select: {
          id: true,
          identityId: true,
          providerName: true,
          status: true,
          businessType: true,
          providerType: true,
          companyName: true,
          taxCode: true,
          address: true,
          phone: true,
          representativeName: true,
          logoUrl: true,
          revision: true,
          updatedAt: true,
        },
      });
      if (this.syncProducer && next) {
        await this.syncProducer.enqueueProviderSynced(tx, next);
      }
      return { id: next.id, providerName: next.providerName, status: next.status };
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

  /**
   * Bounded RPC endpoint (§4.3): returns versioned immutable payoutDestinationRef
   * and payoutProfileVersion without exposing raw bank numbers into projections.
   */
  async getPayoutDestination(providerId: string) {
    const provider = await this.prisma.provider.findUnique({
      where: { id: providerId },
      select: {
        id: true,
        status: true,
        payoutDestinationRef: true,
        payoutProfileVersion: true,
      },
    });
    if (!provider) {
      throw new RpcException({ statusCode: 404, message: 'Provider not found' });
    }
    return {
      providerId: provider.id,
      status: provider.status,
      payoutDestinationRef: provider.payoutDestinationRef ?? null,
      payoutProfileVersion: provider.payoutProfileVersion ?? 1,
    };
  }
}
