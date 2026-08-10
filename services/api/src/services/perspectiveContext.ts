import { createHash } from 'node:crypto';

export const PERSPECTIVE_CONTEXT_VERSION = 'perspective-context-v1' as const;
export type GenerationMode = 'FULL_SET' | 'SINGLE_STATE';
export type PerspectiveState = 'aligned' | 'objective' | 'unfiltered';
export type ReceiptContextState = 'eligible_included' | 'eligible_excluded' | 'unresolved_authorization' | 'unresolved_processing' | 'blocked_security' | 'invalid_or_orphaned';

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

export function stableSerialize(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function getPerspectiveMaxInputTokens(env: Record<string, string | undefined>, _providerMaximum?: number): number {
  const raw = env.PERSPECTIVE_MAX_INPUT_TOKENS;
  if (raw === undefined || raw.trim() === '') return 12_000;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error('INVALID_PERSPECTIVE_MAX_INPUT_TOKENS');
  return parsed;
}

interface GenerationIntentInput {
  baseNoteId: string;
  selectedNoteIds?: readonly string[];
  excludedReceiptIds?: readonly string[];
  requestedBoxIds?: readonly string[];
  requestedPersonIds?: readonly string[];
  generationMode: GenerationMode;
  targetState?: PerspectiveState;
  intensity?: string;
  contextSnapshotId?: string;
  [untrusted: string]: unknown;
}

export function canonicalizeGenerationIntent(input: GenerationIntentInput) {
  const unique = (values: readonly string[] = []) => [...new Set(values)].sort();
  const selectedNoteIds = unique([input.baseNoteId, ...(input.selectedNoteIds ?? [])]);
  const intent = {
    baseNoteId: input.baseNoteId,
    selectedNoteIds,
    excludedReceiptIds: unique(input.excludedReceiptIds),
    requestedBoxIds: unique(input.requestedBoxIds),
    requestedPersonIds: unique(input.requestedPersonIds),
    generationMode: input.generationMode,
    ...(input.targetState ? { targetState: input.targetState } : {}),
    ...(input.intensity ? { intensity: input.intensity } : {}),
    ...(input.contextSnapshotId ? { contextSnapshotId: input.contextSnapshotId } : {}),
  };
  return { intent, serialized: stableSerialize(intent), hash: digest(stableSerialize(intent)) };
}

export interface ReceiptEligibilityInput {
  owned: boolean;
  correctParent: boolean;
  deleted: boolean;
  orphaned: boolean;
  securityStatus: 'pending' | 'clean' | 'blocked' | 'invalid';
  aiAuthorized: boolean;
  extractionReady: boolean;
  extractionRevisionId?: string | null;
}

export function classifyReceipt(receipt: ReceiptEligibilityInput, explicitlyExcluded: boolean): { state: ReceiptContextState; blocksGeneration: boolean; includeInProvider: boolean; extractionRevisionId?: string } {
  if (explicitlyExcluded) return { state: 'eligible_excluded', blocksGeneration: false, includeInProvider: false };
  if (!receipt.owned || !receipt.correctParent || receipt.deleted || receipt.orphaned || receipt.securityStatus === 'invalid') {
    return { state: 'invalid_or_orphaned', blocksGeneration: true, includeInProvider: false };
  }
  if (receipt.securityStatus === 'blocked') return { state: 'blocked_security', blocksGeneration: true, includeInProvider: false };
  if (!receipt.aiAuthorized) return { state: 'unresolved_authorization', blocksGeneration: true, includeInProvider: false };
  if (receipt.securityStatus === 'pending' || !receipt.extractionReady || !receipt.extractionRevisionId) {
    return { state: 'unresolved_processing', blocksGeneration: true, includeInProvider: false };
  }
  return { state: 'eligible_included', blocksGeneration: false, includeInProvider: true, extractionRevisionId: receipt.extractionRevisionId };
}

interface ContextNote { id: string; userId: string; boxId: string; versionId: string; body: string }
interface ContextAddMore { id: string; noteId: string; userId: string; revisionId: string; body: string }
interface ContextReceipt extends ReceiptEligibilityInput { id: string; noteId: string; userId: string; extractedText?: string }

export function resolveContextComposition(input: {
  userId: string;
  baseNoteId: string;
  selectedNoteIds: readonly string[];
  excludedReceiptIds: readonly string[];
  advancedPerspectiveContext: boolean;
  notes: readonly ContextNote[];
  addMores: readonly ContextAddMore[];
  receipts: readonly ContextReceipt[];
}) {
  const base = input.notes.find((note) => note.id === input.baseNoteId && note.userId === input.userId);
  if (!base) throw new Error('BASE_NOTE_NOT_FOUND');
  const ids = [...new Set([input.baseNoteId, ...input.selectedNoteIds])].sort((a, b) => a === input.baseNoteId ? -1 : b === input.baseNoteId ? 1 : a.localeCompare(b));
  const selectedNotes = ids.map((id) => input.notes.find((note) => note.id === id && note.userId === input.userId));
  if (selectedNotes.some((note) => !note)) throw new Error('CONTEXT_NOTE_NOT_FOUND');
  const resolvedNotes = selectedNotes as ContextNote[];
  if (!input.advancedPerspectiveContext && resolvedNotes.some((note) => note.boxId !== base.boxId)) throw new Error('PAYMENT_REQUIRED');
  const selectedIds = new Set(resolvedNotes.map((note) => note.id));
  const addMores = input.addMores.filter((block) => block.userId === input.userId && selectedIds.has(block.noteId)).sort((a, b) => a.id.localeCompare(b.id));
  const exclusions = new Set(input.excludedReceiptIds);
  const receipts = input.receipts
    .filter((receipt) => receipt.userId === input.userId && selectedIds.has(receipt.noteId))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((receipt) => ({ ...receipt, ...classifyReceipt(receipt, exclusions.has(receipt.id)) }));
  return { notes: resolvedNotes, addMores, receipts, blocksGeneration: receipts.some((receipt) => receipt.blocksGeneration) };
}

export function serializeProviderContext(snapshot: {
  notes: ReadonlyArray<{ id: string; versionId: string; boxId: string; body: string; attribution?: string }>;
  addMores: ReadonlyArray<{ body: string; attribution?: string }>;
  receipts: ReadonlyArray<{ extractedText?: string; attribution?: string; includeInProvider?: boolean }>;
  provenance?: unknown;
}) {
  const providerContent = {
    notes: snapshot.notes.map((note) => ({ attribution: note.attribution ?? 'Note', content: note.body })),
    addMore: snapshot.addMores.map((block) => ({ attribution: block.attribution ?? 'Add More', content: block.body })),
    receipts: snapshot.receipts.filter((receipt) => receipt.includeInProvider !== false).map((receipt) => ({ attribution: receipt.attribution ?? 'Receipt', content: receipt.extractedText ?? '' })),
  };
  const payload = stableSerialize(providerContent);
  return { payload, digest: digest(payload) };
}

export function resolveSingleStateProfile(
  pinned: { provider: string; model: string; tokenizerVersion: string; contextBudget: number; available: boolean },
  _currentDefaults: { provider: string; model: string },
) {
  if (!pinned.available) throw new Error('GENERATION_PROFILE_UNAVAILABLE');
  return { ...pinned, mode: 'SINGLE_STATE' as const };
}
