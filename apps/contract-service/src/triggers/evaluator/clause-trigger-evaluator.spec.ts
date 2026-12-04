import {
  ClauseTriggerEvaluatorService,
  TriggerDepthExceededException,
  TriggerNodeCountExceededException,
  InvalidOperatorException,
  TriggerEvaluationException,
} from './clause-trigger-evaluator.service';

describe('ClauseTriggerEvaluatorService', () => {
  let evaluator: ClauseTriggerEvaluatorService;

  beforeEach(() => {
    evaluator = new ClauseTriggerEvaluatorService();
  });

  describe('Standard Operator Evaluation', () => {
    it('should evaluate equality with var lookup correctly', () => {
      const ast = { '==': [{ var: 'status' }, 'PENDING_SIGNATURE'] };
      expect(evaluator.evaluate(ast, { status: 'PENDING_SIGNATURE' })).toBe(true);
      expect(evaluator.evaluate(ast, { status: 'ACTIVE' })).toBe(false);
    });

    it('should evaluate numeric comparisons correctly (e.g. TRIG_PAYMENT_CRITICAL >= 15 days)', () => {
      const ast = { '>=': [{ var: 'daysOverdue' }, 15] };
      expect(evaluator.evaluate(ast, { daysOverdue: 15 })).toBe(true);
      expect(evaluator.evaluate(ast, { daysOverdue: 20 })).toBe(true);
      expect(evaluator.evaluate(ast, { daysOverdue: 14 })).toBe(false);
    });

    it('should evaluate logical AND expression', () => {
      const ast = {
        and: [
          { '==': [{ var: 'status' }, 'ACTIVE'] },
          { '>=': [{ var: 'currentUsage' }, 200] },
        ],
      };
      expect(evaluator.evaluate(ast, { status: 'ACTIVE', currentUsage: 250 })).toBe(true);
      expect(evaluator.evaluate(ast, { status: 'ACTIVE', currentUsage: 150 })).toBe(false);
      expect(evaluator.evaluate(ast, { status: 'EXPIRED', currentUsage: 250 })).toBe(false);
    });

    it('should evaluate logical OR and NOT expression', () => {
      const ast = {
        or: [
          { '==': [{ var: 'status' }, 'PENDING_PAYMENT'] },
          { '!': [{ var: 'isSigned' }] },
        ],
      };
      expect(evaluator.evaluate(ast, { status: 'PENDING_PAYMENT', isSigned: true })).toBe(true);
      expect(evaluator.evaluate(ast, { status: 'ACTIVE', isSigned: false })).toBe(true);
      expect(evaluator.evaluate(ast, { status: 'ACTIVE', isSigned: true })).toBe(false);
    });

    it('should evaluate array membership using "in"', () => {
      const ast = {
        in: [{ var: 'contractStatus' }, ['ACTIVE', 'EXPIRED', 'PENDING_PAYMENT']],
      };
      expect(evaluator.evaluate(ast, { contractStatus: 'ACTIVE' })).toBe(true);
      expect(evaluator.evaluate(ast, { contractStatus: 'CANCELLED' })).toBe(false);
    });

    it('should safely resolve nested object paths', () => {
      const ast = { '>': [{ var: 'invoice.amount' }, 1000000] };
      expect(evaluator.evaluate(ast, { invoice: { amount: 2000000 } })).toBe(true);
      expect(evaluator.evaluate(ast, { invoice: { amount: 500000 } })).toBe(false);
      expect(evaluator.evaluate(ast, {})).toBe(false);
    });
  });

  describe('Strict Sandbox & Security Guardrails', () => {
    it('should reject unwhitelisted operators with InvalidOperatorException', () => {
      const maliciousAst = { eval: 'console.log("hacked")' };
      expect(() => evaluator.evaluate(maliciousAst as any, {})).toThrow(InvalidOperatorException);
    });

    it('should reject ASTs exceeding maximum depth of 3 levels', () => {
      // Depth 4 AST
      const deepAst = {
        and: [
          {
            or: [
              {
                and: [
                  { '==': [{ var: 'a' }, 1] },
                ],
              },
            ],
          },
        ],
      };
      expect(() => evaluator.evaluate(deepAst, { a: 1 })).toThrow(TriggerDepthExceededException);
    });

    it('should reject ASTs exceeding maximum node count of 20 nodes', () => {
      const manyNodesAst = {
        and: Array.from({ length: 25 }, (_, i) => ({
          '==': [{ var: `field_${i}` }, i],
        })),
      };
      expect(() => evaluator.evaluate(manyNodesAst, {})).toThrow(TriggerNodeCountExceededException);
    });

    it('should block prototype pollution attempts', () => {
      const pollutionAst = {
        '==': [{ var: '__proto__.polluted' }, 'yes'],
      };
      expect(evaluator.evaluate(pollutionAst, {})).toBe(false);

      const objectPollutionAst = JSON.parse('{"__proto__": {"==": [1, 1]}}');
      expect(() => evaluator.evaluate(objectPollutionAst, {})).toThrow(
        TriggerEvaluationException,
      );
    });
  });
});
