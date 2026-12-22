import { Injectable, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { SecureRpcService } from '@app/common';

@Injectable()
export class GatewayProxyService {
  private readonly logger = new Logger(GatewayProxyService.name);

  constructor(private readonly secureRpc: SecureRpcService) {}

  async sendRead<T = any>(
    client: ClientProxy,
    pattern: string | object,
    data: any = {},
    timeoutMs: number = 15000,
  ): Promise<T> {
    try {
      return await this.secureRpc.send<T>(client, pattern, data, {
        timeoutMs,
        retryableRead: true,
        maxAttempts: 2,
      });
    } catch (err: any) {
      this.logger.error(
        `RPC Read Exception [Pattern: ${JSON.stringify(pattern)}]: ${err?.message || err}`,
        err?.stack,
      );
      const statusCode =
        err?.status || err?.statusCode || err?.response?.statusCode || HttpStatus.INTERNAL_SERVER_ERROR;
      const response =
        err?.response && typeof err.response === 'object'
          ? err.response
          : {
              statusCode,
              errorCode: err?.errorCode,
              message: err?.message || (typeof err === 'string' ? err : 'Microservice RPC Error'),
              outcome: err?.outcome,
              retryable: err?.retryable,
              retryAfterMs: err?.retryAfterMs,
            };
      throw new HttpException(response, statusCode);
    }
  }

  async send<T = any>(
    client: ClientProxy,
    pattern: string | object,
    data: any = {},
    currentUserOrTimeout?: any,
    timeoutMs: number = 15000,
  ): Promise<T> {
    const currentUser =
      typeof currentUserOrTimeout === 'number' ? undefined : currentUserOrTimeout;
    const effectiveTimeoutMs =
      typeof currentUserOrTimeout === 'number'
        ? currentUserOrTimeout
        : timeoutMs;
    const payload =
      currentUser === undefined
        ? data
        : typeof data === 'object' && data !== null && !Array.isArray(data)
          ? { ...data, currentUser }
          : { data, currentUser };

    try {
      return await this.secureRpc.send<T>(client, pattern, payload, effectiveTimeoutMs);
    } catch (err: any) {
      this.logger.error(
        `RPC Exception [Pattern: ${JSON.stringify(pattern)}]: ${err?.message || err}`,
        err?.stack,
      );
      const statusCode =
        err?.status || err?.statusCode || err?.response?.statusCode || HttpStatus.INTERNAL_SERVER_ERROR;
      const response =
        err?.response && typeof err.response === 'object'
          ? err.response
          : {
              statusCode,
              errorCode: err?.errorCode,
              message: err?.message || (typeof err === 'string' ? err : 'Microservice RPC Error'),
              outcome: err?.outcome,
              retryable: err?.retryable,
              retryAfterMs: err?.retryAfterMs,
            };
      throw new HttpException(response, statusCode);
    }
  }
}
