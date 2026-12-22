import { ContractEventPatterns, OutboxService } from '@app/common';
import { SagaOrchestratorService } from './saga-orchestrator.service';
import { PiiErasureOrchestratorService } from './pii-erasure-orchestrator.service';

const CONTRACT_ID = '11111111-1111-4111-8111-111111111111';
const FILE_ID = '22222222-2222-4222-8222-222222222222';
const PROVIDER_ID = '33333333-3333-4333-8333-333333333333';
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444';

function makeInMemorySagaPrisma() {
  const sagas = new Map<string, any>();
  const steps = new Map<string, any>();
  const contracts = new Map<string, any>();
  const files = new Map<string, any>();
  const fileSigs: any[] = [];
  const revisions = new Map<string, any>();
  const legalHolds = new Map<string, any>();
  const purgeRequests = new Map<string, any>();
  const violationCases: any[] = [];
  const outboxEvents: any[] = [];
  const outboxCommands: any[] = [];

  contracts.set(CONTRACT_ID, {
    id: CONTRACT_ID,
    contractNumber: 'HD-W5-001',
    providerId: PROVIDER_ID,
    customerId: CUSTOMER_ID,
    roomId: null,
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    status: 'PENDING_SIGNATURE',
    revision: 2,
    termsParameters: {},
    services: [],
  });
  files.set(FILE_ID, {
    id: FILE_ID,
    contractId: CONTRACT_ID,
    revision: 3,
    hashContract: 'hash-rev-3',
    pdfUrl: 'https://example.com/contract-v3.pdf',
  });

  const prisma: any = {
    $transaction: jest.fn((fn: any) => fn(prisma)),
    outboxMessage: {
      create: jest.fn(async ({ data }: any) => {
        if (data.messageKind === 'COMMAND') outboxCommands.push(data);
        else outboxEvents.push(data);
        return data;
      }),
    },
    contract: {
      findUnique: jest.fn(async ({ where }: any) => {
        const c = contracts.get(where.id);
        return c ? { ...c, files: Array.from(files.values()).filter((f) => f.contractId === c.id) } : null;
      }),
      findFirst: jest.fn(async () => null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const c = contracts.get(where.id);
        if (!c) return { count: 0 };
        if (where.status && c.status !== where.status) return { count: 0 };
        if (where.revision !== undefined && c.revision !== where.revision) return { count: 0 };
        const nextRev = data.revision?.increment ? c.revision + data.revision.increment : c.revision;
        contracts.set(c.id, { ...c, ...data, revision: nextRev });
        return { count: 1 };
      }),
    },
    contractFile: {
      findFirst: jest.fn(async ({ where }: any) => files.get(where.id) ?? null),
    },
    contractFileSignatureProjection: {
      findMany: jest.fn(async ({ where }: any) =>
        fileSigs.filter(
          (s) =>
            s.contractFileId === where.contractFileId &&
            s.documentRevision === where.documentRevision &&
            s.hashContract === where.hashContract &&
            s.verificationStatus === where.verificationStatus &&
            !s.isDeleted,
        ),
      ),
    },
    contractRevision: {
      upsert: jest.fn(async ({ where, create }: any) => {
        const key = `${where.contractId_revisionNumber.contractId}:${where.contractId_revisionNumber.revisionNumber}`;
        revisions.set(key, create);
        return create;
      }),
    },
    sagaInstance: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.id) return sagas.get(where.id) ?? null;
        if (where.sagaType_operationKey) {
          for (const s of sagas.values()) {
            if (
              s.sagaType === where.sagaType_operationKey.sagaType &&
              s.operationKey === where.sagaType_operationKey.operationKey
            ) {
              return s;
            }
          }
        }
        return null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        Array.from(sagas.values()).filter(
          (s) => where.status.in.includes(s.status) && s.deadlineAt <= where.deadlineAt.lte,
        ),
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `saga-${sagas.size + 1}`, version: 1, claimGeneration: 0n, steps: [], ...data };
        sagas.set(row.id, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const cur = sagas.get(where.id);
        const next = {
          ...cur,
          ...data,
          version: data.version?.increment ? cur.version + data.version.increment : cur.version,
        };
        sagas.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, s] of sagas.entries()) {
          if (where.id && id !== where.id) continue;
          if (where.version !== undefined && s.version !== where.version) continue;
          const next = {
            ...s,
            ...data,
            claimGeneration: data.claimGeneration?.increment
              ? BigInt(s.claimGeneration) + BigInt(data.claimGeneration.increment)
              : s.claimGeneration,
            version: data.version?.increment ? s.version + data.version.increment : s.version,
          };
          sagas.set(id, next);
          count++;
        }
        return { count };
      }),
    },
    sagaStep: {
      findUnique: jest.fn(async ({ where }: any) => {
        for (const st of steps.values()) {
          if (
            st.sagaId === where.sagaId_stepInstanceKey.sagaId &&
            st.stepInstanceKey === where.sagaId_stepInstanceKey.stepInstanceKey
          ) {
            return st;
          }
        }
        return null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `step-${steps.size + 1}`, ...data };
        steps.set(row.id, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const cur = steps.get(where.id);
        const next = {
          ...cur,
          ...data,
          attemptCount: data.attemptCount?.increment
            ? cur.attemptCount + data.attemptCount.increment
            : cur.attemptCount,
        };
        steps.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    legalHold: {
      create: jest.fn(async ({ data }: any) => {
        const hold = { id: `hold-${legalHolds.size + 1}`, ...data };
        legalHolds.set(hold.id, hold);
        return hold;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        for (const h of legalHolds.values()) {
          if (h.status !== where.status) continue;
          const scopes = where.OR || [];
          if (scopes.some((sc: any) => (sc.contractId && sc.contractId === h.contractId) || (sc.identityId && sc.identityId === h.identityId))) {
            return h;
          }
        }
        return null;
      }),
    },
    violationCase: {
      findFirst: jest.fn(async ({ where }: any) => {
        for (const vc of violationCases) {
          if (where?.contractId && vc.contractId !== where.contractId) continue;
          if (where?.status?.in && !where.status.in.includes(vc.status)) continue;
          return vc;
        }
        return null;
      }),
    },
    piiPurgeRequest: {
      create: jest.fn(async ({ data }: any) => {
        const req = { id: `purge-${purgeRequests.size + 1}`, createdAt: new Date(), ...data };
        purgeRequests.set(req.id, req);
        return req;
      }),
      findUnique: jest.fn(async ({ where }: any) => purgeRequests.get(where.id) ?? null),
      findFirst: jest.fn(async ({ where }: any) => {
        for (const r of purgeRequests.values()) {
          if (where?.contractId && r.contractId !== where.contractId) continue;
          if (where?.identityId && r.identityId !== where.identityId) continue;
          if (where?.authorizationVersion !== undefined && r.authorizationVersion !== where.authorizationVersion) continue;
          if (where?.status?.in && !where.status.in.includes(r.status)) continue;
          return r;
        }
        return null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        Array.from(purgeRequests.values()).filter(
          (r) => r.identityId === where.identityId && where.status.in.includes(r.status),
        ),
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const cur = purgeRequests.get(where.id);
        const next = { ...cur, ...data };
        purgeRequests.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, r] of purgeRequests.entries()) {
          const matchesStatus = !where.status?.in || where.status.in.includes(r.status);
          const matchesOr = (where.OR || []).some(
            (sc: any) =>
              (sc.contractId && sc.contractId === r.contractId) ||
              (sc.identityId && sc.identityId === r.identityId),
          );
          if (matchesStatus && matchesOr) {
            purgeRequests.set(id, { ...r, ...data });
            count++;
          }
        }
        return { count };
      }),
    },
  };

  const outboxService: any = {
    publishLocal: jest.fn(async (_tx: any, evt: any) => {
      outboxEvents.push(evt);
      return evt;
    }),
    enqueueEvent: jest.fn(async (_tx: any, evt: any) => {
      outboxEvents.push(evt);
      return evt;
    }),
    enqueueCommand: jest.fn(async (_tx: any, cmd: any) => {
      outboxCommands.push(cmd);
      return cmd;
    }),
  };

  return {
    prisma,
    outboxService,
    stores: { sagas, steps, contracts, files, fileSigs, revisions, legalHolds, violationCases, purgeRequests, outboxEvents, outboxCommands },
  };
}

