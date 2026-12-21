import { Controller } from '@nestjs/common';
import { MessagePattern, Payload, RpcException } from '@nestjs/microservices';
import { ProviderIdentityPatterns } from '@app/common';
import { ProvidersService } from './providers.service';
import { UpdateProviderProfileDto } from './dto/update-provider-profile.dto';
import { CreateLegalDocumentDto } from './dto/create-legal-document.dto';
import { CreateProviderDto } from './dto/create-provider.dto';
@Controller()
export class ProvidersController {
  constructor(private readonly providersService: ProvidersService) { }

  /**
   * Lấy hồ sơ Provider đầy đủ kèm legalDocuments.
   * Caller: API Gateway (provider.controller.ts) → GET /api/provider/profile
   */
  @MessagePattern({ cmd: ProviderIdentityPatterns.GET_PROFILE })
  async getProfile(
    @Payload() payload: { identityId: string; providerId?: string },
  ) {
    return this.providersService.getProviderProfile(
      payload.identityId,
      payload.providerId,
    );
  }

  /**
   * Cập nhật hồ sơ Provider.
   * Caller: API Gateway (provider.controller.ts) → PUT /api/provider/profile
   */
  @MessagePattern({ cmd: ProviderIdentityPatterns.UPDATE_PROFILE })
  async updateProfile(
    @Payload()
    payload: {
      identityId: string;
      providerId?: string;
      dto: UpdateProviderProfileDto;
    },
  ) {
    return this.providersService.updateProviderProfile(
      payload.identityId,
      payload.dto,
      payload.providerId,
    );
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.LOOKUP_BANK_ACCOUNT })
  async lookupBankAccount(
    @Payload() payload: {
      identityId: string;
      providerId?: string;
      bankId: number;
      numberCard: string;
    },
  ) {
    return this.providersService.lookupBankAccount(payload);
  }

  /**
   * RPC endpoint chuẩn cho cross-service validation.
   * Caller: Catalog Service, Contract Service
   * Pattern: 'get.provider.by.id'
   */
  @MessagePattern({ cmd: ProviderIdentityPatterns.GET_BY_ID })
  async getProviderById(@Payload() id: string) {
    const provider = await this.providersService.getProviderById(id);
    if (!provider) {
      // ProvidersService đã throw RpcException trước, nhánh này là safeguard
      throw new RpcException({ status: 404, message: 'Provider not found' });
    }
    return provider;
  }

  /**
   * Xác nhận provider trong JWT thuộc identity đang đăng nhập.
   * Chỉ API Gateway sử dụng để scope workspace hiện hành.
   */
  @MessagePattern({ cmd: ProviderIdentityPatterns.GET_BY_ID_FOR_IDENTITY })
  async getProviderByIdForIdentity(
    @Payload() payload: { identityId: string; providerId: string },
  ) {
    return this.providersService.getProviderByIdForIdentity(
      payload.identityId,
      payload.providerId,
    );
  }

  /**
   * Thêm giấy tờ pháp lý.
   */
  @MessagePattern({ cmd: ProviderIdentityPatterns.ADD_LEGAL_DOCUMENT })
  async addLegalDocument(
    @Payload()
    payload: {
      identityId: string;
      providerId?: string;
      dto: CreateLegalDocumentDto;
    },
  ) {
    return this.providersService.addLegalDocument(
      payload.identityId,
      payload.dto,
      payload.providerId,
    );
  }

  /**
   * Lấy danh sách tất cả providers thuộc một identity (dùng cho workspace switcher).
   * Caller: API Gateway → GET /api/provider/my-providers
   */
  @MessagePattern({ cmd: ProviderIdentityPatterns.GET_MY_PROVIDERS })
  async getMyProviders(@Payload('identityId') identityId: string) {
    return this.providersService.getMyProviders(identityId);
  }

  /**
   * Đăng ký một provider mới dưới identity hiện tại.
   * Caller: API Gateway → POST /api/provider/register
   */
  @MessagePattern({ cmd: ProviderIdentityPatterns.CUSTOMERS_LOOKUP })
  async lookupCustomers(@Payload() payload: { keyword?: string; page?: number; limit?: number }) {
    return this.providersService.lookupCustomers(
      payload?.keyword || '',
      payload?.page || 1,
      payload?.limit || 10,
    );
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.CREATE })
  async createProvider(
    @Payload() payload: { identityId: string; dto: CreateProviderDto },
  ) {
    return this.providersService.createProvider(payload.identityId, payload.dto);
  }

  // ── Admin patterns ──────────────────────────────────────────────────────────

  @MessagePattern({ cmd: ProviderIdentityPatterns.ADMIN_PENDING_DOCS })
  async adminGetPendingDocs() {
    return this.providersService.adminGetLegalDocs('PENDING');
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.ADMIN_GET_LEGAL_DOCS })
  async adminGetLegalDocs(@Payload() payload: { status?: string }) {
    return this.providersService.adminGetLegalDocs(payload?.status);
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.ADMIN_VERIFY_PROVIDER })
  async adminVerifyProvider(
    @Payload() payload: {
      providerId: string;
      status: 'ACTIVE' | 'REJECTED';
      reason?: string;
      adminUserId: string;
    },
  ) {
    return this.providersService.adminVerifyProvider(payload);
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.ADMIN_REVIEW_LEGAL_DOC })
  async adminReviewLegalDoc(
    @Payload() payload: {
      docId: string;
      status: 'VERIFIED' | 'REJECTED';
      reason: string;
      adminUserId: string;
    },
  ) {
    return this.providersService.adminReviewLegalDoc(payload);
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.GET_PAYOUT_DESTINATION })
  async getPayoutDestination(@Payload() payload: { providerId: string }) {
    return this.providersService.getPayoutDestination(payload.providerId);
  }
}
