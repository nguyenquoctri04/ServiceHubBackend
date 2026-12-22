import { Controller } from '@nestjs/common';
import { EventPattern, MessagePattern, Payload } from '@nestjs/microservices';
import {
  AiDisputeEventPatterns,
  AiDisputePatterns,
  CommandPatterns,
  EventEnvelope,
} from '@app/common';
import { AiDisputeService } from './ai-dispute.service';
import {
  AiDisputeRequestedPayload,
  AiDisputeWorker,
} from './ai-dispute.worker';
import { ContractRagService } from './contract-rag.service';

@Controller()
export class AiDisputeController {
  constructor(
    private readonly aiDisputeService: AiDisputeService,
    private readonly aiDisputeWorker: AiDisputeWorker,
    private readonly contractRagService: ContractRagService,
  ) {}

  @MessagePattern({ cmd: AiDisputePatterns.TRIGGER_DOSSIER })
  async triggerDossier(
    @Payload()
    payload: {
      caseId: string;
      adminId: string;
      claimedAmount?: number;
      includeEvidenceImages?: boolean;
    },
  ) {
    return this.aiDisputeService.triggerDossierAnalysis(payload);
  }

  @MessagePattern({ cmd: AiDisputePatterns.GET_DOSSIER })
  async getDossier(
    @Payload()
    payload: {
      caseId: string;
      actorUserId: string;
      actorRole: 'ADMIN' | 'PROVIDER' | 'CUSTOMER';
      resolvedProviderId?: string;
    },
  ) {
    return this.aiDisputeService.getDossier(payload);
  }

  @MessagePattern({ cmd: AiDisputePatterns.DRAFT_RESOLUTION })
  async draftResolution(
    @Payload() payload: { caseId: string; adminId: string },
  ) {
    return this.aiDisputeService.draftResolution(payload);
  }

  @MessagePattern({ cmd: AiDisputePatterns.DISMISS_DOSSIER })
  async dismissDossier(
    @Payload() payload: { caseId: string; adminId: string; reason?: string },
  ) {
    return this.aiDisputeService.dismissDossier(payload);
  }

  @MessagePattern({ cmd: AiDisputePatterns.ASK_CONTRACT })
  async askContract(
    @Payload()
    payload: {
      contractId: string;
      question: string;
      actorUserId: string;
      actorRole: 'ADMIN' | 'PROVIDER' | 'CUSTOMER';
      resolvedProviderId?: string;
    },
  ) {
    return this.contractRagService.askContractQuestion(payload);
  }

  @EventPattern(AiDisputeEventPatterns.REQUESTED)
  async onAiDisputeRequested(
    @Payload() envelope: EventEnvelope<AiDisputeRequestedPayload>,
  ) {
    await this.aiDisputeWorker.handleRequestedEvent(envelope);
  }

  @MessagePattern(CommandPatterns.GENERATE_DISPUTE_AI_DOSSIER)
  async onGenerateDisputeAiDossierCommand(@Payload() raw: any) {
    if (raw?.expiresAt) {
      const exp = new Date(raw.expiresAt).getTime();
      if (Number.isFinite(exp) && exp <= Date.now()) {
        return { skipped: true, reason: 'COMMAND_EXPIRED' };
      }
    }
    await this.aiDisputeWorker.handleRequestedEvent(raw);
    return { accepted: true };
  }
}
