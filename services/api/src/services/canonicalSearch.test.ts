import { describe, expect, it } from 'vitest';
import {
  canonicalSearch,
  normalizeSearchQuery,
  SEARCH_NORMALIZATION_VERSION,
} from './canonicalSearch.js';

const records = [
  { id: 'separate', createdAt: '2026-06-20T00:00:00.000Z', fields: [{ type: 'note_body' as const, text: 'She took the long way and called a cab before going home.' }] },
  { id: 'phrase', createdAt: '2026-06-18T00:00:00.000Z', fields: [{ type: 'note_body' as const, text: 'Then she took a cab home without telling anyone.' }] },
  { id: 'substring', createdAt: '2026-06-21T00:00:00.000Z', fields: [{ type: 'note_body' as const, text: 'The cabana was empty.' }] },
];

describe('canonical search-v1', () => {
  it('normalizes case, punctuation, apostrophes, and whitespace deterministically', () => {
    expect(SEARCH_NORMALIZATION_VERSION).toBe('search-v1');
    expect(normalizeSearchQuery("  TOOK—A  Cab’s\tHOME! ").normalized).toBe('took a cabs home');
  });

  it('ranks an exact normalized phrase above all-token and weaker matches', () => {
    expect(canonicalSearch(records, { query: 'took a cab home' }).results.map((item) => item.id)).toEqual([
      'phrase',
      'separate',
    ]);
  });

  it('does not treat internal substring collisions as token matches', () => {
    expect(canonicalSearch(records, { query: 'cab' }).results.map((item) => item.id)).not.toContain('substring');
  });

  it('applies date filtering before stable sorting and pagination', () => {
    const result = canonicalSearch(records, {
      query: 'cab',
      dateFrom: '2026-06-18T00:00:00.000Z',
      dateTo: '2026-06-20T23:59:59.999Z',
      sort: 'oldest',
      page: 1,
      limit: 1,
    });
    expect(result.totalCount).toBe(2);
    expect(result.results.map((item) => item.id)).toEqual(['phrase']);
  });
});
