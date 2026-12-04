import { Module } from '@nestjs/common';
import { AuditLogsController } from './audit-logs.controller';
import { AuditLogsService } from './audit-logs.service';
import { AuditEventsController, AuditEventsService } from './audit-events.consumer';

@Module({
  controllers: [AuditLogsController, AuditEventsController],
  providers: [AuditLogsService, AuditEventsService],
})
export class AuditLogsModule { }
