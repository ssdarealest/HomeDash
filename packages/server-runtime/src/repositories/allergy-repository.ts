import { MedicalAllergyCreateSchema, type MedicalAllergyCreate } from '@homedash/protocol';
import type { MedicalAllergyRecord } from '../health-service';

export interface AllergyRepository {
  getAllergies(householdId: string, memberId?: string): Promise<MedicalAllergyRecord[]>;
  createAllergy(input: MedicalAllergyCreate & { householdId: string }): Promise<MedicalAllergyRecord>;
}

export class AllergyInputError extends Error {
  constructor(message = 'Invalid allergy or patient') { super(message); }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateAllergyInput(input: MedicalAllergyCreate & { householdId: string }) {
  const parsed = MedicalAllergyCreateSchema.safeParse(input);
  if (!parsed.success || !uuid.test(input.householdId)) throw new AllergyInputError();
  return { ...parsed.data, householdId: input.householdId };
}

export function validateAllergyFilters(householdId: string, memberId?: string) {
  if (!uuid.test(householdId) || (memberId !== undefined && !uuid.test(memberId))) {
    throw new AllergyInputError('Invalid allergy filters');
  }
}

export class InMemoryAllergyRepository implements AllergyRepository {
  private readonly records = new Map<string, MedicalAllergyRecord>();

  async getAllergies(householdId: string, memberId?: string): Promise<MedicalAllergyRecord[]> {
    validateAllergyFilters(householdId, memberId);
    return [...this.records.values()].filter(record => record.householdId === householdId &&
      (memberId === undefined || record.memberId === memberId));
  }

  async createAllergy(input: MedicalAllergyCreate & { householdId: string }): Promise<MedicalAllergyRecord> {
    const parsed = validateAllergyInput(input);
    const record = { ...parsed, id: crypto.randomUUID(), createdAt: new Date().toISOString() };
    this.records.set(record.id, record);
    return record;
  }
}
