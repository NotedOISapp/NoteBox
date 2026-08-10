import { describe, expect, it } from 'vitest';
import { mergeBoxSelection, selectedNoteIds, toggleBoxSelection } from '@/features/perspectives/contextSelection';

describe('Perspective Context Builder selection state', () => {
  it('Select All Results adds exactly the filtered server result IDs', () => {
    const current = { mom: ['base', 'previous'], work: ['work-1'] };
    const next = mergeBoxSelection(current, 'mom', ['cab-1', 'cab-2']);

    expect(next.mom).toEqual(['base', 'previous', 'cab-1', 'cab-2']);
    expect(next.mom).not.toContain('unfiltered-note');
    expect(next.work).toEqual(['work-1']);
  });

  it('Select This Page adds only the returned page and preserves prior selections', () => {
    const next = mergeBoxSelection({ mom: ['base', 'page-1'] }, 'mom', ['page-21', 'page-22']);

    expect(next.mom).toEqual(['base', 'page-1', 'page-21', 'page-22']);
  });

  it('keeps Box selections independent and deduplicates the canonical intent', () => {
    const selections = mergeBoxSelection({ mom: ['base', 'mom-1'], work: ['work-1'] }, 'mom', ['mom-1', 'mom-2']);

    expect(selections.work).toEqual(['work-1']);
    expect(selectedNoteIds(selections)).toEqual(['base', 'mom-1', 'mom-2', 'work-1']);
  });

  it('does not allow the mandatory base Note to be toggled off', () => {
    const current = { mom: ['base', 'mom-1'] };

    expect(toggleBoxSelection(current, 'mom', 'base', 'base')).toBe(current);
    expect(toggleBoxSelection(current, 'mom', 'mom-1', 'base').mom).toEqual(['base']);
  });
});
