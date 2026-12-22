import { Inject, Injectable, HttpException } from '@nestjs/common';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { ClientProxy } from '@nestjs/microservices';
import { AuditPatterns } from '@app/common/constants/audit.patterns';
import { AdminQueryAuditLogDto } from './dto/query-audit-log.dto';

@Injectable()
export class AdminAuditService {
  constructor(
    @Inject('AUDIT_SERVICE')
    private readonly auditClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
  ) {}

  async getLogs(dto: AdminQueryAuditLogDto) {
    try {
      return await this.proxy.send(
        this.auditClient,
        { cmd: AuditPatterns.GET_LOGS },
        dto,
      );
    } catch (err: any) {
      const msg    = err?.message || 'Lỗi lấy audit logs';
      const status = typeof err?.statusCode === 'number' ? err.statusCode
                   : typeof err?.status    === 'number' ? err.status : 500;
      throw new HttpException(msg, status);
    }
  }
}
