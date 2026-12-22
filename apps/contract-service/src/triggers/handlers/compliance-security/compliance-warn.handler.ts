import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class ComplianceWarnHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_COMPLIANCE_WARN';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const documentType = inputSnapshot?.documentType || 'Chứng chỉ hành nghề / Giấy phép kinh doanh';
    const documentNumber = inputSnapshot?.documentNumber || 'N/A';
    const expiresAt = inputSnapshot?.expiresAt || now.toISOString();
    const daysRemaining = Number(inputSnapshot?.daysRemaining || 30);
    const providerId = inputSnapshot?.providerId || contract.providerId;

    return {
      success: true,
      actionTaken: 'COMPLIANCE_WARNING_ISSUED',
      resultPayload: {
        providerId,
        documentType,
        documentNumber,
        daysRemaining,
        warned: true,
      },
    };
  }
}

