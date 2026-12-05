import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  EntityVault,
  NotificationPatterns,
  ProviderBillingPatterns,
  SecureRpcService,
  tokenizeAndPseudonymizeWithVault,
} from '@app/common';
import { ContractRagService } from './contract-rag.service';

export interface ServerToolScope {
  caseId: string;
  contractId: string;
  providerId: string;
}

export const DISPUTE_READONLY_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_contract_clause',
        description:
          'Đọc nội dung đầy đủ của các Điều hoặc Phụ lục hợp đồng cụ thể được nhắc đến trong tin nhắn nhưng chưa nằm trong Top-5 điều khoản ban đầu.',
        parameters: {
          type: 'OBJECT',
          properties: {
            clauseKeys: {
              type: 'ARRAY',
              items: { type: 'STRING' },
              description: 'Danh sách tên Điều hoặc Phụ lục cần tra cứu (ví dụ ["Điều 4", "Điều 10"]).',
            },
          },
          required: ['clauseKeys'],
        },
      },
      {
        name: 'get_older_dispute_messages',
        description:
          'Lấy thêm tối đa 30 tin nhắn cũ hơn trước thời điểm beforeTimestamp trong phòng hội thoại tranh chấp của vụ việc này.',
        parameters: {
          type: 'OBJECT',
          properties: {
            beforeTimestamp: {
              type: 'STRING',
              description: 'ISO-8601 timestamp để lùi về các tin nhắn cũ hơn.',
            },
          },
        },
      },
      {
        name: 'get_contract_billing_summary',
        description:
          'Lấy tóm tắt hóa đơn đã thanh toán, chưa thanh toán và quá hạn của hợp đồng đang tranh chấp.',
        parameters: {
          type: 'OBJECT',
          properties: {},
        },
      },
    ],
  },
];

export const DISPUTE_TOOL_CONFIG_AUTO = {
  functionCallingConfig: {
    mode: 'AUTO',
    allowedFunctionNames: [
      'get_contract_clause',
      'get_older_dispute_messages',
      'get_contract_billing_summary',
    ],
  },
};

export const DISPUTE_TOOL_CONFIG_NONE = {
  functionCallingConfig: {
    mode: 'NONE',
  },
};

@Injectable()
export class AiDisputeToolsService {
  private readonly logger = new Logger(AiDisputeToolsService.name);

  constructor(
    private readonly contractRagService: ContractRagService,
    @Inject('NOTIFICATION_SERVICE') private readonly notificationClient: ClientProxy,
    @Inject('BILLING_SERVICE') private readonly billingClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
  ) {}

  /**
   * Executes one of the 3 allowlisted read-only tools.
   * Server-side scope (`caseId`, `contractId`, `providerId`) is hard-bound from `scope`;
   * LLM arguments cannot override any tenant/object ID. All returned text passes through EntityVault.
   */
  async executeReadOnlyTool(
    toolName: string,
    args: Record<string, any> | undefined,
    scope: ServerToolScope,
    vault: EntityVault,
  ): Promise<{
    result: Record<string, unknown>;
    extraClauses: Array<{ chunkKey: string; contentChunk: string }>;
  }> {
    if (toolName === 'get_contract_clause') {
      const clauseKeys = Array.isArray(args?.clauseKeys)
        ? args.clauseKeys.map((x: unknown) => String(x)).slice(0, 8)
        : [];
      const clauses = await this.contractRagService.getClausesByKeys(
        scope.contractId,
        clauseKeys,
      );

      const tokenizedClauses = clauses.map((c) => ({
        clauseNumber: c.chunkKey,
        content: tokenizeAndPseudonymizeWithVault(c.contentChunk, vault),
      }));

      return {
        result: {
          tool: 'get_contract_clause',
          contractId: scope.contractId,
          foundCount: tokenizedClauses.length,
          clauses: tokenizedClauses,
          summary:
            tokenizedClauses.length > 0
              ? `Tìm thấy ${tokenizedClauses.length} điều khoản phù hợp trong hợp đồng.`
              : 'Không tìm thấy điều khoản khớp từ khóa yêu cầu.',
          guidance: {
            groundingRule:
              'Chỉ trích dẫn nguyên văn từ trường content; nếu không tìm thấy, phải ghi "Hợp đồng không quy định cụ thể nội dung này".',
          },
        },
        extraClauses: clauses.map((c) => ({
          chunkKey: c.chunkKey,
          contentChunk: c.contentChunk,
        })),
      };
    }

    if (toolName === 'get_older_dispute_messages') {
      const beforeTimestamp =
        typeof args?.beforeTimestamp === 'string' && args.beforeTimestamp.trim()
          ? args.beforeTimestamp.trim()
          : undefined;
      try {
        const rpcRes = await this.secureRpc.send<{
          conversationId: string | null;
          messages: any[];
        }>(
          this.notificationClient,
          { cmd: NotificationPatterns.GET_DISPUTE_MESSAGES_INTERNAL },
          {
            violationCaseId: scope.caseId,
            beforeTimestamp,
            limit: 30,
          },
          4000,
        );
        const tokenizedMessages = (rpcRes?.messages || []).map((m) => ({
          id: m.id,
          senderRole: m.senderRole,
          createdAt: m.createdAt,
          body: m.body
            ? tokenizeAndPseudonymizeWithVault(String(m.body), vault)
            : null,
        }));
        return {
          result: {
            tool: 'get_older_dispute_messages',
            caseId: scope.caseId,
            foundCount: tokenizedMessages.length,
            messages: tokenizedMessages,
            summary: `Đã truy xuất ${tokenizedMessages.length} tin nhắn lịch sử trước đó.`,
          },
          extraClauses: [],
        };
      } catch (err: any) {
        this.logger.warn(
          `Tool get_older_dispute_messages failed for case ${scope.caseId}: ${err?.message || err}`,
        );
        return {
          result: {
            caseId: scope.caseId,
            unavailable: true,
            messages: [],
          },
          extraClauses: [],
        };
      }
    }

    if (toolName === 'get_contract_billing_summary') {
      try {
        const summary = await this.secureRpc.send<Record<string, any>>(
          this.billingClient,
          { cmd: ProviderBillingPatterns.CONTRACT_BILLING_SUMMARY },
          {
            contractId: scope.contractId,
            providerId: scope.providerId,
          },
          4000,
        );
        return {
          result: {
            tool: 'get_contract_billing_summary',
            contractId: scope.contractId,
            ...summary,
            summaryText: `Hợp đồng có ${summary?.overdueCount ?? 0} hóa đơn quá hạn (${Number(summary?.totalOverdueAmount ?? 0).toLocaleString('vi-VN')} VNĐ) và ${summary?.unpaidCount ?? 0} hóa đơn chưa thanh toán.`,
          },
          extraClauses: [],
        };
      } catch (err: any) {
        this.logger.warn(
          `Tool get_contract_billing_summary failed for contract ${scope.contractId}: ${err?.message || err}`,
        );
        return {
          result: {
            contractId: scope.contractId,
            unavailable: true,
          },
          extraClauses: [],
        };
      }
    }

    return {
      result: {
        error: 'UNSUPPORTED_READONLY_TOOL',
        toolName,
      },
      extraClauses: [],
    };
  }
}
