import { describe, expect, it } from 'vitest';
import { HealthService } from '../src/health-service';

const householdId = '11111111-1111-4111-a111-111111111111';
const memberId = '22222222-2222-4222-a222-222222222222';
const input = { householdId, memberId, vitalType: 'temperature' as const, valuePrimary: 37.25, unit: 'C' };

describe('vitals repository boundary', () => {
  it('uses an injected repository for creation, reads and trend aggregation', async () => {
    const first = { ...input, id: crypto.randomUUID(), recordedAt: '2026-12-01T10:00:00.000Z', createdAt: '2026-12-01T10:00:00.000Z' };
    const last = { ...first, id: crypto.randomUUID(), valuePrimary: 37.75, recordedAt: '2026-12-02T10:00:00.000Z' };
    const service = new HealthService({ vitalsRepository: {
      async getVitals() { return [first, last]; },
      async logVitals() { return first; },
    } });
    expect(await service.logVitals(input)).toEqual(first);
    expect(await service.getVitals(householdId, memberId, 'temperature')).toEqual([first, last]);
    expect(await service.getVitalsTrends(householdId, memberId, 'temperature')).toEqual({
      count: 2, avgPrimary: 37.5, minPrimary: 37.25, maxPrimary: 37.75, latest: last,
    });
  });
  it('rejects values that would be rounded by storage in the isolated adapter', async () => {
    await expect(new HealthService().logVitals({ ...input, valuePrimary: 37.255 })).rejects.toThrow();
    await expect(new HealthService().logVitals({ ...input, valuePrimary: 1e-7 })).rejects.toThrow();
  });
  it('canonicalizes timestamp fractions to the returned millisecond precision', async () => {
    const record = await new HealthService().logVitals({ ...input, recordedAt: '2026-12-01T10:00:00.999999999Z' });
    expect(record.recordedAt).toBe('2026-12-01T10:00:00.999Z');
  });
});
