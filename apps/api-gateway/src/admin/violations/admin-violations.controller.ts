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
import { ProviderContractPatterns } from '@app/common/constants/provider.patterns';
import { AuditEmitterService } from '../../shared/audit-emitter.service';

@Controller('api/admin/violations')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminViolationsController {
  constructor(
    @Inject('CONTRACT_SERVICE')
    private readonly contractClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  /** GET /api/admin/violations */
  @Get()
  findAll(
    @Query('status') status?: string,
    @Query('targetType') targetType?: string,
    @Query('contractId') contractId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.ADMIN_VIOLATIONS_FIND },
      {
        status,
        targetType,
        contractId,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      },
    );
  }

  /** GET /api/admin/violations/:id */
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.ADMIN_VIOLATIONS_FIND_ONE },
      { id },
    );
  }

  /** PATCH /api/admin/violations/:id/action */
  @Patch(':id/action')
  async handleAction(
    @Param('id') id: string,
    @Body() body: {
      action: 'FINE' | 'REFUND' | 'RESTRICT' | 'TERMINATE_CONTRACT' | 'DISMISS';
      reason: string;
      amount?: number;
      invoiceId?: string;
      refundMode?: 'PERCENTAGE' | 'AMOUNT';
      ratePercent?: number;
      restrictionScope?: 'PLATFORM' | 'PROVIDER' | 'SERVICE';
      restrictionDays?: number;
      liablePartyType?: 'CUSTOMER' | 'PROVIDER';
      terminateContract?: boolean;
      createRestriction?: boolean;
    },
    @CurrentUser('id') adminUserId: string,
  ) {
    const result = await this.proxy.send(
      this.contractClient,
      { cmd: ProviderContractPatterns.ADMIN_VIOLATIONS_HANDLE_ACTION },
      {
        violationCaseId: id,
        action: body.action,
        reason: body.reason,
        amount: body.amount,
        invoiceId: body.invoiceId,
        refundMode: body.refundMode,
        ratePercent: body.ratePercent,
        restrictionScope: body.restrictionScope,
        restrictionDays: body.restrictionDays,
        liablePartyType: body.liablePartyType,
        terminateContract: body.terminateContract,
        createRestriction: body.createRestriction,
        adminUserId,
      },
    );

    this.auditEmitter.emit({
      userId: adminUserId,
      serviceName: 'admin',
      action: `ADMIN_VIOLATION_${body.action}`,
      entityType: 'ViolationCase',
      entityId: id,
      newData: { action: body.action, reason: body.reason },
      description: `Admin xử lý vi phạm ${id}: ${body.action}`,
    });

    return result;
  }
}
