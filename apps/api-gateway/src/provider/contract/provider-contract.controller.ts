import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, JwtAuthGuard, RequireFreshAuth, Roles, RolesGuard } from '@app/common';
import { FreshAuthGuard } from '../../auth/fresh-auth.guard';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { ProviderContractPatterns, ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';
import {
  ApproveRenewalRequestDto,
  ContractActionDto,
  ContractQueryDto,
  CreateContractDto,
  CreateProactiveRenewalDto,
  CreateViolationAppealDto,
  CreateViolationDto,
  RejectRenewalRequestDto,
  RenewalRequestQueryDto,
  RestrictionQueryDto,
  UpdateContractDto,
  ViolationActionDto,
  ViolationQueryDto,
} from '../dto/contract.dto';
import { ProviderCacheService } from '../provider-cache.service';
import { ProviderContractBffService } from './provider-contract-bff.service';
import { CurrentUserPayload } from '../provider.controller';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import { ProviderActiveGuard } from '../provider-active.guard';
import { IdempotencyGuard } from '@app/common/guards/idempotency.guard';
import type { Request } from 'express';

@Controller('api/provider')
@UseGuards(JwtAuthGuard, RolesGuard, ProviderActiveGuard, FreshAuthGuard)
@Roles('PROVIDER')
export class ProviderContractController {
  constructor(
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Inject('SIGNATURE_SERVICE') private readonly signatureClient: ClientProxy,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly providerCache: ProviderCacheService,
    private readonly contractBffService: ProviderContractBffService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  @Get('contract-templates')
  async getContractTemplates(@CurrentUser() user: CurrentUserPayload) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.TEMPLATES_FIND }, { providerId });
  }

  @Get('contract-templates/:id')
  async getContractTemplateDetail(@CurrentUser() user: CurrentUserPayload, @Param('id') templateId: string) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.TEMPLATES_FIND_ONE }, { providerId, templateId });
  }

  @Get('contract-terms')
  async getContractTerms(@CurrentUser() user: CurrentUserPayload) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.TERMS_FIND }, { providerId });
  }

  @Get('contracts')
  async getContracts(@CurrentUser() user: CurrentUserPayload, @Query() query: ContractQueryDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.contractBffService.getContracts(providerId, query);
  }

  @Get('contracts/requests/:requestNumber')
  async getDraftByRequestNumber(@CurrentUser() user: CurrentUserPayload, @Param('requestNumber') contractNumber: string) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.contractBffService.getDraftByRequestNumber(providerId, contractNumber);
  }

  @Get('contracts/renewal-requests')
  async getRenewalRequests(@CurrentUser() user: CurrentUserPayload, @Query() query: RenewalRequestQueryDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.contractBffService.getRenewalRequests(providerId, query);
  }

  @Get('contracts/:id')
  async getContractById(@CurrentUser() user: CurrentUserPayload, @Param('id') contractId: string) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.contractBffService.getContractById(providerId, contractId);
  }

  @Get('contracts/:id/triggers')
  async getContractTriggers(@CurrentUser() user: CurrentUserPayload, @Param('id') contractId: string) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.TRIGGERS_FIND },
      { providerId, contractId },
    );
  }

  @Post('contracts')
  @RequireFreshAuth()
  async createContract(@CurrentUser() user: CurrentUserPayload, @Body() dto: CreateContractDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.CREATE }, { providerId, dto });
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'CREATE_CONTRACT',
      entityType: 'Contract',
      entityId: (result as any)?.id,
      description: 'Tạo hợp đồng mới',
    });
    return result;
  }

  @Put('contracts/:id')
  @RequireFreshAuth()
  async updateContract(@CurrentUser() user: CurrentUserPayload, @Param('id') contractId: string, @Body() dto: UpdateContractDto) {
    const { providerId, providerType } = await this.providerCache.resolveActiveProviderContext(user);
    const result = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.UPDATE }, { providerId, providerType, contractId, dto });
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'UPDATE_CONTRACT',
      entityType: 'Contract',
      entityId: contractId,
      description: 'Hoàn thiện / cập nhật hợp đồng',
    });
    return result;
  }

  @Post('contracts/:id/send')
  @RequireFreshAuth()
  async sendContract(@CurrentUser() user: CurrentUserPayload, @Param('id') contractId: string) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.SEND }, { providerId, contractId });
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'UPDATE_CONTRACT',
      entityType: 'Contract',
      entityId: contractId,
      description: 'Gửi hợp đồng chờ ký',
    });
    return result;
  }

  @Get('contracts/:id/signing-file')
  async getSigningFile(@CurrentUser() user: CurrentUserPayload, @Param('id') contractId: string) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.SIGNING_FILE_FIND }, { providerId, contractId });
  }

  @Get('signature/status')
  async getSignatureStatus(@CurrentUser() user: CurrentUserPayload) {
    return this.proxy.send(this.signatureClient, { cmd: CustomerPatterns.GET_DIGITAL_SIGNATURE_IN_SETTING }, { identityId: user.id });
  }

  @Post('contracts/:id/revoke')
  @RequireFreshAuth()
  async revokeContract(@CurrentUser() user: CurrentUserPayload, @Param('id') contractId: string, @Body() dto: ContractActionDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.REVOKE }, { providerId, contractId, dto });
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'UPDATE_CONTRACT',
      entityType: 'Contract',
      entityId: contractId,
      description: `Thu hồi hợp đồng về nháp${dto?.reason ? ': ' + dto.reason : ''}`,
    });
    return result;
  }

  @Post('contracts/:id/cancel')
  @RequireFreshAuth()
  async cancelContract(@CurrentUser() user: CurrentUserPayload, @Param('id') contractId: string, @Body() dto: ContractActionDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.CANCEL }, { providerId, contractId, dto });
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'TERMINATE_CONTRACT',
      entityType: 'Contract',
      entityId: contractId,
      description: `Hủy / từ chối hợp đồng${dto?.reason ? ': ' + dto.reason : ''}`,
    });
    return result;
  }

  @Post('contracts/:id/renewal-requests/:requestId/approve')
  @UseGuards(IdempotencyGuard)
  @RequireFreshAuth()
  async approveRenewalRequest(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id') contractId: string,
    @Param('requestId') requestId: string,
    @Body() dto: ApproveRenewalRequestDto,
    @Req() request: Request & { idempotencyKey: string },
  ) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send<any>(
      this.contractClient,
      { cmd: ProviderContractPatterns.RENEWAL_REQUEST_APPROVE },
      {
        providerId,
        contractId,
        requestId,
        dto: { ...dto, idempotencyKey: request.idempotencyKey },
      },
    );
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'APPROVE_CONTRACT_RENEWAL',
      entityType: 'ContractRenewalRequest',
      entityId: requestId,
      description: `Duyệt yêu cầu gia hạn cho hợp đồng ${contractId}, tạo HĐ mới ${result?.contract?.contractNumber || ''}`.trim(),
    });
    return result;
  }

  @Post('contracts/:id/renewal-requests/:requestId/reject')
  @RequireFreshAuth()
  async rejectRenewalRequest(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id') contractId: string,
    @Param('requestId') requestId: string,
    @Body() dto: RejectRenewalRequestDto,
  ) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.RENEWAL_REQUEST_REJECT },
      { providerId, contractId, requestId, dto },
    );
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'REJECT_CONTRACT_RENEWAL',
      entityType: 'ContractRenewalRequest',
      entityId: requestId,
      description: `Từ chối yêu cầu gia hạn cho hợp đồng ${contractId}`,
    });
    return result;
  }

  @Post('contracts/:id/renew')
  @UseGuards(IdempotencyGuard)
  @RequireFreshAuth()
  async createProactiveRenewal(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id') contractId: string,
    @Body() dto: CreateProactiveRenewalDto,
    @Req() request: Request & { idempotencyKey: string },
  ) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send<any>(
      this.contractClient,
      { cmd: ProviderContractPatterns.RENEW_CREATE_DRAFT },
      {
        providerId,
        contractId,
        dto: { ...dto, idempotencyKey: request.idempotencyKey },
      },
    );
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'CREATE_CONTRACT_RENEWAL',
      entityType: 'Contract',
      entityId: result?.id || contractId,
      description: `Chủ động tạo hợp đồng gia hạn ${result?.contractNumber || ''} từ hợp đồng ${contractId}`.trim(),
    });
    return result;
  }

  @Get('violations/rules')
  async getViolationRules(@Query('targetType') targetType?: 'CUSTOMER' | 'PROVIDER') {
    return this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.VIOLATIONS_RULES }, { targetType });
  }

  @Get('violations')
  async getViolations(@CurrentUser() user: CurrentUserPayload, @Query() query: ViolationQueryDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.contractBffService.getViolations(providerId, user.id, query);
  }

  @Post('violations')
  async createViolation(@CurrentUser() user: CurrentUserPayload, @Body() dto: CreateViolationDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(this.contractClient, { cmd: ProviderContractPatterns.VIOLATIONS_CREATE }, { providerId, reportedBy: user.id, ...dto });
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'CREATE_VIOLATION',
      entityType: 'ViolationCase',
      entityId: (result as any)?.id,
      description: `Lập biên bản vi phạm: ${dto.description}`,
    });
    return result;
  }

  @Post('violations/:id/appeals')
  async createAppeal(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id') violationCaseId: string,
    @Body() dto: CreateViolationAppealDto,
  ) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.VIOLATIONS_APPEALS_CREATE },
      { providerId, violationCaseId, reason: dto.reason, appellantId: user.id }
    );
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'CREATE_APPEAL',
      entityType: 'ViolationAppeal',
      entityId: (result as any)?.id || (result as any)?.appeal?.id,
      description: `Gửi khiếu nại vi phạm: ${dto.reason}`,
    });
    return result;
  }

  @Post('violations/:id/actions')
  async handleViolationAction(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id') violationCaseId: string,
    @Body() dto: ViolationActionDto,
  ) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.VIOLATIONS_HANDLE_ACTION },
      {
        providerId,
        violationCaseId,
        actionType: dto.actionType,
        description: dto.description,
        performedBy: user.id,
        resolveViolation: dto.resolveViolation,
        createRestriction: dto.createRestriction,
        amount: dto.amount,
      },
    );
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'RESOLVE_VIOLATION',
      entityType: 'ViolationCase',
      entityId: violationCaseId,
      description: `Xử lý vi phạm (${dto.actionType}): ${dto.description}`,
    });
    return result;
  }

  @Get('customers/lookup')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async lookupCustomers(
    @CurrentUser() user: CurrentUserPayload,
    @Query('keyword') keyword = '',
    @Query('page') page = '1',
    @Query('limit') limit = '10',
  ) {
    await this.providerCache.resolveActiveProvider(user);
    return this.proxy.send(
      this.identityClient,
      { cmd: ProviderIdentityPatterns.CUSTOMERS_LOOKUP },
      { keyword, page: Number(page) || 1, limit: Number(limit) || 10 },
    );
  }

  @Get('customers')
  async getCustomers(@CurrentUser() user: CurrentUserPayload) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.contractBffService.getCustomers(providerId);
  }

  @Post('customers/:id/block')
  async blockCustomer(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id') customerId: string,
    @Body() dto: { reason: string; contractId?: string },
  ) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(
      this.contractClient, 
      { cmd: ProviderContractPatterns.CUSTOMERS_BLOCK }, 
      { providerId, customerId, reason: dto.reason, blockBy: user.id, contractId: dto.contractId }
    );
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'RESTRICT_CUSTOMER',
      entityType: 'Customer',
      entityId: customerId,
      description: `Hạn chế khách hàng: ${dto.reason}`,
    });
    return result;
  }

  @Get('restrictions')
  async getRestrictions(@CurrentUser() user: CurrentUserPayload, @Query() query: RestrictionQueryDto) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.RESTRICTIONS_FIND },
      { providerId, status: query.status },
    );
  }

  @Put('restrictions/:id/lift')
  async liftRestriction(@CurrentUser() user: CurrentUserPayload, @Param('id') restrictionId: string) {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    const result = await this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.RESTRICTIONS_LIFT },
      { providerId, restrictionId },
    );
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'UPDATE',
      entityType: 'Restriction',
      entityId: restrictionId,
      description: 'Gỡ bỏ hạn chế khách hàng',
    });
    return result;
  }
}
