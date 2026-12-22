import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { OperationsPatterns, RequestJobService, RpcReplayPolicy } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

@Controller()
export class OperationsController {
  constructor(private readonly prisma: PrismaService, private readonly jobs: RequestJobService) {}

  @RpcReplayPolicy('FAIL_OPEN')
  @MessagePattern({ cmd: OperationsPatterns.GET_STATUS })
  getStatus(@Payload() data: { jobId: string; actorId: string; tenantId?: string | null }) {
    return this.jobs.getAuthorizedStatus(this.prisma, {
      owner: 'signatures', jobId: data.jobId, actorId: data.actorId, tenantId: data.tenantId,
    });
  }
}
