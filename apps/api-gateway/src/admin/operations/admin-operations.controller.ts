import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '@app/common';
import { AdminOperationsService } from './admin-operations.service';
import { InspectDlqQueryDto, ReplayDlqDto } from './dto/dlq-replay.dto';

@Controller('api/admin/operations')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminOperationsController {
  constructor(private readonly operationsService: AdminOperationsService) {}

  @Get('dlq/inspect')
  inspectDlq(
    @CurrentUser() user: { id: string },
    @Query() query: InspectDlqQueryDto,
  ) {
    return this.operationsService.inspectDlq(user.id, query);
  }

  @Post('dlq/replay')
  replayDlq(
    @CurrentUser() user: { id: string },
    @Body() dto: ReplayDlqDto,
  ) {
    return this.operationsService.replayDlq(user.id, dto);
  }
}
