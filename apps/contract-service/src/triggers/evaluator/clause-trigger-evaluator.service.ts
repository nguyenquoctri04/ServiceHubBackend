import { Injectable, Logger } from '@nestjs/common';

export class TriggerEvaluationException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TriggerEvaluationException';
  }
}

export class TriggerDepthExceededException extends TriggerEvaluationException {
  constructor(depth: number, maxDepth: number) {
    super(`AST depth of ${depth} exceeds maximum allowed depth of ${maxDepth}`);
    this.name = 'TriggerDepthExceededException';
  }
}

export class TriggerNodeCountExceededException extends TriggerEvaluationException {
  constructor(nodes: number, maxNodes: number) {
    super(`AST node count of ${nodes} exceeds maximum allowed node count of ${maxNodes}`);
    this.name = 'TriggerNodeCountExceededException';
  }
}

export class TriggerEvaluationTimeoutException extends TriggerEvaluationException {
  constructor(elapsedMs: number, maxMs: number) {
    super(`Evaluation timed out after ${elapsedMs}ms (max allowed: ${maxMs}ms)`);
    this.name = 'TriggerEvaluationTimeoutException';
  }
}

export class InvalidOperatorException extends TriggerEvaluationException {
  constructor(operator: string) {
    super(`Operator '${operator}' is not in the allowed operator whitelist`);
    this.name = 'InvalidOperatorException';
  }
}

export type JsonLogicPrimitive = string | number | boolean | null;
export type JsonLogicNode = JsonLogicPrimitive | { [operator: string]: any } | JsonLogicNode[];

@Injectable()
export class ClauseTriggerEvaluatorService {
  private readonly logger = new Logger(ClauseTriggerEvaluatorService.name);

  public static readonly MAX_DEPTH = 3;
  public static readonly MAX_NODES = 20;
  public static readonly TIMEOUT_MS = 50;

  private readonly allowedOperators = new Set<string>([
    '==',
    '===',
    '!=',
    '!==',
    '>',
    '<',
    '>=',
    '<=',
    'and',
    'or',
    '!',
    'not',
    'in',
    'var',
  ]);

  private readonly forbiddenKeys = new Set<string>(['__proto__', 'constructor', 'prototype']);

  /**
   * Đánh giá cây điều kiện AST trên dữ cảnh ngữ cảnh (context facts)
   */
  public evaluate(ast: JsonLogicNode, context: Record<string, any> = {}): boolean {
    const startTime = Date.now();

    // 1. Kiểm tra cấu trúc AST, độ sâu logic lồng nhau, số lượng node và chặn Prototype Pollution
    const nodeCounter = { count: 0 };
    this.validateAstStructure(ast, 1, nodeCounter);

    // 2. Thực thi đánh giá tất định
    const result = this.evalNode(ast, context, startTime);
    return Boolean(result);
  }

