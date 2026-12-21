import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ConsumerReliabilityMetrics } from './consumer-reliability.metrics';
import { FailureClassifierService } from './failure-classifier.service';
import { RetryHandoffService } from './retry-handoff.service';
import { RmqMessageSettlementService } from './rmq-message-settlement.service';
import { RmqSettlementExceptionFilter } from './rmq-settlement-exception.filter';
import { RmqSettlementInterceptor } from './rmq-settlement.interceptor';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    ConsumerReliabilityMetrics,
    FailureClassifierService,
    RmqMessageSettlementService,
    RetryHandoffService,
    RmqSettlementInterceptor,
    RmqSettlementExceptionFilter,
  ],
  exports: [
    ConsumerReliabilityMetrics,
    FailureClassifierService,
    RmqMessageSettlementService,
    RetryHandoffService,
    RmqSettlementInterceptor,
    RmqSettlementExceptionFilter,
  ],
})
export class RmqConsumerReliabilityModule {}
