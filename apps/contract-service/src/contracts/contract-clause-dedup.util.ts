export interface TemplateSectionInput {
  heading: string;
  body: string;
}

export interface TermInput {
  id: string;
  content: string;
}

export interface ClauseOverlapMatch {
  term: TermInput;
  matchedSectionHeading: string;
  reason: 'EXPLICIT_ID' | 'EXACT_CONTENT' | 'TITLE_MATCH' | 'BODY_SIMILARITY';
}

const PARTY_SECTION_HEADING_MARKERS = [
  'thông tin các bên',
  'các bên',
  'bên cho thuê',
  'bên thuê',
  'đơn vị cung cấp',
  'khách hàng sử dụng',
  'bên cung cấp dịch vụ',
  'bên sử dụng dịch vụ',
];

const LEGAL_CITATION_PAREN_REGEX =
  /\((?:[^)]*(?:luat|nghi dinh|nd-cp|nd\b|blds|bo luat|thong tu|qcvn|tcvn|dieu\s+\d+|khoan\s+\d+|diem\s+[a-z]|quyet dinh|mau so|qh\d+)[^)]*)\)/gi;

const TRAILING_LEGAL_BASIS_REGEX =
  /\btheo\s+(?:quy dinh\s+(?:cua|tai)\s+)?(?:luat|nghi dinh|bo luat|thong tu|dieu\s+\d+|qcvn|tcvn)\b.*$/i;

const VIETNAMESE_STOPWORDS = new Set([
  'cua',
  'va',
  'cac',
  'ben',
  'cho',
  'thue',
  'hop',
  'dong',
  'dich',
  'vu',
  'theo',
  'quy',
  'dinh',
  'tai',
  'trong',
  'voi',
  'khi',
  'hoac',
  'duoc',
  'khong',
  'phai',
  'ngay',
  'thang',
  'nam',
  'dieu',
  'luat',
  'so',
  'nghi',
  'bo',
  'thuc',
  'hien',
  'dam',
  'bao',
  've',
  'la',
  'tu',
  'den',
  'neu',
  'co',
  'nhu',
  'tren',
  'duoi',
  'sau',
  'truoc',
  'nay',
  'do',
  'de',
  'bang',
  'qua',
  'moi',
  'mot',
  'hai',
  'nha',
  'o',
  'can',
  'ho',
  'phong',
  'khach',
  'hang',
  'cung',
  'cap',
]);

export function normalizeClauseText(value: string): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function stripDiacriticsPreserveSymbols(value: string): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function cleanClauseHeadingForComparison(rawHeading: string): string {
  if (!rawHeading) return '';
  const noPrefix = stripDiacriticsPreserveSymbols(rawHeading)
    .trim()
    .replace(/^dieu\s+\d+[\.:\s\-]*/i, '')
    .replace(LEGAL_CITATION_PAREN_REGEX, ' ')
    .replace(TRAILING_LEGAL_BASIS_REGEX, ' ')
    .trim();
  return normalizeClauseText(noPrefix);
}

export function isPartySectionHeading(heading: string): boolean {
  const trimmed = heading.trim();
  if (/^điều\s+\d+[\.:\s\-]/i.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('quyền và nghĩa vụ') || lower.includes('trách nhiệm') || lower.includes('cam kết')) {
    return false;
  }
  return PARTY_SECTION_HEADING_MARKERS.some((marker) => lower.includes(marker));
}

export function parseTemplateContentMeta(content: unknown): {
  sections: TemplateSectionInput[];
  includedTermIds: string[];
} {
  let parsed = content;
  if (typeof content === 'string') {
    try {
      parsed = JSON.parse(content);
    } catch {
      return { sections: [], includedTermIds: [] };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { sections: [], includedTermIds: [] };
  }

  const obj = parsed as Record<string, unknown>;
  const rawSections = Array.isArray(obj.sections) ? obj.sections : [];
  const sections: TemplateSectionInput[] = rawSections.flatMap((section) => {
    if (!section || typeof section !== 'object') return [];
    const s = section as Record<string, unknown>;
    const heading =
      typeof s.heading === 'string'
        ? s.heading
        : typeof s.title === 'string'
          ? s.title
          : '';
    const body =
      typeof s.body === 'string'
        ? s.body
        : typeof s.content === 'string'
          ? s.content
          : '';
    if (!heading && !body) return [];
    if (isPartySectionHeading(heading)) return [];
    return [{ heading, body }];
  });

  const includedTermIds = Array.isArray(obj.includedTermIds)
    ? obj.includedTermIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];

  return { sections, includedTermIds };
}

