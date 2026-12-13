import type postgres from 'postgres';
import type { UtilityBillCreate } from '@homedash/protocol';
import type { UtilityBillRecord } from '../finance-service';
import type { UtilityBillRepository } from './utility-bill-repository';

interface UtilityBillRow {
  id: string;
  household_id: string;
  provider_name: string;
  bill_type: string;
  amount_cents: string;
  due_date: string;
  billing_period_start: string | null;
  billing_period_end: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

function billRecord(row: UtilityBillRow): UtilityBillRecord {
  const amountCents = Number(row.amount_cents);
  if (!Number.isSafeInteger(amountCents)) {
    throw new RangeError('Stored utility bill amount exceeds the supported integer precision.');
  }
  return {
    id: row.id,
    householdId: row.household_id,
    providerName: row.provider_name,
    billType: row.bill_type,
    amountCents,
    dueDate: row.due_date,
    billingPeriodStart: row.billing_period_start ?? undefined,
    billingPeriodEnd: row.billing_period_end ?? undefined,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Each instance belongs to the authenticated request's active transaction. */
export class PostgresUtilityBillRepository implements UtilityBillRepository {
  constructor(private readonly transaction: postgres.TransactionSql) {}

  async getBills(householdId: string, billType?: string): Promise<UtilityBillRecord[]> {
    const rows = await this.transaction<UtilityBillRow[]>`
      SELECT id, household_id, provider_name, bill_type, amount_cents, due_date::text,
        billing_period_start::text, billing_period_end::text, status, created_at, updated_at
      FROM public.utility_bills
      WHERE household_id = ${householdId} AND deleted_at IS NULL
        AND (${billType || null}::text IS NULL OR bill_type::text = ${billType || null})
      ORDER BY created_at, id`;
    return rows.map(billRecord);
  }

  async createBill(input: UtilityBillCreate): Promise<UtilityBillRecord> {
    const [row] = await this.transaction<UtilityBillRow[]>`
      INSERT INTO public.utility_bills (
        household_id, provider_name, bill_type, amount_cents, due_date,
        billing_period_start, billing_period_end
      ) VALUES (
        ${input.householdId}, ${input.providerName}, ${input.billType}, ${input.amountCents},
        ${input.dueDate}::text::date,
        ${input.billingPeriodStart ?? null}::text::date,
        ${input.billingPeriodEnd ?? null}::text::date
      )
      RETURNING id, household_id, provider_name, bill_type, amount_cents, due_date::text,
        billing_period_start::text, billing_period_end::text, status, created_at, updated_at`;
    return billRecord(row);
  }
}
