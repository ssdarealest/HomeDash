import { beforeEach, describe, expect, it } from 'vitest';
import { DailyOpsService, FinanceService, signSessionJwt } from '@homedash/server-runtime';
import { createApp } from '../src/app';

describe('Daily ops household mutation boundaries', () => {
  const jwtSecret = 'daily_ops_household_boundary_test_secret';
  const householdA = '11111111-1111-4111-a111-111111111111';
  const householdB = '22222222-2222-4222-a222-222222222222';
  const memberB = '33333333-3333-4333-a333-333333333333';
  let app: ReturnType<typeof createApp>;
  let dailyOps: DailyOpsService;
  let finance: FinanceService;
  let tokenA: string;
  let tokenB: string;
  let allowanceAccountId: string;
  let allowanceCredits: Array<{ householdId: string; memberId: string; amountCents: number; title: string }>;

  beforeEach(async () => {
    finance = new FinanceService();
    const account = await finance.createAccount({
      householdId: householdB,
      name: 'Child allowance',
      accountType: 'personal_allowance',
      ownerMemberId: memberB,
      currency: 'USD',
    });
    allowanceAccountId = account.id;
    allowanceCredits = [];
    dailyOps = new DailyOpsService({
      creditAllowance: async (credit) => {
        allowanceCredits.push({ ...credit });
        return finance.createTransaction({
          householdId: credit.householdId,
          accountId: allowanceAccountId,
          amountCents: credit.amountCents,
          transactionType: 'income',
          category: 'Allowance',
          description: credit.title,
          source: 'manual',
        });
      },
    });
    app = createApp({ jwtSecret, dailyOpsService: dailyOps, financeService: finance });
    tokenA = await signSessionJwt({ userId: 'admin-a', householdId: householdA, role: 'admin' }, jwtSecret);
    tokenB = await signSessionJwt({ userId: memberB, householdId: householdB, role: 'admin' }, jwtSecret);
  });

  function mutate(path: string, method: 'PATCH' | 'POST', body: object, token: string) {
    return app.request(`/api/v1/daily-ops/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  }

  it.each([true, false])('rejects foreign grocery checked=%s without changing the stored item', async (isChecked) => {
    const item = await dailyOps.createGroceryItem({
      householdId: householdB,
      name: 'Milk',
      quantity: '1 carton',
      aisleCategory: 'dairy',
    });
    if (!isChecked) await dailyOps.checkGroceryItem(item.id, true, memberB);
    const before = structuredClone(await dailyOps.getGroceryItems(householdB));

    const denied = await mutate(`grocery/${item.id}/check`, 'PATCH', { isChecked }, tokenA);

    expect(denied.status).toBe(403);
    expect(await dailyOps.getGroceryItems(householdB)).toEqual(before);

    const allowed = await mutate(`grocery/${item.id}/check`, 'PATCH', { isChecked }, tokenB);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ id: item.id, isChecked, checkedByMemberId: memberB });
    expect((await dailyOps.getGroceryItems(householdB))[0].isChecked).toBe(isChecked);
  });

  it.each([true, false])('rejects foreign chore completed=%s without changing completion or verification', async (isCompleted) => {
    const chore = await dailyOps.createChore({ householdId: householdB, title: 'Wash dishes' });
    if (!isCompleted) {
      await dailyOps.toggleChore(chore.id, true);
      await dailyOps.verifyChore(chore.id, true);
    }
    const before = structuredClone(await dailyOps.getChores(householdB));

    const denied = await mutate(`chores/${chore.id}/toggle`, 'PATCH', { isCompleted }, tokenA);

    expect(denied.status).toBe(403);
    expect(await dailyOps.getChores(householdB)).toEqual(before);

    const allowed = await mutate(`chores/${chore.id}/toggle`, 'PATCH', { isCompleted }, tokenB);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ id: chore.id, isCompleted, verifiedByAdmin: false });
    expect((await dailyOps.getChores(householdB))[0].isCompleted).toBe(isCompleted);
  });

  it.each([true, false])('rejects foreign chore verified=%s before allowance credits or stored state change', async (verified) => {
    const chore = await dailyOps.createChore({
      householdId: householdB,
      title: 'Mow lawn',
      assignedMemberId: memberB,
      rewardPoints: 50,
      allowanceCents: 500,
    });
    await dailyOps.toggleChore(chore.id, true);
    if (!verified) await dailyOps.verifyChore(chore.id, true);
    const choresBefore = structuredClone(await dailyOps.getChores(householdB));
    const accountsBefore = structuredClone(await finance.getAccounts(householdB));
    const ledgerBefore = structuredClone(await finance.getTransactions(householdB));
    const creditsBefore = structuredClone(allowanceCredits);

    const denied = await mutate(`chores/${chore.id}/verify`, 'POST', { verified }, tokenA);

    expect(denied.status).toBe(403);
    expect(await finance.getAccounts(householdB)).toEqual(accountsBefore);
    expect(await finance.getTransactions(householdB)).toEqual(ledgerBefore);
    expect(allowanceCredits).toEqual(creditsBefore);
    expect(await dailyOps.getChores(householdB)).toEqual(choresBefore);
    expect(await dailyOps.getMemberPoints(householdB, memberB)).toBe(verified ? 0 : 50);

    const allowed = await mutate(`chores/${chore.id}/verify`, 'POST', { verified }, tokenB);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({
      chore: { id: chore.id, verifiedByAdmin: verified },
      pointsAwarded: verified ? 50 : 0,
      allowanceCreditedCents: verified ? 500 : 0,
    });
    expect(await dailyOps.getMemberPoints(householdB, memberB)).toBe(verified ? 50 : 0);
    expect((await finance.getAccount(allowanceAccountId))?.balanceCents).toBe(500);
    expect(await finance.getTransactions(householdB)).toHaveLength(1);
    expect(allowanceCredits).toEqual([{ householdId: householdB, memberId: memberB, amountCents: 500, title: 'Mow lawn' }]);
  });
});
