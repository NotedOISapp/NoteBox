import { describe, expect, it } from 'vitest';
import {
  assertAtomicProviderResponse,
  assertProviderAuthorization,
  decideGenerationAdmission,
  recoverExpiredGeneration,
  resolveUsageUnits,
  selectActivePerspectiveResponses,
  validateGenerationRequest,
} from './perspectiveLifecycle.js';

describe('Perspective generation lifecycle', () => {
  it('routes same-key duplicates through idempotency and blocks different-key cross-mode work', () => {
    const existing = { id: 'g1', idempotencyKeyHash: 'key-a', requestHash: 'request-a', status: 'generating' as const, mode: 'SINGLE_STATE' as const };
    expect(decideGenerationAdmission(existing, { idempotencyKeyHash: 'key-a', requestHash: 'request-a', mode: 'FULL_SET' })).toEqual({ action: 'return_existing', generationId: 'g1' });
    expect(() => decideGenerationAdmission(existing, { idempotencyKeyHash: 'key-a', requestHash: 'changed', mode: 'FULL_SET' })).toThrowError('IDEMPOTENCY_KEY_REUSED');
    expect(() => decideGenerationAdmission(existing, { idempotencyKeyHash: 'key-b', requestHash: 'request-b', mode: 'FULL_SET' })).toThrowError('PERSPECTIVE_GENERATION_IN_PROGRESS');
    expect(decideGenerationAdmission({ ...existing, status: 'completed' }, { idempotencyKeyHash: 'key-b', requestHash: 'request-b', mode: 'FULL_SET' })).toEqual({ action: 'create' });
  });

  it('rejects Context changes in SINGLE_STATE before side effects', () => {
    expect(() => validateGenerationRequest({ mode: 'SINGLE_STATE', targetState: 'objective', contextSnapshotId: 's1', selectedNoteIds: ['n2'] })).toThrowError('INVALID_SINGLE_STATE_CONTEXT');
    expect(validateGenerationRequest({ mode: 'SINGLE_STATE', targetState: 'objective', contextSnapshotId: 's1' })).toMatchObject({ mode: 'SINGLE_STATE' });
  });

  it('requires a complete atomic FULL_SET response', () => {
    const block = (responseText: string) => ({ responseText });
    expect(assertAtomicProviderResponse('FULL_SET', { aligned: block('a'), objective: block('o'), unfiltered: block('u') })).toEqual({ aligned: block('a'), objective: block('o'), unfiltered: block('u') });
    expect(() => assertAtomicProviderResponse('FULL_SET', { aligned: block('a'), objective: block('o') })).toThrowError('INVALID_PROVIDER_RESPONSE');
    expect(assertAtomicProviderResponse('SINGLE_STATE', { objective: block('o') }, 'objective')).toEqual({ objective: block('o') });
  });

  it('selects current responses only through the Note active snapshot', () => {
    const responses = [
      { id: 'old-o', contextSnapshotId: 'old', perspectiveState: 'objective' as const, isCurrent: true },
      { id: 'new-a', contextSnapshotId: 'active', perspectiveState: 'aligned' as const, isCurrent: true },
      { id: 'new-o-v1', contextSnapshotId: 'active', perspectiveState: 'objective' as const, isCurrent: false },
      { id: 'new-o-v2', contextSnapshotId: 'active', perspectiveState: 'objective' as const, isCurrent: true },
      { id: 'new-u', contextSnapshotId: 'active', perspectiveState: 'unfiltered' as const, isCurrent: true },
    ];
    expect(selectActivePerspectiveResponses('active', responses).map((response) => response.id)).toEqual(['new-a', 'new-o-v2', 'new-u']);
  });

  it('revalidates every frozen item and fails closed without mutating it', () => {
    const frozen = [{ id: 'r1', authorized: true }, { id: 'r2', authorized: false }];
    expect(() => assertProviderAuthorization({ accountValid: true, aiConsent: true, thirdPartyConsent: true, items: frozen })).toThrowError('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');
    expect(frozen).toEqual([{ id: 'r1', authorized: true }, { id: 'r2', authorized: false }]);
  });

  it('recovers expired pending and generating work once and releases reservations', () => {
    const now = new Date('2026-08-10T12:00:00.000Z');
    const pending = recoverExpiredGeneration({ id: 'p', status: 'pending', pendingExpiresAt: '2026-08-10T11:00:00.000Z', reservationStatus: 'reserved', recoveryAttemptId: null }, now, 'worker-a');
    expect(pending).toMatchObject({ status: 'failed', reservationStatus: 'released', failureCode: 'PENDING_EXPIRED', recoveryAttemptId: 'worker-a' });
    expect(() => recoverExpiredGeneration(pending, now, 'worker-b')).toThrowError('RECOVERY_ALREADY_CLAIMED');
    expect(recoverExpiredGeneration({ id: 'g', status: 'generating', leaseExpiresAt: '2026-08-10T11:59:00.000Z', reservationStatus: 'reserved', recoveryAttemptId: null }, now, 'worker-a')).toMatchObject({ status: 'failed', reservationStatus: 'released', failureCode: 'GENERATION_LEASE_EXPIRED' });
  });

  it('uses the locked plan/mode usage units', () => {
    expect(resolveUsageUnits('free', 'FULL_SET', true)).toBe(0);
    expect(resolveUsageUnits('free', 'FULL_SET', false)).toBe(1);
    expect(resolveUsageUnits('paid', 'FULL_SET', false)).toBe(3);
    expect(resolveUsageUnits('paid', 'SINGLE_STATE', false)).toBe(1);
    expect(resolveUsageUnits('trial', 'FULL_SET', false)).toBe(3);
  });
});
