export const NOTIFICATION_CONSUMERS = {
  DOMAIN_EVENT: 'notification-domain-event-consumer',
  VIOLATION_CASE_RESOLVED: 'notification-violation-case-resolved-consumer',
  DISPATCH_IN_APP_CMD: 'notification-dispatch-in-app-cmd',
  OPEN_DISPUTE_CMD: 'notification-open-dispute-cmd',
  CLOSE_DISPUTE_CMD: 'notification-close-dispute-cmd',
} as const;

export const NOTIFICATION_AGGREGATE_TYPES = {
  NOTIFICATION: 'Notification',
  VIOLATION_CASE: 'ViolationCase',
} as const;

export const NOTIFICATION_LEASED_PAYLOAD_KIND = {
  DOMAIN_EVENT: 'DOMAIN_EVENT',
  IN_APP_COMMAND: 'IN_APP_COMMAND',
} as const;

import { ServiceEventSources } from '@app/common';

export const NOTIFICATION_MESSAGE_SOURCES = {
  INTERNAL: ServiceEventSources.UNKNOWN,
  CONTRACT: ServiceEventSources.CONTRACT,
  BROKER: ServiceEventSources.BROKER,
} as const;

export const NOTIFICATION_ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeNotificationInboxUuid(rawId: unknown): string {
  const value = String(rawId || '');
  return UUID_REGEX.test(value) ? value : NOTIFICATION_ZERO_UUID;
}
