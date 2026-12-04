import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '@app/common';
import { AdminContractsService } from './admin-contracts.service';
import { QueryTamperAlertsDto, ResolveTamperDto } from './dto/tamper-alert.dto';

@Controller('api/admin/contracts')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminContractsController {
  constructor(private readonly service: AdminContractsService) {}

  @Get('tamper-alerts')
  listTamperAlerts(@Query() query: QueryTamperAlertsDto) {
    return this.service.listTamperAlerts(query);
  }

  @Post(':contractId/resolve-tamper')
  resolveTamper(
    @CurrentUser() user: { id: string },
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() dto: ResolveTamperDto,
  ) {
    return this.service.resolveTamper(contractId, user.id, dto);
  }
}
