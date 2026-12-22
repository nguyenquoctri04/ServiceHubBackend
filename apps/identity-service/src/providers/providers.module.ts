import { Module } from '@nestjs/common';
import { ProvidersController } from './providers.controller';
import { ProvidersService } from './providers.service';
import { LegalDocumentExpiryWorker } from './legal-document-expiry.worker';
import {
  IdentityComplianceController,
  IdentityComplianceService,
} from './identity-compliance.consumer';

@Module({
  imports: [],
  controllers: [ProvidersController, IdentityComplianceController],
  providers: [ProvidersService, LegalDocumentExpiryWorker, IdentityComplianceService],
  exports: [ProvidersService, LegalDocumentExpiryWorker, IdentityComplianceService],
})
export class ProvidersModule { }
