import { describe, expect, it } from 'vitest';
import { HealthService } from '../src/health-service';

const householdId = '11111111-1111-4111-a111-111111111111';
const memberId = '22222222-2222-4222-a222-222222222222';
const input = { householdId, memberId, allergen: 'Peanuts', severity: 'critical' as const };

describe('allergy repository boundary', () => {
  it('delegates create and filtered reads to the injected repository', async () => {
    const record = { ...input, id: crypto.randomUUID(), createdAt: '2026-12-01T10:00:00.000Z' };
    const calls: unknown[] = [];
    const service = new HealthService({ allergyRepository: {
      async getAllergies(...scope) { calls.push(scope); return [record]; },
      async createAllergy(data) { calls.push(data); return record; },
    } });
    expect(await service.createAllergy(input)).toEqual(record);
    expect(await service.getAllergies(householdId, memberId)).toEqual([record]);
    expect(calls).toEqual([input, [householdId, memberId]]);
  });

  it('validates persisted text and filters in isolated callers', async () => {
    const service = new HealthService();
    await expect(service.createAllergy({ ...input, allergen: 'Pea\0nuts' })).rejects.toThrow();
    await expect(service.getAllergies(householdId, 'invalid')).rejects.toThrow();
  });
});
