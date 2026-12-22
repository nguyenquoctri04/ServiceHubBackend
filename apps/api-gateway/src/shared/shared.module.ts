import { Global, Module } from '@nestjs/common';
import { AuditEmitterService } from './audit-emitter.service';
import { FreshAuthGuard } from '../auth/fresh-auth.guard';

/**
 * Shared utilities available to every gateway module.
 * Marked @Global so no explicit import needed in feature modules.
 */
@Global()
@Module({
  providers: [AuditEmitterService, FreshAuthGuard],
  exports:   [AuditEmitterService, FreshAuthGuard],
})
export class SharedModule {}