  private validateAstStructure(
    node: JsonLogicNode,
    currentLogicDepth: number,
    counter: { count: number },
  ): void {
    counter.count++;
    if (counter.count > ClauseTriggerEvaluatorService.MAX_NODES) {
      throw new TriggerNodeCountExceededException(
        counter.count,
        ClauseTriggerEvaluatorService.MAX_NODES,
      );
    }

    if (currentLogicDepth > ClauseTriggerEvaluatorService.MAX_DEPTH) {
      throw new TriggerDepthExceededException(
        currentLogicDepth,
        ClauseTriggerEvaluatorService.MAX_DEPTH,
      );
    }

    if (node === null || typeof node !== 'object') {
      return;
    }

    // Chặn đối tượng có prototype bị thay đổi
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
      throw new TriggerEvaluationException('Forbidden prototype detected in condition AST');
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        this.validateAstStructure(item, currentLogicDepth, counter);
      }
      return;
    }

    // Kiểm tra tất cả properties bao gồm non-enumerable
    const ownProps = Object.getOwnPropertyNames(node);
    for (const prop of ownProps) {
      if (this.forbiddenKeys.has(prop)) {
        throw new TriggerEvaluationException(`Forbidden key '${prop}' detected in condition AST`);
      }
    }

    if (ownProps.length > 0) {
      const op = ownProps[0];
      if (!this.allowedOperators.has(op)) {
        throw new InvalidOperatorException(op);
      }
      const args = (node as Record<string, any>)[op];
      if (Array.isArray(args)) {
        for (const arg of args) {
          // Chỉ tăng độ sâu logic nếu tham số là một operator object con
          const isNestedOp = arg !== null && typeof arg === 'object' && !Array.isArray(arg) && Object.keys(arg).length > 0;
          this.validateAstStructure(arg, isNestedOp ? currentLogicDepth + 1 : currentLogicDepth, counter);
        }
      } else if (args !== null && typeof args === 'object') {
        this.validateAstStructure(args, currentLogicDepth + 1, counter);
      }
    }
  }

  private evalNode(
    node: JsonLogicNode,
    context: Record<string, any>,
    startTime: number,
  ): any {
    const elapsed = Date.now() - startTime;
    if (elapsed > ClauseTriggerEvaluatorService.TIMEOUT_MS) {
      throw new TriggerEvaluationTimeoutException(
        elapsed,
        ClauseTriggerEvaluatorService.TIMEOUT_MS,
      );
    }

    // Primitive values
    if (node === null || typeof node !== 'object') {
      return node;
    }

    // Array of nodes
    if (Array.isArray(node)) {
      return node.map((item) => this.evalNode(item, context, startTime));
    }

    // Operator key
    const keys = Object.keys(node);
    if (keys.length === 0) {
      return {};
    }

    const operator = keys[0];
    if (!this.allowedOperators.has(operator)) {
      throw new InvalidOperatorException(operator);
    }

    const args = (node as Record<string, any>)[operator];

    switch (operator) {
      case 'var':
        return this.resolveVar(args, context);

      case '==': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return a == b;
      }

      case '===': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return a === b;
      }

      case '!=': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return a != b;
      }

      case '!==': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return a !== b;
      }

      case '>': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return Number(a) > Number(b);
      }

      case '<': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return Number(a) < Number(b);
      }

      case '>=': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return Number(a) >= Number(b);
      }

      case '<=': {
        const [a, b] = this.resolveArgs(args, context, startTime);
        return Number(a) <= Number(b);
      }

      case 'and': {
        const list = Array.isArray(args) ? args : [args];
        for (const item of list) {
          const val = this.evalNode(item, context, startTime);
          if (!val) return false;
        }
        return true;
      }

      case 'or': {
        const list = Array.isArray(args) ? args : [args];
        for (const item of list) {
          const val = this.evalNode(item, context, startTime);
          if (val) return true;
        }
        return false;
      }

      case '!':
      case 'not': {
        const target = Array.isArray(args) ? args[0] : args;
        return !this.evalNode(target, context, startTime);
      }

      case 'in': {
        const [item, collection] = this.resolveArgs(args, context, startTime);
        if (Array.isArray(collection)) {
          return collection.includes(item);
        }
        if (typeof collection === 'string') {
          return collection.includes(String(item));
        }
        return false;
      }

      default:
        throw new InvalidOperatorException(operator);
    }
  }

  private resolveArgs(
    args: any,
    context: Record<string, any>,
    startTime: number,
  ): [any, any] {
    if (!Array.isArray(args)) {
      return [this.evalNode(args, context, startTime), undefined];
    }
    const a = this.evalNode(args[0], context, startTime);
    const b = this.evalNode(args[1], context, startTime);
    return [a, b];
  }

  private resolveVar(path: any, context: Record<string, any>): any {
    if (typeof path !== 'string' || !path.trim()) {
      return undefined;
    }
    const parts = path.split('.');
    let current: any = context;
    for (const part of parts) {
      if (this.forbiddenKeys.has(part)) {
        return undefined;
      }
      if (current === null || current === undefined) {
        return undefined;
      }
      current = current[part];
    }
    return current;
  }
}