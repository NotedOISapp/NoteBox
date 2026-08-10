export const SEARCH_NORMALIZATION_VERSION = 'search-v1' as const;

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'had', 'has',
  'have', 'he', 'her', 'hers', 'him', 'his', 'i', 'in', 'is', 'it', 'its', 'me', 'my',
  'of', 'on', 'or', 'our', 'ours', 'she', 'that', 'the', 'their', 'theirs', 'them',
  'they', 'this', 'to', 'was', 'we', 'were', 'with', 'you', 'your', 'yours',
]);

export type SearchFieldType = 'note_body' | 'add_more' | 'ocr_text' | 'person' | 'box_title';

export interface CanonicalSearchRecord {
  id: string;
  createdAt: string;
  fields: ReadonlyArray<{ type: SearchFieldType; text: string }>;
}

export interface CanonicalSearchOptions {
  query?: string;
  dateFrom?: string;
  dateTo?: string;
  sort?: 'relevance' | 'newest' | 'oldest';
  page?: number;
  limit?: number;
}

export interface CanonicalSearchResult {
  id: string;
  createdAt: string;
  matchType: SearchFieldType;
  snippet: string;
  rank: 'exact_phrase' | 'all_tokens' | 'some_tokens' | 'prefix' | 'unqueried';
}

export function normalizeSearchQuery(value: string): { normalized: string; tokens: string[]; importantTokens: string[] } {
  const normalized = value
    .normalize('NFKC')
    .replace(/[‘’‛`´]/gu, "'")
    .toLocaleLowerCase('en-US')
    .replace(/(?<=\p{L})'(?=\p{L})/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
  const tokens = normalized ? normalized.split(' ') : [];
  const importantTokens = tokens.filter((token) => !STOP_WORDS.has(token));
  return { normalized, tokens, importantTokens: importantTokens.length > 0 ? importantTokens : tokens };
}

function snippetFor(text: string, normalizedQuery: string, queryTokens: readonly string[]): string {
  const normalizedText = normalizeSearchQuery(text).normalized;
  let normalizedIndex = normalizedQuery ? normalizedText.indexOf(normalizedQuery) : -1;
  if (normalizedIndex < 0) {
    normalizedIndex = queryTokens.reduce((best, token) => {
      const found = normalizedText.indexOf(token);
      return found >= 0 && (best < 0 || found < best) ? found : best;
    }, -1);
  }
  if (normalizedIndex < 0) return text.slice(0, 120);
  // Normalization can alter offsets. This bounded search keeps the preview centered
  // without pretending normalized offsets are exact source offsets.
  const sourceLower = text.toLocaleLowerCase('en-US');
  const sourceToken = queryTokens.find((token) => sourceLower.includes(token));
  const sourceIndex = sourceToken ? sourceLower.indexOf(sourceToken) : Math.min(normalizedIndex, text.length);
  const start = Math.max(0, sourceIndex - 48);
  const end = Math.min(text.length, sourceIndex + Math.max(normalizedQuery.length, 24) + 72);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function scoreField(text: string, query: ReturnType<typeof normalizeSearchQuery>) {
  const normalizedText = normalizeSearchQuery(text);
  if (!query.normalized) return { tier: 0, coverage: 0, position: 0, rank: 'unqueried' as const };
  const phraseTokenPosition = normalizedText.tokens.findIndex((_, start) =>
    query.tokens.every((token, offset) => normalizedText.tokens[start + offset] === token),
  );
  if (phraseTokenPosition >= 0) return { tier: 4, coverage: query.importantTokens.length, position: phraseTokenPosition, rank: 'exact_phrase' as const };

  const textTokens = normalizedText.tokens;
  const wholeMatches = query.importantTokens.filter((token) => textTokens.includes(token));
  if (wholeMatches.length === query.importantTokens.length && wholeMatches.length > 0) {
    const first = Math.min(...wholeMatches.map((token) => textTokens.indexOf(token)));
    return { tier: 3, coverage: wholeMatches.length, position: first, rank: 'all_tokens' as const };
  }
  if (wholeMatches.length > 0) {
    const first = Math.min(...wholeMatches.map((token) => textTokens.indexOf(token)));
    return { tier: 2, coverage: wholeMatches.length, position: first, rank: 'some_tokens' as const };
  }

  const prefixTokens = query.importantTokens.filter((queryToken) =>
    queryToken.length >= 4 && textTokens.some((textToken) => textToken.startsWith(queryToken)),
  );
  if (prefixTokens.length > 0) {
    return { tier: 1, coverage: prefixTokens.length, position: textTokens.findIndex((token) => token.startsWith(prefixTokens[0])), rank: 'prefix' as const };
  }
  return null;
}

export function canonicalSearch(records: readonly CanonicalSearchRecord[], options: CanonicalSearchOptions = {}) {
  const query = normalizeSearchQuery(options.query ?? '');
  const from = options.dateFrom ? new Date(options.dateFrom).getTime() : Number.NEGATIVE_INFINITY;
  const to = options.dateTo ? new Date(options.dateTo).getTime() : Number.POSITIVE_INFINITY;
  const sort = options.sort ?? (query.normalized ? 'relevance' : 'newest');
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.max(1, options.limit ?? 10);

  const matched = records.flatMap((record) => {
    const timestamp = new Date(record.createdAt).getTime();
    if (!Number.isFinite(timestamp) || timestamp < from || timestamp > to) return [];
    const candidates = record.fields
      .map((field, fieldIndex) => ({ field, fieldIndex, score: scoreField(field.text, query) }))
      .filter((candidate): candidate is typeof candidate & { score: NonNullable<typeof candidate.score> } => candidate.score !== null)
      .sort((a, b) => b.score.tier - a.score.tier || b.score.coverage - a.score.coverage || a.score.position - b.score.position || a.fieldIndex - b.fieldIndex);
    if (query.normalized && candidates.length === 0) return [];
    const best = candidates[0] ?? { field: record.fields[0] ?? { type: 'note_body' as const, text: '' }, score: { tier: 0, coverage: 0, position: 0, rank: 'unqueried' as const } };
    return [{
      id: record.id,
      createdAt: record.createdAt,
      matchType: best.field.type,
      snippet: snippetFor(best.field.text, query.normalized, query.importantTokens),
      rank: best.score.rank,
      _tier: best.score.tier,
      _coverage: best.score.coverage,
      _position: best.score.position,
    }];
  });

  matched.sort((a, b) => {
    const dateDelta = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    if (sort === 'newest') return dateDelta || a.id.localeCompare(b.id);
    if (sort === 'oldest') return -dateDelta || a.id.localeCompare(b.id);
    return b._tier - a._tier || b._coverage - a._coverage || a._position - b._position || dateDelta || a.id.localeCompare(b.id);
  });
  const totalCount = matched.length;
  const results = matched.slice((page - 1) * limit, page * limit).map(({ _tier, _coverage, _position, ...result }) => result);
  return { results, totalCount, page, limit, totalPages: Math.ceil(totalCount / limit), normalizationVersion: SEARCH_NORMALIZATION_VERSION };
}
