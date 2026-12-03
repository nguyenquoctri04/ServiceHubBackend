import {
  BadRequestException,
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
import { AdminIdentityPatterns } from '@app/common/constants/admin.identity.patterns';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import { QueryAdminUsersDto } from './dto/query-admin-users.dto';
import { UpdateAdminUserStatusDto } from './dto/update-admin-user-status.dto';

@Controller('api/admin/users')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminUsersController {
  constructor(
    @Inject('IDENTITY_SERVICE')
    private readonly identityClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  /** GET /api/admin/users — danh sách Identity với filter + pagination */
  @Get()
  findAll(@Query() query: QueryAdminUsersDto) {
    return this.proxy.send(
      this.identityClient,
      { cmd: AdminIdentityPatterns.ADMIN_USERS_FIND_ALL },
      query,
    );
  }

  /** GET /api/admin/users/:id — chi tiết Identity + document + verification */
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.proxy.send(
      this.identityClient,
      { cmd: AdminIdentityPatterns.ADMIN_USERS_FIND_ONE },
      { id },
    );
  }

  /** PATCH /api/admin/users/:id/status — khóa / mở tài khoản */
  @Patch(':id/status')
  async updateStatus(
    @Param('id') id: string,
    @Body() body: UpdateAdminUserStatusDto,
    @CurrentUser('id') adminUserId: string,
  ) {
    // Không cho admin tự khóa chính mình
    if (id === adminUserId) {
      throw new BadRequestException('Không thể khóa/mở chính tài khoản của bạn');
    }

    const result = await this.proxy.send(
      this.identityClient,
      { cmd: AdminIdentityPatterns.ADMIN_USERS_UPDATE_STATUS },
      { id, status: body.status, adminUserId },
    );

    const previousStatus =
      (result as any)?.previousStatus ??
      (body.status === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED');

    this.auditEmitter.emit({
      userId: adminUserId,
      serviceName: 'admin',
      action: `ADMIN_${body.status === 'SUSPENDED' ? 'LOCK' : 'UNLOCK'}_USER`,
      entityType: 'Identity',
      entityId: id,
      oldData: { status: previousStatus },
      newData: { status: body.status },
      description: `Admin ${body.status === 'SUSPENDED' ? 'khóa' : 'mở khóa'} tài khoản ${id}`,
    });

    return result;
  }
}
