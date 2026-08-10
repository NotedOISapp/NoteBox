import { Router, Response } from 'express';
import { z } from 'zod';
import { zodResponseFormat } from 'openai/helpers/zod';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { AuthenticatedRequest, authMiddleware } from '../middleware/auth.js';
import { eligibilityMiddleware } from '../middleware/eligibility.js';
import { auditRoute } from '../middleware/audit.js';
import { db } from '../db/index.js';
import {
  addMores, aiProcessingJobs, aiResponses, notePerspectiveStates, noteVersions, notes,
  people, personMentions, perspectiveContextAddMores, perspectiveContextNotes,
  perspectiveContextReceipts, perspectiveContextSnapshots, perspectiveGenerationProfiles,
  perspectiveGenerationSets, perspectiveMigrationAudits, perspectiveUsageLedger,
  privacyPreferences, receiptAiAuthorizations, receiptExtractionRevisions, receipts, users,
} from '../db/schema.js';
import { decrypt, encrypt } from '../utils/crypto.js';
import { openai } from '../utils/openai.js';
import { SYSTEM_PROMPT, PerspectivesOutputSchema, RecordConfidence, AccountabilityRead, ContextStatus } from '../utils/prompts.js';
import { assertPerspectiveCompliance, containsBannedLanguage, normalizePunctuation } from '../utils/perspectiveCompliance.js';
import { getEffectiveEntitlement } from '../services/entitlementResolver.js';
import {
  canonicalizeGenerationIntent, classifyReceipt, digest, getPerspectiveMaxInputTokens,
  PERSPECTIVE_CONTEXT_VERSION, PerspectiveState, serializeProviderContext, stableSerialize,
} from '../services/perspectiveContext.js';
import { assertAtomicProviderResponse, validateGenerationRequest } from '../services/perspectiveLifecycle.js';
import { SEARCH_NORMALIZATION_VERSION } from '../services/canonicalSearch.js';
import { logError } from '../utils/logger.js';

const router = Router();
router.use(authMiddleware);
router.use(eligibilityMiddleware);

const requestSchema = z.object({
  generationMode: z.enum(['FULL_SET', 'SINGLE_STATE']),
  targetState: z.enum(['aligned', 'objective', 'unfiltered']).optional(),
  contextSnapshotId: z.string().uuid().optional(),
  selectedNoteIds: z.array(z.string().uuid()).default([]),
  excludedReceiptIds: z.array(z.string().uuid()).default([]),
  requestedBoxIds: z.array(z.string().uuid()).default([]),
  requestedPersonIds: z.array(z.string().uuid()).default([]),
  intensity: z.string().max(32).optional(),
}).strict();

export interface PerspectiveTestGeneratorInput {
  body: string;
  historyCount: number;
  receiptTextCount: number;
  mode: 'FULL_SET' | 'SINGLE_STATE';
  targetState?: PerspectiveState;
  serializedProviderInput: string;
  providerAttemptKey: string;
  metadata: { recordConfidence: RecordConfidence; accountabilityRead: AccountabilityRead; contextStatus: ContextStatus };
}
type PerspectiveTestGenerator = (input: PerspectiveTestGeneratorInput) => any | Promise<any>;
type BeforeProviderHook = (generationSetId: string) => void | Promise<void>;

function getPerspectiveTestGenerator(): PerspectiveTestGenerator | null {
  return process.env.NODE_ENV === 'test' ? (globalThis as any).__noteboxPerspectiveTestGenerator ?? null : null;
}
function getBeforeProviderHook(): BeforeProviderHook | null {
  return process.env.NODE_ENV === 'test' ? (globalThis as any).__noteboxBeforePerspectiveProviderHook ?? null : null;
}
export function setPerspectiveTestGenerator(generator: PerspectiveTestGenerator | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Perspective test adapters can only be configured in the test environment.');
  (globalThis as any).__noteboxPerspectiveTestGenerator = generator;
}
export function setPerspectiveBeforeProviderHook(hook: BeforeProviderHook | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Perspective test adapters can only be configured in the test environment.');
  (globalThis as any).__noteboxBeforePerspectiveProviderHook = hook;
}

function currentModel() { return process.env.PERSPECTIVE_MODEL?.trim() || 'gpt-4o-mini'; }
function currentProvider() { return openai ? 'openai' : 'test-adapter'; }
const PROMPT_VERSION = 'perspective-prompt-v1';
const FULL_SCHEMA_VERSION = 'perspective-full-set-schema-v1';
const SINGLE_SCHEMA_VERSION = 'perspective-single-state-schema-v1';
const TOKENIZER_VERSION = 'utf8-chars-div4-v1';
const SAFETY_PROFILE_VERSION = 'notebox-safety-v1';

function selectedContextTokenCount(payload: string): number { return Math.ceil(Buffer.byteLength(payload, 'utf8') / 4); }
function responseRows(rows: any[]) {
  return rows.map((row) => ({
    id: row.id, perspectiveType: row.perspectiveType, responseText: decrypt(row.responseText),
    versionNum: row.versionNum, isCurrent: row.isCurrent, contextSnapshotId: row.contextSnapshotId,
    generationSetId: row.generationSetId, provenanceStatus: row.provenanceStatus,
  }));
}

