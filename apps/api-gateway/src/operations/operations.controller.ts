import { Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { GatewayProxyService } from '../proxy/gateway-proxy.service';
import { ClientProxy } from '@nestjs/microservices';
import { CurrentUser, JwtAuthGuard, OPERATION_OWNER_ALLOWLIST, OperationOwnerKey, OperationsPatterns } from '@app/common';
import type { AuthenticatedUser } from '@app/common/types/authenticated-user.type';

@Controller('api/operations')
@UseGuards(JwtAuthGuard)
export class OperationsController {
  constructor(
    private readonly proxy: GatewayProxyService,
    @Inject('CONTRACT_SERVICE') private readonly contracts: ClientProxy,
    @Inject('BILLING_SERVICE') private readonly billing: ClientProxy,
    @Inject('IDENTITY_SERVICE') private readonly identity: ClientProxy,
    @Inject('SIGNATURE_SERVICE') private readonly signatures: ClientProxy,
  ) {}

  @Get(':owner/:jobId')
  async getStatus(
    @Param('owner') ownerParam: string,
    @Param('jobId', new ParseUUIDPipe()) jobId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (!Object.prototype.hasOwnProperty.call(OPERATION_OWNER_ALLOWLIST, ownerParam)) {
      throw new NotFoundException('Operation not found');
    }
    const owner = ownerParam as OperationOwnerKey;
    const client = {
      contracts: this.contracts,
      billing: this.billing,
      identity: this.identity,
      signatures: this.signatures }[owner];

    return this.proxy.sendRead(client, { cmd: OperationsPatterns.GET_STATUS }, {
      jobId,
      actorId: user.id,
      tenantId: user.providerId ?? null });
  }
}
