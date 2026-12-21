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
 * Khởi tạo RESERVED tại C1; Track C (CQRS) kích hoạt từng projection theo Wave 4A & Wave 4B.
 */
export const PROJECTION_REGISTRY: Record<string, ProjectionSubscriptionContract> = {
  catalog_projections: {
    projectionName: 'catalog_projections',
    consumerQueue: 'catalog_projection_queue',
    ownerService: 'catalog-service',
    sourceService: 'identity-service|contract-service',
    status: 'RESERVED',
    routingKeys: ['contract.activated.v1', 'contract.cancelled.v1', 'contract.terminated.v1'],
  },
  signature_projections: {
    projectionName: 'signature_projections',
    consumerQueue: 'signature_projection_queue',
    ownerService: 'signature-service',
    sourceService: 'contract-service',
    status: 'RESERVED',
    routingKeys: ['contract.sent_for_signing.v1', 'contract.cancelled.v1'],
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
