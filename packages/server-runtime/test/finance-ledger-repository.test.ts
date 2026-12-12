import { describe, expect, it, vi } from 'vitest';
import { FinanceService, type FinanceAccountRecord } from '../src/finance-service';
import type { FinanceTransactionCreate } from '@homedash/protocol';

const householdId = '11111111-1111-4111-a111-111111111111';
const otherHouseholdId = '22222222-2222-4222-a222-222222222222';

async function account(service: FinanceService, overrides = {}) {
  return service.createAccount({ householdId, name: 'Checking', accountType: 'shared_checking', currency: 'USD', ...overrides });
}

function transaction(accountId: string, overrides = {}): FinanceTransactionCreate {
  return { householdId, accountId, amountCents: 100, transactionType: 'income', category: 'Salary', source: 'manual', ...overrides };
}

describe('FinanceService ledger persistence and accounting', () => {
  it('reconstructs a service from its injected ledger and derives sinking funds from it', async () => {
    const stored: FinanceAccountRecord = {
      id: '33333333-3333-4333-a333-333333333333', householdId, name: 'Reserve',
      accountType: 'sinking_fund', balanceCents: 12500, currency: 'USD',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const ledgerRepository = {
      async getAccounts(home: string) { return home === householdId ? [stored] : []; },
      async getAccount(id: string) { return id === stored.id ? stored : null; },
      async createAccount() { throw new Error('Unavailable'); },
      async getTransactions() { return []; },
      async createTransaction() { throw new Error('Unavailable'); },
    };
    const first = new FinanceService({ ledgerRepository });
    const second = new FinanceService({ ledgerRepository });
    expect(await first.getAccount(stored.id)).toEqual(stored);
    expect(await second.getAccounts(householdId)).toEqual([stored]);
    expect(await second.getSinkingFundsSummary(householdId)).toEqual({ totalSavedCents: 12500, funds: [stored] });
    await expect(first.createAccount({ householdId, name: 'New', accountType: 'shared_checking', currency: 'USD' })).rejects.toThrow('Unavailable');
  });

  it('debits expenses and credits both sides of a transfer without changing the household total', async () => {
    const service = new FinanceService();
    const checking = await account(service);
    const reserve = await account(service, { name: 'Reserve', accountType: 'sinking_fund' });
    await service.createTransaction(transaction(checking.id, { amountCents: 1000 }));
    await service.createTransaction(transaction(checking.id, { amountCents: 200, transactionType: 'expense' }));
    const transfer = await service.createTransaction(transaction(checking.id, {
      amountCents: 300, transactionType: 'transfer', targetAccountId: reserve.id,
    }));
    expect((await service.getAccount(checking.id))?.balanceCents).toBe(500);
    expect((await service.getAccount(reserve.id))?.balanceCents).toBe(300);
    expect(await service.getTransactions(householdId, reserve.id)).toEqual([transfer]);
    expect(await service.getSinkingFundsSummary(householdId)).toMatchObject({ totalSavedCents: 300 });
  });

  it('applies concurrent identical retries once and rejects changed payloads with the same key', async () => {
    const service = new FinanceService();
    const checking = await account(service);
    const input = transaction(checking.id, { idempotencyKey: 'checkout:retry_1' });
    const [first, retry] = await Promise.all([service.createTransaction(input), service.createTransaction(input)]);
    expect(retry.id).toBe(first.id);
    expect((await service.getAccount(checking.id))?.balanceCents).toBe(100);
    expect(await service.getTransactions(householdId)).toHaveLength(1);
    await expect(service.createTransaction({ ...input, amountCents: 200 })).rejects.toMatchObject({ status: 409 });
    expect((await service.getAccount(checking.id))?.balanceCents).toBe(100);
  });

  it('returns an undated command retry across midnight without changing its original date', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-11T23:59:00Z'));
      const service = new FinanceService();
      const checking = await account(service);
      const input = transaction(checking.id, { idempotencyKey: 'retry_next_day' });
      const first = await service.createTransaction(input);
      vi.setSystemTime(new Date('2026-12-12T00:01:00Z'));
      expect(await service.createTransaction(input)).toEqual(first);
      expect(first.transactionDate).toBe('2026-12-11');
    } finally { vi.useRealTimers(); }
  });

  it('scopes keys to households and rejects foreign account references without changing balances', async () => {
    const service = new FinanceService();
    const own = await account(service);
    const foreign = await account(service, { householdId: otherHouseholdId });
    await service.createTransaction(transaction(own.id, { idempotencyKey: 'same_key' }));
    await service.createTransaction(transaction(foreign.id, { householdId: otherHouseholdId, idempotencyKey: 'same_key' }));
    await expect(service.createTransaction(transaction(own.id, {
      transactionType: 'transfer', targetAccountId: foreign.id,
    }))).rejects.toMatchObject({ status: 400 });
    expect((await service.getAccount(own.id))?.balanceCents).toBe(100);
    expect((await service.getAccount(foreign.id))?.balanceCents).toBe(100);
  });

  it.each([
    { amountCents: 0 }, { amountCents: -10 }, { amountCents: 1.5 }, { amountCents: Number.MAX_SAFE_INTEGER + 1 },
    { transactionType: 'transfer' }, { transactionDate: '2026-02-30' },
  ])('rejects invalid ledger commands before recording or changing balances: %j', async (invalid) => {
    const service = new FinanceService();
    const checking = await account(service);
    await expect(service.createTransaction(transaction(checking.id, invalid))).rejects.toMatchObject({ status: 400 });
    expect((await service.getAccount(checking.id))?.balanceCents).toBe(0);
    expect(await service.getTransactions(householdId)).toEqual([]);
  });

  it('rejects transfers to the same account, non-transfer destinations and currency mismatches', async () => {
    const service = new FinanceService();
    const checking = await account(service);
    const foreignCurrency = await account(service, { currency: 'THB' });
    for (const invalid of [
      { transactionType: 'transfer', targetAccountId: checking.id },
      { targetAccountId: foreignCurrency.id },
      { transactionType: 'transfer', targetAccountId: foreignCurrency.id },
    ]) {
      await expect(service.createTransaction(transaction(checking.id, invalid))).rejects.toMatchObject({ status: 400 });
    }
    expect((await service.getAccount(checking.id))?.balanceCents).toBe(0);
    expect(await service.getTransactions(householdId)).toEqual([]);
  });

  it('rejects balance overflow without appending its ledger row', async () => {
    const service = new FinanceService();
    const checking = await account(service);
    await service.createTransaction(transaction(checking.id, { amountCents: Number.MAX_SAFE_INTEGER }));
    await expect(service.createTransaction(transaction(checking.id, { amountCents: 1 }))).rejects.toMatchObject({ status: 400 });
    expect((await service.getAccount(checking.id))?.balanceCents).toBe(Number.MAX_SAFE_INTEGER);
    expect(await service.getTransactions(householdId)).toHaveLength(1);
  });

  it('does not expose mutable stored account or ledger references', async () => {
    const service = new FinanceService();
    const checking = await account(service);
    const income = await service.createTransaction(transaction(checking.id));
    checking.balanceCents = 9000;
    income.amountCents = 9000;
    const listed = await service.getAccounts(householdId);
    listed[0].balanceCents = 8000;
    expect((await service.getAccount(checking.id))?.balanceCents).toBe(100);
    expect((await service.getTransactions(householdId))[0].amountCents).toBe(100);
  });
});
