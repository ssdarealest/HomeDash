import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import type { GroceryCheckout, GroceryItemCreate } from '@homedash/protocol';
import type { ChoreRecord, GroceryItemRecord } from '../daily-ops-service';
import type { FinanceService } from '../finance-service';
import type { DailyMoneyRepository } from './daily-money-repository';
import { MoneyCommandError } from './money-command-error';

type ChoreCreate = Parameters<DailyMoneyRepository['createChore']>[0];
type CheckoutResult = Awaited<ReturnType<DailyMoneyRepository['checkoutGroceryList']>>;
type ChoreVerification = Awaited<ReturnType<DailyMoneyRepository['verifyChore']>>;

interface GroceryRow {
  id: string;
  household_id: string;
  name: string;
  quantity: string;
  aisle_category: string;
  is_checked: boolean;
  checked_by_member_id: string | null;
  checked_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface ChoreRow {
  id: string;
  household_id: string;
  title: string;
  assigned_member_id: string | null;
  recurrence_rule: string | null;
  reward_points: number;
  allowance_cents: string;
  is_completed: boolean;
  verified_by_admin: boolean;
  rewarded_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeNonnegativeInteger(value: number | string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new MoneyCommandError(400, `${name} must be a nonnegative safe integer`);
  }
  return parsed;
}

function householdScope(householdId?: string): string {
  if (!householdId || !uuid.test(householdId)) {
    throw new MoneyCommandError(400, 'A household scope is required for daily money operations');
  }
  return householdId;
}

function groceryRecord(row: GroceryRow): GroceryItemRecord {
  return {
    id: row.id, householdId: row.household_id, name: row.name, quantity: row.quantity,
    aisleCategory: row.aisle_category, isChecked: row.is_checked,
    checkedByMemberId: row.checked_by_member_id ?? undefined, checkedAt: row.checked_at?.toISOString(),
    isArchived: row.deleted_at !== null, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

function choreRecord(row: ChoreRow): ChoreRecord {
  return {
    id: row.id, householdId: row.household_id, title: row.title, assignedMemberId: row.assigned_member_id ?? undefined,
    recurrenceRule: row.recurrence_rule ?? undefined, rewardPoints: safeNonnegativeInteger(row.reward_points, 'Reward points'),
    allowanceCents: safeNonnegativeInteger(row.allowance_cents, 'Allowance'), isCompleted: row.is_completed,
    verifiedByAdmin: row.verified_by_admin, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

/** Every query and the injected ledger belong to the same authenticated transaction. */
export class PostgresDailyMoneyRepository implements DailyMoneyRepository {
  constructor(private readonly transaction: postgres.TransactionSql, private readonly finance: FinanceService) {}

  private async requireActiveMember(householdId: string, memberId: string): Promise<void> {
    if (!uuid.test(memberId)) throw new MoneyCommandError(400, 'Invalid household member');
    const [member] = await this.transaction`
      SELECT id FROM public.household_members
      WHERE id = ${memberId} AND household_id = ${householdId} AND revoked_at IS NULL
        AND (valid_until IS NULL OR valid_until > clock_timestamp())
      FOR SHARE`;
    if (!member) throw new MoneyCommandError(400, 'Member must be active in the same household');
  }

  async getGroceryItems(householdId: string): Promise<GroceryItemRecord[]> {
    const rows = await this.transaction<GroceryRow[]>`
      SELECT * FROM public.grocery_items
      WHERE household_id = ${householdScope(householdId)} AND deleted_at IS NULL
      ORDER BY created_at, id`;
    return rows.map(groceryRecord);
  }

  async createGroceryItem(input: GroceryItemCreate): Promise<GroceryItemRecord> {
    const [row] = await this.transaction<GroceryRow[]>`
      INSERT INTO public.grocery_items (household_id, name, quantity, aisle_category)
      VALUES (${householdScope(input.householdId)}, ${input.name}, ${input.quantity ?? '1'}, ${input.aisleCategory ?? 'pantry'})
      RETURNING *`;
    return groceryRecord(row);
  }

  async checkGroceryItem(id: string, isChecked: boolean, checkedByMemberId?: string, householdId?: string): Promise<GroceryItemRecord | null> {
    const home = householdScope(householdId);
    if (checkedByMemberId) await this.requireActiveMember(home, checkedByMemberId);
    const [row] = await this.transaction<GroceryRow[]>`
      UPDATE public.grocery_items
      SET is_checked = ${isChecked}, checked_by_member_id = ${checkedByMemberId ?? null},
        checked_at = CASE WHEN ${isChecked} THEN clock_timestamp() ELSE NULL END, updated_at = clock_timestamp()
      WHERE id = ${id} AND household_id = ${home} AND deleted_at IS NULL
      RETURNING *`;
    return row ? groceryRecord(row) : null;
  }

  async checkoutGroceryList(input: GroceryCheckout): Promise<CheckoutResult> {
    const home = householdScope(input.householdId);
    if (!input.idempotencyKey || !/^[A-Za-z0-9_-]{1,128}$/.test(input.idempotencyKey)) {
      throw new MoneyCommandError(400, 'Grocery checkout requires an idempotency key');
    }
    if (!input.itemIds?.length || input.itemIds.length > 500 || input.itemIds.some(id => !uuid.test(id))) {
      throw new MoneyCommandError(400, 'Grocery checkout requires a selection of 1 to 500 items');
    }
    if (!Number.isSafeInteger(input.totalAmountCents) || input.totalAmountCents <= 0) {
      throw new MoneyCommandError(400, 'Checkout total must be a positive safe integer');
    }
    const itemIds = [...new Set(input.itemIds.map(id => id.toLowerCase()))].sort();
    const commandKey = `checkout:${input.idempotencyKey}`;
    const hash = createHash('sha256').update(JSON.stringify([
      input.accountId.toLowerCase(), input.totalAmountCents, input.category, input.notes ?? null, itemIds,
    ])).digest('hex');
    await this.transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`checkout:${home.toLowerCase()}:${input.idempotencyKey}`}, 0))`;
    const [previous] = await this.transaction<{ request_hash: string; result: CheckoutResult }[]>`
      SELECT request_hash, result FROM public.finance_commands
      WHERE household_id = ${home} AND command_key = ${commandKey}`;
    if (previous) {
      if (previous.request_hash !== hash) throw new MoneyCommandError(409, 'Idempotency key was already used for a different checkout');
      return previous.result;
    }

    const rows = await this.transaction<GroceryRow[]>`
      SELECT * FROM public.grocery_items
      WHERE household_id = ${home} AND id IN ${this.transaction(itemIds)} AND deleted_at IS NULL
      ORDER BY id FOR UPDATE`;
    if (rows.length !== itemIds.length || rows.some(row => !row.is_checked)) {
      throw new MoneyCommandError(400, 'Every selected grocery item must be checked and available in this household');
    }
    const transaction = await this.finance.createTransaction({
      householdId: home, accountId: input.accountId, amountCents: input.totalAmountCents,
      transactionType: 'expense', category: input.category, description: input.notes || 'Grocery Checkout',
      source: 'manual', idempotencyKey: commandKey,
    });
    await this.transaction`
      UPDATE public.grocery_items SET deleted_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE household_id = ${home} AND id IN ${this.transaction(itemIds)}`;
    const result = { archivedItemCount: rows.length, expenseLogged: true, transactionId: transaction.id };
    await this.transaction`
      INSERT INTO public.finance_commands (household_id, command_key, request_hash, result)
      VALUES (${home}, ${commandKey}, ${hash}, ${this.transaction.json(result)})`;
    return result;
  }

  async getChores(householdId: string): Promise<ChoreRecord[]> {
    const rows = await this.transaction<ChoreRow[]>`
      SELECT * FROM public.chores
      WHERE household_id = ${householdScope(householdId)} AND deleted_at IS NULL
      ORDER BY created_at, id`;
    return rows.map(choreRecord);
  }

  async createChore(input: ChoreCreate): Promise<ChoreRecord> {
    const home = householdScope(input.householdId);
    const points = safeNonnegativeInteger(input.rewardPoints ?? 0, 'Reward points');
    const allowance = safeNonnegativeInteger(input.allowanceCents ?? 0, 'Allowance');
    if (allowance > 0 && !input.assignedMemberId) {
      throw new MoneyCommandError(400, 'An allowance chore requires an assigned household member');
    }
    if (input.assignedMemberId) await this.requireActiveMember(home, input.assignedMemberId);
    const [row] = await this.transaction<ChoreRow[]>`
      INSERT INTO public.chores (household_id, title, assigned_member_id, recurrence_rule, reward_points, allowance_cents)
      VALUES (${home}, ${input.title}, ${input.assignedMemberId ?? null}, ${input.recurrenceRule ?? null}, ${points}, ${allowance})
      RETURNING *`;
    return choreRecord(row);
  }

  async toggleChore(id: string, isCompleted: boolean, householdId?: string): Promise<ChoreRecord | null> {
    const [row] = await this.transaction<ChoreRow[]>`
      UPDATE public.chores SET is_completed = ${isCompleted},
        verified_by_admin = CASE WHEN ${isCompleted} THEN verified_by_admin ELSE false END,
        updated_at = clock_timestamp()
      WHERE id = ${id} AND household_id = ${householdScope(householdId)} AND deleted_at IS NULL
      RETURNING *`;
    return row ? choreRecord(row) : null;
  }

  async verifyChore(id: string, verified: boolean, householdId?: string): Promise<ChoreVerification> {
    const home = householdScope(householdId);
    const [stored] = await this.transaction<ChoreRow[]>`
      SELECT * FROM public.chores
      WHERE id = ${id} AND household_id = ${home} AND deleted_at IS NULL
      FOR UPDATE`;
    if (!stored) return null;
    if (verified && !stored.is_completed) throw new MoneyCommandError(400, 'A chore must be completed before verification');
    const chore = choreRecord(stored);
    const firstReward = verified && stored.rewarded_at === null;
    if (firstReward && chore.allowanceCents > 0) {
      if (!chore.assignedMemberId) throw new MoneyCommandError(400, 'An allowance chore requires an assigned household member');
      await this.requireActiveMember(home, chore.assignedMemberId);
      const [account] = await this.transaction<{ id: string }[]>`
        SELECT id FROM public.finance_accounts
        WHERE household_id = ${home} AND owner_member_id = ${chore.assignedMemberId}
          AND account_type = 'personal_allowance' AND deleted_at IS NULL
        ORDER BY id LIMIT 1 FOR UPDATE`;
      if (!account) throw new MoneyCommandError(400, 'An allowance account is required before verifying this chore');
      await this.finance.createTransaction({
        householdId: home, accountId: account.id, amountCents: chore.allowanceCents, transactionType: 'income',
        category: 'Allowance', description: `Chore reward: ${chore.title}`, source: 'manual', idempotencyKey: `chore:${chore.id}`,
      });
      // Account, ledger and CDC writes can wait after the first membership check.
      // A failed final check rolls the reward and all its effects back together.
      await this.requireActiveMember(home, chore.assignedMemberId);
    }
    const [updated] = await this.transaction<ChoreRow[]>`
      UPDATE public.chores SET verified_by_admin = ${verified},
        rewarded_at = CASE WHEN ${firstReward} THEN clock_timestamp() ELSE rewarded_at END,
        updated_at = clock_timestamp()
      WHERE id = ${id} AND household_id = ${home}
      RETURNING *`;
    return { chore: choreRecord(updated), pointsAwarded: firstReward ? chore.rewardPoints : 0,
      allowanceCreditedCents: firstReward ? chore.allowanceCents : 0 };
  }

  async getMemberPoints(householdId: string, memberId: string): Promise<number> {
    const [row] = await this.transaction<{ points: string }[]>`
      SELECT COALESCE(SUM(reward_points), 0)::text AS points FROM public.chores
      WHERE household_id = ${householdScope(householdId)} AND assigned_member_id = ${memberId}
        AND is_completed AND verified_by_admin AND deleted_at IS NULL`;
    return safeNonnegativeInteger(row.points, 'Member points');
  }
}
