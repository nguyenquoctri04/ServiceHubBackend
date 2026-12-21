import { Injectable } from '@nestjs/common';
import {
  BaseOutboxWorker,
  OutboxPollerService,
  RabbitMqEventBusService,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class IdentityOutboxWorker extends BaseOutboxWorker {
  constructor(
    prisma: PrismaService,
    outboxPoller: OutboxPollerService,
    eventBus: RabbitMqEventBusService,
  ) {
    super(prisma, outboxPoller, eventBus, IdentityOutboxWorker.name, 2000, 50);
  }
}
