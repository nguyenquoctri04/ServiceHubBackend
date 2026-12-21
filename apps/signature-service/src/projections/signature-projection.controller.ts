import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { ContractEventPatterns, ContractSyncEventPatterns } from '@app/common';
import { SignatureProjectionService } from './signature-projection.service';

@Controller()
export class SignatureProjectionController {
  constructor(private readonly projectionService: SignatureProjectionService) {}

  @EventPattern(ContractEventPatterns.SENT_FOR_SIGNING)
  async onContractSentForSigning(@Payload() envelope: any) {
    await this.projectionService.handleContractFileEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.CANCELLED)
  async onContractCancelled(@Payload() envelope: any) {
    await this.projectionService.handleContractFileEvent(envelope);
  }

  @EventPattern(ContractSyncEventPatterns.FILE_SYNCED)
  async onContractFileSynced(@Payload() envelope: any) {
    await this.projectionService.handleContractFileEvent(envelope);
  }
}
