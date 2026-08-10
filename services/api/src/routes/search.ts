import { Router, Response } from 'express';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { AuthenticatedRequest, authMiddleware } from '../middleware/auth.js';
import { eligibilityMiddleware } from '../middleware/eligibility.js';
import { db } from '../db/index.js';
import {
  addMores, boxes, notes, people, personAliases, personMentions,
  receiptExtractionRevisions, receipts,
} from '../db/schema.js';
import { decrypt } from '../utils/crypto.js';
import { logError } from '../utils/logger.js';
import { canonicalSearch, CanonicalSearchRecord, SearchFieldType } from '../services/canonicalSearch.js';

const router = Router();
router.use(authMiddleware);
router.use(eligibilityMiddleware);

router.get('/', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const boxId = typeof req.query.boxId === 'string' ? req.query.boxId : undefined;
  const entityType = req.query.entityType === 'note' ? 'note' : 'all';
  if (!q.trim() && !(boxId && entityType === 'note')) {
    res.status(400).json({ error: 'ValidationError', message: 'Search query parameter q is required' }); return;
  }
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit ?? '10'), 10) || 10));
  const sort = ['relevance', 'newest', 'oldest'].includes(String(req.query.sort)) ? req.query.sort as 'relevance' | 'newest' | 'oldest' : undefined;
  const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined;
  const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined;
  const resolveAll = req.query.resolveAll === 'true';

  try {
    const ownedBoxes = await db.select().from(boxes).where(and(eq(boxes.userId, userId), isNull(boxes.deletedAt)));
    if (boxId && !ownedBoxes.some((box) => box.id === boxId)) { res.status(404).json({ error: 'BOX_NOT_FOUND' }); return; }
    const boxMap = new Map(ownedBoxes.map((box) => [box.id, box]));
    const allNotes = await db.select().from(notes).where(and(eq(notes.userId, userId), isNull(notes.deletedAt), ...(boxId ? [eq(notes.boxId, boxId)] : [])));
    const noteIds = allNotes.map((note) => note.id);
    const allAddMores = noteIds.length ? await db.select().from(addMores).where(inArray(addMores.noteId, noteIds)) : [];
    const allReceipts = noteIds.length ? await db.select().from(receipts).where(and(eq(receipts.userId, userId), inArray(receipts.noteId, noteIds))) : [];
    const receiptIds = allReceipts.map((receipt) => receipt.id);
    const extractionRevisions = receiptIds.length ? await db.select().from(receiptExtractionRevisions).where(and(eq(receiptExtractionRevisions.userId, userId), inArray(receiptExtractionRevisions.receiptId, receiptIds), eq(receiptExtractionRevisions.searchEligible, true), isNull(receiptExtractionRevisions.deletedAt))) : [];
    const activePeople = await db.select().from(people).where(and(eq(people.userId, userId), or(eq(people.status, 'active'), eq(people.status, 'archived'))));
    const aliases = await db.select().from(personAliases).where(eq(personAliases.userId, userId));
    const mentions = noteIds.length ? await db.select().from(personMentions).where(and(eq(personMentions.userId, userId), inArray(personMentions.sourceId, noteIds))) : [];

    const receiptNote = new Map(allReceipts.map((receipt) => [receipt.id, receipt.noteId]));
    const personMap = new Map(activePeople.map((person) => [person.id, person]));
    const records: CanonicalSearchRecord[] = allNotes.map((note) => {
      const fields: Array<{ type: SearchFieldType; text: string }> = [{ type: 'note_body', text: decrypt(note.body) }];
      for (const block of allAddMores.filter((item) => item.noteId === note.id)) fields.push({ type: 'add_more', text: decrypt(block.body) });
      for (const revision of extractionRevisions.filter((item) => receiptNote.get(item.receiptId) === note.id)) fields.push({ type: 'ocr_text', text: decrypt(revision.extractedText) });
      for (const mention of mentions.filter((item) => item.sourceId === note.id)) {
        fields.push({ type: 'person', text: mention.rawText });
        if (mention.linkedPersonId) {
          const person = personMap.get(mention.linkedPersonId);
          if (person) fields.push({ type: 'person', text: [person.displayName, person.fullName].filter(Boolean).join(' ') });
          for (const alias of aliases.filter((item) => item.personId === mention.linkedPersonId)) fields.push({ type: 'person', text: alias.rawValue });
        }
      }
      return { id: `note:${note.id}`, createdAt: note.createdAt?.toISOString?.() ?? new Date(0).toISOString(), fields };
    });
    if (entityType === 'all') {
      for (const box of ownedBoxes) records.push({ id: `box:${box.id}`, createdAt: box.createdAt?.toISOString?.() ?? new Date(0).toISOString(), fields: [{ type: 'box_title', text: box.name }] });
    }
    const options = { query: q, dateFrom, dateTo, sort, page, limit };
    const ranked = canonicalSearch(records, options);
    const mapResult = (result: typeof ranked.results[number]) => {
      const [kind, id] = result.id.split(':', 2);
      if (kind === 'box') {
        const box = boxMap.get(id)!;
        return { resultType: 'box' as const, noteId: null, boxId: id, boxName: box.name, matchType: result.matchType, snippet: result.snippet, createdAt: result.createdAt, rank: result.rank };
      }
      const note = allNotes.find((item) => item.id === id)!;
      return { resultType: 'note' as const, noteId: id, boxId: note.boxId, boxName: boxMap.get(note.boxId)?.name ?? 'Unknown', matchType: result.matchType, snippet: result.snippet, createdAt: result.createdAt, rank: result.rank };
    };
    const allResolved = resolveAll ? canonicalSearch(records, { ...options, page: 1, limit: Math.max(1, records.length) }).results.filter((result) => result.id.startsWith('note:')).map((result) => result.id.slice(5)) : undefined;
    res.json({ success: true, query: q, totalCount: ranked.totalCount, page: ranked.page, limit: ranked.limit, totalPages: ranked.totalPages, normalizationVersion: ranked.normalizationVersion, results: ranked.results.map(mapResult), ...(allResolved ? { allResultNoteIds: allResolved } : {}) });
  } catch (error) {
    logError('Search error', error); res.status(500).json({ error: 'InternalServerError', message: 'Failed to execute search' });
  }
});

