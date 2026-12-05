import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Throttle } from '@nestjs/throttler';
import {
  AiDisputePatterns,
  CurrentUser,
  JwtAuthGuard,
} from '@app/common';
import { GatewayProxyService } from '../proxy/gateway-proxy.service';
import { ProviderCacheService } from '../provider/provider-cache.service';
import { AuditEmitterService } from '../shared/audit-emitter.service';
import { CaseAccessGuard } from './case-access.guard';
import { ContractAiAskDto } from './dto/contract-ai-ask.dto';

@Controller('api')
@UseGuards(JwtAuthGuard)
export class DisputeAiController {
  constructor(
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly providerCache: ProviderCacheService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  @Get('violations/:caseId/ai-dossier')
  @UseGuards(CaseAccessGuard)
  async getDisputeAiDossier(
    @CurrentUser() user: { id: string; role: string },
    @Param('caseId', new ParseUUIDPipe()) caseId: string,
    @Req() req: any,
  ) {
    const actorRole = (req.aiActorRole || String(user.role).toUpperCase()) as
      | 'ADMIN'
      | 'PROVIDER'
      | 'CUSTOMER';
    const resolvedProviderId = req.resolvedProviderId as string | undefined;

    try {
      const result = await this.proxy.send(
        this.contractClient,
        { cmd: AiDisputePatterns.GET_DOSSIER },
        {
          caseId,
          actorUserId: user.id,
          actorRole,
          resolvedProviderId,
        },
      );
      return result;
    } catch (err: any) {
      if (err?.status === 403 || err?.getStatus?.() === 403) {
        this.auditEmitter.emit({
          userId: user.id,
          serviceName: 'contract-service',
          action: 'OTHER',
          entityType: 'ViolationCase',
          entityId: caseId,
          newData: { event: 'AI_DISPUTE_DOSSIER_ACCESS_DENIED', role: actorRole },
          description: `Từ chối truy cập chéo tenant tới AI Dispute Dossier ${caseId}`,
        });
      }
      throw err;
    }
  }

  @Post('contracts/:id/ai-ask')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async askContractAi(
    @CurrentUser() user: { id: string; role: string; providerId?: string },
    @Param('id', new ParseUUIDPipe()) contractId: string,
    @Body() dto: ContractAiAskDto,
  ) {
    const role = String(user.role || '').toUpperCase();
    if (!['ADMIN', 'PROVIDER', 'CUSTOMER'].includes(role)) {
      throw new ForbiddenException('Vai trò không được phép hỏi đáp hợp đồng.');
    }

    let resolvedProviderId: string | undefined;
    if (role === 'PROVIDER') {
      resolvedProviderId = await this.providerCache.resolveActiveProvider(user);
    }

    const result = await this.proxy.send(
      this.contractClient,
      { cmd: AiDisputePatterns.ASK_CONTRACT },
      {
        contractId,
        question: dto.question,
        actorUserId: user.id,
        actorRole: role as 'ADMIN' | 'PROVIDER' | 'CUSTOMER',
        resolvedProviderId,
      },
      undefined,
      14000,
    );

    this.auditEmitter.emit({
      userId: user.id,
      serviceName: 'contract-service',
      action: 'OTHER',
      entityType: 'Contract',
      entityId: contractId,
      newData: {
        event: 'AI_CONTRACT_QA',
        role,
        degraded: Boolean((result as any)?.degraded),
      },
      description: `Hỏi đáp điều khoản hợp đồng ${contractId}`,
    });

    return result;
  }
}
