import { describe, expect, it } from 'vitest';
import { VitalsLogCreateSchema } from '../src/health';

const input = { memberId: '11111111-1111-4111-a111-111111111111', vitalType: 'temperature', valuePrimary: 37.25, unit: 'C' };

describe('persistable vital readings', () => {
  it.each([9999.99, -9999.99, 0.29, 0.57, 37.25])('accepts exact supported decimals %s', valuePrimary => {
    expect(VitalsLogCreateSchema.parse({ ...input, valuePrimary }).valuePrimary).toBe(valuePrimary);
  });
  it.each([Infinity, -Infinity, NaN, 10000, -10000, 0.001, 37.255, 1e-7, -1e-7, 1.23e-7, 1e-300])('rejects unsupported primary and secondary values %s', value => {
    expect(VitalsLogCreateSchema.safeParse({ ...input, valuePrimary: value }).success).toBe(false);
    expect(VitalsLogCreateSchema.safeParse({ ...input, valueSecondary: value }).success).toBe(false);
  });
  it('rejects impossible calendar timestamps and retains leap-day readings', () => {
    expect(VitalsLogCreateSchema.safeParse({ ...input, recordedAt: '2026-02-30T10:00:00Z' }).success).toBe(false);
    expect(VitalsLogCreateSchema.safeParse({ ...input, recordedAt: '0000-01-01T10:00:00Z' }).success).toBe(false);
    expect(VitalsLogCreateSchema.parse({ ...input, recordedAt: '2028-02-29T10:00:00Z' }).recordedAt).toBe('2028-02-29T10:00:00Z');
  });
});
