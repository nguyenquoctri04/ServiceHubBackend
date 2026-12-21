import { Global, Module } from '@nestjs/common';
import { RpcBulkheadService } from './rpc-bulkhead.service';
import { RpcCircuitBreakerService } from './rpc-circuit-breaker.service';
import { RetryBudgetService } from './retry-budget.service';

@Global()
@Module({
  providers: [RpcBulkheadService, RpcCircuitBreakerService, RetryBudgetService],
  exports: [RpcBulkheadService, RpcCircuitBreakerService, RetryBudgetService],
})
export class ResilienceModule {}
