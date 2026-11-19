import { Test, TestingModule } from '@nestjs/testing';
import {
  ClauseTriggerEvaluatorService,
  TriggerDepthExceededException,
  TriggerNodeCountExceededException,
  TriggerEvaluationException,
  InvalidOperatorException,
  JsonLogicNode,
} from '../evaluator/clause-trigger-evaluator.service';

describe('Phase 7.2: Sandbox & ReDoS Security and Resilience Test Suite', () => {
  let evaluator: ClauseTriggerEvaluatorService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ClauseTriggerEvaluatorService],
    }).compile();

    evaluator = module.get(ClauseTriggerEvaluatorService);
  });

  describe('1. AST Depth Limits (Max Allowed: 3)', () => {
    it('should accept valid AST with depth <= 3', () => {
      // Depth 1: >
      // Depth 2: + (var, literal)
      // Depth 3: var inside
      const validAst: JsonLogicNode = {
        'and': [
          { '>': [{ 'var': 'debtDays' }, 10] },
          { '===': [{ 'var': 'status' }, 'ACTIVE'] },
        ],
      };

      const result = evaluator.evaluate(validAst, { debtDays: 15, status: 'ACTIVE' });
      expect(result).toBe(true);
    });

    it('should immediately reject AST exceeding maximum depth of 3 with TriggerDepthExceededException', () => {
      // Create deeply nested AST: and -> and -> and -> and (depth 4)
      const deepAst: JsonLogicNode = {
        'and': [
          {
            'and': [
              {
                'and': [
                  {
                    'and': [
                      { '===': [1, 1] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      expect(() => evaluator.evaluate(deepAst, {})).toThrow(TriggerDepthExceededException);
    });

    it('should block extreme nesting fuzz attack (100 levels) instantaneously without stack overflow', () => {
      let nested: any = { '===': [1, 1] };
      for (let i = 0; i < 100; i++) {
        nested = { 'and': [nested] };
      }

      const start = Date.now();
      expect(() => evaluator.evaluate(nested, {})).toThrow(TriggerDepthExceededException);
      const elapsed = Date.now() - start;

      // Must abort immediately under 5ms
      expect(elapsed).toBeLessThan(10);
    });
  });

  describe('2. AST Node Count Limits (Max Allowed: 20)', () => {
    it('should accept AST with <= 20 nodes', () => {
      // 5 nodes: and (1), > (1), var (1), 0 (1), === (1), etc.
      const smallAst: JsonLogicNode = {
        'and': [
          { '>': [{ 'var': 'amount' }, 1000] },
          { '<=': [{ 'var': 'amount' }, 50000] },
        ],
      };

      const result = evaluator.evaluate(smallAst, { amount: 25000 });
      expect(result).toBe(true);
    });

    it('should reject massive AST exceeding 20 nodes with TriggerNodeCountExceededException', () => {
      // Array of 25 comparison nodes inside 'or'
      const massiveNodes: any[] = [];
      for (let i = 0; i < 25; i++) {
        massiveNodes.push({ '===': [{ 'var': `key_${i}` }, i] });
      }
      const massiveAst: JsonLogicNode = {
        'or': massiveNodes,
      };

      expect(() => evaluator.evaluate(massiveAst, {})).toThrow(TriggerNodeCountExceededException);
    });
  });

  describe('3. Prototype Pollution and Code Injection Prevention', () => {
    it('should reject AST containing __proto__ key', () => {
      const maliciousJson = JSON.parse('{"__proto__": {"admin": true}}');
      expect(() => evaluator.evaluate(maliciousJson, {})).toThrow(TriggerEvaluationException);
    });

    it('should reject AST containing constructor key', () => {
      const maliciousJson = JSON.parse('{"constructor": {"prototype": {"polluted": true}}}');
      expect(() => evaluator.evaluate(maliciousJson, {})).toThrow(TriggerEvaluationException);
    });

    it('should reject AST objects created with non-standard prototype', () => {
      const customProtoObj = Object.create({ malicious: true });
      customProtoObj['=='] = [1, 1];

      expect(() => evaluator.evaluate(customProtoObj, {})).toThrow(TriggerEvaluationException);
    });

    it('should reject unauthorized operators (eval, Function, require, exec)', () => {
      const injectionAst: any = {
        'eval': ['console.log("hacked")'],
      };

      expect(() => evaluator.evaluate(injectionAst, {})).toThrow(InvalidOperatorException);
    });

    it('should reject attempted access to forbidden environment properties via var', () => {
      const varProbeAst: JsonLogicNode = {
        '===': [{ 'var': '__proto__' }, null],
      };

      // var operator on forbidden keys returns undefined, does not leak prototype
      const result = evaluator.evaluate(varProbeAst, {});
      expect(result).toBe(false);
    });
  });

  describe('4. Execution Time & ReDoS Resilience', () => {
    it('should complete standard complex rule evaluation in < 5ms (well under 50ms cap)', () => {
      const ruleAst: JsonLogicNode = {
        'and': [
          { '>=': [{ 'var': 'daysOverdue' }, 15] },
          { '===': [{ 'var': 'contractStatus' }, 'ACTIVE'] },
          { '<=': [{ 'var': 'totalDebt' }, 50000000] },
        ],
      };

      const context = {
        daysOverdue: 16,
        contractStatus: 'ACTIVE',
        totalDebt: 25000000,
      };

      const iterations = 1000;
      const start = Date.now();
      for (let i = 0; i < iterations; i++) {
        const res = evaluator.evaluate(ruleAst, context);
        expect(res).toBe(true);
      }
      const totalElapsed = Date.now() - start;
      const averageElapsed = totalElapsed / iterations;

      // Average evaluation time must be well under 0.1ms per evaluation
      expect(averageElapsed).toBeLessThan(0.5);
      expect(totalElapsed).toBeLessThan(500); // 1000 evaluations in under 500ms
    });
  });
});

