import { describe, expect, it } from 'vitest';
import { DailyOpsService } from '../src/daily-ops-service';
import { FinanceService } from '../src/finance-service';

const householdId = '11111111-1111-4111-a111-111111111111';
const memberId = '22222222-2222-4222-a222-222222222222';

describe('DailyOpsService money repository', () => {
  it('shares grocery and chore state across reconstructed services and posts their money movements', async () => {
    const finance = new FinanceService();
    const account = await finance.createAccount({ householdId, name: 'Checking', accountType: 'shared_checking', currency: 'USD' });
    const allowance = await finance.createAccount({ householdId, name: 'Allowance', accountType: 'personal_allowance', currency: 'USD', ownerMemberId: memberId });
    const repository = new DailyOpsService({
      logExpense: (input) => finance.createTransaction({ ...input, source: 'manual' }),
      creditAllowance: (input) => finance.createTransaction({ householdId: input.householdId, accountId: allowance.id,
        amountCents: input.amountCents, transactionType: 'income', category: 'Allowance', source: 'manual' }),
    });
    const options = { moneyRepository: repository, getAllergies: async () => [] };
    const first = new DailyOpsService(options);
    const second = new DailyOpsService(options);

    const item = await first.createGroceryItem({ householdId, name: 'Milk', quantity: '1 carton', aisleCategory: 'dairy' });
    expect(await second.getGroceryItems(householdId)).toEqual([item]);
    expect(await second.checkGroceryItem(item.id, true, memberId, householdId)).toMatchObject({ isChecked: true, checkedByMemberId: memberId });
    expect((await first.getGroceryItems(householdId))[0].isChecked).toBe(true);
    expect(await first.checkoutGroceryList({ householdId, accountId: account.id, totalAmountCents: 425, category: 'Groceries' }))
      .toMatchObject({ archivedItemCount: 1, expenseLogged: true });
    expect(await second.getGroceryItems(householdId)).toEqual([]);
    expect((await finance.getAccount(account.id))?.balanceCents).toBe(-425);

    const chore = await first.createChore({ householdId, title: 'Dishes', assignedMemberId: memberId, rewardPoints: 3, allowanceCents: 200 });
    expect(await second.getChores(householdId)).toEqual([chore]);
    expect(await second.toggleChore(chore.id, true, householdId)).toMatchObject({ isCompleted: true });
    expect(await first.verifyChore(chore.id, true, householdId)).toMatchObject({ pointsAwarded: 3, allowanceCreditedCents: 200 });
    expect(await second.getMemberPoints(householdId, memberId)).toBe(3);
    expect((await finance.getAccount(allowance.id))?.balanceCents).toBe(200);
  });

  it('propagates repository checkout failures without local success or archiving', async () => {
    class UnavailableRepository extends DailyOpsService {
      override async checkoutGroceryList(): Promise<never> { throw new Error('Daily money storage unavailable'); }
    }
    const repository = new UnavailableRepository();
    const item = await repository.createGroceryItem({ householdId, name: 'Milk', quantity: '1', aisleCategory: 'dairy' });
    await repository.checkGroceryItem(item.id, true, memberId, householdId);
    const options = { moneyRepository: repository, getAllergies: async () => [] };
    const service = new DailyOpsService(options);

    await expect(service.checkoutGroceryList({ householdId, accountId: crypto.randomUUID(), totalAmountCents: 425, category: 'Groceries' }))
      .rejects.toThrow('Daily money storage unavailable');
    expect(await repository.getGroceryItems(householdId)).toMatchObject([{ id: item.id, isChecked: true, isArchived: false }]);
  });
});
