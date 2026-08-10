import { describe, expect, it } from 'vitest';
import { PRIVACY_INVENTORY } from '../privacy/dataInventory.js';

describe('Perspective Context privacy inventory', () => {
  it('classifies every new personal-data record family for export and deletion', () => {
    const required = [
      'notePerspectiveStates', 'perspectiveContextSnapshots', 'perspectiveContextNotes',
      'perspectiveContextAddMores', 'perspectiveContextReceipts', 'perspectiveGenerationSets',
      'perspectiveGenerationProfiles', 'perspectiveResponseVersions', 'perspectiveUsageLedger',
      'receiptExtractionRevisions', 'receiptAiAuthorizations', 'perspectiveMigrationAudits',
    ];
    const entities = new Set(PRIVACY_INVENTORY.map((entry) => entry.entity));
    for (const entity of required) expect(entities.has(entity), `Missing privacy classification for ${entity}`).toBe(true);
    for (const entity of required) {
      const entries = PRIVACY_INVENTORY.filter((entry) => entry.entity === entity);
      expect(entries.every((entry) => entry.deletionClassification !== 'none'), `${entity} must not retain reconstructable private Context`).toBe(true);
      expect(entries.every((entry) => entry.legalBasisReviewStatus === 'approved')).toBe(true);
    }
  });
});
