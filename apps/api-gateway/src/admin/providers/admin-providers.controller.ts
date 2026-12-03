import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '@app/common';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';
import { AuditEmitterService } from '../../shared/audit-emitter.service';

@Controller('api/admin/providers')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminProvidersController {
  constructor(
    @Inject('IDENTITY_SERVICE')
    private readonly identityClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  /** GET /api/admin/providers/legal-documents?status=PENDING|VERIFIED|REJECTED|ALL */
  @Get('legal-documents')
  getLegalDocuments(@Query('status') status?: string) {
    return this.proxy.send(
      this.identityClient,
      { cmd: ProviderIdentityPatterns.ADMIN_GET_LEGAL_DOCS },
      { status },
    );
  }

  /** GET /api/admin/providers/pending-documents (kept for backward compat) */
  @Get('pending-documents')
  getPendingDocuments() {
    return this.proxy.send(
      this.identityClient,
      { cmd: ProviderIdentityPatterns.ADMIN_PENDING_DOCS },
      {},
    );
  }

  /** PATCH /api/admin/providers/:id/verify */
  @Patch(':id/verify')
  async verifyProvider(
    @Param('id') id: string,
    @Body() body: { status: 'ACTIVE' | 'REJECTED'; reason?: string },
    @CurrentUser('id') adminUserId: string,
  ) {
    const result = await this.proxy.send(
      this.identityClient,
      { cmd: ProviderIdentityPatterns.ADMIN_VERIFY_PROVIDER },
      { providerId: id, status: body.status, reason: body.reason, adminUserId },
    );

    this.auditEmitter.emit({
      userId: adminUserId,
      serviceName: 'admin',
      action: `ADMIN_VERIFY_PROVIDER_${body.status}`,
      entityType: 'Provider',
      entityId: id,
      newData: { status: body.status, reason: body.reason },
      description: `Admin ${body.status === 'ACTIVE' ? 'duyệt' : 'từ chối'} Provider ${id}`,
    });

    return result;
  }

  /** PATCH /api/admin/providers/legal-documents/:docId/review */
  @Patch('legal-documents/:docId/review')
  async reviewLegalDoc(
    @Param('docId') docId: string,
    @Body() body: { status: 'VERIFIED' | 'REJECTED'; reason: string },
    @CurrentUser('id') adminUserId: string,
  ) {
    const result = await this.proxy.send(
      this.identityClient,
      { cmd: ProviderIdentityPatterns.ADMIN_REVIEW_LEGAL_DOC },
      { docId, status: body.status, reason: body.reason, adminUserId },
    );

    this.auditEmitter.emit({
      userId: adminUserId,
      serviceName: 'admin',
      action: `ADMIN_REVIEW_LEGAL_DOC_${body.status}`,
      entityType: 'ProviderLegalDocument',
      entityId: docId,
      newData: { status: body.status, reason: body.reason },
      description: `Admin ${body.status === 'VERIFIED' ? 'xác nhận' : 'từ chối'} tài liệu pháp lý ${docId}`,
    });

    return result;
  }
}