async function returnExisting(res: Response, generation: any): Promise<void> {
  if (generation.status === 'completed') {
    const rows = await db.select().from(aiResponses).where(eq(aiResponses.generationSetId, generation.id)).orderBy(aiResponses.perspectiveType);
    res.status(200).json({ generationSetId: generation.id, contextSnapshotId: generation.contextSnapshotId, status: generation.status, mode: generation.mode, perspectives: responseRows(rows), idempotentReplay: true });
    return;
  }
  res.status(generation.status === 'failed' ? 409 : 202).json({ generationSetId: generation.id, contextSnapshotId: generation.contextSnapshotId, status: generation.status, failureCode: generation.failureCode, idempotentReplay: true });
}

async function assertCurrentProviderAuthorization(userId: string, snapshotId: string): Promise<void> {
  const [user] = await db.select({ status: users.status }).from(users).where(eq(users.id, userId)).limit(1);
  const [prefs] = await db.select().from(privacyPreferences).where(eq(privacyPreferences.userId, userId)).limit(1);
  if (!user || user.status !== 'active' || !prefs?.aiProcessingAllowed || !prefs.thirdPartyAiAllowed) throw new Error('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');

  const memberships = await db.select().from(perspectiveContextNotes).where(eq(perspectiveContextNotes.snapshotId, snapshotId));
  if (memberships.length === 0) throw new Error('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');
  const activeNotes = await db.select({ id: notes.id }).from(notes).where(and(eq(notes.userId, userId), inArray(notes.id, memberships.map((item) => item.noteId)), isNull(notes.deletedAt)));
  if (activeNotes.length !== memberships.length) throw new Error('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');

  const included = await db.select().from(perspectiveContextReceipts).where(and(eq(perspectiveContextReceipts.snapshotId, snapshotId), eq(perspectiveContextReceipts.included, true)));
  for (const item of included) {
    if (!item.extractionRevisionId) throw new Error('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');
    const [authorized] = await db.select({ id: receiptAiAuthorizations.id })
      .from(receiptAiAuthorizations)
      .innerJoin(receiptExtractionRevisions, eq(receiptExtractionRevisions.id, receiptAiAuthorizations.extractionRevisionId))
      .innerJoin(receipts, eq(receipts.id, receiptAiAuthorizations.receiptId))
      .where(and(
        eq(receiptAiAuthorizations.userId, userId), eq(receiptAiAuthorizations.receiptId, item.receiptId),
        eq(receiptAiAuthorizations.extractionRevisionId, item.extractionRevisionId), isNull(receiptAiAuthorizations.revokedAt),
        isNull(receiptExtractionRevisions.deletedAt), eq(receipts.scanStatus, 'clean'),
      )).limit(1);
    if (!authorized) throw new Error('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');
  }
}

function resolveMetadata(text: string): { recordConfidence: RecordConfidence; accountabilityRead: AccountabilityRead; contextStatus: ContextStatus } {
  const lower = text.toLocaleLowerCase('en-US');
  let recordConfidence: RecordConfidence = text.length < 30 ? 'thin' : 'developing';
  let accountabilityRead: AccountabilityRead = text.length < 30 ? 'insufficient_context' : 'mixed';
  let contextStatus: ContextStatus = text.length < 30 ? 'missing_decisive_fact' : 'complete_enough';
  if (lower.includes('cancel') || lower.includes('late')) recordConfidence = 'strong';
  if (lower.includes('my fault') || lower.includes('i forgot') || lower.includes('i should have')) accountabilityRead = 'user_primary_cause';
  return { recordConfidence, accountabilityRead, contextStatus };
}

async function invokeProvider(input: PerspectiveTestGeneratorInput, providerRequest: any): Promise<any> {
  const testGenerator = getPerspectiveTestGenerator();
  if (testGenerator) {
    const result = await testGenerator(input);
    return input.mode === 'SINGLE_STATE' && input.targetState && result[input.targetState] ? { [input.targetState]: result[input.targetState] } : result;
  }
  if (!openai) throw new Error('AI_SERVICE_UNAVAILABLE');
  const schema = input.mode === 'FULL_SET'
    ? PerspectivesOutputSchema
    : z.object({ [input.targetState!]: (PerspectivesOutputSchema.shape as any)[input.targetState!] });
  const completion = await openai.chat.completions.parse({
    model: providerRequest.model,
    messages: providerRequest.messages,
    response_format: zodResponseFormat(schema, input.mode === 'FULL_SET' ? 'notebox_perspectives' : `notebox_${input.targetState}`),
  }, { headers: { 'Idempotency-Key': input.providerAttemptKey } });
  const parsed = completion.choices[0]?.message.parsed;
  if (!parsed) throw new Error('INVALID_PROVIDER_RESPONSE');
  return parsed;
}