export function parseTermTitleAndBody(rawContent: string): { title: string; body: string } {
  const clean = (rawContent || '').trim().replace(/^ĐIỀU\s+\d+[\.:\s\-]*/i, '').trim();
  let title = '';
  let body = clean;

  const colonIdx = clean.indexOf(':');
  if (colonIdx > -1 && colonIdx < 120) {
    title = clean.substring(0, colonIdx).trim();
    body = clean.substring(colonIdx + 1).trim();
  } else {
    const dotIdx = clean.indexOf('.');
    if (dotIdx > -1 && dotIdx < 80) {
      title = clean.substring(0, dotIdx).trim();
      body = clean.substring(dotIdx + 1).trim();
    }
  }

  if (title.startsWith('(') && title.endsWith(')')) {
    title = title.substring(1, title.length - 1).trim();
  }

  return { title, body };
}

function splitTopicsFromRawHeading(rawHeading: string): string[] {
  if (!rawHeading) return [];
  const noPrefix = stripDiacriticsPreserveSymbols(rawHeading)
    .trim()
    .replace(/^dieu\s+\d+[\.:\s\-]*/i, '')
    .replace(LEGAL_CITATION_PAREN_REGEX, ' ')
    .replace(TRAILING_LEGAL_BASIS_REGEX, ' ')
    .trim();
  return noPrefix
    .split(/\bva\b|,|;|&/g)
    .map((part) => normalizeClauseText(part))
    .filter((part) => part.length >= 6);
}

