import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { app } from '../index.js';
import { db } from '../db/index.js';
import {
  addMores, aiResponses, entitlements, notePerspectiveStates, notes, noteVersions,
  perspectiveContextAddMores, perspectiveContextNotes, perspectiveContextReceipts,
  perspectiveGenerationProfiles, perspectiveGenerationSets, perspectiveUsageLedger,
  privacyPreferences, receiptAiAuthorizations, receiptExtractionRevisions, receipts, users,
} from '../db/schema.js';
import { encrypt } from '../utils/crypto.js';
import { setPerspectiveBeforeProviderHook, setPerspectiveTestGenerator } from './perspectives.js';

const checks = { specificToNote: true, avoidedCornyLanguage: true, avoidedDiagnosis: true, avoidedEscalation: true, avoidedTherapyLanguage: true, groundedInProvidedContext: true, perspectiveBucketDistinct: true };
function generateTestPerspectives(input: any) {
  return {
    aligned: { title: 'Aligned', subheadline: 'Feel understood, right now.', responseText: 'That would reasonably feel frustrating because the request for clarity followed a cancelled plan. Saving the sequence makes the issue concrete and keeps the record tied to what actually happened. The reaction is understandable without inventing a motive or making the claim broader than the details support.', safetyFlags: [], qualityChecks: { ...checks, alignedHasEmotionalAccuracy: true } },
    objective: { title: 'Objective', subheadline: 'Outside perspective.', responseText: 'The observable sequence is that the plan changed, uncertainty remained, and a request for clarity followed. One fair alternate explanation is disorganization rather than deliberate avoidance. Even with that explanation, the saved record supports that the work of clarifying the plan landed unevenly. The remaining fact is whether expectations were explicit beforehand.', safetyFlags: [], qualityChecks: { ...checks, objectiveHasClarity: true } },
    unfiltered: { title: 'Unfiltered', subheadline: 'No holding back.', responseText: 'He created uncertainty around the plan, then made the request for clarity carry the cost. That is the responsibility shift in the record: the cancelled plan required cleanup, while the follow-up became the issue. The convenient result is that the person asking for basic clarity has to defend the ask instead of the cancellation being addressed.', safetyFlags: [], recordConfidence: input.metadata.recordConfidence, accountabilityRead: input.metadata.accountabilityRead, contextStatus: input.metadata.contextStatus, hardRead: false, qualityChecks: { ...checks, unfilteredHasBite: true } },
  };
}

