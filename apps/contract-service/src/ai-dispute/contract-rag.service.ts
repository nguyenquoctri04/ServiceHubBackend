import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { Prisma } from '@prisma/client-contract';
import * as crypto from 'crypto';
import {
  createEntityVault,
  EntityVault,
  extractGeminiCandidateText,
  GeminiSharedClientService,
  hydrateObjectWithVault,
  normalizeVietnamese,
  parseGeminiJsonOutput,
  preSeedEntityVault,
  RedisService,
  StructuredLogger,
  tokenizeAndPseudonymizeWithVault,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  AI_COPILOT_DISCLAIMER,
  ContractAiAskLlmOutputSchema,
  ContractAiAskResponseDto,
  verifyClauseCitationsGrounded,
} from './dto/dispute-dossier.dto';
import { CONTRACT_QA_SYSTEM_INSTRUCTION } from './prompts/dispute-prompts';

export interface ContractClauseChunk {
  chunkKey: string;
  normalizedKey: string;
  contentChunk: string;
  normalizedChunk: string;
  rank?: number;
}

export interface ContractRetrievalResult {
  chunks: ContractClauseChunk[];
  toc: string[];
  totalEstimatedTokens: number;
  isFullContract: boolean;
  revision: number;
}

const MAX_CHUNK_CHARS = 1800;
const CHUNK_OVERLAP_CHARS = 200;

const VIETNAMESE_STOPWORDS = new Set([
  'co', 'duoc', 'khong', 'la', 'thi', 'nhu', 'the', 'nao', 'bao', 'nhieu',
  'khach', 'thue', 'chu', 'nha', 'cho', 'hoi', 'ben', 'cua', 'va', 'hay',
  'hoac', 'khi', 'neu', 'bi', 've', 'tai', 'trong', 'tren', 'duoi', 'nay',
  'kia', 'do', 'voi', 'de', 'ma', 'cac', 'nhung', 'mot', 'nhieu', 'ai',
  'gi', 'sao', 'chua', 'dau', 'may', 'tu', 'den', 'ra', 'vao', 'len', 'xuong',
  'se', 'da', 'dang', 'phai', 'can', 'nen', 'xin', 'vui', 'long', 'biet',
  'xem', 'theo', 'quy', 'dinh', 'hop', 'dong', 'dieu', 'khoan', 'toi', 'minh',
  'ban', 'chung', 'ta', 'ho', 'a', 'b', 'c', 'o', 'bi', 'boi', 'vi',
]);

const LEGAL_SYNONYM_GROUPS: Array<{ triggers: string[]; expansions: string[] }> = [
  { triggers: ['thu', 'cung', 'cho', 'meo'], expansions: ['dong', 'vat', 'nuoi'] },
  { triggers: ['coc'], expansions: ['dat', 'coc'] },
  { triggers: ['cham', 'dut', 'huy', 'nghi'], expansions: ['cham', 'dut', 'huy', 'thanh', 'ly'] },
  { triggers: ['sua', 'hong', 'hu', 'nut', 'ro', 'ri'], expansions: ['sua', 'chua', 'bao', 'tri', 'khac', 'phuc', 'hu', 'hai'] },
  { triggers: ['phat', 'den'], expansions: ['phat', 'boi', 'thuong'] },
  { triggers: ['tre', 'no', 'muon'], expansions: ['tre', 'cham', 'qua', 'han', 'no'] },
  { triggers: ['on'], expansions: ['on', 'ao', 'trat', 'tu'] },
];

/**
 * Strips Vietnamese stopwords, expands common legal synonyms, and builds a safe PostgreSQL OR tsquery (`kw1 | kw2 | ...`).
 */
export function buildVietnameseOrTsQuery(rawQuery: string): {
  keywords: string[];
  tsQuery: string;
} {
  const normalized = normalizeVietnamese(rawQuery || '');
  const rawTokens = normalized
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  const filtered = rawTokens.filter((t) => !VIETNAMESE_STOPWORDS.has(t));
  const baseTokens = Array.from(new Set(filtered.length > 0 ? filtered : rawTokens));

  const expanded = new Set<string>(baseTokens);
  for (const group of LEGAL_SYNONYM_GROUPS) {
    const matched = group.triggers.some((t) => baseTokens.includes(t));
    if (matched) {
      for (const exp of group.expansions) {
        if (!VIETNAMESE_STOPWORDS.has(exp)) {
          expanded.add(exp);
        }
      }
    }
  }

  const unique = Array.from(expanded).slice(0, 24);

  return {
    keywords: unique,
    tsQuery: unique.join(' | '),
  };
}

/**
 * Rough token count estimator for Vietnamese contract text (~3.5 chars per token).
 */
export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

/**
 * Extracts cross-referenced clause labels like "Điều 5", "Phụ lục A", "Mục I", "Article 5" from text.
 */
export function extractCrossReferences(text: string): string[] {
  if (!text) return [];
  const refs = new Set<string>();
  const patterns = [
    /Điều\s+\d+(?:\.\d+)?/gi,
    /Phụ\s+lục\s+(?:số\s*)?[A-Z0-9]+/gi,
    /Mục\s+[IVXLC0-9]+/gi,
    /\b(?:Article|Clause)\s+\d+(?:\.\d+)?/gi,
  ];
  for (const re of patterns) {
    const matches = text.match(re) || [];
    for (const m of matches) {
      refs.add(normalizeVietnamese(m));
    }
  }
  return Array.from(refs);
}

