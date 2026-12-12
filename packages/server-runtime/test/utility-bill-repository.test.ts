import { describe, expect, it } from 'vitest';
import { FinanceService, type UtilityBillRecord } from '../src/finance-service';
import type { UtilityBillCreate } from '@homedash/protocol';

const householdId = '11111111-1111-4111-a111-111111111111';
const otherHouseholdId = '22222222-2222-4222-a222-222222222222';
const input: UtilityBillCreate = {
  householdId,
  providerName: 'City Power',
  billType: 'electricity',
  amountCents: 14500,
  dueDate: '2026-12-15',
};

function bill(overrides: Partial<UtilityBillRecord> = {}): UtilityBillRecord {
  return {
    id: crypto.randomUUID(),
    householdId,
    providerName: 'CITY POWER',
    billType: 'electricity',
    amountCents: 10000,
    dueDate: '2026-11-15',
    status: 'detected',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('FinanceService utility bill repository', () => {
  it('uses persisted provider history and returns the repository-created bill', async () => {
    const rows = [
      bill(),
      bill({ providerName: 'Other Power', amountCents: 90000 }),
      bill({ billType: 'water', amountCents: 90000 }),
      bill({ householdId: otherHouseholdId, amountCents: 90000 }),
    ];
    const created = bill({ ...input, id: '33333333-3333-4333-a333-333333333333' });
    const utilityBillRepository = {
      async getBills(home: string, type?: string) {
        return rows.filter(row => row.householdId === home && (!type || row.billType === type));
      },
      async createBill(value: UtilityBillCreate) {
        expect(value).toEqual(input);
        rows.push(created);
        return created;
      },
    };
    const service = new FinanceService({ utilityBillRepository });

    const result = await service.createUtilityBill(input);

    expect(result).toEqual({
      bill: created,
      isSpike: true,
      percentageIncrease: 45,
      historicalAverageCents: 10000,
    });
    const reconstructedService = new FinanceService({ utilityBillRepository });
    expect(await reconstructedService.getUtilityBills(householdId, 'electricity')).toEqual([
      rows[0], rows[1], created,
    ]);
  });

  it('fails the operation when repository persistence fails', async () => {
    const utilityBillRepository = {
      async getBills() { return []; },
      async createBill() { throw new Error('Bill storage unavailable'); },
    };
    const service = new FinanceService({ utilityBillRepository });

    await expect(service.createUtilityBill(input)).rejects.toThrow('Bill storage unavailable');
  });

  it('preserves default in-memory records, filters and spike threshold', async () => {
    const service = new FinanceService();
    const first = await service.createUtilityBill({ ...input, amountCents: 10000 });
    const threshold = await service.createUtilityBill({ ...input, amountCents: 12500 });
    await service.createUtilityBill({ ...input, householdId: otherHouseholdId });
    await service.createUtilityBill({ ...input, billType: 'water' });

    expect(first.bill).toMatchObject({ ...input, amountCents: 10000, status: 'detected' });
    expect(first.bill.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.bill.createdAt).toBe(first.bill.updatedAt);
    expect(new Date(first.bill.createdAt).toISOString()).toBe(first.bill.createdAt);
    expect(first.isSpike).toBe(false);
    expect(threshold).toMatchObject({ isSpike: false, historicalAverageCents: 10000 });
    expect(await service.getUtilityBills(householdId, 'electricity')).toEqual([
      first.bill, threshold.bill,
    ]);
    expect(await new FinanceService().getUtilityBills(householdId)).toEqual([]);
  });
});
