import { Injectable, Logger } from '@nestjs/common';
import { ITriggerHandler } from './trigger-handler.interface';

@Injectable()
export class TriggerHandlerRegistry {
  private readonly logger = new Logger(TriggerHandlerRegistry.name);
  private readonly handlers = new Map<string, ITriggerHandler>();

  register(handler: ITriggerHandler): void {
    if (this.handlers.has(handler.triggerCode)) {
      this.logger.warn(`Handler for trigger code ${handler.triggerCode} is already registered. Overwriting.`);
    }
    this.handlers.set(handler.triggerCode, handler);
    this.logger.debug(`Registered handler for trigger: ${handler.triggerCode}`);
  }

  get(triggerCode: string): ITriggerHandler | undefined {
    return this.handlers.get(triggerCode);
  }

  has(triggerCode: string): boolean {
    return this.handlers.has(triggerCode);
  }

  getAllRegisteredCodes(): string[] {
    return Array.from(this.handlers.keys());
  }
}

