import { describe, expect, it } from 'vitest';
import { SyncService, InMemorySyncJournalStore } from '../src/index';

describe('Caregiver sync service boundary', () => {
  it('denies an otherwise eligible health push before journaling', async () => {
    const journalStore = new InMemorySyncJournalStore();
    const service = new SyncService({ journalStore });
    await expect(service.processPush('home', 'caregiver', 'caregiver_guest', {
      householdId: 'home', clientId: 'device', mutations: [{
        entityTable: 'medications', entityId: 'medication', operation: 'INSERT',
        recordPayload: { patientMemberId: 'not-the-assigned-patient' },
        hlcTimestamp: `${new Date().toISOString()}_0_device`,
      }],
    })).rejects.toThrow(/Forbidden/);
    expect(await journalStore.getHighwaterMark('home')).toBe(0);
  });

  it('denies household pulls even when rows look harmless or the journal is empty', async () => {
    const service = new SyncService({ journalStore: new InMemorySyncJournalStore() });
    await expect(service.processPull('home', 'caregiver_guest', { householdId: 'home', cursor: 0, limit: 100 })).rejects.toThrow(/Forbidden/);
  });
});
