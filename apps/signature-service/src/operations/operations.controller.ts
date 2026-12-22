import { Controller } from '@nestjs/common';
import { MessagePattern } from '@nestjs/microservices';
import { OperationsPatterns, RequestJobService } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

@Controller()
export class OperationsController {
  constructor(private readonly prisma: PrismaService, private readonly jobs: RequestJobService) {}

  @MessagePattern({ cmd: OperationsPatterns.GET_STATUS })
  getStatus(data: { jobId: string; actorId: string; tenantId?: string | null }) {
    return this.jobs.getAuthorizedStatus(this.prisma, {
      owner: 'signatures', jobId: data.jobId, actorId: data.actorId, tenantId: data.tenantId,
    });
  }
}
