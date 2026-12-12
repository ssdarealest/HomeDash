import { describe, expect, it } from 'vitest';
import { FinanceTransactionCreateSchema } from '../src/finance';

const input = {
  householdId: '11111111-1111-4111-a111-111111111111',
  accountId: '22222222-2222-4222-a222-222222222222',
  amountCents: 100,
  transactionType: 'income',
  category: 'Salary',
};
const targetAccountId = '33333333-3333-4333-a333-333333333333';

describe('finance ledger commands', () => {
  it('retains a transfer destination and public retry key', () => {
    expect(FinanceTransactionCreateSchema.parse({ ...input, transactionType: 'transfer', targetAccountId, idempotencyKey: 'retry_1-A' }))
      .toMatchObject({ targetAccountId, idempotencyKey: 'retry_1-A' });
  });

  it.each([
    { amountCents: 0 }, { amountCents: -100 }, { amountCents: Number.MAX_SAFE_INTEGER + 1 },
    { transactionType: 'transfer' }, { transactionType: 'transfer', targetAccountId: input.accountId },
    { targetAccountId }, { transactionDate: '2026-02-30' }, { transactionDate: '2026-13-01' },
    { idempotencyKey: 'checkout:reserved' }, { idempotencyKey: '' }, { idempotencyKey: 'a'.repeat(129) },
  ])('rejects an invalid public command: %j', (invalid) => {
    expect(FinanceTransactionCreateSchema.safeParse({ ...input, ...invalid }).success).toBe(false);
  });

  it('preserves compatible manual commands without a key and accepts leap days', () => {
    expect(FinanceTransactionCreateSchema.parse({ ...input, transactionDate: '2028-02-29' }))
      .toMatchObject({ source: 'manual', transactionDate: '2028-02-29' });
  });
});
