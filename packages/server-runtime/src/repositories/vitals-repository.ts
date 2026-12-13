import { VitalTypeSchema, VitalsLogCreateSchema, type VitalsLogCreate } from '@homedash/protocol';
import type { VitalsLogRecord } from '../health-service';

export interface VitalsRepository {
  getVitals(householdId: string, memberId?: string, vitalType?: string): Promise<VitalsLogRecord[]>;
  logVitals(input: VitalsLogCreate & { householdId: string }): Promise<VitalsLogRecord>;
}

export class VitalsInputError extends Error {
  constructor(message = 'Invalid vital reading or patient') { super(message); }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateVitalInput(input: VitalsLogCreate & { householdId: string }) {
  const parsed = VitalsLogCreateSchema.safeParse(input);
  if (!parsed.success || !uuid.test(input.householdId)) throw new VitalsInputError();
  return {
    ...parsed.data,
    householdId: input.householdId,
    recordedAt: parsed.data.recordedAt === undefined ? undefined : new Date(parsed.data.recordedAt).toISOString(),
  };
}

export function validateVitalFilters(householdId: string, memberId?: string, vitalType?: string) {
  if (!uuid.test(householdId) || (memberId !== undefined && !uuid.test(memberId)) ||
    (vitalType !== undefined && !VitalTypeSchema.safeParse(vitalType).success)) throw new VitalsInputError('Invalid vital filters');
}

export class InMemoryVitalsRepository implements VitalsRepository {
  private readonly records = new Map<string, VitalsLogRecord>();

  async getVitals(householdId: string, memberId?: string, vitalType?: string): Promise<VitalsLogRecord[]> {
    validateVitalFilters(householdId, memberId, vitalType);
    return [...this.records.values()].filter(record => record.householdId === householdId &&
      (!memberId || record.memberId === memberId) && (!vitalType || record.vitalType === vitalType));
  }

  async logVitals(input: VitalsLogCreate & { householdId: string }): Promise<VitalsLogRecord> {
    const parsed = validateVitalInput(input);
    const now = new Date().toISOString();
    const record = { ...parsed, id: crypto.randomUUID(), recordedAt: parsed.recordedAt ?? now, createdAt: now };
    this.records.set(record.id, record);
    return record;
  }
}
