import type { GenerationMode, PerspectiveState } from './perspectiveContext.js';

type GenerationStatus = 'pending' | 'generating' | 'completed' | 'failed';

interface ExistingGeneration {
  id: string;
  idempotencyKeyHash: string;
  requestHash: string;
  status: GenerationStatus;
  mode: GenerationMode;
}

export function decideGenerationAdmission(existing: ExistingGeneration | null, request: { idempotencyKeyHash: string; requestHash: string; mode: GenerationMode }) {
  if (!existing) return { action: 'create' as const };
  if (existing.idempotencyKeyHash === request.idempotencyKeyHash) {
    if (existing.requestHash !== request.requestHash) throw new Error('IDEMPOTENCY_KEY_REUSED');
    return { action: 'return_existing' as const, generationId: existing.id };
  }
  if (existing.status === 'pending' || existing.status === 'generating') throw new Error('PERSPECTIVE_GENERATION_IN_PROGRESS');
  return { action: 'create' as const };
}

export function validateGenerationRequest(input: {
  mode: GenerationMode;
  targetState?: PerspectiveState;
  contextSnapshotId?: string;
  selectedNoteIds?: readonly string[];
  excludedReceiptIds?: readonly string[];
  requestedBoxIds?: readonly string[];
  requestedPersonIds?: readonly string[];
}) {
  if (input.mode === 'SINGLE_STATE') {
    const changesContext = (input.selectedNoteIds?.length ?? 0) > 0
      || (input.excludedReceiptIds?.length ?? 0) > 0
      || (input.requestedBoxIds?.length ?? 0) > 0
      || (input.requestedPersonIds?.length ?? 0) > 0;
    if (changesContext) throw new Error('INVALID_SINGLE_STATE_CONTEXT');
    if (!input.targetState || !input.contextSnapshotId) throw new Error('INVALID_SINGLE_STATE_REQUEST');
  } else if (input.targetState || input.contextSnapshotId) {
    throw new Error('INVALID_FULL_SET_REQUEST');
  }
  return input;
}

export function assertAtomicProviderResponse(mode: GenerationMode, response: Partial<Record<PerspectiveState, unknown>>, targetState?: PerspectiveState) {
  const validBlock = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    const block = value as Record<string, unknown>;
    return typeof block.responseText === 'string' && block.responseText.trim().length > 0;
  };
  if (mode === 'FULL_SET') {
    if (!validBlock(response.aligned) || !validBlock(response.objective) || !validBlock(response.unfiltered)) throw new Error('INVALID_PROVIDER_RESPONSE');
    return { aligned: response.aligned, objective: response.objective, unfiltered: response.unfiltered };
  }
  if (!targetState || !validBlock(response[targetState]) || Object.entries(response).some(([state, value]) => state !== targetState && value !== undefined)) throw new Error('INVALID_PROVIDER_RESPONSE');
  return { [targetState]: response[targetState] };
}

export function selectActivePerspectiveResponses<T extends { contextSnapshotId: string | null; perspectiveState: PerspectiveState; isCurrent: boolean }>(activeContextSnapshotId: string, responses: readonly T[]): T[] {
  const order: Record<PerspectiveState, number> = { aligned: 0, objective: 1, unfiltered: 2 };
  return responses
    .filter((response) => response.contextSnapshotId === activeContextSnapshotId && response.isCurrent)
    .sort((a, b) => order[a.perspectiveState] - order[b.perspectiveState]);
}

export function assertProviderAuthorization(input: {
  accountValid: boolean;
  aiConsent: boolean;
  thirdPartyConsent: boolean;
  items: ReadonlyArray<{ authorized: boolean }>;
}): void {
  if (!input.accountValid || !input.aiConsent || !input.thirdPartyConsent || input.items.some((item) => !item.authorized)) {
    throw new Error('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');
  }
}

interface RecoverableGeneration {
  id: string;
  status: GenerationStatus;
  pendingExpiresAt?: string;
  leaseExpiresAt?: string;
  reservationStatus: 'reserved' | 'consumed' | 'released';
  recoveryAttemptId: string | null;
  failureCode?: string;
}

export function recoverExpiredGeneration<T extends RecoverableGeneration>(generation: T, now: Date, recoveryAttemptId: string): T & { status: 'failed'; reservationStatus: 'released'; failureCode: string; recoveryAttemptId: string } {
  if (generation.recoveryAttemptId || generation.status === 'failed' || generation.status === 'completed') throw new Error('RECOVERY_ALREADY_CLAIMED');
  const expiration = generation.status === 'pending' ? generation.pendingExpiresAt : generation.status === 'generating' ? generation.leaseExpiresAt : undefined;
  if (!expiration || new Date(expiration).getTime() > now.getTime()) throw new Error('GENERATION_NOT_STALE');
  return {
    ...generation,
    status: 'failed',
    reservationStatus: 'released',
    failureCode: generation.status === 'pending' ? 'PENDING_EXPIRED' : 'GENERATION_LEASE_EXPIRED',
    recoveryAttemptId,
  };
}

export function resolveUsageUnits(plan: 'free' | 'paid' | 'trial', mode: GenerationMode, isInitial: boolean): number {
  if (plan === 'free') return isInitial ? 0 : 1;
  return mode === 'FULL_SET' ? 3 : 1;
}