router.get('/people', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q) { res.status(400).json({ error: 'ValidationError', message: 'Search query parameter q is required' }); return; }
  const userId = req.user!.userId;
  try {
    const activePeople = await db.select().from(people).where(and(eq(people.userId, userId), or(eq(people.status, 'active'), eq(people.status, 'archived'))));
    const aliases = await db.select().from(personAliases).where(eq(personAliases.userId, userId));
    const records: CanonicalSearchRecord[] = activePeople.map((person) => ({ id: person.id, createdAt: person.createdAt.toISOString(), fields: [{ type: 'person', text: [person.displayName, person.fullName, ...aliases.filter((alias) => alias.personId === person.id).map((alias) => alias.rawValue)].filter(Boolean).join(' ') }] }));
    const ranked = canonicalSearch(records, { query: q, limit: 100 });
    const matchedPeople = ranked.results.map((result) => {
      const person = activePeople.find((item) => item.id === result.id)!;
      return { kind: 'person' as const, personId: person.id, displayName: person.displayName };
    });
    const unconfirmed = await db.select().from(personMentions).where(and(eq(personMentions.userId, userId), or(eq(personMentions.status, 'unresolved'), eq(personMentions.status, 'likely')), isNull(personMentions.linkedPersonId)));
    const grouped = new Map<string, number>();
    for (const mention of unconfirmed) {
      if (canonicalSearch([{ id: mention.id, createdAt: mention.createdAt.toISOString(), fields: [{ type: 'person', text: mention.rawText }] }], { query: q }).totalCount > 0) {
        const key = mention.normalizedText || mention.rawText.normalize('NFKC').toLocaleLowerCase('en-US').trim(); grouped.set(key, (grouped.get(key) ?? 0) + 1);
      }
    }
    res.json([...matchedPeople, ...[...grouped.entries()].map(([normalizedText, mentionCount]) => ({ kind: 'unresolved_mention_group' as const, normalizedText, mentionCount }))]);
  } catch (error) {
    logError('People search error', error); res.status(500).json({ error: 'InternalServerError', message: 'Failed to search people' });
  }
});

export default router;