router.post('/:id/perspectives', auditRoute('generate_perspectives', 'note'), async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const baseNoteId = req.params.id as string;
  const [baseNote] = await db.select().from(notes).where(and(eq(notes.id, baseNoteId), eq(notes.userId, userId), isNull(notes.deletedAt))).limit(1);
  if (!baseNote) { res.status(404).json({ error: 'NotFoundError' }); return; }
  const idempotencyKey = req.header('Idempotency-Key')?.trim();
  if (!idempotencyKey || idempotencyKey.length > 200) { res.status(400).json({ error: 'IDEMPOTENCY_KEY_REQUIRED' }); return; }
  const parsed = requestSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'INVALID_GENERATION_REQUEST', details: parsed.error.flatten() }); return; }
  try { validateGenerationRequest({ mode: parsed.data.generationMode, targetState: parsed.data.targetState, contextSnapshotId: parsed.data.contextSnapshotId, selectedNoteIds: parsed.data.selectedNoteIds, excludedReceiptIds: parsed.data.excludedReceiptIds, requestedBoxIds: parsed.data.requestedBoxIds, requestedPersonIds: parsed.data.requestedPersonIds }); }
  catch (error) { res.status(409).json({ error: (error as Error).message }); return; }

  const canonical = canonicalizeGenerationIntent({ baseNoteId, ...parsed.data });
  const idempotencyKeyHash = digest(`${userId}:${idempotencyKey}`);
  const [sameKey] = await db.select().from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.userId, userId), eq(perspectiveGenerationSets.idempotencyKeyHash, idempotencyKeyHash))).limit(1);
  if (sameKey) {
    if (sameKey.requestHash !== canonical.hash) { res.status(409).json({ error: 'IDEMPOTENCY_KEY_REUSED' }); return; }
    await returnExisting(res, sameKey); return;
  }

  let generationSetId: string | null = null;
  let processingJobId: string | null = null;
  try {
    const [prefs] = await db.select().from(privacyPreferences).where(eq(privacyPreferences.userId, userId)).limit(1);
    if (!prefs?.aiProcessingAllowed || !prefs.thirdPartyAiAllowed) { res.status(403).json({ error: 'ConsentRequired' }); return; }
    const entitlement = await getEffectiveEntitlement(userId);
    if (parsed.data.requestedPersonIds.length > 0 && !entitlement.capabilities.advancedPerspectiveContext) { res.status(402).json({ error: 'PAYMENT_REQUIRED' }); return; }

    let snapshotId: string;
    let profileId: string;
    let providerPayload = '';
    let profileProvider = currentProvider();
    let profileModel = currentModel();
    let profileTokenizer = TOKENIZER_VERSION;
    let profileBudget = getPerspectiveMaxInputTokens(process.env);
    let snapshotNotes: any[] = [];
    let snapshotAddMores: any[] = [];
    let snapshotReceipts: any[] = [];

    if (parsed.data.generationMode === 'FULL_SET') {
      const selectedIds = new Set(canonical.intent.selectedNoteIds);
      if (parsed.data.requestedPersonIds.length > 0) {
        const ownedPeople = await db.select({ id: people.id }).from(people).where(and(eq(people.userId, userId), inArray(people.id, parsed.data.requestedPersonIds)));
        if (ownedPeople.length !== new Set(parsed.data.requestedPersonIds).size) { res.status(404).json({ error: 'CONTEXT_PERSON_NOT_FOUND' }); return; }
        const linked = await db.select({ noteId: personMentions.sourceId }).from(personMentions).where(and(eq(personMentions.userId, userId), inArray(personMentions.linkedPersonId, parsed.data.requestedPersonIds), eq(personMentions.status, 'confirmed')));
        linked.forEach((item) => selectedIds.add(item.noteId));
      }
      const selected = await db.select().from(notes).where(and(eq(notes.userId, userId), inArray(notes.id, [...selectedIds]), isNull(notes.deletedAt)));
      if (selected.length !== selectedIds.size) { res.status(404).json({ error: 'CONTEXT_NOTE_NOT_FOUND' }); return; }
      if (!entitlement.capabilities.advancedPerspectiveContext && selected.some((note) => note.boxId !== baseNote.boxId)) { res.status(402).json({ error: 'PAYMENT_REQUIRED' }); return; }
      const selectedMap = new Map(selected.map((note) => [note.id, note]));
      const ordered = [baseNote, ...[...selectedIds].filter((id) => id !== baseNoteId).sort().map((id) => selectedMap.get(id)!)];
      for (const note of ordered) {
        const [version] = await db.select().from(noteVersions).where(eq(noteVersions.noteId, note.id)).orderBy(desc(noteVersions.versionNum)).limit(1);
        if (!version) throw new Error('NOTE_VERSION_NOT_FOUND');
        snapshotNotes.push({ id: note.id, versionId: version.id, boxId: note.boxId, body: decrypt(version.body), attribution: note.id === baseNoteId ? 'Current Note' : `Note ${note.createdAt.toISOString().slice(0, 10)}` });
      }
      const selectedAddMores = await db.select().from(addMores).where(inArray(addMores.noteId, ordered.map((note) => note.id))).orderBy(addMores.createdAt);
      snapshotAddMores = selectedAddMores.map((block) => ({ id: block.id, noteId: block.noteId, body: decrypt(block.body), attribution: `Add More ${block.createdAt.toISOString().slice(0, 10)}` }));

      const attachedReceipts = await db.select().from(receipts).where(and(eq(receipts.userId, userId), inArray(receipts.noteId, ordered.map((note) => note.id))));
      const exclusions = new Set(parsed.data.excludedReceiptIds);
      for (const receipt of attachedReceipts) {
        const [revision] = await db.select().from(receiptExtractionRevisions).where(and(eq(receiptExtractionRevisions.receiptId, receipt.id), eq(receiptExtractionRevisions.userId, userId), isNull(receiptExtractionRevisions.deletedAt))).orderBy(desc(receiptExtractionRevisions.createdAt)).limit(1);
        const [authorization] = revision ? await db.select().from(receiptAiAuthorizations).where(and(eq(receiptAiAuthorizations.userId, userId), eq(receiptAiAuthorizations.receiptId, receipt.id), eq(receiptAiAuthorizations.extractionRevisionId, revision.id), isNull(receiptAiAuthorizations.revokedAt))).limit(1) : [];
        const classified = classifyReceipt({ owned: true, correctParent: selectedIds.has(receipt.noteId), deleted: false, orphaned: false, securityStatus: receipt.scanStatus === 'clean' ? 'clean' : receipt.scanStatus === 'pending' ? 'pending' : 'blocked', aiAuthorized: Boolean(authorization), extractionReady: Boolean(revision), extractionRevisionId: revision?.id }, exclusions.has(receipt.id));
        snapshotReceipts.push({ id: receipt.id, noteId: receipt.noteId, extractionRevisionId: revision?.id ?? null, extractedText: revision ? decrypt(revision.extractedText) : undefined, ...classified });
      }
      if (snapshotReceipts.some((receipt) => receipt.blocksGeneration)) { res.status(409).json({ error: 'RECEIPT_CONTEXT_UNRESOLVED', receipts: snapshotReceipts.map(({ extractedText, ...receipt }) => receipt) }); return; }
      const serializedContext = serializeProviderContext({ notes: snapshotNotes, addMores: snapshotAddMores, receipts: snapshotReceipts.filter((receipt) => receipt.includeInProvider) });
      providerPayload = serializedContext.payload;
      const tokenCount = selectedContextTokenCount(providerPayload);
      if (tokenCount > profileBudget) { res.status(413).json({ error: 'PERSPECTIVE_CONTEXT_BUDGET_EXCEEDED', selectedContextTokenCount: tokenCount, selectedContextBudget: profileBudget }); return; }

      const admission = await db.transaction(async (tx) => {
        await tx.select().from(notes).where(and(eq(notes.id, baseNoteId), eq(notes.userId, userId))).for('update');
        const [duplicate] = await tx.select().from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.userId, userId), eq(perspectiveGenerationSets.idempotencyKeyHash, idempotencyKeyHash))).limit(1);
        if (duplicate) return { duplicate } as const;
        const [busy] = await tx.select().from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.baseNoteId, baseNoteId), inArray(perspectiveGenerationSets.status, ['pending', 'generating']))).limit(1);
        if (busy) throw new Error('PERSPECTIVE_GENERATION_IN_PROGRESS');
        const [state] = await tx.select().from(notePerspectiveStates).where(eq(notePerspectiveStates.noteId, baseNoteId)).limit(1);
        const initial = !state || state.initialUsageStatus === 'unused' || state.initialUsageStatus === 'ambiguous';
        const consumed = await tx.select().from(perspectiveUsageLedger).where(and(eq(perspectiveUsageLedger.userId, userId), eq(perspectiveUsageLedger.noteId, baseNoteId), eq(perspectiveUsageLedger.reservationStatus, 'consumed')));
        if (entitlement.tier === 'free' && !initial && consumed.some((entry) => entry.units > 0)) throw new Error('PERSPECTIVE_REGEN_LIMIT_REACHED');
        if (entitlement.hasProAccess && entitlement.tier !== 'trial' && entitlement.tier !== 'developer' && !initial) {
          const prior = await tx.select({ mode: perspectiveGenerationSets.mode, targetState: perspectiveGenerationSets.targetState, units: perspectiveUsageLedger.units })
            .from(perspectiveUsageLedger).innerJoin(perspectiveGenerationSets, eq(perspectiveGenerationSets.id, perspectiveUsageLedger.generationSetId))
            .where(and(eq(perspectiveUsageLedger.userId, userId), eq(perspectiveUsageLedger.noteId, baseNoteId), eq(perspectiveUsageLedger.reservationStatus, 'consumed')));
          const counts: Record<PerspectiveState, number> = { aligned: 0, objective: 0, unfiltered: 0 };
          for (const item of prior) item.mode === 'FULL_SET' && item.units > 0 ? (Object.keys(counts) as PerspectiveState[]).forEach((state) => { counts[state] += 1; }) : item.targetState ? counts[item.targetState] += 1 : undefined;
          if ((Object.values(counts) as number[]).some((count) => count >= 5)) throw new Error('PERSPECTIVE_REGEN_LIMIT_REACHED');
        }
        const [profile] = await tx.insert(perspectiveGenerationProfiles).values({ userId, provider: profileProvider, model: profileModel, generationMode: 'FULL_SET', promptVersion: PROMPT_VERSION, schemaVersion: FULL_SCHEMA_VERSION, tokenizerVersion: profileTokenizer, selectedContextBudget: profileBudget, searchNormalizationVersion: SEARCH_NORMALIZATION_VERSION, safetyProfileVersion: SAFETY_PROFILE_VERSION }).returning();
        const [snapshot] = await tx.insert(perspectiveContextSnapshots).values({ userId, baseNoteId, contextVersion: PERSPECTIVE_CONTEXT_VERSION, provenance: { requestedBoxIds: canonical.intent.requestedBoxIds, requestedPersonIds: canonical.intent.requestedPersonIds, searchNormalizationVersion: SEARCH_NORMALIZATION_VERSION }, contextPayloadDigest: serializedContext.digest }).returning();
        await tx.insert(perspectiveContextNotes).values(snapshotNotes.map((note) => ({ snapshotId: snapshot.id, noteId: note.id, noteVersionId: note.versionId, boxId: note.boxId, isBaseNote: note.id === baseNoteId })));
        if (snapshotAddMores.length) await tx.insert(perspectiveContextAddMores).values(snapshotAddMores.map((block) => ({ snapshotId: snapshot.id, addMoreId: block.id, noteId: block.noteId })));
        if (snapshotReceipts.length) await tx.insert(perspectiveContextReceipts).values(snapshotReceipts.map((receipt) => ({ snapshotId: snapshot.id, receiptId: receipt.id, parentNoteId: receipt.noteId, extractionRevisionId: receipt.extractionRevisionId, state: receipt.state, included: receipt.includeInProvider })));
        const [generation] = await tx.insert(perspectiveGenerationSets).values({ userId, baseNoteId, contextSnapshotId: snapshot.id, generationProfileId: profile.id, mode: 'FULL_SET', status: 'pending', idempotencyKeyHash, requestHash: canonical.hash, selectedContextTokenCount: tokenCount, pendingExpiresAt: new Date(Date.now() + 5 * 60_000) }).returning();
        const ledgerPlan = entitlement.tier === 'trial' || entitlement.tier === 'developer' ? 'trial' : entitlement.hasProAccess ? 'paid' : 'free';
        const units = ledgerPlan === 'free' ? (initial ? 0 : 1) : ledgerPlan === 'paid' ? (initial ? 0 : 3) : 3;
        await tx.insert(perspectiveUsageLedger).values({ generationSetId: generation.id, userId, noteId: baseNoteId, reservationStatus: 'reserved', units, plan: ledgerPlan });
        return { generation, snapshot, profile, initial } as const;
      });
      if (admission.duplicate) { if (admission.duplicate.requestHash !== canonical.hash) { res.status(409).json({ error: 'IDEMPOTENCY_KEY_REUSED' }); return; } await returnExisting(res, admission.duplicate); return; }
      generationSetId = admission.generation.id; snapshotId = admission.snapshot.id; profileId = admission.profile.id;
    } else {
      const [state] = await db.select().from(notePerspectiveStates).where(eq(notePerspectiveStates.noteId, baseNoteId)).limit(1);
      if (!state?.activeContextSnapshotId || state.activeContextSnapshotId !== parsed.data.contextSnapshotId || !state.activeGenerationSetId) { res.status(409).json({ error: 'SNAPSHOT_NOT_ACTIVE' }); return; }
      const [activeGeneration] = await db.select().from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.id, state.activeGenerationSetId), eq(perspectiveGenerationSets.status, 'completed'), eq(perspectiveGenerationSets.mode, 'FULL_SET'))).limit(1);
      if (!activeGeneration) { res.status(409).json({ error: 'SNAPSHOT_NOT_ACTIVE' }); return; }
      const [pinnedProfile] = await db.select().from(perspectiveGenerationProfiles).where(eq(perspectiveGenerationProfiles.id, activeGeneration.generationProfileId)).limit(1);
      if (!pinnedProfile || (pinnedProfile.provider === 'openai' && !openai) || (pinnedProfile.provider === 'test-adapter' && !getPerspectiveTestGenerator())) { res.status(409).json({ error: 'GENERATION_PROFILE_UNAVAILABLE' }); return; }
      profileProvider = pinnedProfile.provider; profileModel = pinnedProfile.model; profileTokenizer = pinnedProfile.tokenizerVersion; profileBudget = pinnedProfile.selectedContextBudget;
      snapshotId = state.activeContextSnapshotId;
      const contextNotes = await db.select().from(perspectiveContextNotes).where(eq(perspectiveContextNotes.snapshotId, snapshotId));
      for (const membership of contextNotes) {
        const [version] = await db.select().from(noteVersions).where(eq(noteVersions.id, membership.noteVersionId)).limit(1);
        if (!version) throw new Error('PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED');
        snapshotNotes.push({ id: membership.noteId, versionId: membership.noteVersionId, boxId: membership.boxId, body: decrypt(version.body), attribution: membership.isBaseNote ? 'Current Note' : 'Note' });
      }
      const contextAdds = await db.select().from(perspectiveContextAddMores).innerJoin(addMores, eq(addMores.id, perspectiveContextAddMores.addMoreId)).where(eq(perspectiveContextAddMores.snapshotId, snapshotId));
      snapshotAddMores = contextAdds.map((row) => ({ body: decrypt(row.add_mores.body), attribution: 'Add More' }));
      const contextReceipts = await db.select().from(perspectiveContextReceipts).leftJoin(receiptExtractionRevisions, eq(receiptExtractionRevisions.id, perspectiveContextReceipts.extractionRevisionId)).where(and(eq(perspectiveContextReceipts.snapshotId, snapshotId), eq(perspectiveContextReceipts.included, true)));
      snapshotReceipts = contextReceipts.map((row) => ({ extractedText: row.receipt_extraction_revisions ? decrypt(row.receipt_extraction_revisions.extractedText) : '', includeInProvider: true }));
      providerPayload = serializeProviderContext({ notes: snapshotNotes, addMores: snapshotAddMores, receipts: snapshotReceipts }).payload;
      const tokenCount = selectedContextTokenCount(providerPayload);
      if (tokenCount > profileBudget) throw new Error('GENERATION_PROFILE_UNAVAILABLE');
      const admission = await db.transaction(async (tx) => {
        await tx.select().from(notes).where(and(eq(notes.id, baseNoteId), eq(notes.userId, userId))).for('update');
        const [duplicate] = await tx.select().from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.userId, userId), eq(perspectiveGenerationSets.idempotencyKeyHash, idempotencyKeyHash))).limit(1);
        if (duplicate) return { duplicate } as const;
        const [busy] = await tx.select().from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.baseNoteId, baseNoteId), inArray(perspectiveGenerationSets.status, ['pending', 'generating']))).limit(1);
        if (busy) throw new Error('PERSPECTIVE_GENERATION_IN_PROGRESS');
        const [profile] = await tx.insert(perspectiveGenerationProfiles).values({ userId, provider: profileProvider, model: profileModel, generationMode: 'SINGLE_STATE', promptVersion: `${PROMPT_VERSION}-${parsed.data.targetState}`, schemaVersion: SINGLE_SCHEMA_VERSION, tokenizerVersion: profileTokenizer, selectedContextBudget: profileBudget, searchNormalizationVersion: pinnedProfile.searchNormalizationVersion, safetyProfileVersion: pinnedProfile.safetyProfileVersion }).returning();
        const [generation] = await tx.insert(perspectiveGenerationSets).values({ userId, baseNoteId, contextSnapshotId: snapshotId, generationProfileId: profile.id, mode: 'SINGLE_STATE', targetState: parsed.data.targetState, status: 'pending', idempotencyKeyHash, requestHash: canonical.hash, selectedContextTokenCount: tokenCount, pendingExpiresAt: new Date(Date.now() + 5 * 60_000) }).returning();
        const ledgerPlan = entitlement.tier === 'trial' || entitlement.tier === 'developer' ? 'trial' : entitlement.hasProAccess ? 'paid' : 'free';
        const consumed = await tx.select().from(perspectiveUsageLedger).where(and(eq(perspectiveUsageLedger.userId, userId), eq(perspectiveUsageLedger.noteId, baseNoteId), eq(perspectiveUsageLedger.reservationStatus, 'consumed')));
        if (ledgerPlan === 'free' && consumed.some((entry) => entry.units > 0)) throw new Error('PERSPECTIVE_REGEN_LIMIT_REACHED');
        if (ledgerPlan === 'paid') {
          const prior = await tx.select({ mode: perspectiveGenerationSets.mode, targetState: perspectiveGenerationSets.targetState, units: perspectiveUsageLedger.units })
            .from(perspectiveUsageLedger).innerJoin(perspectiveGenerationSets, eq(perspectiveGenerationSets.id, perspectiveUsageLedger.generationSetId))
            .where(and(eq(perspectiveUsageLedger.userId, userId), eq(perspectiveUsageLedger.noteId, baseNoteId), eq(perspectiveUsageLedger.reservationStatus, 'consumed')));
          const usedForTarget = prior.filter((item) => item.units > 0 && (item.mode === 'FULL_SET' || item.targetState === parsed.data.targetState)).length;
          if (usedForTarget >= 5) throw new Error('PERSPECTIVE_REGEN_LIMIT_REACHED');
        }
        await tx.insert(perspectiveUsageLedger).values({ generationSetId: generation.id, userId, noteId: baseNoteId, reservationStatus: 'reserved', units: 1, plan: ledgerPlan });
        return { generation, profile } as const;
      });
      if (admission.duplicate) { if (admission.duplicate.requestHash !== canonical.hash) { res.status(409).json({ error: 'IDEMPOTENCY_KEY_REUSED' }); return; } await returnExisting(res, admission.duplicate); return; }
      generationSetId = admission.generation.id; profileId = admission.profile.id;
    }

    const providerAttemptKey = digest(`perspective-provider:${generationSetId}`);
    const attemptId = uuidv4();
    await db.update(perspectiveGenerationSets).set({ status: 'generating', attemptId, providerAttemptKey, generatingStartedAt: new Date(), leaseExpiresAt: new Date(Date.now() + 2 * 60_000), lastHeartbeatAt: new Date() }).where(and(eq(perspectiveGenerationSets.id, generationSetId!), eq(perspectiveGenerationSets.status, 'pending')));
    const [job] = await db.insert(aiProcessingJobs).values({ userId, noteId: baseNoteId, mode: 'third_party_api', modelProvider: profileProvider, modelVersion: profileModel, lineageId: generationSetId!, status: 'processing', redactionApplied: false, purgeAt: new Date(Date.now() + 30 * 86_400_000) }).returning();
    processingJobId = job.id;

    await getBeforeProviderHook()?.(generationSetId!);
    await assertCurrentProviderAuthorization(userId, snapshotId!);
    const metadata = resolveMetadata(snapshotNotes.map((note) => note.body).join('\n'));
    const targetInstruction = parsed.data.generationMode === 'SINGLE_STATE' ? `Generate only the ${parsed.data.targetState} Perspective. Do not generate or return the other states.` : 'Generate Aligned, Objective, and Unfiltered as one complete atomic response.';
    const providerRequest = { model: profileModel, messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: `${targetInstruction}\n\nApproved Context:\n${providerPayload}` }], promptVersion: PROMPT_VERSION, schemaVersion: parsed.data.generationMode === 'FULL_SET' ? FULL_SCHEMA_VERSION : SINGLE_SCHEMA_VERSION };
    const serializedProviderInput = stableSerialize(providerRequest);
    const providerInputDigest = digest(serializedProviderInput);
    await db.update(perspectiveGenerationSets).set({ providerInputDigest }).where(eq(perspectiveGenerationSets.id, generationSetId!));
    const raw = await invokeProvider({ body: snapshotNotes[0]?.body ?? '', historyCount: Math.max(0, snapshotNotes.length - 1), receiptTextCount: snapshotReceipts.filter((receipt) => receipt.includeInProvider).length, mode: parsed.data.generationMode, targetState: parsed.data.targetState, serializedProviderInput, providerAttemptKey, metadata }, providerRequest);
    assertAtomicProviderResponse(parsed.data.generationMode, raw, parsed.data.targetState);
    if (parsed.data.generationMode === 'FULL_SET') assertPerspectiveCompliance(raw, { priorNotesCount: Math.max(0, snapshotNotes.length - 1), requireQualityChecks: true });
    else if (containsBannedLanguage((raw[parsed.data.targetState!]?.responseText ?? '').toString())) throw new Error('INVALID_PROVIDER_RESPONSE');

    const savedRows = await db.transaction(async (tx) => {
      const now = new Date();
      const [claim] = await tx.select({ id: perspectiveGenerationSets.id }).from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.id, generationSetId!), eq(perspectiveGenerationSets.status, 'generating'), eq(perspectiveGenerationSets.attemptId, attemptId))).limit(1).for('update');
      if (!claim) throw new Error('GENERATION_CLAIM_LOST');
      const states = parsed.data.generationMode === 'FULL_SET' ? (['aligned', 'objective', 'unfiltered'] as PerspectiveState[]) : [parsed.data.targetState!];
      const inserted: any[] = [];
      for (const state of states) {
        const block = raw[state];
        if (parsed.data.generationMode === 'SINGLE_STATE') await tx.update(aiResponses).set({ isCurrent: false }).where(and(eq(aiResponses.userId, userId), eq(aiResponses.contextSnapshotId, snapshotId!), eq(aiResponses.perspectiveType, state), eq(aiResponses.isCurrent, true)));
        const [previous] = await tx.select({ versionNum: aiResponses.versionNum }).from(aiResponses).where(and(eq(aiResponses.userId, userId), eq(aiResponses.noteId, baseNoteId), eq(aiResponses.perspectiveType, state))).orderBy(desc(aiResponses.versionNum)).limit(1);
        const [row] = await tx.insert(aiResponses).values({ noteId: baseNoteId, userId, perspectiveType: state, responseText: encrypt(normalizePunctuation(block.responseText)), modelProvider: profileProvider, modelVersion: profileModel, lineageId: generationSetId!, generationSetId: generationSetId!, contextSnapshotId: snapshotId!, generationProfileId: profileId!, provenanceStatus: 'revision_proven', versionNum: (previous?.versionNum ?? 0) + 1, isCurrent: true }).returning();
        inserted.push(row);
      }
      if (parsed.data.generationMode === 'FULL_SET') {
        await tx.insert(notePerspectiveStates).values({ noteId: baseNoteId, userId, activeGenerationSetId: generationSetId!, activeContextSnapshotId: snapshotId!, initialUsageStatus: 'revision_proven', updatedAt: now }).onConflictDoUpdate({ target: notePerspectiveStates.noteId, set: { activeGenerationSetId: generationSetId!, activeContextSnapshotId: snapshotId!, initialUsageStatus: 'revision_proven', updatedAt: now } });
      }
      await tx.update(perspectiveGenerationSets).set({ status: 'completed', completedAt: now, leaseExpiresAt: null, lastHeartbeatAt: now }).where(and(eq(perspectiveGenerationSets.id, generationSetId!), eq(perspectiveGenerationSets.status, 'generating'), eq(perspectiveGenerationSets.attemptId, attemptId)));
      await tx.update(perspectiveUsageLedger).set({ reservationStatus: 'consumed', consumedAt: now }).where(and(eq(perspectiveUsageLedger.generationSetId, generationSetId!), eq(perspectiveUsageLedger.reservationStatus, 'reserved')));
      await tx.update(aiProcessingJobs).set({ status: 'completed' }).where(eq(aiProcessingJobs.id, processingJobId!));
      return inserted;
    });
    res.status(200).json({ generationSetId, contextSnapshotId: snapshotId!, status: 'completed', mode: parsed.data.generationMode, perspectives: responseRows(savedRows) });
  } catch (error) {
    const code = error instanceof Error ? error.message : 'PERSPECTIVE_GENERATION_FAILED';
    if (generationSetId) {
      await db.transaction(async (tx) => {
        await tx.update(perspectiveGenerationSets).set({ status: 'failed', failureCode: code, failureStage: code === 'PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED' ? 'provider_authorization' : 'generation', failedAt: new Date(), leaseExpiresAt: null }).where(and(eq(perspectiveGenerationSets.id, generationSetId!), inArray(perspectiveGenerationSets.status, ['pending', 'generating'])));
        await tx.update(perspectiveUsageLedger).set({ reservationStatus: 'released', releasedAt: new Date() }).where(and(eq(perspectiveUsageLedger.generationSetId, generationSetId!), eq(perspectiveUsageLedger.reservationStatus, 'reserved')));
        if (processingJobId) await tx.update(aiProcessingJobs).set({ status: 'failed' }).where(eq(aiProcessingJobs.id, processingJobId));
      });
    }
    const status = code === 'PERSPECTIVE_GENERATION_IN_PROGRESS' || code === 'PERSPECTIVE_REGEN_LIMIT_REACHED' || code === 'GENERATION_PROFILE_UNAVAILABLE' ? 409 : code === 'AI_SERVICE_UNAVAILABLE' ? 503 : code === 'PERSPECTIVE_PROCESSING_AUTHORIZATION_REVOKED' ? 403 : 500;
    if (status === 500) logError('Perspective generation failed', { code, generationSetId });
    res.status(status).json({ error: code, message: generationSetId ? "Perspectives couldn't be generated. Your generation wasn't used." : undefined, generationSetId });
  }
});

