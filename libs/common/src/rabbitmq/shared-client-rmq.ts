import { ServiceUnavailableException } from '@nestjs/common';
import { ClientRMQ, ReadPacket, WritePacket } from '@nestjs/microservices';
import * as amqp from 'amqp-connection-manager';
import { defer, of, Observable } from 'rxjs';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

let globalAmqpConnection: amqp.AmqpConnectionManager | null = null;
const MAX_CHANNEL_PENDING_MESSAGES = 64;

export class SyncRpcNotExecutedError extends ServiceUnavailableException {
  public readonly outcome = 'NOT_EXECUTED' as const;
  public readonly errorCode = ServiceHubErrorCode.NOT_EXECUTED;

  constructor(message = 'RabbitMQ channel unavailable before RPC dispatch') {
    super({
      statusCode: 503,
      errorCode: ServiceHubErrorCode.NOT_EXECUTED,
      message,
      outcome: 'NOT_EXECUTED',
      retryable: true,
      retryAfterMs: 2000,
    });
  }
}

export class SharedClientRMQ extends ClientRMQ {
  public createClient(): amqp.AmqpConnectionManager {
    if (!globalAmqpConnection) {
      const socketOptions = this.getOptionsProp(this.options, 'socketOptions');
      globalAmqpConnection = amqp.connect(this.urls, socketOptions);
    }
    return globalAmqpConnection;
  }

  /**
   * Ensures ChannelWrapper._settingUp completes before connect() resolves to callers,
   * preventing synchronous Promise.all() bursts from piling into _messages during setup microtasks.
   */
  public override async connect(): Promise<any> {
    const result = await super.connect();
    const ch: any = this.channel;
    if (ch?._settingUp && typeof ch._settingUp.then === 'function') {
      await ch._settingUp.catch(() => undefined);
    }
    return result;
  }

  /**
   * Checks whether an active AMQP connection & underlying ConfirmChannel exist
   * AND the ChannelWrapper internal RAM buffer is below saturation (blocking unbounded _messages growth).
   */
  public isTransportReady(): boolean {
    const conn: any = this.client;
    const ch: any = this.channel;
    if (!conn || typeof conn.isConnected !== 'function' || !conn.isConnected()) {
      return false;
    }
    if (!ch) {
      return false;
    }
    const rawChannel = ch._channel || ch.channel;
    if (!rawChannel) {
      return false;
    }
    if (typeof ch.queueLength === 'function' && ch.queueLength() >= MAX_CHANNEL_PENDING_MESSAGES) {
      return false;
    }
    return true;
  }

  /**
   * Non-buffering Sync RPC publish guard (T21, T22, T23):
   * Rejects fail-fast with 503 NOT_EXECUTED BEFORE enqueueing into ChannelWrapper._messages RAM buffer.
   */
  protected override publish(
    message: ReadPacket,
    callback: (packet: WritePacket) => any,
  ): () => void {
    if (!this.isTransportReady()) {
      callback({
        err: new SyncRpcNotExecutedError(
          'RabbitMQ transport unavailable or reconnecting before RPC publish',
        ),
        isDisposed: true,
      });
      return () => undefined;
    }

    try {
      return super.publish(message, callback);
    } catch (err: any) {
      callback({
        err: err instanceof SyncRpcNotExecutedError ? err : {
          statusCode: 503,
          errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN,
          message: err?.message || 'RPC publish failed with unknown outcome',
          outcome: 'UNKNOWN',
          retryable: false,
        },
        isDisposed: true,
      });
      return () => undefined;
    }
  }

  protected override connect$(
    instance: any,
    errorEvent?: string,
    connectEvent?: string,
  ): Observable<any> {
    return defer(() => {
      if (instance && typeof instance.isConnected === 'function' && instance.isConnected()) {
        return of({ connection: instance });
      }
      return super.connect$(instance, errorEvent, connectEvent);
    });
  }

  public override close(): void {
    if (this.channel) {
      void this.channel.close();
      this.channel = null;
    }
    this.client = null;
  }
}
