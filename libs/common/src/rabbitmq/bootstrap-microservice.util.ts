import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, RmqOptions } from '@nestjs/microservices';
import { HmacGuard } from '../guards/hmac.guard';
import { ResponseInterceptor } from '../interceptors/response.interceptor';
import {
  initServiceHubOtelSdk,
  shutdownServiceHubOtelSdk,
} from '../observability/otel-context.util';
import { StructuredLogger } from '../observability/structured-logger.service';
import { TraceIdInterceptor } from '../observability/trace-id.interceptor';
import { RmqMessageSettlementService } from '../reliability/rmq-message-settlement.service';
import { RmqSettlementExceptionFilter } from '../reliability/rmq-settlement-exception.filter';
import { RmqSettlementInterceptor } from '../reliability/rmq-settlement.interceptor';
import { getDurableServerOptions, getRpcServerOptions } from '../utils/rabbitmq.config';
import { ServiceHubRmqServer } from './servicehub-rmq-server';

export interface BootstrapServiceHubOptions {
  serviceName: string;
  rpcQueue: string;
  legacyQueue?: string;
  durableQueues?: string[];
  enableHttp?: boolean;
  httpPort?: number | string;
  corsOrigin?: string | string[] | boolean;
  prefetchCount?: number;
}

/**
 * Canonical NestJS 10.4.22 hybrid/microservice bootstrapper (C2 / ADR-004 / ADR-006):
 * - Initializes OpenTelemetry SDK (when OTEL_ENABLED=true)
 * - Connects Split RMQ Servers:
 *   - rpcQueue (and optional legacyQueue) with noAck: true
 *   - durableQueues (*_commands_queue, *_events_queue, *_projection_queue) with noAck: false
 * - Registers each queue's ACK mode into RmqMessageSettlementService to prevent AMQP 406
 * - Wires ValidationPipe, TraceIdInterceptor, ResponseInterceptor, RmqSettlementInterceptor,
 *   RmqSettlementExceptionFilter, HmacGuard, and graceful shutdown hooks.
 */
export async function bootstrapServiceHubMicroservice(
  appModule: any,
  options: BootstrapServiceHubOptions,
): Promise<INestApplication> {
  await initServiceHubOtelSdk(options.serviceName);

  const app = await NestFactory.create(appModule, {
    bufferLogs: true,
  });

  if (process.env.STRUCTURED_LOGGER_ENABLED === 'true') {
    app.useLogger(new StructuredLogger());
  }

  if (options.enableHttp && options.corsOrigin !== undefined) {
    app.enableCors({
      origin: options.corsOrigin,
      credentials: true,
    });
  }

  const settlement = app.get(RmqMessageSettlementService, { strict: false });
  const settlementInterceptor = app.get(RmqSettlementInterceptor, { strict: false });
  const settlementFilter = app.get(RmqSettlementExceptionFilter, { strict: false });
  const hmacGuard = app.get(HmacGuard, { strict: false });

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  if (settlementFilter) {
    app.useGlobalFilters(settlementFilter);
  }

  const interceptors: any[] = [new TraceIdInterceptor(), new ResponseInterceptor()];
  if (settlementInterceptor) {
    interceptors.push(settlementInterceptor);
  }
  app.useGlobalInterceptors(...interceptors);

  if (hmacGuard) {
    app.useGlobalGuards(hmacGuard);
  }

  const connectRmqServer = (queueName: string, rmqOpts: RmqOptions, noAck: boolean) => {
    settlement?.registerQueueAckMode(queueName, noAck);
    app.connectMicroservice<MicroserviceOptions>(
      {
        strategy: new ServiceHubRmqServer(rmqOpts.options, settlement),
      },
      { inheritAppConfig: true },
    );
  };

  // 1. Bounded Sync RPC Server(s) -> noAck: true
  if (options.legacyQueue && options.legacyQueue !== options.rpcQueue) {
    connectRmqServer(options.legacyQueue, getRpcServerOptions(options.legacyQueue), true);
  }
  connectRmqServer(options.rpcQueue, getRpcServerOptions(options.rpcQueue), true);

  // 2. Durable Consumer Servers -> noAck: false
  for (const durableQueue of options.durableQueues || []) {
    connectRmqServer(
      durableQueue,
      getDurableServerOptions(durableQueue, undefined, {
        prefetchCount: options.prefetchCount,
      }),
      false,
    );
  }

  app.enableShutdownHooks();

  const onShutdown = async () => {
    await shutdownServiceHubOtelSdk();
  };
  process.once('SIGTERM', () => void onShutdown());
  process.once('SIGINT', () => void onShutdown());

  await app.startAllMicroservices();

  if (options.enableHttp) {
    const port = Number(options.httpPort || 3000);
    await app.listen(port);
  } else {
    await app.init();
  }

  return app;
}
