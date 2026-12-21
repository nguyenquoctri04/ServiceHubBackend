import { AuditPatterns } from '../../constants/audit.patterns';
import { NotificationPatterns } from '../../constants/notification.patterns';

export interface OperationalEventContract {
  pattern: string;
  producer: string;
  targetQueue: string;
  deliveryMode: 'ONE_WAY_RPC';
  durableInbox: false; // D-12: Operational Events KHÔNG đi vào Durable Domain inbox_message
  legacyTopicBinding?: boolean;
}

/**
 * 2 Operational Events tách biệt khỏi 66 Domain Events (D-12).
 * Track B (Event Audit) quản lý sau C3.
 */
export const OPERATIONAL_EVENT_REGISTRY: Record<string, OperationalEventContract> = {
  [AuditPatterns.LOG]: {
    pattern: AuditPatterns.LOG,
    producer: 'api-gateway',
    targetQueue: 'audit_queue',
    deliveryMode: 'ONE_WAY_RPC',
    durableInbox: false,
  },
  [NotificationPatterns.SESSION_DISPLACED]: {
    pattern: NotificationPatterns.SESSION_DISPLACED,
    producer: 'api-gateway',
    targetQueue: 'notification_queue',
    deliveryMode: 'ONE_WAY_RPC',
    durableInbox: false,
    legacyTopicBinding: true, // Gỡ Topic binding dư thừa ở Wave 3
  },
};
