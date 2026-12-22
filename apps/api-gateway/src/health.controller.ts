import { Controller, Get, Inject } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { SkipThrottle } from '@nestjs/throttler';

@SkipThrottle()
@Controller('health')
export class HealthController {
  private readonly dependencies: Array<[string, ClientProxy]>;

  constructor(
    @Inject('IDENTITY_SERVICE') identity: ClientProxy,
    @Inject('CATALOG_SERVICE') catalog: ClientProxy,
    @Inject('CONTRACT_SERVICE') contract: ClientProxy,
    @Inject('SIGNATURE_SERVICE') signature: ClientProxy,
    @Inject('BILLING_SERVICE') billing: ClientProxy,
    @Inject('NOTIFICATION_SERVICE') notification: ClientProxy,
    @Inject('AUDIT_SERVICE') audit: ClientProxy,
  ) {
    this.dependencies = [
      ['identity', identity],
      ['catalog', catalog],
      ['contract', contract],
      ['signature', signature],
      ['billing', billing],
      ['notification', notification],
      ['audit', audit],
    ];
  }

  @Get('live')
  live() {
    return this.baseHealth('live');
  }

  /** Gateway readiness is independent of optional downstream dependencies. */
  @Get('ready')
  ready() {
    return this.baseHealth('ready');
  }

  @Get('dependencies')
  dependencyStatus() {
    return {
      service: 'api-gateway',
      checkedAt: new Date().toISOString(),
      dependencies: Object.fromEntries(
        this.dependencies.map(([name, client]) => {
          const transport = client as ClientProxy & { isTransportReady?: () => boolean };
          return [name, typeof transport.isTransportReady === 'function'
            ? (transport.isTransportReady() ? 'available' : 'unavailable')
            : 'not_connected'];
        }),
      ),
    };
  }

  /** Backward-compatible health URL. */
  @Get()
  check() {
    return this.baseHealth('ready');
  }

  private baseHealth(status: 'live' | 'ready') {
    return {
      status: 'ok',
      check: status,
      service: 'api-gateway',
      uptimeSeconds: Math.floor(process.uptime()),
    };
  }
}