describe('CQRS Wave 5 — Sagas & PII Erasure Orchestrator (Chaos #14, #15, #16)', () => {
  it('Chaos #14 & Signing Saga: blocks old revision/unverified signatures, activates on matching VERIFIED signatures and emits contract.signed.v1', async () => {
    const { prisma, outboxService, stores } = makeInMemorySagaPrisma();
    const orchestrator = new SagaOrchestratorService(prisma, outboxService);

    // Stale documentRevision rejected
    const staleRes = await orchestrator.executeSigningActivationSaga({
      contractId: CONTRACT_ID,
      contractFileId: FILE_ID,
      documentRevision: 2,
      hashContract: 'hash-rev-2',
    });
    expect(staleRes.activated).toBe(false);
    expect(staleRes.reason).toBe('STALE_DOCUMENT_REVISION');

    // Only PENDING or single-party signature rejected
    stores.fileSigs.push({
      contractFileId: FILE_ID,
      documentRevision: 3,
      hashContract: 'hash-rev-3',
      signerRole: 'PROVIDER',
      signerIdentityId: PROVIDER_ID,
      verificationStatus: 'VERIFIED',
      isDeleted: false,
    });
    const onePartyRes = await orchestrator.executeSigningActivationSaga({
      contractId: CONTRACT_ID,
      contractFileId: FILE_ID,
      documentRevision: 3,
      hashContract: 'hash-rev-3',
    });
    expect(onePartyRes.activated).toBe(false);
    expect(onePartyRes.reason).toBe('AWAITING_BOTH_VERIFIED_SIGNATURES');

    // Both parties VERIFIED -> activates cleanly & emits contract.signed.v1 + ACTIVATED
    stores.fileSigs.push({
      contractFileId: FILE_ID,
      documentRevision: 3,
      hashContract: 'hash-rev-3',
      signerRole: 'CUSTOMER',
      signerIdentityId: CUSTOMER_ID,
      verificationStatus: 'VERIFIED',
      isDeleted: false,
    });
    const okRes = await orchestrator.executeSigningActivationSaga({
      contractId: CONTRACT_ID,
      contractFileId: FILE_ID,
      documentRevision: 3,
      hashContract: 'hash-rev-3',
      expectedRevision: 2,
    });
    expect(okRes.activated).toBe(true);
    expect(okRes.status).toBe('ACTIVE');
    expect(stores.outboxEvents.map((e) => e.eventType)).toEqual(
      expect.arrayContaining([ContractEventPatterns.SIGNED, ContractEventPatterns.ACTIVATED]),
    );

    // Prepayment contract with attached services must transition to PENDING_PAYMENT instead of jumping to ACTIVE
    const payContractId = '44444444-4444-4444-8444-444444444444';
    const payFileId = '55555555-5555-4555-8555-555555555555';
    stores.contracts.set(payContractId, {
      id: payContractId,
      contractNumber: 'HD-PAY-1',
      providerId: PROVIDER_ID,
      customerId: CUSTOMER_ID,
      roomId: null,
      status: 'PENDING_SIGNATURE',
      revision: 1,
      startDate: new Date('2026-01-01T00:00:00.000Z'),
      signedAt: null,
      services: [{ servicePriceId: 'sp-1', quantity: 1 }],
      files: [{ id: payFileId, revision: 1, hashContract: 'hash-pay-1', pdfUrl: 'https://cdn/pay.pdf' }],
    });
    stores.files.set(payFileId, {
      id: payFileId,
      contractId: payContractId,
      revision: 1,
      hashContract: 'hash-pay-1',
      pdfUrl: 'https://cdn/pay.pdf',
    });
    stores.fileSigs.push(
      {
        contractFileId: payFileId,
        documentRevision: 1,
        hashContract: 'hash-pay-1',
        signerRole: 'PROVIDER',
        signerIdentityId: PROVIDER_ID,
        verificationStatus: 'VERIFIED',
        isDeleted: false,
      },
      {
        contractFileId: payFileId,
        documentRevision: 1,
        hashContract: 'hash-pay-1',
        signerRole: 'CUSTOMER',
        signerIdentityId: CUSTOMER_ID,
        verificationStatus: 'VERIFIED',
        isDeleted: false,
      },
    );
    const payRes = await orchestrator.executeSigningActivationSaga({
      contractId: payContractId,
      contractFileId: payFileId,
      documentRevision: 1,
      hashContract: 'hash-pay-1',
    });
    expect(payRes.activated).toBe(true);
    expect(payRes.status).toBe('PENDING_PAYMENT');
  });

  it('Chaos #15: Saga retry keeps identical commandId per stepInstanceKey; acquireLease fences with claimGeneration; Expiry Void waits for Billing reply', async () => {
    const { prisma, outboxService, stores } = makeInMemorySagaPrisma();
    const orchestrator = new SagaOrchestratorService(prisma, outboxService);

    stores.contracts.set(CONTRACT_ID, {
      ...stores.contracts.get(CONTRACT_ID),
      status: 'PENDING_PAYMENT',
    });

    const first = await orchestrator.startContractExpiryVoidSaga({
      contractId: CONTRACT_ID,
      providerId: PROVIDER_ID,
      deadlineAt: new Date().toISOString(),
    });
    const second = await orchestrator.startContractExpiryVoidSaga({
      contractId: CONTRACT_ID,
      providerId: PROVIDER_ID,
      deadlineAt: new Date().toISOString(),
    });

    expect(first.saga?.id).toBe(second.saga?.id);
    expect(first.step?.commandId).toBe(second.step?.commandId);

    const lease1 = await orchestrator.acquireLease(first.saga!.id);
    expect(lease1?.claimGeneration).toBe(1n);
    const lease2 = await orchestrator.acquireLease(first.saga!.id);
    expect(lease2).toBeNull(); // lease active

    // Contract stays PENDING_PAYMENT until Billing confirms PREPAYMENT_VOIDED
    expect(stores.contracts.get(CONTRACT_ID).status).toBe('PENDING_PAYMENT');
    const voided = await orchestrator.resolveContractExpiryVoidReply({
      sagaId: first.saga!.id,
      outcome: 'PREPAYMENT_VOIDED',
    });
    expect(voided.contractStatus).toBe('CANCELLED');
    expect(stores.contracts.get(CONTRACT_ID).status).toBe('CANCELLED');
  });

  it('Chaos #16 (PII Erasure D-05): new LegalHold revokes AUTHORIZED purge before execution; PARTIAL_FAILED never reports COMPLETED', async () => {
    const { prisma, outboxService, stores } = makeInMemorySagaPrisma();
    const orchestrator = new SagaOrchestratorService(prisma, outboxService);
    const piiOrch = new PiiErasureOrchestratorService(prisma, outboxService, orchestrator);

    const authorized = await piiOrch.requestPiiErasure({
      identityId: CUSTOMER_ID,
      contractId: CONTRACT_ID,
      requestedBy: CUSTOMER_ID,
      targetServices: ['identity-service', 'billing-service'],
    });
    expect(authorized.authorized).toBe(true);
    expect(stores.outboxCommands[0].commandType).toBe('ExecutePiiErasure');

    // LegalHold created while purge is AUTHORIZED -> MUST revoke purge immediately
    const holdRes = await piiOrch.createLegalHoldAndRevokePurges(prisma, {
      contractId: CONTRACT_ID,
      identityId: CUSTOMER_ID,
      reason: 'Tranh chấp phát sinh sau khi cấp lệnh xóa',
      issuedBy: 'admin-1',
    });
    expect(holdRes.revokedPurgeCount).toBe(1);

    const safety = await piiOrch.checkPiiSafety({
      contractId: CONTRACT_ID,
      identityId: CUSTOMER_ID,
      authorizationVersion: 1,
    });
    expect(safety.safeToPurge).toBe(false);

    // Track partial outcome -> PARTIAL_FAILED, NOT COMPLETED
    await piiOrch.recordErasureTargetOutcome({
      requestId: authorized.request.id,
      serviceName: 'identity-service',
      success: true,
    });
    const partial = await piiOrch.recordErasureTargetOutcome({
      requestId: authorized.request.id,
      serviceName: 'billing-service',
      success: false,
    });
    expect(partial.status).toBe('PARTIAL_FAILED');
  });

  it('Runtime wiring: PrepaymentExpiryHandler & PiiRetentionPurgeHandler & FinalizeContractRenewal execute via Saga orchestrators when Wave 5 tables exist', async () => {
    const { PrepaymentExpiryHandler } = require('../triggers/handlers/lifecycle/prepayment-expiry.handler');
    const { PiiRetentionPurgeHandler } = require('../triggers/handlers/compliance-security/pii-retention-purge.handler');
    const { ContractSagaCommandsController } = require('./contract-saga-commands.controller');

    const mockSagaOrch: any = {
      startContractExpiryVoidSaga: jest.fn().mockResolvedValue({ started: true, saga: { id: 'saga-exp-1' } }),
    };
    const expiryHandler = new PrepaymentExpiryHandler(undefined, undefined, mockSagaOrch);
    const expRes = await expiryHandler.execute({
      contract: {
        id: CONTRACT_ID,
        providerId: PROVIDER_ID,
        customerId: CUSTOMER_ID,
        status: 'PENDING_PAYMENT',
        signedAt: new Date('2026-01-01T00:00:00Z'),
        revision: 2,
      },
      tx: { sagaInstance: {}, outboxMessage: {} },
      now: new Date(),
      outboxService: { publishLocal: jest.fn() },
      executionId: 'exec-1',
    } as any);
    expect(expRes.actionTaken).toBe('STARTED_EXPIRY_VOID_SAGA');
    expect(mockSagaOrch.startContractExpiryVoidSaga).toHaveBeenCalledTimes(1);

    const mockPiiOrch: any = {
      requestPiiErasure: jest.fn().mockResolvedValue({ authorized: true, sagaId: 'saga-pii-1' }),
    };
    const piiHandler = new PiiRetentionPurgeHandler(mockPiiOrch);
    const piiRes = await piiHandler.execute({
      contract: { id: CONTRACT_ID, customerId: CUSTOMER_ID },
      tx: { piiPurgeRequest: {}, outboxMessage: {} },
      now: new Date(),
      outboxService: { publishLocal: jest.fn() },
      executionId: 'exec-2',
      inputSnapshot: { retentionMonths: 12 },
    } as any);
    expect(piiRes.actionTaken).toBe('PII_ERASURE_AUTHORIZED');
    expect(mockPiiOrch.requestPiiErasure).toHaveBeenCalledTimes(1);

    // FinalizeContractRenewal checks billing via secureRpc & updates WAIT -> ACTIVE + SagaInstance COMPLETED
    const txUpdated: any[] = [];
    const txOutbox: any[] = [];
    const sagaUpdates: any[] = [];
    const sagaCommandsCtrl = new ContractSagaCommandsController(
      {
        $transaction: jest.fn((fn: any) =>
          fn({
            contract: {
              updateMany: jest.fn().mockResolvedValue({ count: 1 }),
              findUnique: jest.fn().mockResolvedValue({
                id: CONTRACT_ID,
                contractNumber: 'HD-REN-1',
                providerId: PROVIDER_ID,
                customerId: CUSTOMER_ID,
                roomId: null,
                revision: 3,
                services: [],
              }),
            },
            sagaStep: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
            sagaInstance: {
              updateMany: jest.fn(async ({ data }: any) => {
                sagaUpdates.push(data);
                return { count: 1 };
              }),
            },
            inboxMessage: {},
            outboxMessage: {},
          }),
        ),
      } as any,
      {
        executeAtomic: jest.fn(async ({ handler }: any) => {
          const mockTx = {
            contract: {
              updateMany: jest.fn(async (args: any) => {
                txUpdated.push(args);
                return { count: 1 };
              }),
              findUnique: jest.fn().mockResolvedValue({
                id: CONTRACT_ID,
                contractNumber: 'HD-REN-1',
                providerId: PROVIDER_ID,
                customerId: CUSTOMER_ID,
                roomId: null,
                revision: 3,
                services: [],
              }),
            },
            sagaStep: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
            sagaInstance: {
              updateMany: jest.fn(async ({ data }: any) => {
                sagaUpdates.push(data);
                return { count: 1 };
              }),
            },
            outboxMessage: {},
          };
          await handler(mockTx);
          return { duplicate: false };
        }),
      } as any,
      mockSagaOrch,
      mockPiiOrch,
      { publishLocal: jest.fn(async (_tx: any, evt: any) => txOutbox.push(evt)) } as any,
      {} as any,
      { send: jest.fn().mockResolvedValue({ canActivate: true, cancelled: false }) } as any,
      undefined,
    );

    const renewalRes = await sagaCommandsCtrl.handleFinalizeContractRenewalCommand({
      commandId: '66666666-6666-4666-8666-666666666666',
      payload: {
        sagaId: 'saga-ren-1',
        contractId: CONTRACT_ID,
        previousContractId: '77777777-7777-4777-8777-777777777777',
      },
    });
    expect(renewalRes.canActivate).toBe(true);
    expect(txUpdated[0].data.status).toBe('ACTIVE');
    expect(txOutbox[0].eventType).toBe(ContractEventPatterns.ACTIVATED);
    expect(sagaUpdates[0].status).toBe('COMPLETED');
  });

  it('Closed-loop completion: InvoiceProvisioning & PII_ERASURE Sagas transition cleanly to COMPLETED on reply/erased events', async () => {
    const { prisma, outboxService, stores } = makeInMemorySagaPrisma();
    const orchestrator = new SagaOrchestratorService(prisma, outboxService);
    const piiOrch = new PiiErasureOrchestratorService(prisma, outboxService, orchestrator);

    // 1. Invoice Provisioning loop
    const invSaga = await orchestrator.startInvoiceProvisioningSaga({
      contractId: CONTRACT_ID,
      providerId: PROVIDER_ID,
      customerId: CUSTOMER_ID,
      commandType: 'IssueDepositInvoice',
      amount: 500_000,
      idempotencyKey: `inv-dep:${CONTRACT_ID}`,
    });
    expect(invSaga.saga.status).toBe('RUNNING');
    const resolvedInv = await orchestrator.resolveInvoiceProvisioningReply({
      sagaId: invSaga.saga.id,
      invoiceId: '88888888-8888-4888-8888-888888888888',
    });
    expect(resolvedInv.sagaStatus).toBe('COMPLETED');
    expect(stores.sagas.get(invSaga.saga.id).status).toBe('COMPLETED');

    // 2. PII Erasure loop via identity.pii_erased.v1 confirmation + idempotent re-request
    const piiAuth = await piiOrch.requestPiiErasure({
      identityId: CUSTOMER_ID,
      contractId: CONTRACT_ID,
      requestedBy: CUSTOMER_ID,
      targetServices: ['identity-service', 'contract-service'],
    });
    const dupPiiAuth = await piiOrch.requestPiiErasure({
      identityId: CUSTOMER_ID,
      contractId: CONTRACT_ID,
      requestedBy: CUSTOMER_ID,
      targetServices: ['identity-service', 'contract-service'],
    });
    expect((dupPiiAuth as any).duplicate).toBe(true);
    expect(dupPiiAuth.request.id).toBe(piiAuth.request.id);
    expect(stores.purgeRequests.size).toBe(1);

    const confirmed = await piiOrch.confirmIdentityPiiErased(CUSTOMER_ID);
    expect(confirmed).toBe(1);
    expect(stores.purgeRequests.get(piiAuth.request.id).status).toBe('COMPLETED');
    expect(stores.sagas.get(piiAuth.sagaId).status).toBe('COMPLETED');
  });

  it('PII Erasure safety gate uses Prisma ViolationCaseStatus.REPORTED and blocks open reported violations', async () => {
    const { prisma, outboxService, stores } = makeInMemorySagaPrisma();
    const orchestrator = new SagaOrchestratorService(prisma, outboxService);
    const piiOrch = new PiiErasureOrchestratorService(prisma, outboxService, orchestrator);

    stores.violationCases.push({
      id: 'vc-1',
      contractId: CONTRACT_ID,
      status: 'REPORTED',
    });

    const safety = await piiOrch.checkPiiSafety({
      contractId: CONTRACT_ID,
      identityId: CUSTOMER_ID,
    });
    expect(safety.safeToPurge).toBe(false);
    expect(safety.reason).toBe('OPEN_VIOLATION_CASE:vc-1');
    expect(prisma.violationCase.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ['REPORTED'] },
        }),
      }),
    );
  });
});
