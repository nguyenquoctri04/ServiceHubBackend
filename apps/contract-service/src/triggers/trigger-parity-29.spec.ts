import * as fs from 'fs';
import * as path from 'path';

const CANONICAL_29_TRIGGERS = [
  // Lifecycle (10)
  'TRIG_SIGN_EXPIRY',
  'TRIG_CONTRACT_ACTIVATE',
  'TRIG_PREPAYMENT_EXPIRY',
  'TRIG_DEPOSIT_CHECK',
  'TRIG_CHECKIN_INSPECTION_CONFIRM',
  'TRIG_EXPIRY_NOTICE_30D',
  'TRIG_EXPIRY_NOTICE_7D',
  'TRIG_CONTRACT_EXPIRE',
  'TRIG_POST_EXPIRY_GRACE',
  'TRIG_DEPOSIT_REFUND_DUE',
  // Metering & Billing (6)
  'TRIG_METER_WINDOW_OPEN',
  'TRIG_METER_SPIKE_ALERT',
  'TRIG_METER_OVERDUE_READ',
  'TRIG_PAYMENT_REMIND',
  'TRIG_PAYMENT_SUCCESS',
  'TRIG_PAYMENT_GRACE_EXCEED',
  // Services & Milestones (5)
  'TRIG_APPOINTMENT_REMIND',
  'TRIG_LATE_CANCELLATION',
  'TRIG_SILENT_ACCEPTANCE',
  'TRIG_WARRANTY_EXPIRY',
  'TRIG_CHANGE_ORDER_EXPIRY',
  // Compliance & Security (8)
  'TRIG_PAYMENT_CRITICAL',
  'TRIG_APPEAL_WINDOW_EXPIRE',
  'TRIG_RESTRICTION_AUTO_LIFT',
  'TRIG_APPEAL_RESOLVED',
  'TRIG_COMPLIANCE_WARN',
  'TRIG_COMPLIANCE_LOCK',
  'TRIG_PII_RETENTION_PURGE',
  'TRIG_INTEGRITY_TAMPER',
] as const;

const UNSCHEDULED_LEGACY_TRIGGERS = new Set<string>(['TRIG_DEPOSIT_REFUND_DUE']);

const ACTIVE_28_TRIGGERS = CANONICAL_29_TRIGGERS.filter(
  (code) => !UNSCHEDULED_LEGACY_TRIGGERS.has(code),
);

describe('Canonical 29 Triggers Cross-Verification (Handlers <-> TriggersModule <-> seed.ts <-> Scanner/Consumers)', () => {
  const rootDir = path.resolve(__dirname, '..', '..'); // apps/contract-service
  const triggersDir = __dirname;

  function walkHandlerFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...walkHandlerFiles(full));
      } else if (entry.name.endsWith('.handler.ts')) {
        out.push(full);
      }
    }
    return out;
  }

  it('has exact parity between CANONICAL_29_TRIGGERS and *.handler.ts triggerCode declarations', () => {
    const handlerFiles = walkHandlerFiles(path.join(triggersDir, 'handlers'));
    const discoveredCodes = new Set<string>();

    for (const file of handlerFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const match = content.match(/readonly\s+triggerCode\s*=\s*['"]([A-Z0-9_]+)['"]/);
      expect(match).toBeTruthy();
      if (match) discoveredCodes.add(match[1]);
    }

    expect(Array.from(discoveredCodes).sort()).toEqual([...CANONICAL_29_TRIGGERS].sort());
    expect(discoveredCodes.size).toBe(29);
  });

  it('registers all active trigger handler classes in TriggersModule and TriggerHandlerRegistry', () => {
    const moduleSrc = fs.readFileSync(path.join(triggersDir, 'triggers.module.ts'), 'utf8');
    const handlerFiles = walkHandlerFiles(path.join(triggersDir, 'handlers'));

    for (const file of handlerFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const codeMatch = content.match(/readonly\s+triggerCode\s*=\s*['"]([A-Z0-9_]+)['"]/);
      if (codeMatch && UNSCHEDULED_LEGACY_TRIGGERS.has(codeMatch[1])) {
        continue;
      }
      const classMatch = content.match(/export\s+class\s+(\w+Handler)\b/);
      expect(classMatch).toBeTruthy();
      if (classMatch) {
        expect(moduleSrc).toContain(classMatch[1]);
      }
    }
  });

  it('seeds all 29 canonical triggers in contract-service/prisma/seed.ts', () => {
    const seedSrc = fs.readFileSync(path.join(rootDir, 'prisma', 'seed.ts'), 'utf8');
    const seededCodes = new Set(Array.from(seedSrc.matchAll(/code:\s*"(TRIG_[A-Z0-9_]+)"/g)).map((m) => m[1]));

    for (const code of CANONICAL_29_TRIGGERS) {
      expect(seededCodes.has(code)).toBe(true);
    }
    expect(seededCodes.size).toBe(29);
  });

  it('wires scheduled/event triggers across TriggerScheduleScannerWorker, TriggerEventsService, and CursorTriggerSchedulerWorker', () => {
    const scannerSrc = fs.readFileSync(
      path.join(triggersDir, 'scheduler', 'trigger-schedule-scanner.worker.ts'),
      'utf8',
    );
    const consumerSrc = fs.readFileSync(
      path.join(triggersDir, 'consumers', 'trigger-events.service.ts'),
      'utf8',
    );
    const schedulerSrc = fs.readFileSync(
      path.join(triggersDir, 'scheduler', 'cursor-trigger-scheduler.worker.ts'),
      'utf8',
    );

    const combined = `${scannerSrc}\n${consumerSrc}\n${schedulerSrc}`;
    for (const code of ACTIVE_28_TRIGGERS) {
      expect(combined).toContain(code);
    }
  });
});

