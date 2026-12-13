import type postgres from 'postgres';
import type { VitalsLogCreate } from '@homedash/protocol';
import type { VitalsLogRecord } from '../health-service';
import { validateVitalFilters, validateVitalInput, VitalsInputError, type VitalsRepository } from './vitals-repository';

interface VitalRow {
  id: string;
  household_id: string;
  member_id: string;
  vital_type: string;
  value_primary: string;
  value_secondary: string | null;
  unit: string;
  notes: string | null;
  recorded_at: Date;
  created_at: Date;
}

function vitalRecord(row: VitalRow): VitalsLogRecord {
  const valuePrimary = Number(row.value_primary);
  const valueSecondary = row.value_secondary === null ? undefined : Number(row.value_secondary);
  if (!Number.isFinite(valuePrimary) || (valueSecondary !== undefined && !Number.isFinite(valueSecondary))) {
    throw new RangeError('Stored vital values must be finite');
  }
  return {
    id: row.id, householdId: row.household_id, memberId: row.member_id, vitalType: row.vital_type,
    valuePrimary, valueSecondary, unit: row.unit, notes: row.notes ?? undefined,
    recordedAt: row.recorded_at.toISOString(), createdAt: row.created_at.toISOString(),
  };
}

/** Uses only the authenticated request transaction, including source and CDC writes. */
export class PostgresVitalsRepository implements VitalsRepository {
  constructor(private readonly transaction: postgres.TransactionSql, private readonly isCaregiver = false) {}

  async getVitals(householdId: string, memberId?: string, vitalType?: string): Promise<VitalsLogRecord[]> {
    validateVitalFilters(householdId, memberId, vitalType);
    const rows = await this.transaction<VitalRow[]>`
      SELECT id,household_id,member_id,vital_type,value_primary::text,value_secondary::text,unit,notes,recorded_at,created_at
      FROM public.vitals_logs WHERE household_id=${householdId} AND deleted_at IS NULL
        AND (${memberId ?? null}::uuid IS NULL OR member_id=${memberId ?? null}::uuid)
        AND (${vitalType ?? null}::text IS NULL OR vital_type::text=${vitalType ?? null})
      ORDER BY created_at,id`;
    return rows.map(vitalRecord);
  }

  private async checkPatient(householdId: string, memberId: string): Promise<void> {
    const [patient] = await this.transaction`
      SELECT id FROM public.household_members WHERE id=${memberId} AND household_id=${householdId}
        AND role<>'caregiver_guest' AND revoked_at IS NULL
        AND (valid_until IS NULL OR valid_until>clock_timestamp())`;
    if (!patient) throw new VitalsInputError('An active patient in this household is required');
  }

  async logVitals(input: VitalsLogCreate & { householdId: string }): Promise<VitalsLogRecord> {
    const data = validateVitalInput(input);
    // Guests have patient SELECT authority only. Ordinary callers lock the patient
    // against concurrent membership changes while retaining the expiry recheck.
    if (!this.isCaregiver) {
      await this.transaction`SELECT id FROM public.household_members
        WHERE id=${data.memberId} AND household_id=${data.householdId} FOR SHARE`;
    }
    await this.checkPatient(data.householdId, data.memberId);
    const [row] = await this.transaction<VitalRow[]>`
      INSERT INTO public.vitals_logs (household_id,member_id,vital_type,value_primary,value_secondary,unit,notes,recorded_at)
      VALUES (${data.householdId},${data.memberId},${data.vitalType},${data.valuePrimary},${data.valueSecondary ?? null},
        ${data.unit},${data.notes ?? null},COALESCE(${data.recordedAt ?? null}::text::timestamptz,clock_timestamp()))
      RETURNING id,household_id,member_id,vital_type,value_primary::text,value_secondary::text,unit,notes,recorded_at,created_at`;
    await this.checkPatient(data.householdId, data.memberId);
    return vitalRecord(row);
  }
}
