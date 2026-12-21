import {
  ContractEventPatterns,
} from '../../constants/event.patterns';
import {
  ContractSyncEventPatterns,
  IdentitySyncEventPatterns,
} from '../../constants/cqrs-event.patterns';

export type ProjectionLifecycleStatus = 'ACTIVE' | 'RESERVED';

export interface ProjectionSubscriptionContract {
  projectionName: string;
  consumerQueue: string;
  ownerService: string;
  sourceService: string;
  status: ProjectionLifecycleStatus;
  routingKeys: string[];
}

/**
 * Single Source of Truth cho Projection Subscriptions trên servicehub.events.
 * Wave 4A kích hoạt ACTIVE cho catalog_projections & signature_projections;
 * các projection Wave 4B giữ RESERVED cho tới khi consumer sẵn sàng (Consumer-First).
 */
export const PROJECTION_REGISTRY: Record<string, ProjectionSubscriptionContract> = {
  catalog_projections: {
    projectionName: 'catalog_projections',
    consumerQueue: 'catalog_projection_queue',
    ownerService: 'catalog-service',
    sourceService: 'identity-service|contract-service',
    status: 'ACTIVE',
    routingKeys: [
      ContractEventPatterns.ACTIVATED,
      ContractEventPatterns.CANCELLED,
      ContractEventPatterns.TERMINATED,
      ContractEventPatterns.EXPIRED,
      ContractEventPatterns.RESTRICTION_LIFTED,
      IdentitySyncEventPatterns.PROVIDER_SYNCED,
      IdentitySyncEventPatterns.USER_DISPLAY_SYNCED,
      IdentitySyncEventPatterns.PII_ERASED,
      ContractSyncEventPatterns.RESTRICTION_SYNCED,
    ],
  },
  signature_projections: {
    projectionName: 'signature_projections',
    consumerQueue: 'signature_projection_queue',
    ownerService: 'signature-service',
    sourceService: 'contract-service',
    status: 'ACTIVE',
    routingKeys: [
      ContractEventPatterns.SENT_FOR_SIGNING,
      ContractEventPatterns.CANCELLED,
      ContractSyncEventPatterns.FILE_SYNCED,
    ],
  },
  contract_projections: {
    projectionName: 'contract_projections',
    consumerQueue: 'contract_projection_queue',
    ownerService: 'contract-service',
    sourceService: 'identity-service|catalog-service|billing-service|signature-service',
    status: 'RESERVED',
    routingKeys: ['billing.invoice_issued.v1', 'billing.invoice_paid.v1'],
  },
  billing_projections: {
    projectionName: 'billing_projections',
    consumerQueue: 'billing_projection_queue',
    ownerService: 'billing-service',
    sourceService: 'contract-service|catalog-service|identity-service',
    status: 'RESERVED',
    routingKeys: ['contract.activated.v1', 'contract.cancelled.v1', 'contract.expired.v1'],
  },
  notification_projections: {
    projectionName: 'notification_projections',
    consumerQueue: 'notification_projection_queue',
    ownerService: 'notification-service',
    sourceService: 'identity-service',
    status: 'RESERVED',
    routingKeys: [],
  },
};

/**
 * Consumer-First gate: returns true only if at least one ACTIVE projection subscription
 * binds `eventType` (or explicit env override is enabled for integration testing).
 */
export function hasActiveProjectionRoute(eventType: string): boolean {
  if (process.env.CQRS_FORCE_EMIT_SYNC_EVENTS === 'true') {
    return true;
  }
  return Object.values(PROJECTION_REGISTRY).some(
    (entry) => entry.status === 'ACTIVE' && entry.routingKeys.includes(eventType),
  );
}
