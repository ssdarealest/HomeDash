import { createHash } from 'node:crypto';
import type { FinanceAccountCreate, FinanceTransactionCreate } from '@homedash/protocol';
import type { FinanceAccountRecord, FinanceTransactionRecord } from '../finance-service';
import { MoneyCommandError } from './money-command-error';

export interface FinanceLedgerRepository {
  getAccounts(householdId: string): Promise<FinanceAccountRecord[]>;
  getAccount(id: string): Promise<FinanceAccountRecord | null>;
  createAccount(input: FinanceAccountCreate): Promise<FinanceAccountRecord>;
  getTransactions(householdId: string, accountId?: string): Promise<FinanceTransactionRecord[]>;
  createTransaction(input: FinanceTransactionCreate): Promise<FinanceTransactionRecord>;
}

/** Internal command keys may use a namespace; the public DTO reserves that separator. */
export function validateFinanceTransaction(input: FinanceTransactionCreate): void {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
    throw new MoneyCommandError(400, 'Transaction amount must be a positive safe integer');
  }
  if (!['income', 'expense', 'transfer'].includes(input.transactionType)) {
    throw new MoneyCommandError(400, 'Invalid transaction type');
  }
  if (input.transactionType === 'transfer') {
    if (!input.targetAccountId || input.targetAccountId.toLowerCase() === input.accountId.toLowerCase()) {
      throw new MoneyCommandError(400, 'A transfer requires a distinct destination account');
    }
  } else if (input.targetAccountId !== undefined) {
    throw new MoneyCommandError(400, 'Only transfers accept a destination account');
  }
  if (!input.category || input.category.length > 60) {
    throw new MoneyCommandError(400, 'Transaction category must contain 1 to 60 characters');
  }
  if (input.source !== undefined && !['manual', 'android_push', 'bank_webhook', 'bill_ocr'].includes(input.source)) {
    throw new MoneyCommandError(400, 'Invalid transaction source');
  }
  if (input.idempotencyKey !== undefined && !/^[A-Za-z0-9_:-]{1,160}$/.test(input.idempotencyKey)) {
    throw new MoneyCommandError(400, 'Invalid transaction idempotency key');
  }
  if (input.transactionDate !== undefined) {
    const date = new Date(`${input.transactionDate}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.transactionDate) || input.transactionDate.startsWith('0000') ||
      Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== input.transactionDate) {
      throw new MoneyCommandError(400, 'Invalid transaction calendar date');
    }
  }
}

export function transactionRequestHash(input: FinanceTransactionCreate): string {
  // An omitted date describes the original command, independent of its server-assigned date.
  return createHash('sha256').update(JSON.stringify([
    input.householdId.toLowerCase(), input.accountId.toLowerCase(), input.targetAccountId?.toLowerCase() ?? null,
    input.amountCents, input.transactionType, input.category, input.description ?? null,
    input.source ?? 'manual', input.transactionDate ?? null,
  ])).digest('hex');
}

export function safeMoneyNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new MoneyCommandError(400, 'Money amount exceeds supported integer precision');
  }
  return Number(value);
}

export function transactionBalances(
  input: FinanceTransactionCreate,
  account: FinanceAccountRecord,
  target?: FinanceAccountRecord,
): { sourceBalance: number; targetBalance?: number } {
  if (account.householdId !== input.householdId) {
    throw new MoneyCommandError(400, 'Account does not belong to household');
  }
  if (input.transactionType === 'transfer' && (!target || target.householdId !== input.householdId)) {
    throw new MoneyCommandError(400, 'Destination account does not belong to household');
  }
  if (target && account.currency !== target.currency) {
    throw new MoneyCommandError(400, 'Transfers require matching account currencies');
  }
  if (!Number.isSafeInteger(account.balanceCents) || (target && !Number.isSafeInteger(target.balanceCents))) {
    throw new MoneyCommandError(400, 'Stored balance exceeds supported integer precision');
  }
  const amount = BigInt(input.amountCents);
  return {
    sourceBalance: safeMoneyNumber(BigInt(account.balanceCents) + (input.transactionType === 'income' ? amount : -amount)),
    targetBalance: target ? safeMoneyNumber(BigInt(target.balanceCents) + amount) : undefined,
  };
}

/** Unit-test adapter. Each command completes synchronously before its promise resolves. */
export class InMemoryFinanceLedgerRepository implements FinanceLedgerRepository {
  private readonly accounts = new Map<string, FinanceAccountRecord>();
  private readonly transactions = new Map<string, FinanceTransactionRecord>();
  private readonly commands = new Map<string, { hash: string; transactionId: string }>();

  async getAccounts(householdId: string): Promise<FinanceAccountRecord[]> {
    return [...this.accounts.values()].filter(account => account.householdId === householdId).map(account => ({ ...account }));
  }

  async getAccount(id: string): Promise<FinanceAccountRecord | null> {
    const account = this.accounts.get(id);
    return account ? { ...account } : null;
  }

  async createAccount(input: FinanceAccountCreate): Promise<FinanceAccountRecord> {
    const now = new Date().toISOString();
    const account: FinanceAccountRecord = {
      id: crypto.randomUUID(), householdId: input.householdId, name: input.name,
      accountType: input.accountType ?? 'shared_checking', currency: input.currency ?? 'USD',
      balanceCents: 0, ownerMemberId: input.ownerMemberId, createdAt: now, updatedAt: now,
    };
    this.accounts.set(account.id, account);
    return { ...account };
  }

  async getTransactions(householdId: string, accountId?: string): Promise<FinanceTransactionRecord[]> {
    return [...this.transactions.values()].filter(transaction => transaction.householdId === householdId &&
      (!accountId || transaction.accountId === accountId || transaction.targetAccountId === accountId))
      .map(transaction => ({ ...transaction }));
  }

  async createTransaction(input: FinanceTransactionCreate): Promise<FinanceTransactionRecord> {
    validateFinanceTransaction(input);
    const commandKey = input.idempotencyKey === undefined ? undefined : `${input.householdId}:${input.idempotencyKey}`;
    const hash = transactionRequestHash(input);
    const previous = commandKey === undefined ? undefined : this.commands.get(commandKey);
    if (previous) {
      if (previous.hash !== hash) throw new MoneyCommandError(409, 'Idempotency key was already used for a different transaction');
      return { ...this.transactions.get(previous.transactionId)! };
    }
    const account = this.accounts.get(input.accountId);
    if (!account) throw new MoneyCommandError(400, 'Account not found');
    const target = input.targetAccountId ? this.accounts.get(input.targetAccountId) : undefined;
    const balances = transactionBalances(input, account, target);
    const now = new Date().toISOString();
    const record: FinanceTransactionRecord = {
      id: crypto.randomUUID(), householdId: input.householdId, accountId: input.accountId,
      targetAccountId: input.targetAccountId, amountCents: input.amountCents, transactionType: input.transactionType,
      category: input.category, description: input.description, source: input.source ?? 'manual',
      transactionDate: input.transactionDate ?? now.slice(0, 10), idempotencyKey: input.idempotencyKey,
      createdAt: now, updatedAt: now,
    };
    account.balanceCents = balances.sourceBalance;
    account.updatedAt = now;
    if (target) { target.balanceCents = balances.targetBalance!; target.updatedAt = now; }
    this.transactions.set(record.id, record);
    if (commandKey !== undefined) this.commands.set(commandKey, { hash, transactionId: record.id });
    return { ...record };
  }
}