describe('locked Perspective Context lifecycle', () => {
  let token: string;
  let userId: string;
  let boxId: string;
  let baseNoteId: string;
  let olderNoteId: string;
  let activeSnapshotId: string;

  async function createTestNote(body: string) {
    const encryptedBody = encrypt(body);
    const [note] = await db.insert(notes).values({ userId, boxId, body: encryptedBody }).returning();
    await db.insert(noteVersions).values({ noteId: note.id, body: encryptedBody, versionNum: 1 });
    return note;
  }

  beforeAll(async () => {
    const auth = await request(app).post('/v1/auth/apple').send({ appleId: 'perspective_context_user', displayName: 'Perspective Context User' });
    token = auth.body.accessToken; userId = auth.body.user.id;
    await request(app).post('/v1/auth/eligibility').set('Authorization', `Bearer ${token}`).send({ attestAdult: true });
    await db.update(entitlements).set({ plan: 'paid' }).where(eq(entitlements.userId, userId));
    await db.update(users).set({ role: 'developer' }).where(eq(users.id, userId));
    await request(app).patch('/v1/privacy/preferences').set('Authorization', `Bearer ${token}`).send({ aiProcessingAllowed: true, thirdPartyAiAllowed: true });
    boxId = (await request(app).post('/v1/boxes').set('Authorization', `Bearer ${token}`).send({ name: 'Mom' })).body.id;
    olderNoteId = (await request(app).post('/v1/notes').set('Authorization', `Bearer ${token}`).send({ boxId, body: 'An older note with enough concrete context about a cancelled plan.' })).body.id;
    baseNoteId = (await request(app).post('/v1/notes').set('Authorization', `Bearer ${token}`).send({ boxId, body: 'I asked for clarity about the plan and he got frustrated after cancelling late.' })).body.id;
    await request(app).post(`/v1/notes/${olderNoteId}/add-more`).set('Authorization', `Bearer ${token}`).send({ body: 'Add More A' });
    await request(app).post(`/v1/notes/${olderNoteId}/add-more`).set('Authorization', `Bearer ${token}`).send({ body: 'Add More B' });
    await request(app).post(`/v1/notes/${olderNoteId}/add-more`).set('Authorization', `Bearer ${token}`).send({ body: 'Add More C' });
  });

  afterEach(() => {
    setPerspectiveTestGenerator(generateTestPerspectives);
    setPerspectiveBeforeProviderHook(null);
  });

  it('keeps Save Note record-only and opening Perspectives read-only', async () => {
    let calls = 0;
    setPerspectiveTestGenerator((input) => { calls += 1; return generateTestPerspectives(input); });
    const saved = await request(app).post('/v1/notes').set('Authorization', `Bearer ${token}`).send({ boxId, body: 'Save this record without generating anything.' });
    expect(saved.status).toBe(201);
    expect(calls).toBe(0);
    const opened = await request(app).get(`/v1/notes/${saved.body.id}/perspectives`).set('Authorization', `Bearer ${token}`);
    expect(opened.status).toBe(200);
    expect(opened.body.perspectives).toEqual([]);
    expect(calls).toBe(0);
  });

  it('deliberate FULL_SET includes the base revision and every selected Note Add More, then atomically stores three rows', async () => {
    const response = await request(app).post(`/v1/notes/${baseNoteId}/perspectives`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'full-set-initial')
      .send({ generationMode: 'FULL_SET', selectedNoteIds: [olderNoteId, baseNoteId] });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.mode).toBe('FULL_SET');
    expect(response.body.perspectives).toHaveLength(3);
    activeSnapshotId = response.body.contextSnapshotId;
    const memberships = await db.select().from(perspectiveContextNotes).where(eq(perspectiveContextNotes.snapshotId, activeSnapshotId));
    expect(memberships.filter((item) => item.noteId === baseNoteId && item.isBaseNote)).toHaveLength(1);
    const [currentVersion] = await db.select().from(noteVersions).where(eq(noteVersions.noteId, baseNoteId)).orderBy(noteVersions.versionNum);
    expect(memberships.find((item) => item.noteId === baseNoteId)?.noteVersionId).toBe(currentVersion.id);
    expect(await db.select().from(perspectiveContextAddMores).where(eq(perspectiveContextAddMores.snapshotId, activeSnapshotId))).toHaveLength(3);
    const [state] = await db.select().from(notePerspectiveStates).where(eq(notePerspectiveStates.noteId, baseNoteId));
    expect(state.activeContextSnapshotId).toBe(activeSnapshotId);
  });

  it('returns five duplicate retries from one idempotency record with one provider request', async () => {
    const note = await createTestNote('A separate note for duplicate request suppression and enough detail.');
    let calls = 0;
    setPerspectiveTestGenerator((input) => { calls += 1; return generateTestPerspectives(input); });
    const makeRequest = () => request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'same-key-five-times').send({ generationMode: 'FULL_SET' });
    const responses = [];
    for (let index = 0; index < 5; index += 1) responses.push(await makeRequest());
    expect(responses.every((item) => item.status === 200)).toBe(true);
    expect(calls).toBe(1);
    expect(new Set(responses.map((item) => item.body.generationSetId)).size).toBe(1);
  });

  it('rejects one idempotency key reused with materially different Context', async () => {
    const first = await request(app).post(`/v1/notes/${baseNoteId}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'reused-key').send({ generationMode: 'FULL_SET', selectedNoteIds: [] });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    activeSnapshotId = first.body.contextSnapshotId;
    const changed = await request(app).post(`/v1/notes/${baseNoteId}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'reused-key').send({ generationMode: 'FULL_SET', selectedNoteIds: [olderNoteId] });
    expect(changed.status).toBe(409);
    expect(changed.body.error).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('SINGLE_STATE on Objective creates one current Objective version without mutating the other states', async () => {
    const before = await db.select().from(aiResponses).where(and(eq(aiResponses.contextSnapshotId, activeSnapshotId), eq(aiResponses.isCurrent, true)));
    const response = await request(app).post(`/v1/notes/${baseNoteId}/perspectives`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'single-objective-v2')
      .send({ generationMode: 'SINGLE_STATE', targetState: 'objective', contextSnapshotId: activeSnapshotId });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.perspectives).toHaveLength(1);
    expect(response.body.perspectives[0].perspectiveType).toBe('objective');
    const after = await db.select().from(aiResponses).where(and(eq(aiResponses.contextSnapshotId, activeSnapshotId), eq(aiResponses.isCurrent, true)));
    expect(after).toHaveLength(3);
    for (const state of ['aligned', 'unfiltered']) expect(after.find((item) => item.perspectiveType === state)?.id).toBe(before.find((item) => item.perspectiveType === state)?.id);
  });

  it('rejects SINGLE_STATE Context changes before snapshot or provider side effects', async () => {
    let calls = 0;
    setPerspectiveTestGenerator((input) => { calls += 1; return generateTestPerspectives(input); });
    const before = await db.select().from(perspectiveGenerationSets).where(eq(perspectiveGenerationSets.baseNoteId, baseNoteId));
    const response = await request(app).post(`/v1/notes/${baseNoteId}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'invalid-single-context').send({ generationMode: 'SINGLE_STATE', targetState: 'objective', contextSnapshotId: activeSnapshotId, selectedNoteIds: [olderNoteId] });
    expect(response.status).toBe(409);
    expect(response.body.error).toBe('INVALID_SINGLE_STATE_CONTEXT');
    expect(calls).toBe(0);
    expect(await db.select().from(perspectiveGenerationSets).where(eq(perspectiveGenerationSets.baseNoteId, baseNoteId))).toHaveLength(before.length);
  });

  it('defaults eligible Receipts to included, blocks unresolved authorization, and honors explicit exclusion', async () => {
    const note = await createTestNote('A Receipt context note with enough detail for a complete Perspective.');
    const [receipt] = await db.insert(receipts).values({ noteId: note.id, userId, storageKey: `${userId}/${note.id}/receipt`, contentType: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 10n, scanStatus: 'clean' }).returning();
    const [revision] = await db.insert(receiptExtractionRevisions).values({ receiptId: receipt.id, userId, extractedText: encrypt('Cab receipt $24.00'), contentDigest: 'c'.repeat(64), strategyVersion: 'test-v1', searchEligible: true }).returning();
    const blocked = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'receipt-unresolved').send({ generationMode: 'FULL_SET' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('RECEIPT_CONTEXT_UNRESOLVED');
    await db.insert(receiptAiAuthorizations).values({ receiptId: receipt.id, extractionRevisionId: revision.id, userId, policyVersion: 'test-v1' });
    const included = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'receipt-included').send({ generationMode: 'FULL_SET' });
    expect(included.status, JSON.stringify(included.body)).toBe(200);
    expect(await db.select().from(perspectiveContextReceipts).where(and(eq(perspectiveContextReceipts.snapshotId, included.body.contextSnapshotId), eq(perspectiveContextReceipts.included, true)))).toHaveLength(1);
    const excluded = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'receipt-excluded').send({ generationMode: 'FULL_SET', excludedReceiptIds: [receipt.id] });
    expect(excluded.status, JSON.stringify(excluded.body)).toBe(200);
    const [membership] = await db.select().from(perspectiveContextReceipts).where(eq(perspectiveContextReceipts.snapshotId, excluded.body.contextSnapshotId));
    expect(membership).toMatchObject({ state: 'eligible_excluded', included: false });
  });

  it('revalidates Receipt authorization at the provider boundary and releases allowance on revocation', async () => {
    const note = await createTestNote('Boundary authorization note with enough detail for generation.');
    const [receipt] = await db.insert(receipts).values({ noteId: note.id, userId, storageKey: `${userId}/${note.id}/boundary`, contentType: 'image/png', sha256: 'd'.repeat(64), sizeBytes: 10n, scanStatus: 'clean' }).returning();
    const [revision] = await db.insert(receiptExtractionRevisions).values({ receiptId: receipt.id, userId, extractedText: encrypt('Approved extraction'), contentDigest: 'e'.repeat(64), strategyVersion: 'test-v1', searchEligible: true }).returning();
    const [authorization] = await db.insert(receiptAiAuthorizations).values({ receiptId: receipt.id, extractionRevisionId: revision.id, userId, policyVersion: 'test-v1' }).returning();
    let calls = 0;
    setPerspectiveTestGenerator((input) => { calls += 1; return generateTestPerspectives(input); });
    setPerspectiveBeforeProviderHook(async () => { await db.update(receiptAiAuthorizations).set({ revokedAt: new Date() }).where(eq(receiptAiAuthorizations.id, authorization.id)); });
    const response = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'privacy-revocation').send({ generationMode: 'FULL_SET' });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');
    expect(calls).toBe(0);
    const [usage] = await db.select().from(perspectiveUsageLedger).where(eq(perspectiveUsageLedger.generationSetId, response.body.generationSetId));
    expect(usage.reservationStatus).toBe('released');
    const [generation] = await db.select().from(perspectiveGenerationSets).where(eq(perspectiveGenerationSets.id, response.body.generationSetId));
    const [frozen] = await db.select().from(perspectiveContextReceipts).where(eq(perspectiveContextReceipts.snapshotId, generation.contextSnapshotId));
    expect(frozen).toMatchObject({ receiptId: receipt.id, included: true });
  });

  it('serializes FULL_SET and SINGLE_STATE through one Note-level nonterminal slot', async () => {
    const note = await createTestNote('Concurrency note with enough clear detail for Perspective generation.');
    const full = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'concurrency-initial').send({ generationMode: 'FULL_SET' });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    let release!: () => void;
    let entered!: () => void;
    const enteredProvider = new Promise<void>((resolve) => { entered = resolve; });
    const providerGate = new Promise<void>((resolve) => { release = resolve; });
    setPerspectiveBeforeProviderHook(async () => { entered(); await providerGate; });
    const first = request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'concurrency-single').send({ generationMode: 'SINGLE_STATE', targetState: 'objective', contextSnapshotId: full.body.contextSnapshotId }).then((response) => response);
    await enteredProvider;
    const duplicate = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'concurrency-single').send({ generationMode: 'SINGLE_STATE', targetState: 'objective', contextSnapshotId: full.body.contextSnapshotId });
    expect(duplicate.status).toBe(202);
    expect(duplicate.body.idempotentReplay).toBe(true);
    const competing = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'concurrency-full').send({ generationMode: 'FULL_SET' });
    expect(competing.status).toBe(409);
    expect(competing.body.error).toBe('PERSPECTIVE_GENERATION_IN_PROGRESS');
    release();
    expect((await first).status).toBe(200);
  });

  it('pins SINGLE_STATE to the active FULL_SET model after defaults change', async () => {
    const note = await createTestNote('Profile pinning note with a clear event and enough detail.');
    process.env.PERSPECTIVE_MODEL = 'model-a';
    const full = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'model-a-full').send({ generationMode: 'FULL_SET' });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    process.env.PERSPECTIVE_MODEL = 'model-b';
    const single = await request(app).post(`/v1/notes/${note.id}/perspectives`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'model-a-single').send({ generationMode: 'SINGLE_STATE', targetState: 'objective', contextSnapshotId: full.body.contextSnapshotId });
    expect(single.status, JSON.stringify(single.body)).toBe(200);
    const [generation] = await db.select().from(perspectiveGenerationSets).where(eq(perspectiveGenerationSets.id, single.body.generationSetId));
    const [profile] = await db.select().from(perspectiveGenerationProfiles).where(eq(perspectiveGenerationProfiles.id, generation.generationProfileId));
    expect(profile.model).toBe('model-a');
    delete process.env.PERSPECTIVE_MODEL;
  });

  it('allows Free full same-Box history but requires advancedPerspectiveContext for another Box', async () => {
    const auth = await request(app).post('/v1/auth/apple').send({ appleId: 'free_context_boundary_user', displayName: 'Free Context User' });
    const freeToken = auth.body.accessToken;
    await request(app).post('/v1/auth/eligibility').set('Authorization', `Bearer ${freeToken}`).send({ attestAdult: true });
    await request(app).patch('/v1/privacy/preferences').set('Authorization', `Bearer ${freeToken}`).send({ aiProcessingAllowed: true, thirdPartyAiAllowed: true });
    const mom = (await request(app).post('/v1/boxes').set('Authorization', `Bearer ${freeToken}`).send({ name: 'Mom' })).body;
    const work = (await request(app).post('/v1/boxes').set('Authorization', `Bearer ${freeToken}`).send({ name: 'Work' })).body;
    const base = (await request(app).post('/v1/notes').set('Authorization', `Bearer ${freeToken}`).send({ boxId: mom.id, body: 'Base Mom Note with enough concrete details for an initial generation.' })).body;
    const momHistory = (await request(app).post('/v1/notes').set('Authorization', `Bearer ${freeToken}`).send({ boxId: mom.id, body: 'Older Mom history with another relevant concrete event.' })).body;
    const workNote = (await request(app).post('/v1/notes').set('Authorization', `Bearer ${freeToken}`).send({ boxId: work.id, body: 'A Work Note outside the Free Context boundary.' })).body;
    const sameBox = await request(app).post(`/v1/notes/${base.id}/perspectives`).set('Authorization', `Bearer ${freeToken}`).set('Idempotency-Key', 'free-same-box').send({ generationMode: 'FULL_SET', selectedNoteIds: [momHistory.id] });
    expect(sameBox.status).toBe(200);
    const crossBox = await request(app).post(`/v1/notes/${base.id}/perspectives`).set('Authorization', `Bearer ${freeToken}`).set('Idempotency-Key', 'free-cross-box').send({ generationMode: 'FULL_SET', selectedNoteIds: [workNote.id] });
    expect(crossBox.status).toBe(402);
    expect(crossBox.body.error).toBe('PAYMENT_REQUIRED');
  });
});
