import { Injectable } from '@nestjs/common';
import { EventAggregateTypes, ServicesEventPatterns } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class AppointmentRemindHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_APPOINTMENT_REMIND';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const appointmentTime = inputSnapshot?.appointmentTime || now.toISOString();
    const hoursBefore = Number(inputSnapshot?.hoursBefore || 24);
    const serviceName = inputSnapshot?.serviceName || 'Dịch vụ tiện ích';
    const technicianName = inputSnapshot?.technicianName || 'Kỹ thuật viên';

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ServicesEventPatterns.APPOINTMENT_REMIND,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        serviceName,
        technicianName,
        appointmentTime,
        hoursBefore,
        remindedAt: now.toISOString(),
        message: `Nhắc lịch hẹn: Dịch vụ "${serviceName}" với ${technicianName} sẽ bắt đầu lúc ${appointmentTime} (còn ${hoursBefore} giờ). Vui lòng sắp xếp có mặt đúng hẹn.`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'APPOINTMENT_REMINDER_SENT',
      resultPayload: { reminded: true, hoursBefore, appointmentTime },
    };
  }
}

