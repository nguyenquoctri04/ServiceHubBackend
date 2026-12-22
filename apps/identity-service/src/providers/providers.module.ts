import { Module } from '@nestjs/common';
import { ProvidersController } from './providers.controller';
import { ProvidersService } from './providers.service';
import { LegalDocumentExpiryWorker } from './legal-document-expiry.worker';
import { IdentityOutboxWorker } from './identity-outbox.worker';
import {
  IdentityComplianceController,
  IdentityComplianceService,
} from './identity-compliance.consumer';

@Module({
  imports: [],
  controllers: [ProvidersController, IdentityComplianceController],
  providers: [ProvidersService, LegalDocumentExpiryWorker, IdentityOutboxWorker, IdentityComplianceService],
  exports: [ProvidersService, LegalDocumentExpiryWorker, IdentityOutboxWorker, IdentityComplianceService],
})
export class ProvidersModule { }
