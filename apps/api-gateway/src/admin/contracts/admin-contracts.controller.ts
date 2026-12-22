import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentUser, IdempotencyGuard, JwtAuthGuard, RequireFreshAuth, Roles, RolesGuard } from '@app/common';
import { FreshAuthGuard } from '../../auth/fresh-auth.guard';
import { AdminContractsService } from './admin-contracts.service';
import { QueryTamperAlertsDto, ResolveTamperDto } from './dto/tamper-alert.dto';

@Controller('api/admin/contracts')
@UseGuards(JwtAuthGuard, RolesGuard, FreshAuthGuard)
@Roles('ADMIN')
export class AdminContractsController {
  constructor(private readonly service: AdminContractsService) {}

  @Get('tamper-alerts')
  listTamperAlerts(@Query() query: QueryTamperAlertsDto) {
    return this.service.listTamperAlerts(query);
  }

  @Post(':contractId/resolve-tamper')
  @RequireFreshAuth()
  resolveTamper(
    @CurrentUser() user: { id: string },
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() dto: ResolveTamperDto,
  ) {
    return this.service.resolveTamper(contractId, user.id, dto);
  }

  @Post(':contractId/pii-erasure')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireFreshAuth()
  @UseGuards(IdempotencyGuard)
  async requestPiiErasure(
    @CurrentUser() user: { id: string },
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() body: { legalBasis?: string },
    @Req() request: Request & { idempotencyKey: string },
    @Res({ passthrough: true }) response: Response,
  ) {
    const accepted = await this.service.requestPiiErasure(
      contractId,
      user.id,
      body?.legalBasis,
      request.idempotencyKey,
    );
    response.setHeader('Location', accepted.location);
    return accepted;
  }
}
