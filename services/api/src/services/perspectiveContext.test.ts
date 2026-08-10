import { describe, expect, it } from 'vitest';
import {
  canonicalizeGenerationIntent,
  classifyReceipt,
  getPerspectiveMaxInputTokens,
  resolveContextComposition,
  resolveSingleStateProfile,
  serializeProviderContext,
} from './perspectiveContext.js';

describe('locked Perspective Context domain', () => {
  it('defaults the selected-context budget to 12000 independently of model capacity', () => {
    expect(getPerspectiveMaxInputTokens({})).toBe(12_000);
    expect(getPerspectiveMaxInputTokens({ PERSPECTIVE_MAX_INPUT_TOKENS: '8000' }, 128_000)).toBe(8_000);
  });

  it('canonicalizes unordered user intent without trusting Add More or Receipt authorization claims', () => {
    const first = canonicalizeGenerationIntent({ baseNoteId: 'n1', selectedNoteIds: ['n3', 'n1', 'n2'], excludedReceiptIds: ['r2', 'r1'], generationMode: 'FULL_SET' });
    const second = canonicalizeGenerationIntent({ baseNoteId: 'n1', selectedNoteIds: ['n2', 'n3'], excludedReceiptIds: ['r1', 'r2'], generationMode: 'FULL_SET', authorized: true, addMoreIds: ['foreign'] });
    expect(first.hash).toBe(second.hash);
    expect(first.intent.selectedNoteIds).toEqual(['n1', 'n2', 'n3']);
    expect(first.intent).not.toHaveProperty('authorized');
    expect(first.intent).not.toHaveProperty('addMoreIds');
  });

  it('always includes the base Note and all server-resolved Add More for selected Notes', () => {
    const snapshot = resolveContextComposition({
      userId: 'u1', baseNoteId: 'n1', selectedNoteIds: ['n2'], excludedReceiptIds: [], advancedPerspectiveContext: false,
      notes: [
        { id: 'n1', userId: 'u1', boxId: 'mom', versionId: 'n1-v3', body: 'base' },
        { id: 'n2', userId: 'u1', boxId: 'mom', versionId: 'n2-v1', body: 'older' },
      ],
      addMores: [
        { id: 'a', noteId: 'n2', userId: 'u1', revisionId: 'a-v1', body: 'A' },
        { id: 'b', noteId: 'n2', userId: 'u1', revisionId: 'b-v1', body: 'B' },
        { id: 'c', noteId: 'n2', userId: 'u1', revisionId: 'c-v1', body: 'C' },
        { id: 'foreign', noteId: 'n9', userId: 'u2', revisionId: 'x', body: 'never' },
      ], receipts: [],
    });
    expect(snapshot.notes.map((note) => [note.id, note.versionId])).toEqual([['n1', 'n1-v3'], ['n2', 'n2-v1']]);
    expect(snapshot.addMores.map((block) => block.id)).toEqual(['a', 'b', 'c']);
  });

  it('allows Free same-Box history but rejects cross-Box Context', () => {
    const input = {
      userId: 'u1', baseNoteId: 'n1', excludedReceiptIds: [], advancedPerspectiveContext: false,
      notes: [
        { id: 'n1', userId: 'u1', boxId: 'mom', versionId: 'v1', body: 'base' },
        { id: 'n2', userId: 'u1', boxId: 'mom', versionId: 'v2', body: 'same box' },
        { id: 'n3', userId: 'u1', boxId: 'work', versionId: 'v3', body: 'other box' },
      ], addMores: [], receipts: [],
    } as const;
    expect(() => resolveContextComposition({ ...input, selectedNoteIds: ['n2'] })).not.toThrow();
    expect(() => resolveContextComposition({ ...input, selectedNoteIds: ['n3'] })).toThrowError('PAYMENT_REQUIRED');
  });

  it('defaults eligible Receipts to included and never silently omits blocked states', () => {
    expect(classifyReceipt({ owned: true, correctParent: true, deleted: false, orphaned: false, securityStatus: 'clean', aiAuthorized: true, extractionReady: true, extractionRevisionId: 'er1' }, false).state).toBe('eligible_included');
    expect(classifyReceipt({ owned: true, correctParent: true, deleted: false, orphaned: false, securityStatus: 'clean', aiAuthorized: true, extractionReady: true, extractionRevisionId: 'er1' }, true).state).toBe('eligible_excluded');
    expect(classifyReceipt({ owned: true, correctParent: true, deleted: false, orphaned: false, securityStatus: 'blocked', aiAuthorized: true, extractionReady: true, extractionRevisionId: 'er1' }, false)).toMatchObject({ state: 'blocked_security', blocksGeneration: true, includeInProvider: false });
    expect(classifyReceipt({ owned: true, correctParent: false, deleted: false, orphaned: true, securityStatus: 'clean', aiAuthorized: true, extractionReady: true, extractionRevisionId: 'er1' }, false)).toMatchObject({ state: 'invalid_or_orphaned', blocksGeneration: true, includeInProvider: false });
  });

  it('keeps provenance outside the serialized provider Context and digest boundary', () => {
    const serialized = serializeProviderContext({
      notes: [{ id: 'n1', versionId: 'v1', boxId: 'mom', body: 'approved note', attribution: 'Current Note' }],
      addMores: [], receipts: [],
      provenance: { searchQuery: 'cab', rankingScore: 99, internalPersonId: 'p1', entitlement: 'paid' },
    });
    expect(serialized.payload).toContain('approved note');
    expect(serialized.payload).not.toMatch(/cab|99|p1|paid|mom|n1|v1/);
    expect(serialized.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('pins SINGLE_STATE to the active FULL_SET runtime profile', () => {
    expect(resolveSingleStateProfile({ provider: 'A', model: 'model-a', tokenizerVersion: 'tok-v1', contextBudget: 12000, available: true }, { provider: 'B', model: 'model-b' })).toMatchObject({ provider: 'A', model: 'model-a' });
    expect(() => resolveSingleStateProfile({ provider: 'A', model: 'model-a', tokenizerVersion: 'tok-v1', contextBudget: 12000, available: false }, { provider: 'B', model: 'model-b' })).toThrowError('GENERATION_PROFILE_UNAVAILABLE');
  });
});