/**
 * Splits a plain-text / markdown contract blob containing multiple "Điều X" / "Phụ lục Y" headings into sections.
 */
export function splitMarkdownContractSections(
  rawHeading: string,
  rawBody: string,
): Array<{ heading: string; body: string }> {
  const cleanBody = (rawBody || '').trim();
  if (!cleanBody) return [];

  const headingRegex =
    /(?:^|\n)(?:#{1,4}\s*)?((?:Điều\s+\d+|Phụ\s+lục\s+(?:số\s*)?[A-Z0-9]+|Mục\s+[IVXLC0-9]+|Article\s+\d+)[^\n]*)/gi;
  const matches = Array.from(cleanBody.matchAll(headingRegex));
  if (matches.length < 2) {
    return [{ heading: rawHeading, body: cleanBody }];
  }

  const sections: Array<{ heading: string; body: string }> = [];
  const firstIdx = matches[0].index ?? 0;
  if (firstIdx > 0) {
    const preamble = cleanBody.slice(0, firstIdx).trim();
    if (preamble) {
      sections.push({ heading: rawHeading, body: preamble });
    }
  }

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? cleanBody.length) : cleanBody.length;
    const fullMatch = matches[i][0];
    const titleOnly = matches[i][1].trim();
    const afterTitle = cleanBody.slice(start + fullMatch.length, end).trim();
    const bodyText = afterTitle ? `${titleOnly}\n${afterTitle}` : titleOnly;
    sections.push({
      heading: titleOnly.replace(/[:.\s]+$/, ''),
      body: bodyText,
    });
  }
  return sections;
}

/**
 * Size-bounded structure-aware sub-chunking with overlap at paragraph/sentence boundaries.
 */
export function subChunkClause(
  baseHeading: string,
  content: string,
  maxChars = MAX_CHUNK_CHARS,
  overlapChars = CHUNK_OVERLAP_CHARS,
): Array<{ chunkKey: string; contentChunk: string }> {
  const clean = (content || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) {
    return [{ chunkKey: baseHeading.slice(0, 100), contentChunk: clean }];
  }

  // Split by numbered clauses / paragraphs first
  const segments = clean
    .split(/\n+(?=(?:Khoản\s+\d+|Mục\s+[a-z0-9]+|\d+\.\s))/i)
    .flatMap((seg) => (seg.length > maxChars ? seg.split(/\n{2,}/) : [seg]))
    .map((s) => s.trim())
    .filter(Boolean);

  // If a single segment still exceeds maxChars, slice at sentence/word boundaries with overlap
  const atomicPieces: string[] = [];
  for (const seg of segments) {
    if (seg.length <= maxChars) {
      atomicPieces.push(seg);
      continue;
    }
    let cursor = 0;
    while (cursor < seg.length) {
      let end = Math.min(seg.length, cursor + maxChars);
      if (end < seg.length) {
        const windowText = seg.slice(cursor, end);
        const lastSentenceEnd = Math.max(
          windowText.lastIndexOf('. '),
          windowText.lastIndexOf('; '),
          windowText.lastIndexOf('\n'),
        );
        if (lastSentenceEnd > maxChars * 0.45) {
          end = cursor + lastSentenceEnd + 1;
        } else {
          const lastSpace = windowText.lastIndexOf(' ');
          if (lastSpace > maxChars * 0.45) {
            end = cursor + lastSpace;
          }
        }
      }
      const slice = seg.slice(cursor, end).trim();
      if (slice) atomicPieces.push(slice);
      if (end >= seg.length) break;
      const nextCursor = Math.max(cursor + 1, end - overlapChars);
      // Align nextCursor forward to a whitespace boundary to avoid splitting a word
      const spaceIdx = seg.indexOf(' ', nextCursor);
      cursor = spaceIdx !== -1 && spaceIdx < end ? spaceIdx + 1 : nextCursor;
    }
  }

  const grouped: string[] = [];
  let current = '';
  for (const piece of atomicPieces) {
    if (!current) {
      current = piece;
    } else if (current.length + 1 + piece.length <= maxChars) {
      current = `${current}\n${piece}`;
    } else {
      grouped.push(current);
      // Carry tail overlap from previous chunk when packing paragraphs
      const tail = current.slice(Math.max(0, current.length - overlapChars)).trim();
      const firstSpace = tail.indexOf(' ');
      const cleanOverlap = firstSpace > 0 ? tail.slice(firstSpace + 1) : tail;
      current =
        cleanOverlap && cleanOverlap.length + 2 + piece.length <= maxChars
          ? `${cleanOverlap}\n${piece}`
          : piece;
    }
  }
  if (current) grouped.push(current);

  if (grouped.length <= 1) {
    return [{ chunkKey: baseHeading.slice(0, 100), contentChunk: grouped[0] || clean }];
  }

  return grouped.map((partText, idx) => {
    const suffix = ` (Phần ${idx + 1}/${grouped.length})`;
    const maxBaseLen = Math.max(10, 100 - suffix.length);
    return {
      chunkKey: `${baseHeading.slice(0, maxBaseLen).trim()}${suffix}`,
      contentChunk: partText,
    };
  });
}