router.get('/:id/perspectives', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const noteId = req.params.id as string;
  const [note] = await db.select({ id: notes.id }).from(notes).where(and(eq(notes.id, noteId), eq(notes.userId, userId), isNull(notes.deletedAt))).limit(1);
  if (!note) { res.json({ activeGenerationSetId: null, activeContextSnapshotId: null, perspectives: [], contextDetails: null }); return; }
  const [state] = await db.select().from(notePerspectiveStates).where(and(eq(notePerspectiveStates.noteId, noteId), eq(notePerspectiveStates.userId, userId))).limit(1);
  if (state?.activeContextSnapshotId) {
    const rows = await db.select().from(aiResponses).where(and(eq(aiResponses.userId, userId), eq(aiResponses.noteId, noteId), eq(aiResponses.contextSnapshotId, state.activeContextSnapshotId), eq(aiResponses.isCurrent, true))).orderBy(aiResponses.perspectiveType);
    res.json({ activeGenerationSetId: state.activeGenerationSetId, activeContextSnapshotId: state.activeContextSnapshotId, perspectives: responseRows(rows) }); return;
  }
  const legacy = await db.select().from(aiResponses).where(and(eq(aiResponses.userId, userId), eq(aiResponses.noteId, noteId), eq(aiResponses.provenanceStatus, 'legacy_unproven'), eq(aiResponses.isCurrent, true))).orderBy(desc(aiResponses.createdAt));
  res.json({ activeGenerationSetId: null, activeContextSnapshotId: null, perspectives: responseRows(legacy), contextDetails: legacy.length ? { available: false, message: 'Context details unavailable for this older Perspective.' } : null });
});

router.get('/:id/perspectives/history', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const noteId = req.params.id as string;
  const sets = await db.select().from(perspectiveGenerationSets).where(and(eq(perspectiveGenerationSets.userId, userId), eq(perspectiveGenerationSets.baseNoteId, noteId))).orderBy(desc(perspectiveGenerationSets.createdAt));
  const legacyAudit = await db.select().from(perspectiveMigrationAudits).where(and(eq(perspectiveMigrationAudits.userId, userId), eq(perspectiveMigrationAudits.noteId, noteId))).limit(1);
  res.json({ generationSets: sets, legacyAudit: legacyAudit[0] ?? null });
});

export default router;
