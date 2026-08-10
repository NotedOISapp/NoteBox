import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/index.js';
import { aiProcessingJobs, perspectiveGenerationSets, perspectiveUsageLedger } from '../db/schema.js';

export async function recoverStalePerspectiveGenerations(now = new Date(), maxJobs = 100): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.perspective_worker', 'true', true)`);
    const stale = await tx.select({ id: perspectiveGenerationSets.id, status: perspectiveGenerationSets.status })
      .from(perspectiveGenerationSets)
      .where(and(
        inArray(perspectiveGenerationSets.status, ['pending', 'generating']),
        isNull(perspectiveGenerationSets.recoveryAttemptId),
        or(
          and(eq(perspectiveGenerationSets.status, 'pending'), lt(perspectiveGenerationSets.pendingExpiresAt, now)),
          and(eq(perspectiveGenerationSets.status, 'generating'), lt(perspectiveGenerationSets.leaseExpiresAt, now)),
        ),
      )).limit(Math.max(1, Math.min(maxJobs, 500)));
    let recovered = 0;
    for (const candidate of stale) {
      const recoveryAttemptId = uuidv4();
      const failureCode = candidate.status === 'pending' ? 'PENDING_EXPIRED' : 'GENERATION_LEASE_EXPIRED';
      const [claimed] = await tx.update(perspectiveGenerationSets).set({
        recoveryAttemptId, status: 'failed', failureCode, failureStage: 'recovery', failedAt: now,
        leaseExpiresAt: null, lastHeartbeatAt: now,
      }).where(and(
        eq(perspectiveGenerationSets.id, candidate.id),
        eq(perspectiveGenerationSets.status, candidate.status),
        isNull(perspectiveGenerationSets.recoveryAttemptId),
        candidate.status === 'pending'
          ? lt(perspectiveGenerationSets.pendingExpiresAt, now)
          : lt(perspectiveGenerationSets.leaseExpiresAt, now),
      )).returning({ id: perspectiveGenerationSets.id });
      if (!claimed) continue;
      await tx.update(perspectiveUsageLedger).set({ reservationStatus: 'released', releasedAt: now }).where(and(eq(perspectiveUsageLedger.generationSetId, candidate.id), eq(perspectiveUsageLedger.reservationStatus, 'reserved')));
      await tx.update(aiProcessingJobs).set({ status: 'failed' }).where(and(eq(aiProcessingJobs.lineageId, candidate.id), inArray(aiProcessingJobs.status, ['pending', 'processing'])));
      recovered += 1;
    }
    return recovered;
  });
}
