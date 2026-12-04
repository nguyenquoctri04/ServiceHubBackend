import { TriggerClass, TriggerRiskLevel } from '@prisma/client-contract';

export interface TriggerSpecDef {
  code: string;
  name: string;
  class: TriggerClass;
  source: string;
  defaultAction: string;
  risk: TriggerRiskLevel;
}

export const CANONICAL_29_TRIGGERS: TriggerSpecDef[] = [
  // 1. LIFECYCLE
  { code: 'TRIG_SIGN_EXPIRY', name: 'Nhắc & Hủy hợp đồng chờ ký', class: TriggerClass.LIFECYCLE, source: 'cron.hourly', defaultAction: 'CANCEL_CONTRACT', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_CONTRACT_ACTIVATE', name: 'Kích hoạt hiệu lực hợp đồng', class: TriggerClass.LIFECYCLE, source: 'servicehub.signature', defaultAction: 'ACTIVATE_CONTRACT', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_PREPAYMENT_EXPIRY', name: 'Hủy đơn dịch vụ trả trước quá 2h', class: TriggerClass.LIFECYCLE, source: 'cron.minute', defaultAction: 'CANCEL_CONTRACT', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_DEPOSIT_CHECK', name: 'Đôn đốc tiền cọc giữ chỗ thuê nhà', class: TriggerClass.LIFECYCLE, source: 'cron.daily', defaultAction: 'SEND_REMINDER', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_CHECKIN_INSPECTION_CONFIRM', name: 'Xác nhận hiện trạng nhận bàn giao', class: TriggerClass.LIFECYCLE, source: 'cron.daily', defaultAction: 'CONFIRM_CHECKIN', risk: TriggerRiskLevel.LOW },
  // 2. SCHEDULING
  { code: 'TRIG_APPOINTMENT_REMIND', name: 'Nhắc lịch hẹn dịch vụ ngoài', class: TriggerClass.SCHEDULING, source: 'cron.hourly', defaultAction: 'SEND_REMINDER', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_LATE_CANCELLATION', name: 'Phạt hủy lịch sát giờ', class: TriggerClass.SCHEDULING, source: 'servicehub.catalog', defaultAction: 'ASSESS_CANCELLATION_FEE', risk: TriggerRiskLevel.LOW },
  // 3. ACCEPTANCE
  { code: 'TRIG_SILENT_ACCEPTANCE', name: 'Tự động nghiệm thu theo thời hạn', class: TriggerClass.ACCEPTANCE, source: 'cron.daily', defaultAction: 'AUTO_ACCEPT_SERVICE', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_WARRANTY_EXPIRY', name: 'Hết hạn bảo hành dịch vụ', class: TriggerClass.ACCEPTANCE, source: 'cron.daily', defaultAction: 'CLOSE_WARRANTY', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_CHANGE_ORDER_EXPIRY', name: 'Hết hạn báo giá phát sinh', class: TriggerClass.ACCEPTANCE, source: 'cron.hourly', defaultAction: 'CANCEL_CHANGE_ORDER', risk: TriggerRiskLevel.LOW },
  // 4. METERING
  { code: 'TRIG_METER_WINDOW_OPEN', name: 'Mở kỳ chốt chỉ số công tơ', class: TriggerClass.METERING, source: 'cron.daily', defaultAction: 'OPEN_METER_WINDOW', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_METER_SPIKE_ALERT', name: 'Cảnh báo tiêu thụ đột biến', class: TriggerClass.METERING, source: 'servicehub.billing', defaultAction: 'ALERT_ANOMALY', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_METER_OVERDUE_READ', name: 'Quá hạn ghi chỉ số công tơ', class: TriggerClass.METERING, source: 'cron.daily', defaultAction: 'FLAG_OVERDUE_METER', risk: TriggerRiskLevel.LOW },
  // 5. BILLING
  { code: 'TRIG_PAYMENT_REMIND', name: 'Nhắc thanh toán cước định kỳ', class: TriggerClass.BILLING, source: 'cron.daily', defaultAction: 'SEND_PAYMENT_REMINDER', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_PAYMENT_SUCCESS', name: 'Kích hoạt hợp đồng sau thanh toán', class: TriggerClass.BILLING, source: 'servicehub.billing', defaultAction: 'ACTIVATE_PAID_CONTRACT', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_PAYMENT_GRACE_EXCEED', name: 'Cảnh báo nợ & Kích hoạt Cure Period', class: TriggerClass.BILLING, source: 'cron.daily', defaultAction: 'START_CURE_PERIOD', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_PAYMENT_CRITICAL', name: 'Vi phạm nợ nghiêm trọng', class: TriggerClass.BILLING, source: 'cron.daily', defaultAction: 'CREATE_VIOLATION_CASE', risk: TriggerRiskLevel.HIGH },
  // 6. EXPIRY
  { code: 'TRIG_EXPIRY_NOTICE_30D', name: 'Thông báo hết hạn trước 30 ngày', class: TriggerClass.EXPIRY, source: 'cron.daily', defaultAction: 'PROMPT_RENEWAL', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_EXPIRY_NOTICE_7D', name: 'Nhắc lịch bàn giao phòng trước 7 ngày', class: TriggerClass.EXPIRY, source: 'cron.daily', defaultAction: 'SEND_HANDOVER_CHECKLIST', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_CONTRACT_EXPIRE', name: 'Chuyển trạng thái hết hạn hợp đồng', class: TriggerClass.EXPIRY, source: 'cron.daily', defaultAction: 'MARK_EXPIRED', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_POST_EXPIRY_GRACE', name: 'Khóa quyền tạo biên bản cọc sau 30 ngày', class: TriggerClass.EXPIRY, source: 'cron.daily', defaultAction: 'LOCK_DEPOSIT_DISPUTE', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_DEPOSIT_REFUND_DUE', name: 'Nhắc & Mở khóa hoàn trả tiền cọc', class: TriggerClass.EXPIRY, source: 'cron.daily', defaultAction: 'UNLOCK_DEPOSIT_REFUND', risk: TriggerRiskLevel.LOW },
  // 7. VIOLATION
  { code: 'TRIG_APPEAL_WINDOW_EXPIRE', name: 'Hết hạn nộp đơn khiếu nại vi phạm', class: TriggerClass.VIOLATION, source: 'cron.daily', defaultAction: 'FINALIZE_VIOLATION_DECISION', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_RESTRICTION_AUTO_LIFT', name: 'Tự động giải tỏa lệnh hạn chế', class: TriggerClass.VIOLATION, source: 'cron.hourly', defaultAction: 'LIFT_RESTRICTION', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_APPEAL_RESOLVED', name: 'Khắc phục khi khiếu nại thắng', class: TriggerClass.VIOLATION, source: 'servicehub.contract', defaultAction: 'REVERT_ACTION', risk: TriggerRiskLevel.LOW },
  // 8. COMPLIANCE
  { code: 'TRIG_COMPLIANCE_WARN', name: 'Cảnh báo giấy phép sắp hết hạn', class: TriggerClass.COMPLIANCE, source: 'cron.daily', defaultAction: 'ALERT_COMPLIANCE_EXPIRING', risk: TriggerRiskLevel.LOW },
  { code: 'TRIG_COMPLIANCE_LOCK', name: 'Đóng băng khi mất điều kiện kinh doanh', class: TriggerClass.COMPLIANCE, source: 'cron.daily', defaultAction: 'LOCK_NEW_CONTRACTS', risk: TriggerRiskLevel.HIGH },
  { code: 'TRIG_PII_RETENTION_PURGE', name: 'Xóa/Làm mờ PII sau thanh lý', class: TriggerClass.COMPLIANCE, source: 'cron.weekly', defaultAction: 'PURGE_PII_DATA', risk: TriggerRiskLevel.HIGH },
  { code: 'TRIG_INTEGRITY_TAMPER', name: 'Quét phát hiện sai lệch hash PDF', class: TriggerClass.COMPLIANCE, source: 'cron.daily', defaultAction: 'FREEZE_CONTRACT_ALERT_SECURITY', risk: TriggerRiskLevel.HIGH },
];

describe('Canonical 29 Triggers Matrix Specification Test', () => {
  it('should have exactly 29 triggers', () => {
    expect(CANONICAL_29_TRIGGERS).toHaveLength(29);
  });

  it('should ensure all trigger codes are unique', () => {
    const codes = CANONICAL_29_TRIGGERS.map((t) => t.code);
    const uniqueCodes = new Set(codes);
    expect(uniqueCodes.size).toBe(29);
  });

  it('should cover all 8 functional classes', () => {
    const classes = new Set(CANONICAL_29_TRIGGERS.map((t) => t.class));
    expect(classes.size).toBe(8);
    for (const key of Object.values(TriggerClass)) {
      expect(classes.has(key)).toBe(true);
    }
  });

  it('should only flag sensitive triggers as HIGH risk', () => {
    const highRisk = CANONICAL_29_TRIGGERS.filter((t) => t.risk === TriggerRiskLevel.HIGH);
    const highRiskCodes = highRisk.map((t) => t.code).sort();
    expect(highRiskCodes).toEqual([
      'TRIG_COMPLIANCE_LOCK',
      'TRIG_INTEGRITY_TAMPER',
      'TRIG_PAYMENT_CRITICAL',
      'TRIG_PII_RETENTION_PURGE',
    ]);
  });
});

