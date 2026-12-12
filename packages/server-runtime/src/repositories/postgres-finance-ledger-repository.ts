import type postgres from 'postgres';
import type { FinanceAccountCreate, FinanceTransactionCreate } from '@homedash/protocol';
import type { FinanceAccountRecord, FinanceTransactionRecord } from '../finance-service';
import {
  safeMoneyNumber,
  transactionBalances,
  transactionRequestHash,
  validateFinanceTransaction,
  type FinanceLedgerRepository,
} from './finance-ledger-repository';
import { MoneyCommandError } from './money-command-error';

interface AccountRow {
  id: string;
  household_id: string;
  name: string;
  account_type: FinanceAccountRecord['accountType'];
  balance_cents: string;
  currency: string;
  owner_member_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface TransactionRow {
  id: string;
  household_id: string;
  account_id: string;
  target_account_id: string | null;
  amount_cents: string;
  transaction_type: FinanceTransactionRecord['transactionType'];
  category: string;
  description: string | null;
  source: string;
  transaction_date: string;
  idempotency_key: string | null;
  request_hash: string | null;
  created_at: Date;
  updated_at: Date;
}

function accountRecord(row: AccountRow): FinanceAccountRecord {
  return {
    id: row.id, householdId: row.household_id, name: row.name, accountType: row.account_type,
    balanceCents: safeMoneyNumber(BigInt(row.balance_cents)), currency: row.currency,
    ownerMemberId: row.owner_member_id ?? undefined,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

function transactionRecord(row: TransactionRow): FinanceTransactionRecord {
  return {
    id: row.id, householdId: row.household_id, accountId: row.account_id,
    targetAccountId: row.target_account_id ?? undefined, amountCents: safeMoneyNumber(BigInt(row.amount_cents)),
    transactionType: row.transaction_type, category: row.category, description: row.description ?? undefined,
    source: row.source, transactionDate: row.transaction_date, idempotencyKey: row.idempotency_key ?? undefined,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

/** Uses only the authenticated request's active RLS transaction. */
export class PostgresFinanceLedgerRepository implements FinanceLedgerRepository {
  constructor(private readonly transaction: postgres.TransactionSql) {}

  async getAccounts(householdId: string): Promise<FinanceAccountRecord[]> {
    const rows = await this.transaction<AccountRow[]>`
      SELECT id, household_id, name, account_type, balance_cents::text, currency, owner_member_id, created_at, updated_at
      FROM public.finance_accounts
      WHERE household_id = ${householdId} AND deleted_at IS NULL
      ORDER BY created_at, id`;
    return rows.map(accountRecord);
  }

  async getAccount(id: string): Promise<FinanceAccountRecord | null> {
    const [row] = await this.transaction<AccountRow[]>`
      SELECT id, household_id, name, account_type, balance_cents::text, currency, owner_member_id, created_at, updated_at
      FROM public.finance_accounts WHERE id = ${id} AND deleted_at IS NULL`;
    return row ? accountRecord(row) : null;
  }

  async createAccount(input: FinanceAccountCreate): Promise<FinanceAccountRecord> {
    if (input.ownerMemberId) {
      const owners = await this.transaction`
        SELECT id FROM public.household_members
        WHERE id = ${input.ownerMemberId} AND household_id = ${input.householdId} FOR SHARE`;
      if (owners.length === 0) throw new MoneyCommandError(400, 'Account owner does not belong to household');
    }
    // Evaluate member validity after any lock wait, in the statement that creates the account.
    const [row] = await this.transaction<AccountRow[]>`
      INSERT INTO public.finance_accounts (household_id, name, account_type, currency, owner_member_id)
      SELECT ${input.householdId}::uuid, ${input.name}, ${input.accountType ?? 'shared_checking'}::account_type,
        ${input.currency ?? 'USD'}, ${input.ownerMemberId ?? null}::uuid
      WHERE ${input.ownerMemberId ?? null}::uuid IS NULL OR EXISTS (
        SELECT 1 FROM public.household_members WHERE id = ${input.ownerMemberId ?? null}::uuid
          AND household_id = ${input.householdId}::uuid AND revoked_at IS NULL
          AND (valid_until IS NULL OR valid_until > clock_timestamp())
      )
      RETURNING id, household_id, name, account_type, balance_cents::text, currency, owner_member_id, created_at, updated_at`;
    if (!row) throw new MoneyCommandError(400, 'Account owner must be a current household member');
    return accountRecord(row);
  }

  async getTransactions(householdId: string, accountId?: string): Promise<FinanceTransactionRecord[]> {
    const rows = await this.transaction<TransactionRow[]>`
      SELECT id, household_id, account_id, target_account_id, amount_cents::text, transaction_type, category,
        description, source, transaction_date::text, idempotency_key, request_hash, created_at, updated_at
      FROM public.finance_transactions
      WHERE household_id = ${householdId} AND deleted_at IS NULL
        AND (${accountId ?? null}::uuid IS NULL OR account_id = ${accountId ?? null}::uuid OR target_account_id = ${accountId ?? null}::uuid)
      ORDER BY created_at, id`;
    return rows.map(transactionRecord);
  }

  async createTransaction(input: FinanceTransactionCreate): Promise<FinanceTransactionRecord> {
    validateFinanceTransaction(input);
    if (!input.idempotencyKey) throw new MoneyCommandError(400, 'A transaction idempotency key is required');
    const hash = transactionRequestHash(input);
    await this.transaction`
      SELECT pg_advisory_xact_lock(hashtextextended(${`${input.householdId.toLowerCase()}:${input.idempotencyKey}`}, 0))`;
    const [previous] = await this.transaction<TransactionRow[]>`
      SELECT id, household_id, account_id, target_account_id, amount_cents::text, transaction_type, category,
        description, source, transaction_date::text, idempotency_key, request_hash, created_at, updated_at
      FROM public.finance_transactions
      WHERE household_id = ${input.householdId} AND idempotency_key = ${input.idempotencyKey}`;
    if (previous) {
      if (previous.request_hash !== hash) throw new MoneyCommandError(409, 'Idempotency key was already used for a different transaction');
      return transactionRecord(previous);
    }

    const ids = [input.accountId, ...(input.targetAccountId ? [input.targetAccountId] : [])].map(id => id.toLowerCase()).sort();
    const accounts = await this.transaction<AccountRow[]>`
      SELECT id, household_id, name, account_type, balance_cents::text, currency, owner_member_id, created_at, updated_at
      FROM public.finance_accounts
      WHERE id = ANY(${this.transaction.array(ids)}::uuid[]) AND household_id = ${input.householdId} AND deleted_at IS NULL
      ORDER BY id FOR UPDATE`;
    const sourceRow = accounts.find(account => account.id === input.accountId.toLowerCase());
    const targetRow = accounts.find(account => account.id === input.targetAccountId?.toLowerCase());
    if (!sourceRow) throw new MoneyCommandError(400, 'Account not found or does not belong to household');
    const source = accountRecord(sourceRow);
    const target = targetRow ? accountRecord(targetRow) : undefined;
    const balances = transactionBalances(input, source, target);

    const [row] = await this.transaction<TransactionRow[]>`
      INSERT INTO public.finance_transactions (
        household_id, account_id, target_account_id, amount_cents, transaction_type, category,
        description, source, transaction_date, idempotency_key, request_hash, created_by_member_id
      ) VALUES (
        ${input.householdId}, ${input.accountId}, ${input.targetAccountId ?? null}, ${input.amountCents},
        ${input.transactionType}, ${input.category}, ${input.description ?? null}, ${input.source ?? 'manual'},
        ${input.transactionDate ?? new Date().toISOString().slice(0, 10)}::text::date, ${input.idempotencyKey}, ${hash},
        NULLIF(current_setting('app.current_member_id', true), '')::uuid
      )
      RETURNING id, household_id, account_id, target_account_id, amount_cents::text, transaction_type, category,
        description, source, transaction_date::text, idempotency_key, request_hash, created_at, updated_at`;
    await this.transaction`
      UPDATE public.finance_accounts SET balance_cents = ${balances.sourceBalance}, updated_at = clock_timestamp()
      WHERE id = ${input.accountId} AND household_id = ${input.householdId} AND deleted_at IS NULL`;
    if (target) {
      await this.transaction`
        UPDATE public.finance_accounts SET balance_cents = ${balances.targetBalance!}, updated_at = clock_timestamp()
        WHERE id = ${target.id} AND household_id = ${input.householdId} AND deleted_at IS NULL`;
    }
    return transactionRecord(row);
  }
}
