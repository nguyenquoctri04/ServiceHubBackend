import { Controller, Optional } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { OperationsPatterns, RequestJobService, RpcReplayPolicy } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { PiiErasureOrchestratorService } from '../sagas/pii-erasure-orchestrator.service';

@Controller()
export class OperationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: RequestJobService,
    @Optional() private readonly piiErasureOrchestrator?: PiiErasureOrchestratorService,
  ) {}

  @RpcReplayPolicy('FAIL_OPEN')
  @MessagePattern({ cmd: OperationsPatterns.GET_STATUS })
  getStatus(@Payload() data: { jobId: string; actorId: string; tenantId?: string | null }) {
    return this.jobs.getAuthorizedStatus(this.prisma, {
      owner: 'contracts', jobId: data.jobId, actorId: data.actorId, tenantId: data.tenantId,
    });
  }

  @RpcReplayPolicy('FAIL_CLOSED')
  @MessagePattern({ cmd: OperationsPatterns.REQUEST_PII_ERASURE_JOB })
  requestPiiErasureJob(
    @Payload()
    data: {
      contractId: string;
      requestedBy: string;
      legalBasis?: string;
      idempotencyKey: string;
    },
  ) {
    return this.piiErasureOrchestrator!.admitPiiErasureJob(data);
  }
}