function stripTitleConnectors(cleanTitle: string): string {
  return cleanTitle
    .replace(/\b(cua|ve|cac|cho|trong|tai|voi|de|nham)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSignificantTokens(text: string): Set<string> {
  const normalized = normalizeClauseText(text);
  if (!normalized) return new Set();
  const tokens = normalized
    .split(' ')
    .filter((token) => token.length >= 3 && !VIETNAMESE_STOPWORDS.has(token));
  return new Set(tokens);
}

function countIntersection(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count++;
  }
  return count;
}

export function findTermOverlapWithTemplate(
  term: TermInput,
  templateContent: unknown,
): ClauseOverlapMatch | null {
  const { sections, includedTermIds } = parseTemplateContentMeta(templateContent);

  if (includedTermIds.includes(term.id)) {
    return {
      term,
      matchedSectionHeading: 'Mẫu hợp đồng của dịch vụ',
      reason: 'EXPLICIT_ID',
    };
  }

  if (sections.length === 0) {
    return null;
  }

  const parsedTerm = parseTermTitleAndBody(term.content);
  const termCleanTitle = cleanClauseHeadingForComparison(parsedTerm.title);
  const termCompactTitle = stripTitleConnectors(termCleanTitle);
  const termTopics = splitTopicsFromRawHeading(parsedTerm.title);
  const termNormFull = normalizeClauseText(
    `${parsedTerm.title} ${parsedTerm.body}`,
  );
  const termBodyTokens = extractSignificantTokens(parsedTerm.body);

  for (const section of sections) {
    const secCleanHeading = cleanClauseHeadingForComparison(section.heading);
    const secCompactHeading = stripTitleConnectors(secCleanHeading);
    const secTopics = splitTopicsFromRawHeading(section.heading);
    const secNormBody = normalizeClauseText(section.body);
    const secNormFull = normalizeClauseText(`${secCleanHeading} ${section.body}`);

    // 1. Khớp toàn văn điều khoản
    if (termNormFull && secNormFull && termNormFull === secNormFull) {
      return {
        term,
        matchedSectionHeading: section.heading,
        reason: 'EXACT_CONTENT',
      };
    }

    // 2. Khớp theo tiêu đề / chủ đề điều khoản
    if (termCleanTitle.length >= 8) {
      if (
        secCleanHeading === termCleanTitle ||
        secCleanHeading.includes(termCleanTitle) ||
        (secCleanHeading.length >= 8 && termCleanTitle.includes(secCleanHeading)) ||
        (termCompactTitle.length >= 8 &&
          (secCompactHeading === termCompactTitle ||
            secCompactHeading.includes(termCompactTitle) ||
            (secCompactHeading.length >= 8 && termCompactTitle.includes(secCompactHeading))))
      ) {
        return {
          term,
          matchedSectionHeading: section.heading,
          reason: 'TITLE_MATCH',
        };
      }

      // Trường hợp mẫu gộp "QUYỀN VÀ NGHĨA VỤ CỦA CÁC BÊN" bao trùm điều khoản riêng Bên A hoặc Bên B
      if (
        termCleanTitle.startsWith('quyen va nghia vu') &&
        secCleanHeading.includes('quyen va nghia vu') &&
        secCleanHeading.includes('cac ben')
      ) {
        return {
          term,
          matchedSectionHeading: section.heading,
          reason: 'TITLE_MATCH',
        };
      }

      // Trường hợp mẫu gộp nhiều chủ đề trong 1 điều (VD: "Giá thuê, tiền đặt cọc và phương thức thanh toán")
      if (
        termTopics.length >= 2 &&
        termTopics.every((topic) => secCleanHeading.includes(topic) || secCompactHeading.includes(stripTitleConnectors(topic)))
      ) {
        return {
          term,
          matchedSectionHeading: section.heading,
          reason: 'TITLE_MATCH',
        };
      }

      // Các cụm chủ đề đặc trưng xuất hiện rõ trong tiêu đề hoặc đầu tiểu mục nội dung của mẫu
      if (
        termCleanTitle.includes('cure period') &&
        (secCleanHeading.includes('cure period') || secNormBody.includes('cure period'))
      ) {
        return {
          term,
          matchedSectionHeading: section.heading,
          reason: 'TITLE_MATCH',
        };
      }

      const secTokens = extractSignificantTokens(`${secCleanHeading} ${section.body}`);
      const termTokens = extractSignificantTokens(`${parsedTerm.title} ${parsedTerm.body}`);

      const matchingSecTopic = secTopics.find(
        (topic) =>
          topic.length >= 10 &&
          (termCleanTitle.startsWith(topic) ||
            termCleanTitle.includes(topic) ||
            termCompactTitle.includes(stripTitleConnectors(topic))),
      );
      if (matchingSecTopic && countIntersection(termTokens, secTokens) >= 2) {
        return {
          term,
          matchedSectionHeading: section.heading,
          reason: 'TITLE_MATCH',
        };
      }

      const shortLeadTopic = termTopics[0] || termCleanTitle;
      if (
        shortLeadTopic.length >= 10 &&
        (secCleanHeading.includes(shortLeadTopic) ||
          secNormBody.includes(`${shortLeadTopic} `) ||
          secNormBody.startsWith(shortLeadTopic)) &&
        countIntersection(termTokens, secTokens) >= 2
      ) {
        return {
          term,
          matchedSectionHeading: section.heading,
          reason: 'TITLE_MATCH',
        };
      }
    }

    // 3. Khớp theo độ tương đồng nội dung (trường hợp viết lại tiêu đề nhưng cùng nội dung)
    const secBodyTokens = extractSignificantTokens(section.body);
    if (termBodyTokens.size >= 6 && secBodyTokens.size >= 6) {
      const overlap = countIntersection(termBodyTokens, secBodyTokens);
      const ratioTerm = overlap / termBodyTokens.size;
      const ratioSec = overlap / secBodyTokens.size;
      if (overlap >= 6 && (ratioTerm >= 0.6 || ratioSec >= 0.6)) {
        return {
          term,
          matchedSectionHeading: section.heading,
          reason: 'BODY_SIMILARITY',
        };
      }
    }
  }

  return null;
}

export function deduplicateTermsForRendering<T extends { id: string; content: string }>(
  terms: T[],
  templateContent: unknown,
): T[] {
  const seenContents = new Set<string>();
  const result: T[] = [];

  for (const term of terms) {
    if (!term || !term.content) continue;
    const normContent = normalizeClauseText(
      term.content.trim().replace(/^ĐIỀU\s+\d+[\.:\s\-]*/i, ''),
    );
    if (!normContent || seenContents.has(normContent)) continue;
    if (templateContent && findTermOverlapWithTemplate(term, templateContent)) {
      continue;
    }
    seenContents.add(normContent);
    result.push(term);
  }

  return result;
}
