import type postgres from 'postgres';
import type { MedicalAllergyCreate } from '@homedash/protocol';
import type { MedicalAllergyRecord } from '../health-service';
import { AllergyInputError, validateAllergyFilters, validateAllergyInput, type AllergyRepository } from './allergy-repository';

interface AllergyRow {
  id: string;
  household_id: string;
  member_id: string;
  allergen: string;
  severity: MedicalAllergyRecord['severity'];
  reaction_description: string | null;
  created_at: Date;
}

function allergyRecord(row: AllergyRow): MedicalAllergyRecord {
  return {
    id: row.id, householdId: row.household_id, memberId: row.member_id,
    allergen: row.allergen, severity: row.severity, reactionDescription: row.reaction_description ?? undefined,
    createdAt: row.created_at.toISOString(),
  };
}

/** Uses the authenticated request transaction for patient checks, source and CDC. */
export class PostgresAllergyRepository implements AllergyRepository {
  constructor(private readonly transaction: postgres.TransactionSql) {}

  async getAllergies(householdId: string, memberId?: string): Promise<MedicalAllergyRecord[]> {
    validateAllergyFilters(householdId, memberId);
    const rows = await this.transaction<AllergyRow[]>`
      SELECT id,household_id,member_id,allergen,severity,reaction_description,created_at
      FROM public.medical_allergies WHERE household_id=${householdId} AND deleted_at IS NULL
        AND (${memberId ?? null}::uuid IS NULL OR member_id=${memberId ?? null}::uuid)
      ORDER BY created_at,id`;
    return rows.map(allergyRecord);
  }

  private async checkPatient(householdId: string, memberId: string): Promise<void> {
    const [patient] = await this.transaction`
      SELECT id FROM public.household_members WHERE id=${memberId} AND household_id=${householdId}
        AND role<>'caregiver_guest' AND revoked_at IS NULL
        AND (valid_until IS NULL OR valid_until>clock_timestamp())`;
    if (!patient) throw new AllergyInputError('An active patient in this household is required');
  }

  async createAllergy(input: MedicalAllergyCreate & { householdId: string }): Promise<MedicalAllergyRecord> {
    const data = validateAllergyInput(input);
    await this.transaction`SELECT id FROM public.household_members
      WHERE id=${data.memberId} AND household_id=${data.householdId} FOR SHARE`;
    await this.checkPatient(data.householdId, data.memberId);
    const [row] = await this.transaction<AllergyRow[]>`
      INSERT INTO public.medical_allergies (household_id,member_id,allergen,severity,reaction_description)
      VALUES (${data.householdId},${data.memberId},${data.allergen},${data.severity},${data.reactionDescription ?? null})
      RETURNING id,household_id,member_id,allergen,severity,reaction_description,created_at`;
    await this.checkPatient(data.householdId, data.memberId);
    return allergyRecord(row);
  }
}
