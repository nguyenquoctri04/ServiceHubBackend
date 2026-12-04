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

    await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: 'compliance.document_expiring.v1',
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId,
        documentType,
        documentNumber,
        expiresAt,
        daysRemaining,
        warnedAt: now.toISOString(),
        message: `Cảnh báo tuân thủ: Giấy tờ "${documentType}" (Số: ${documentNumber}) sẽ hết hạn sau ${daysRemaining} ngày (vào ngày ${expiresAt}). Vui lòng cập nhật gia hạn hồ sơ để tránh bị khóa quyền tạo hợp đồng mới.`,
        executionId,
      },
    });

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