@Injectable()
export class ContractRagService {
  private readonly logger = new Logger(ContractRagService.name);
  private readonly structuredLogger = new StructuredLogger();
  private readonly qaCacheTtlSec = 3600;
  private readonly fullContractTokenThreshold = 4500;
  private readonly userQaRpmLimit = 3;
  private readonly inMemoryUserQaRateLimits = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly geminiClient?: GeminiSharedClientService,
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private interpolateTemplatePlaceholders(
    text: string,
    vars: Record<string, string>,
  ): string {
    if (!text || !text.includes('{{')) return text;
    return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (full, key) =>
      vars[key] !== undefined ? vars[key] : full,
    );
  }

  /**
   * Structure-aware extraction of contract clauses from ContractRevision.termsSnapshot (preferred)
   * combined with ContractTerm/Term + ContractTemplate.sections + termsParameters,
   * including markdown splitting, variable interpolation, and size-bounded overlap sub-chunking.
   */
  async extractContractChunks(contractId: string): Promise<{
    contract: {
      id: string;
      contractNumber: string;
      providerId: string;
      customerId: string;
      revision: number;
      depositAmount: number | null;
      termsParameters: Record<string, any>;
    };
    chunks: ContractClauseChunk[];
  }> {
    const contract = await this.prisma.contract.findUnique({
      where: { id: contractId },
      include: {
        revisions: {
          orderBy: { revisionNumber: 'desc' },
          take: 1,
        },
        terms: {
          include: { term: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!contract) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy hợp đồng.' });
    }

    const params =
      contract.termsParameters && typeof contract.termsParameters === 'object'
        ? (contract.termsParameters as Record<string, any>)
        : {};

    const latestRevision = contract.revisions?.[0];
    const snapshot =
      latestRevision?.termsSnapshot && typeof latestRevision.termsSnapshot === 'object'
        ? (latestRevision.termsSnapshot as Record<string, any>)
        : null;

    const effectiveParams =
      snapshot?.termsParameters && typeof snapshot.termsParameters === 'object'
        ? (snapshot.termsParameters as Record<string, any>)
        : params;
    const depositVal =
      snapshot?.depositAmount !== undefined && snapshot?.depositAmount !== null
        ? Number(snapshot.depositAmount)
        : contract.depositAmount !== null && contract.depositAmount !== undefined
          ? Number(contract.depositAmount)
          : null;

    const formatDateSafe = (d?: Date | string | null) => {
      if (!d) return 'Theo thỏa thuận';
      const dt = new Date(d);
      return Number.isNaN(dt.getTime()) ? String(d) : dt.toLocaleDateString('vi-VN');
    };
    const templateVars: Record<string, string> = {
      contract_number: contract.contractNumber || '',
      start_date: formatDateSafe(contract.startDate),
      end_date: formatDateSafe(contract.endDate),
      deposit_amount: depositVal !== null ? depositVal.toLocaleString('vi-VN') : '0',
      monthly_amount:
        typeof effectiveParams.monthlyPrice === 'number'
          ? effectiveParams.monthlyPrice.toLocaleString('vi-VN')
          : 'Theo bảng giá hợp đồng',
      deposit_refund_days: `${effectiveParams.depositRefundDays ?? 15} ngày`,
      meter_billing_day: `ngày ${effectiveParams.meterBillingDay ?? 25} hàng tháng`,
      payment_due_days: `${effectiveParams.paymentDueDays ?? 5} ngày`,
      cure_period_days: `${effectiveParams.curePeriodDays ?? 10} ngày`,
      silent_acceptance_hours: `${effectiveParams.silentAcceptanceHours ?? 48} giờ`,
      warranty_period_months: `${effectiveParams.warrantyPeriodMonths ?? 3} tháng`,
      cancellation_free_hours: `${effectiveParams.cancellationFreeHours ?? 2} giờ`,
    };

    const chunks: ContractClauseChunk[] = [];
    const seenKeys = new Set<string>();
    const seenNormalizedBodies = new Set<string>();

    const allocateUniqueKey = (candidateKey: string): string => {
      const base = candidateKey.trim().slice(0, 100) || `Điều ${chunks.length + 1}`;
      if (!seenKeys.has(base)) return base;
      let idx = 2;
      while (idx < 50) {
        const suffix = ` #${idx}`;
        const withSuffix = `${base.slice(0, 100 - suffix.length).trim()}${suffix}`;
        if (!seenKeys.has(withSuffix)) return withSuffix;
        idx++;
      }
      return `${base.slice(0, 90)} #${chunks.length + 1}`;
    };

    const pushChunk = (rawKey: string, rawContent: string) => {
      const interpolated = this.interpolateTemplatePlaceholders(
        rawContent || '',
        templateVars,
      ).trim();
      if (!interpolated) return;

      const splitSections = splitMarkdownContractSections(
        rawKey.trim() || `Điều ${chunks.length + 1}`,
        interpolated,
      );

      for (const sec of splitSections) {
        const normSecBody = normalizeVietnamese(sec.body);
        if (!normSecBody || seenNormalizedBodies.has(normSecBody)) continue;
        seenNormalizedBodies.add(normSecBody);

        const subChunks = subChunkClause(sec.heading, sec.body);
        for (const sub of subChunks) {
          const normBody = normalizeVietnamese(sub.contentChunk);
          if (!normBody) continue;
          const uniqueKey = allocateUniqueKey(sub.chunkKey);
          seenKeys.add(uniqueKey);
          chunks.push({
            chunkKey: uniqueKey,
            normalizedKey: normalizeVietnamese(uniqueKey).slice(0, 100),
            contentChunk: sub.contentChunk,
            normalizedChunk: normBody,
          });
        }
      }
    };

    let hasStructuredSections = false;

    // 1. Prefer ContractRevision.termsSnapshot (sections + terms + raw content)
    if (snapshot) {
      if (Array.isArray(snapshot.sections) && snapshot.sections.length > 0) {
        hasStructuredSections = true;
        for (let i = 0; i < snapshot.sections.length; i++) {
          const sec = snapshot.sections[i];
          const heading = sec?.heading || sec?.title || `Mục ${i + 1}`;
          const body = sec?.body || sec?.content || '';
          if (body) pushChunk(String(heading), String(body));
        }
      } else if (typeof snapshot.content === 'string' && snapshot.content.trim()) {
        hasStructuredSections = true;
        pushChunk('Nội dung hợp đồng', snapshot.content);
      }

      if (Array.isArray(snapshot.terms)) {
        for (let i = 0; i < snapshot.terms.length; i++) {
          const t = snapshot.terms[i];
          const text = typeof t === 'string' ? t : t?.term?.content || t?.content || '';
          if (text) {
            const explicitTitle =
              typeof t === 'object' && t !== null
                ? String(t?.term?.title || t?.title || '').trim()
                : '';
            const labelMatch = String(text).match(/^(Điều\s+\d+[^:.)\n]*)/i);
            const key = explicitTitle || (labelMatch ? labelMatch[1] : `Điều khoản ${i + 1}`);
            pushChunk(key, String(text));
          }
        }
      }
    }

    // 2. Supplement from ContractTemplate.sections if snapshot did not include sections
    if (!hasStructuredSections && this.prisma.contractTemplate) {
      const templateId =
        typeof effectiveParams.templateId === 'string'
          ? effectiveParams.templateId
          : undefined;
      const template = templateId
        ? await this.prisma.contractTemplate.findUnique({ where: { id: templateId } })
        : await this.prisma.contractTemplate.findFirst({
            where: {
              OR: [{ providerId: contract.providerId }, { providerId: null }],
              status: 'ACTIVE',
            },
          });

      const templateContent = template?.content as Record<string, any> | string | null;
      if (typeof templateContent === 'string' && templateContent.trim()) {
        pushChunk(template?.name || 'Mẫu hợp đồng', templateContent);
      } else if (templateContent && typeof templateContent === 'object') {
        if (Array.isArray(templateContent.sections)) {
          for (let i = 0; i < templateContent.sections.length; i++) {
            const sec = templateContent.sections[i];
            const heading = sec?.heading || sec?.title || `Mục ${i + 1}`;
            const body = sec?.body || sec?.content || '';
            if (body) pushChunk(String(heading), String(body));
          }
        } else if (typeof templateContent.body === 'string' && templateContent.body.trim()) {
          pushChunk(template?.name || 'Mẫu hợp đồng', templateContent.body);
        }
      }
    }

    // 3. Always merge any ContractTerm -> Term not already covered by snapshot.terms
    if (Array.isArray(contract.terms)) {
      for (let i = 0; i < contract.terms.length; i++) {
        const content = contract.terms[i]?.term?.content;
        if (content) {
          const labelMatch = content.match(
            /^(Điều\s+\d+[^:.\n]*|Phụ\s+lục\s+(?:số\s*)?[A-Z0-9]+[^:.\n]*)/i,
          );
          const key = labelMatch ? labelMatch[1].trim() : `Điều khoản ${i + 1}`;
          pushChunk(key, content);
        }
      }
    }

    // 4. Add structured termsParameters & deposit summary chunk (including dynamic custom keys)
    const paramLines: string[] = [];
    if (depositVal !== null && Number.isFinite(depositVal)) {
      paramLines.push(`Tiền đặt cọc bảo đảm: ${depositVal.toLocaleString('vi-VN')} VNĐ.`);
    }
    const knownParamLabels: Record<string, (v: any) => string> = {
      depositRefundDays: (v) => `Thời hạn hoàn trả tiền cọc: ${v} ngày.`,
      paymentDueDays: (v) => `Hạn thanh toán định kỳ: ${v} ngày.`,
      curePeriodDays: (v) => `Thời hạn khắc phục vi phạm (Cure Period): ${v} ngày.`,
      cancellationFreeHours: (v) => `Thời gian hủy miễn phí: ${v} giờ.`,
      warrantyPeriodMonths: (v) => `Thời hạn bảo hành dịch vụ: ${v} tháng.`,
      silentAcceptanceHours: (v) => `Thời gian chờ nghiệm thu im lặng: ${v} giờ.`,
      meterBillingDay: (v) => `Ngày chốt chỉ số điện nước hàng tháng: ngày ${v}.`,
      monthlyPrice: (v) =>
        typeof v === 'number' ? `Giá kỳ dịch vụ hàng tháng: ${v.toLocaleString('vi-VN')} VNĐ.` : '',
      isB2B: (v) => `Loại hợp đồng: ${v ? 'B2B (Thương mại)' : 'B2C (Người tiêu dùng)'}.`,
    };
    const ignoredParamKeys = new Set(['templateId']);

    for (const [k, v] of Object.entries(effectiveParams)) {
      if (v === undefined || v === null || ignoredParamKeys.has(k)) continue;
      if (knownParamLabels[k]) {
        const formatted = knownParamLabels[k](v);
        if (formatted) paramLines.push(formatted);
      } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        paramLines.push(`Tham số ${k}: ${String(v)}.`);
      }
    }
    if (paramLines.length > 0) {
      pushChunk('Thông số hợp đồng (termsParameters)', paramLines.join(' '));
    }

    return {
      contract: {
        id: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        revision: latestRevision?.revisionNumber ?? contract.revision ?? 1,
        depositAmount: depositVal,
        termsParameters: effectiveParams,
      },
      chunks,
    };
  }

  /**
   * Idempotent lazy indexing into document_vectors using createMany({ skipDuplicates: true }).
   */
  async ensureContractIndexed(contractId: string): Promise<{
    contract: {
      id: string;
      contractNumber: string;
      providerId: string;
      customerId: string;
      revision: number;
      depositAmount: number | null;
      termsParameters: Record<string, any>;
    };
    chunks: ContractClauseChunk[];
  }> {
    const extracted = await this.extractContractChunks(contractId);
    if (!extracted.chunks.length) {
      return extracted;
    }

    try {
      await this.prisma.documentVector.createMany({
        data: extracted.chunks.map((chunk) => ({
          docType: 'CONTRACT',
          refId: extracted.contract.id,
          providerId: extracted.contract.providerId,
          customerId: extracted.contract.customerId,
          revision: extracted.contract.revision,
          chunkKey: chunk.chunkKey,
          normalizedKey: chunk.normalizedKey,
          contentChunk: chunk.contentChunk,
          normalizedChunk: chunk.normalizedChunk,
        })),
        skipDuplicates: true,
      });
    } catch (err: any) {
      this.logger.warn(
        `Lazy index createMany warning for contract ${contractId}: ${err?.message || err}`,
      );
    }

    return extracted;
  }

  /**
   * Retrieves relevant contract clauses using PostgreSQL tsvector ('simple' on normalized text)
   * with stopword-stripped OR ranking, cross-reference expansion, and TOC fallback.
   * Enforces strict tenant/object BOLA filtering at SQL level.
   */
  async retrieveClauses(params: {
    contractId: string;
    query: string;
    role: 'ADMIN' | 'PROVIDER' | 'CUSTOMER';
    scopeActorId?: string;
    limit?: number;
  }): Promise<ContractRetrievalResult> {
    const { contract, chunks: allChunks } = await this.ensureContractIndexed(
      params.contractId,
    );

    const toc = allChunks.map((c) => c.chunkKey);
    const totalChars = allChunks.reduce(
      (sum, c) => sum + c.chunkKey.length + c.contentChunk.length,
      0,
    );
    const totalEstimatedTokens = estimateTokenCount('x'.repeat(totalChars));

    if (totalEstimatedTokens <= this.fullContractTokenThreshold) {
      return {
        chunks: allChunks,
        toc,
        totalEstimatedTokens,
        isFullContract: true,
        revision: contract.revision,
      };
    }

    const limit = Math.min(Math.max(params.limit ?? 5, 1), 10);
    const { tsQuery, keywords } = buildVietnameseOrTsQuery(params.query);

    let rankedChunks: ContractClauseChunk[] = [];
    if (tsQuery) {
      try {
        const rows = await this.queryDocumentVectorsSql({
          tsQuery,
          contractId: contract.id,
          role: params.role,
          scopeActorId: params.scopeActorId,
          limit,
        });
        rankedChunks = rows;
      } catch (err: any) {
        this.logger.warn(
          `PostgreSQL tsvector query failed, using in-process lexical fallback: ${err?.message || err}`,
        );
        rankedChunks = this.rankInMemoryLexical(allChunks, keywords, limit);
      }
    }

    // If 0 rows matched -> fallback to TOC/first clauses so result is never empty
    if (rankedChunks.length === 0) {
      rankedChunks = allChunks.slice(0, Math.min(limit, allChunks.length));
    }

    // Deterministic Cross-Reference Expansion (scan "Điều X", "Phụ lục Y" in top hits)
    const existingKeys = new Set(rankedChunks.map((c) => c.chunkKey));
    const crossRefs = new Set<string>();
    for (const chunk of rankedChunks) {
      for (const ref of extractCrossReferences(chunk.contentChunk)) {
        crossRefs.add(ref);
      }
    }

    if (crossRefs.size > 0) {
      for (const candidate of allChunks) {
        if (existingKeys.has(candidate.chunkKey)) continue;
        const normKey = candidate.normalizedKey;
        const matchedRef = Array.from(crossRefs).some((ref) =>
          normKey.includes(ref),
        );
        if (matchedRef) {
          rankedChunks.push(candidate);
          existingKeys.add(candidate.chunkKey);
          if (rankedChunks.length >= limit + 3) break;
        }
      }
    }

    return {
      chunks: rankedChunks,
      toc,
      totalEstimatedTokens,
      isFullContract: false,
      revision: contract.revision,
    };
  }

  /**
   * Executes PostgreSQL tsvector query with strict BOLA scope predicate.
   */
  async queryDocumentVectorsSql(params: {
    tsQuery: string;
    contractId: string;
    role: 'ADMIN' | 'PROVIDER' | 'CUSTOMER';
    scopeActorId?: string;
    limit: number;
  }): Promise<ContractClauseChunk[]> {
    if (params.role === 'ADMIN') {
      const rows = await this.prisma.$queryRaw<
        Array<{
          chunk_key: string;
          normalized_key: string;
          content_chunk: string;
          normalized_chunk: string;
          rank: number;
        }>
      >(Prisma.sql`
        SELECT chunk_key, normalized_key, content_chunk, normalized_chunk,
               ts_rank_cd(text_search_vector, to_tsquery('simple', ${params.tsQuery})) AS rank
        FROM document_vectors
        WHERE doc_type IN ('CONTRACT', 'PLATFORM_POLICY')
          AND (doc_type = 'PLATFORM_POLICY' OR ref_id = ${params.contractId}::uuid)
          AND text_search_vector @@ to_tsquery('simple', ${params.tsQuery})
        ORDER BY rank DESC
        LIMIT ${params.limit}
      `);
      return rows.map((r) => ({
        chunkKey: r.chunk_key,
        normalizedKey: r.normalized_key,
        contentChunk: r.content_chunk,
        normalizedChunk: r.normalized_chunk,
        rank: Number(r.rank || 0),
      }));
    }

    const scopeId = params.scopeActorId;
    if (!scopeId) {
      throw new ForbiddenException('Thiếu định danh phạm vi truy cập hợp đồng.');
    }

    const rows = await this.prisma.$queryRaw<
      Array<{
        chunk_key: string;
        normalized_key: string;
        content_chunk: string;
        normalized_chunk: string;
        rank: number;
      }>
    >(Prisma.sql`
      SELECT chunk_key, normalized_key, content_chunk, normalized_chunk,
             ts_rank_cd(text_search_vector, to_tsquery('simple', ${params.tsQuery})) AS rank
      FROM document_vectors
      WHERE doc_type IN ('CONTRACT', 'PLATFORM_POLICY')
        AND (
          doc_type = 'PLATFORM_POLICY'
          OR (ref_id = ${params.contractId}::uuid AND (provider_id = ${scopeId}::uuid OR customer_id = ${scopeId}::uuid))
        )
        AND text_search_vector @@ to_tsquery('simple', ${params.tsQuery})
      ORDER BY rank DESC
      LIMIT ${params.limit}
    `);

    return rows.map((r) => ({
      chunkKey: r.chunk_key,
      normalizedKey: r.normalized_key,
      contentChunk: r.content_chunk,
      normalizedChunk: r.normalized_chunk,
      rank: Number(r.rank || 0),
    }));
  }

  /**
   * In-process lexical OR scorer used as fallback in unit tests or if generated tsvector column is absent.
   */
  rankInMemoryLexical(
    chunks: ContractClauseChunk[],
    keywords: string[],
    limit: number,
  ): ContractClauseChunk[] {
    if (!keywords.length) return [];
    const scored = chunks
      .map((chunk) => {
        let score = 0;
        for (const kw of keywords) {
          if (chunk.normalizedKey.includes(kw)) score += 3;
          if (chunk.normalizedChunk.includes(kw)) score += 1;
        }
        return { chunk, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return scored.map((s) => ({ ...s.chunk, rank: s.score }));
  }

  /**
   * Fetches specific clauses by key/number for AI Dispute tool `get_contract_clause`.
   */
  async getClausesByKeys(
    contractId: string,
    clauseKeys: string[],
  ): Promise<ContractClauseChunk[]> {
    const { chunks } = await this.extractContractChunks(contractId);
    if (!clauseKeys?.length) return chunks.slice(0, 5);

    const normalizedTargets = clauseKeys
      .map((k) => normalizeVietnamese(k))
      .filter(Boolean);

    const matched = chunks.filter((c) =>
      normalizedTargets.some(
        (target) =>
          c.normalizedKey.includes(target) ||
          target.includes(c.normalizedKey) ||
          c.normalizedChunk.includes(target),
      ),
    );
    return matched.slice(0, 8);
  }

  /**
   * Journey 3: Scoped Contract Q&A (`POST /api/contracts/:id/ai-ask`).
   * - 0 tool turns
   * - Synchronous budget <= 9-10s (4s Tier 1 + 4s Tier 2)
   * - Enforces BOLA ownership & 3 RPM/user limit
   * - Never caches Tier 3 degraded responses in Redis
   */
  async askContractQuestion(params: {
    contractId: string;
    question: string;
    actorUserId: string;
    actorRole: 'ADMIN' | 'PROVIDER' | 'CUSTOMER';
    resolvedProviderId?: string;
  }): Promise<ContractAiAskResponseDto> {
    const featureFlag =
      this.configService?.get<string>('FEATURE_AI_CONTRACT_RAG') ??
      process.env.FEATURE_AI_CONTRACT_RAG ??
      'true';
    if (featureFlag === 'false') {
      throw new RpcException({
        statusCode: 503,
        message: 'Tính năng Trợ lý Hợp đồng hiện đang tạm tắt.',
      });
    }

    const question = (params.question || '').trim();
    if (question.length < 3 || question.length > 500) {
      throw new RpcException({
        statusCode: 400,
        message: 'Câu hỏi phải có độ dài từ 3 đến 500 ký tự.',
      });
    }

    // 1. Verify BOLA contract access
    const contractAuth = await this.prisma.contract.findUnique({
      where: { id: params.contractId },
      select: {
        id: true,
        providerId: true,
        customerId: true,
        revision: true,
      },
    });
    if (!contractAuth) {
      throw new RpcException({ statusCode: 404, message: 'Không tìm thấy hợp đồng.' });
    }

    if (params.actorRole === 'PROVIDER') {
      if (
        !params.resolvedProviderId ||
        contractAuth.providerId !== params.resolvedProviderId
      ) {
        throw new RpcException({
          statusCode: 403,
          message: 'Bạn không có quyền truy cập hợp đồng này.',
        });
      }
    } else if (params.actorRole === 'CUSTOMER') {
      if (contractAuth.customerId !== params.actorUserId) {
        throw new RpcException({
          statusCode: 403,
          message: 'Bạn không có quyền truy cập hợp đồng này.',
        });
      }
    } else if (params.actorRole !== 'ADMIN') {
      throw new RpcException({
        statusCode: 403,
        message: 'Vai trò không được phép truy vấn hợp đồng.',
      });
    }

    // 2. Per-user rate limit: 3 RPM / user
    const allowedUserRate = await this.checkUserQaRateLimit(params.actorUserId);
    if (!allowedUserRate) {
      this.structuredLogger.warn(
        JSON.stringify({
          metric: 'ai_rate_limit_rejected_count',
          value: 1,
          flow: 'contract_qa',
          contractId: params.contractId,
        }),
        ContractRagService.name,
      );
      throw new RpcException({
        statusCode: 429,
        message: 'Bạn đã hỏi quá nhanh (tối đa 3 câu/phút). Vui lòng đợi giây lát.',
      });
    }

    // 3. Retrieve clauses (with strict BOLA scope)
    const scopeActorId =
      params.actorRole === 'PROVIDER'
        ? params.resolvedProviderId
        : params.actorRole === 'CUSTOMER'
          ? params.actorUserId
          : undefined;

    const retrieval = await this.retrieveClauses({
      contractId: params.contractId,
      query: question,
      role: params.actorRole,
      scopeActorId,
      limit: 5,
    });

    const queryHash = crypto
      .createHash('sha256')
      .update(normalizeVietnamese(question))
      .digest('hex')
      .slice(0, 24);
    const cacheKey = `ai:contract:qa:${params.contractId}:${retrieval.revision}:${queryHash}`;

    // 4. Check Redis cache (only non-degraded results are ever stored)
    const cached = await this.getQaCache(cacheKey);
    if (cached && !cached.degraded) {
      return cached;
    }

    // Prepare fallback clauses (Top-3 tsvector hits)
    const fallbackClauses = retrieval.chunks.slice(0, 3).map((c) => ({
      clauseNumber: c.chunkKey,
      snippet: c.contentChunk.slice(0, 500),
    }));

    // 5. Build PII-tokenized prompt with EntityVault (0 tool turns)
    const vault = createEntityVault();
    const safeQuestion = question.replace(/[\r\n\t<>]+/g, ' ').trim();
    const tokenizedQuestion = tokenizeAndPseudonymizeWithVault(safeQuestion, vault);
    const tokenizedClauses = retrieval.chunks.map((c) => ({
      clauseNumber: c.chunkKey,
      content: tokenizeAndPseudonymizeWithVault(c.contentChunk, vault),
    }));

    const qaStart = Date.now();
    const buildDegradedResponse = (reason: string): ContractAiAskResponseDto => {
      this.structuredLogger.log(
        JSON.stringify({
          metrics: {
            ai_dispute_latency_ms: Date.now() - qaStart,
            ai_tier_usage_count: 1,
          },
          flow: 'contract_qa',
          tier: 3,
          reason,
          contractId: params.contractId,
        }),
        ContractRagService.name,
      );
      return {
        contractId: params.contractId,
        answer:
          'Trợ lý AI tạm bận, hiển thị các điều khoản liên quan trực tiếp từ hợp đồng.',
        citations: [],
        degraded: true,
        degradedReason: reason,
        fallbackClauses,
        disclaimer: AI_COPILOT_DISCLAIMER,
      };
    };

    if (!this.geminiClient || !this.geminiClient.isConfigured()) {
      return buildDegradedResponse('AI_NOT_CONFIGURED');
    }

    // 6. Call Gemini under synchronous <= 9-10s budget (4s Tier 1 + 4s Tier 2, 0 retries, priority=USER)
    const userPrompt = `<CONTRACT_TOC>
${retrieval.toc.join(' | ')}
</CONTRACT_TOC>

<CONTRACT_CLAUSES>
${tokenizedClauses.map((c) => `[${c.clauseNumber}]\n${c.content}`).join('\n\n')}
</CONTRACT_CLAUSES>

<USER_QUERY>
${tokenizedQuestion}
</USER_QUERY>`;

    const aiCall = await this.geminiClient.generateWithFailover({
      priority: 'USER',
      primaryTimeoutMs: 4000,
      failoverTimeoutMs: 4000,
      maxRetries: 0,
      systemInstruction: CONTRACT_QA_SYSTEM_INSTRUCTION,
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 1000,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            answer: { type: 'STRING' },
            citations: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  clauseNumber: { type: 'STRING' },
                  snippet: { type: 'STRING' },
                },
                required: ['clauseNumber', 'snippet'],
              },
            },
          },
          required: ['answer', 'citations'],
        },
      },
    });

    if (!aiCall) {
      return buildDegradedResponse('AI_QUOTA_OR_UNAVAILABLE');
    }

    const rawText = extractGeminiCandidateText(aiCall.data);
    const parsedJson = parseGeminiJsonOutput(rawText);
    const validated = ContractAiAskLlmOutputSchema.safeParse(parsedJson);
    if (!validated.success) {
      this.logger.warn(
        `Contract Q&A Zod validation failed: ${validated.error.message}`,
      );
      return buildDegradedResponse('INVALID_AI_SCHEMA');
    }

    // Groundedness verification (before hydration, against source chunks)
    const hydratedOutput = hydrateObjectWithVault(validated.data, vault);
    const grounding = verifyClauseCitationsGrounded(
      hydratedOutput.citations.map((c) => ({
        clauseNumber: c.clauseNumber,
        quote: c.snippet,
      })),
      retrieval.chunks,
    );

    if (!grounding.isGrounded) {
      this.logger.warn(
        `Contract Q&A Groundedness rejected hallucinated citation: ${grounding.reason}`,
      );
      return buildDegradedResponse('UNGROUNDED_CITATION');
    }

    const response: ContractAiAskResponseDto = {
      contractId: params.contractId,
      answer: hydratedOutput.answer,
      citations: hydratedOutput.citations,
      degraded: false,
      degradedReason: null,
      fallbackClauses: [],
      disclaimer: AI_COPILOT_DISCLAIMER,
    };

    // Only cache successful non-degraded responses
    await this.setQaCache(cacheKey, response);
    this.structuredLogger.log(
      JSON.stringify({
        metrics: {
          ai_dispute_latency_ms: Date.now() - qaStart,
          ai_tier_usage_count: 1,
        },
        flow: 'contract_qa',
        tier: aiCall.tier,
        contractId: params.contractId,
      }),
      ContractRagService.name,
    );
    return response;
  }

  private parseJsonSafe(rawText: string): unknown {
    if (!rawText || typeof rawText !== 'string') return null;
    let clean = rawText.trim();
    const match = clean.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (match) {
      clean = match[1].trim();
    }
    try {
      return JSON.parse(clean);
    } catch {
      return null;
    }
  }

  async checkUserQaRateLimit(userId: string): Promise<boolean> {
    const now = Date.now();
    const windowMs = 60000;
    const key = `sh:ai:contract:qa:ratelimit:${userId}`;
    const client = this.redisService?.getClient();

    if (client && client.status === 'ready') {
      try {
        await client.zremrangebyscore(key, 0, now - windowMs);
        const count = await client.zcard(key);
        if (count >= this.userQaRpmLimit) return false;
        await client.zadd(key, now, `${now}-${Math.random()}`);
        await client.expire(key, 120);
        return true;
      } catch {
        // fallback to in-memory
      }
    }

    const list = (this.inMemoryUserQaRateLimits.get(userId) || []).filter(
      (ts) => ts > now - windowMs,
    );
    if (list.length >= this.userQaRpmLimit) {
      this.inMemoryUserQaRateLimits.set(userId, list);
      return false;
    }
    list.push(now);
    this.inMemoryUserQaRateLimits.set(userId, list);
    return true;
  }

  private async getQaCache(key: string): Promise<ContractAiAskResponseDto | null> {
    const client = this.redisService?.getClient();
    if (!client || client.status !== 'ready') return null;
    try {
      const raw = await client.get(key);
      if (!raw) return null;
      return JSON.parse(raw) as ContractAiAskResponseDto;
    } catch {
      return null;
    }
  }

  private async setQaCache(
    key: string,
    value: ContractAiAskResponseDto,
  ): Promise<void> {
    // Invariant: NEVER cache degraded=true responses in Redis
    if (value.degraded) return;
    const client = this.redisService?.getClient();
    if (!client || client.status !== 'ready') return;
    try {
      await client.setex(key, this.qaCacheTtlSec, JSON.stringify(value));
    } catch {
      // non-fatal
    }
  }
}
