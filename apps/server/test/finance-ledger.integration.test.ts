import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import {
  InMemoryCacheClient, PostgresIdentityRepository, signSessionJwt, verifySessionJwt,
  withRlsTransaction, type AccountSession,
} from '@homedash/server-runtime';
import { runMigrations } from '@homedash/server-schema/migrate';
import { createApp } from '../src/app';
import { createRestrictedPool } from './fixtures/restricted-identity';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

describe.skipIf(!databaseUrl)('Finance ledger and daily money commands through restricted PostgreSQL', () => {
  const database = `hd_ledger_${crypto.randomUUID().replaceAll('-', '')}`;
  const jwtSecret = 'finance-ledger-integration-signing-value';
  let admin: ReturnType<typeof postgres>;
  let owner: ReturnType<typeof postgres>;
  let runtime: Awaited<ReturnType<typeof createRestrictedPool>>;
  let auth: Awaited<ReturnType<typeof createRestrictedPool>>;
  let replica: ReturnType<typeof postgres>;
  let repository: PostgresIdentityRepository;
  let actor: AccountSession;
  let token: string;
  let apps: ReturnType<typeof createApp>[];

  const newApp = (sql = runtime.sql) => createApp({
    jwtSecret, runtimeDatabase: sql, identityRepository: repository, authCache: new InMemoryCacheClient(),
  });

  async function member(role: 'admin' | 'senior' | 'teen_child' = 'admin', householdId?: string) {
    const userId = crypto.randomUUID();
    const credentialId = crypto.randomUUID();
    const home = householdId ?? (await owner`INSERT INTO households (name) VALUES ('Ledger household') RETURNING id`)[0].id;
    await owner`INSERT INTO users (id,full_name) VALUES (${userId},'Ledger member')`;
    await owner`INSERT INTO household_members (household_id,user_id,role) VALUES (${home},${userId},${role})`;
    await owner`INSERT INTO auth_credentials (id,user_id,public_key,device_type,backed_up)
      VALUES (${credentialId},${userId},'test-key','multiDevice',true)`;
    const session = (await repository.login(credentialId, 0, 0, home, digest(crypto.randomUUID()), new Date(Date.now() + 86400_000)))!;
    expect(session).not.toBeNull();
    const bearer = await signSessionJwt({ userId, householdId: home, memberId: session.memberId,
      role, accountSessionId: session.id }, jwtSecret);
    return { session, token: bearer };
  }

  function request(path: string, body?: Record<string, unknown>, bearer = token, app = apps[0], method = body ? 'POST' : 'GET') {
    return app.request(path, { method, headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }

  async function read(response: Response, status = 200) {
    const text = await response.text();
    expect(response.status, text).toBe(status);
    return response.headers.get('Content-Type')?.includes('application/json') ? JSON.parse(text) : text;
  }

  async function account(overrides: Record<string, unknown> = {}, bearer = token, app = apps[0]) {
    return read(await request('/api/v1/finance/accounts', { householdId: actor.householdId, name: 'Checking',
      accountType: 'shared_checking', currency: 'USD', ...overrides }, bearer, app), 201);
  }

  const transaction = (accountId: string, overrides: Record<string, unknown> = {}) => ({
    householdId: actor.householdId, accountId, amountCents: 100, transactionType: 'income',
    category: 'Salary', source: 'manual', idempotencyKey: crypto.randomUUID(), ...overrides,
  });
  const postTransaction = (body: Record<string, unknown>, bearer = token, app = apps[0]) =>
    request('/api/v1/finance/transactions', body, bearer, app);

  async function checkedItem(name = 'Milk') {
    const item = await read(await request('/api/v1/daily-ops/grocery', { householdId: actor.householdId, name }), 201);
    const checked = await read(await request(`/api/v1/daily-ops/grocery/${item.id}/check`, { isChecked: true }, token, apps[0], 'PATCH'));
    expect(checked.checkedByMemberId).toBe(actor.memberId);
    return checked;
  }

  const checkout = (accountId: string, itemIds: string[], overrides: Record<string, unknown> = {}) => ({
    householdId: actor.householdId, accountId, itemIds, totalAmountCents: 350, category: 'Groceries',
    idempotencyKey: crypto.randomUUID(), ...overrides,
  });

  async function chore(overrides: Record<string, unknown> = {}) {
    return read(await request('/api/v1/daily-ops/chores', { householdId: actor.householdId,
      title: 'Wash dishes', assignedMemberId: actor.memberId, rewardPoints: 10, allowanceCents: 500, ...overrides }), 201);
  }
  const toggle = (id: string, isCompleted: boolean, app = apps[0]) =>
    request(`/api/v1/daily-ops/chores/${id}/toggle`, { isCompleted }, token, app, 'PATCH');
  const verify = (id: string, verified = true, bearer = token, app = apps[0]) =>
    request(`/api/v1/daily-ops/chores/${id}/verify`, { verified }, bearer, app);

  async function moneyState() {
    const [accounts, transactions, journal, commands, groceries] = await Promise.all([
      owner`SELECT id,balance_cents::text FROM finance_accounts ORDER BY id`,
      owner`SELECT id,account_id,target_account_id,amount_cents::text FROM finance_transactions ORDER BY id`,
      owner`SELECT id::text,entity_table,entity_id,operation FROM sync_changes ORDER BY id`,
      owner`SELECT command_key,result FROM finance_commands ORDER BY command_key`,
      owner`SELECT id,is_checked,deleted_at FROM grocery_items ORDER BY id`,
    ]);
    return { accounts: [...accounts], transactions: [...transactions], journal: [...journal], commands: [...commands], groceries: [...groceries] };
  }

  async function failCdc(table: 'finance_transactions' | 'grocery_items', operation: 'INSERT' | 'DELETE', work: () => Promise<void>) {
    await owner`CREATE FUNCTION fail_money_cdc() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced money CDC failure'; END; $$`;
    await owner.unsafe(`CREATE TRIGGER fail_money_cdc BEFORE INSERT ON sync_changes FOR EACH ROW
      WHEN (NEW.entity_table='${table}' AND NEW.operation='${operation}') EXECUTE FUNCTION fail_money_cdc()`);
    try { await work(); }
    finally {
      await owner`DROP TRIGGER fail_money_cdc ON sync_changes`;
      await owner`DROP FUNCTION fail_money_cdc()`;
    }
  }

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
    await admin`CREATE DATABASE ${admin(database)}`;
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    await runMigrations(url.toString());
    owner = postgres(url.toString(), { max: 2, onnotice: () => {} });
    runtime = await createRestrictedPool(url.toString(), 'homedash_runtime');
    auth = await createRestrictedPool(url.toString());
    replica = postgres(runtime.url, { max: 2, onnotice: () => {} });
    repository = new PostgresIdentityRepository(auth.sql);
  }, 30_000);

  beforeEach(async () => {
    await owner`TRUNCATE households, users CASCADE`;
    const identity = await member(); actor = identity.session; token = identity.token;
    apps = [newApp(), newApp(replica)];
  });

  afterAll(async () => {
    await replica?.end();
    await Promise.all([runtime?.close(), auth?.close()]);
    await owner?.end();
    if (admin) { await admin`DROP DATABASE IF EXISTS ${admin(database)}`; await admin.end(); }
  });

  it('persists accounts and a reconstructible ledger across fresh applications and connections', async () => {
    const reserve = await account({ name: 'Reserve', accountType: 'sinking_fund', ownerMemberId: actor.memberId });
    expect(reserve).toMatchObject({ balanceCents: 0, ownerMemberId: actor.memberId, currency: 'USD' });
    const income = await read(await postTransaction(transaction(reserve.id, { amountCents: 12500, transactionDate: '2028-02-29' })), 201);
    const connection = postgres(runtime.url, { max: 1, onnotice: () => {} });
    try {
      const restarted = newApp(connection);
      expect(await read(await request('/api/v1/finance/transactions', undefined, token, restarted))).toEqual([income]);
      expect(await read(await request('/api/v1/finance/sinking-funds', undefined, token, restarted)))
        .toMatchObject({ totalSavedCents: 12500, funds: [{ id: reserve.id, balanceCents: 12500 }] });
    } finally { await connection.end(); }
    const [reconciliation] = await owner`SELECT a.balance_cents::text,
      (a.opening_balance_cents + COALESCE(SUM(CASE WHEN t.transaction_type='income' THEN t.amount_cents
        WHEN t.transaction_type='expense' THEN -t.amount_cents ELSE 0 END),0))::text AS reconstructed
      FROM finance_accounts a LEFT JOIN finance_transactions t ON t.account_id=a.id
      WHERE a.id=${reserve.id} GROUP BY a.id`;
    expect(reconciliation).toEqual({ balance_cents: '12500', reconstructed: '12500' });
    expect(await owner`SELECT operation FROM sync_changes WHERE entity_table='finance_transactions' AND entity_id=${income.id}`)
      .toEqual([{ operation: 'INSERT' }]);
    expect(await owner`SELECT operation FROM sync_changes WHERE entity_table='finance_accounts' AND entity_id=${reserve.id} ORDER BY id`)
      .toEqual([{ operation: 'INSERT' }, { operation: 'UPDATE' }]);
  });

  it('applies income, expense and transfer symmetrically and lists transfers from either account', async () => {
    const checking = await account();
    const reserve = await account({ name: 'Reserve', accountType: 'sinking_fund' }, token, apps[1]);
    await read(await postTransaction(transaction(checking.id, { amountCents: 1000 })), 201);
    await read(await postTransaction(transaction(checking.id, { amountCents: 200, transactionType: 'expense' })), 201);
    const transfer = await read(await postTransaction(transaction(checking.id, {
      amountCents: 300, transactionType: 'transfer', targetAccountId: reserve.id,
    }), token, apps[1]), 201);
    const accounts = await read(await request('/api/v1/finance/accounts'));
    expect(accounts.find((row: { id: string }) => row.id === checking.id).balanceCents).toBe(500);
    expect(accounts.find((row: { id: string }) => row.id === reserve.id).balanceCents).toBe(300);
    expect(await read(await request(`/api/v1/finance/transactions?accountId=${reserve.id}`))).toEqual([transfer]);
    expect((await read(await request(`/api/v1/finance/transactions?accountId=${checking.id}`))).map((row: { id: string }) => row.id))
      .toContain(transfer.id);
  });

  it('replays an identical key across replicas without another balance change or CDC and rejects changed reuse', async () => {
    const checking = await account();
    const body = transaction(checking.id);
    const posted = await read(await postTransaction(body), 201);
    const state = await moneyState();
    expect(await read(await postTransaction(body, token, apps[1]), 201)).toEqual(posted);
    expect(await moneyState()).toEqual(state);
    await read(await postTransaction({ ...body, amountCents: 200 }, token, apps[1]), 409);
    expect(await moneyState()).toEqual(state);
  });

  it('serializes simultaneous identical submissions into one posted transaction', async () => {
    const checking = await account();
    const body = transaction(checking.id);
    const responses = await Promise.all(Array.from({ length: 6 }, (_, index) => postTransaction(body, token, apps[index % 2])));
    const entries = await Promise.all(responses.map(response => read(response, 201)));
    expect(new Set(entries.map(entry => entry.id)).size).toBe(1);
    expect((await read(await request('/api/v1/finance/accounts')))[0].balanceCents).toBe(100);
    expect(await owner`SELECT id FROM finance_transactions`).toHaveLength(1);
    expect(await owner`SELECT id FROM sync_changes WHERE entity_table='finance_transactions'`).toHaveLength(1);
    expect(await owner`SELECT id FROM sync_changes WHERE entity_table='finance_accounts' AND operation='UPDATE'`).toHaveLength(1);
  });

  it('preserves all concurrent expenses and opposite transfers across pooled replicas', async () => {
    const first = await account({ name: 'First' });
    const second = await account({ name: 'Second' });
    await read(await postTransaction(transaction(first.id, { amountCents: 10000 })), 201);
    await read(await postTransaction(transaction(second.id, { amountCents: 10000 })), 201);
    const expenses = Array.from({ length: 8 }, (_, index) =>
      postTransaction(transaction(first.id, { transactionType: 'expense', amountCents: 100 }), token, apps[index % 2]));
    const transfers = Array.from({ length: 8 }, (_, index) => postTransaction(transaction(index % 2 ? second.id : first.id, {
      transactionType: 'transfer', targetAccountId: index % 2 ? first.id : second.id, amountCents: 250,
    }), token, apps[index % 2]));
    await Promise.all((await Promise.all([...expenses, ...transfers])).map(response => read(response, 201)));
    const accounts = await read(await request('/api/v1/finance/accounts'));
    expect(accounts.find((row: { id: string }) => row.id === first.id).balanceCents).toBe(9200);
    expect(accounts.find((row: { id: string }) => row.id === second.id).balanceCents).toBe(10000);
    expect(await owner`SELECT id FROM finance_transactions`).toHaveLength(18);
    expect(await owner`SELECT id FROM sync_changes WHERE entity_table='finance_transactions'`).toHaveLength(18);
  });

  it('rejects unsafe or nonpositive amounts, impossible dates and malformed transfer or retry metadata before writes', async () => {
    const checking = await account();
    const state = await moneyState();
    for (const invalid of [
      { amountCents: 0 }, { amountCents: -1 }, { amountCents: 1.5 }, { amountCents: Number.MAX_SAFE_INTEGER + 1 },
      { transactionDate: '2026-02-30' }, { transactionDate: '2026-13-01' }, { idempotencyKey: undefined },
      { idempotencyKey: 'checkout:reserved' }, { transactionType: 'transfer' },
      { transactionType: 'transfer', targetAccountId: checking.id }, { targetAccountId: crypto.randomUUID() },
    ]) await read(await postTransaction(transaction(checking.id, invalid)), 400);
    expect(await moneyState()).toEqual(state);
  });

  it('isolates household accounts and rejects foreign account, destination and owner references', async () => {
    const checking = await account();
    const foreign = await member();
    const foreignAccount = await account({ householdId: foreign.session.householdId }, foreign.token, apps[1]);
    expect(await read(await request('/api/v1/finance/accounts', undefined, foreign.token, apps[1])))
      .toMatchObject([{ id: foreignAccount.id }]);
    expect(await read(await request('/api/v1/finance/transactions', undefined, foreign.token, apps[1]))).toEqual([]);
    const state = await moneyState();
    await read(await postTransaction(transaction(foreignAccount.id)), 400);
    await read(await postTransaction(transaction(checking.id, { transactionType: 'transfer', targetAccountId: foreignAccount.id })), 400);
    await read(await request('/api/v1/finance/accounts', { householdId: actor.householdId, name: 'Invalid owner', ownerMemberId: foreign.session.memberId }), 400);
    await read(await postTransaction(transaction(checking.id), foreign.token), 403);
    await read(await request(`/api/v1/finance/accounts?householdId=${actor.householdId}`, undefined, foreign.token), 403);
    expect(await moneyState()).toEqual(state);
    expect(await runtime.sql`SELECT id FROM finance_accounts`).toHaveLength(0);
  });

  it('requires account owners to be active household members', async () => {
    const recipient = await member('teen_child', actor.householdId);
    await owner`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${recipient.session.memberId}`;
    await read(await request('/api/v1/finance/accounts', { householdId: actor.householdId, name: 'Revoked owner', ownerMemberId: recipient.session.memberId }), 400);
    await owner`UPDATE household_members SET revoked_at=NULL,valid_until=clock_timestamp()-interval '1 second' WHERE id=${recipient.session.memberId}`;
    await read(await request('/api/v1/finance/accounts', { householdId: actor.householdId, name: 'Expired owner', ownerMemberId: recipient.session.memberId }), 400);
    expect(await owner`SELECT id FROM finance_accounts`).toHaveLength(0);
    expect(await owner`SELECT id FROM sync_changes WHERE entity_table='finance_accounts'`).toHaveLength(0);
  });

  it('rejects a currency mismatch without posting either transfer leg', async () => {
    const usd = await account();
    const thb = await account({ currency: 'THB' });
    const state = await moneyState();
    await read(await postTransaction(transaction(usd.id, { transactionType: 'transfer', targetAccountId: thb.id })), 400);
    expect(await moneyState()).toEqual(state);
  });

  it('enforces append-only transaction privileges and composite tenant FKs for direct runtime SQL', async () => {
    const checking = await account();
    const posted = await read(await postTransaction(transaction(checking.id)), 201);
    const foreign = await member();
    const foreignAccount = await account({ householdId: foreign.session.householdId }, foreign.token);
    const scope = (await verifySessionJwt(token, jwtSecret))!;
    await expect(withRlsTransaction(runtime.sql, scope, tx =>
      tx`UPDATE finance_transactions SET amount_cents=1 WHERE id=${posted.id}`)).rejects.toMatchObject({ code: '42501' });
    await expect(withRlsTransaction(runtime.sql, scope, tx =>
      tx`DELETE FROM finance_transactions WHERE id=${posted.id}`)).rejects.toMatchObject({ code: '42501' });
    await expect(withRlsTransaction(runtime.sql, scope, tx =>
      tx`INSERT INTO finance_transactions (household_id,account_id,amount_cents,transaction_type,category,idempotency_key,request_hash)
        VALUES (${actor.householdId},${checking.id},1,'income','Duplicate command',${posted.idempotencyKey},${'a'.repeat(64)})`))
      .rejects.toMatchObject({ code: '23505', constraint_name: 'finance_transaction_command' });
    await expect(withRlsTransaction(runtime.sql, scope, tx =>
      tx`INSERT INTO finance_transactions (household_id,account_id,amount_cents,transaction_type,category,idempotency_key,request_hash)
        VALUES (${actor.householdId},${foreignAccount.id},1,'income','Invalid scope','bad_scope',${'a'.repeat(64)})`))
      .rejects.toMatchObject({ code: '23503' });
    await expect(withRlsTransaction(runtime.sql, scope, tx =>
      tx`INSERT INTO finance_accounts (household_id,name,owner_member_id)
        VALUES (${actor.householdId},'Foreign owner',${foreign.session.memberId})`)).rejects.toMatchObject({ code: '23503' });
    expect((await owner`SELECT amount_cents::text FROM finance_transactions WHERE id=${posted.id}`)[0].amount_cents).toBe('100');
  });

  it('rejects resulting balance overflow and leaves source, target, ledger and CDC unchanged', async () => {
    const maximum = await account({ name: 'Maximum' });
    const source = await account({ name: 'Source' });
    await read(await postTransaction(transaction(maximum.id, { amountCents: Number.MAX_SAFE_INTEGER })), 201);
    await read(await postTransaction(transaction(source.id, { amountCents: 1 })), 201);
    const state = await moneyState();
    await read(await postTransaction(transaction(maximum.id, { amountCents: 1 })), 400);
    await read(await postTransaction(transaction(source.id, { amountCents: 1, transactionType: 'transfer', targetAccountId: maximum.id })), 400);
    expect(await moneyState()).toEqual(state);
  });

  it('rolls back a posted ledger command if its CDC insert fails and permits a later retry', async () => {
    const checking = await account();
    const body = transaction(checking.id);
    const state = await moneyState();
    await failCdc('finance_transactions', 'INSERT', async () => {
      await read(await postTransaction(body), 500);
      expect(await moneyState()).toEqual(state);
    });
    await read(await postTransaction(body, token, apps[1]), 201);
    expect((await read(await request('/api/v1/finance/accounts')))[0].balanceCents).toBe(100);
  });

  it('requires checkout retry keys and an explicit selection of checked household items', async () => {
    const checking = await account();
    const selected = await checkedItem();
    const unchecked = await read(await request('/api/v1/daily-ops/grocery', { householdId: actor.householdId, name: 'Unchecked' }), 201);
    const state = await moneyState();
    for (const invalid of [
      { idempotencyKey: undefined }, { itemIds: undefined }, { itemIds: [] },
      { itemIds: [unchecked.id] }, { itemIds: [crypto.randomUUID()] },
    ]) await read(await request('/api/v1/daily-ops/grocery/checkout', checkout(checking.id, [selected.id], invalid)), 400);
    expect(await moneyState()).toEqual(state);
  });

  it('persists checkout results and retries without archiving items checked after the original command', async () => {
    const checking = await account();
    const selected = await checkedItem();
    const body = checkout(checking.id, [selected.id]);
    const result = await read(await request('/api/v1/daily-ops/grocery/checkout', body));
    expect(result).toMatchObject({ archivedItemCount: 1, expenseLogged: true, transactionId: expect.any(String) });
    const later = await checkedItem('Bread');
    const state = await moneyState();
    expect(await read(await request('/api/v1/daily-ops/grocery/checkout', body, token, apps[1]))).toEqual(result);
    await read(await request('/api/v1/daily-ops/grocery/checkout', { ...body, itemIds: [later.id] }, token, apps[1]), 409);
    expect(await moneyState()).toEqual(state);
    expect(await read(await request('/api/v1/daily-ops/grocery', undefined, token, apps[1])))
      .toMatchObject([{ id: later.id, isChecked: true, isArchived: false }]);
    expect((await read(await request('/api/v1/finance/accounts')))[0].balanceCents).toBe(-350);
    expect(await owner`SELECT id FROM finance_commands`).toHaveLength(1);
    expect(await owner`SELECT id FROM finance_transactions`).toHaveLength(1);
  });

  it('rolls back checkout archives, expense, receipt, balance and journal when account resolution or archive CDC fails', async () => {
    const checking = await account();
    const selected = await checkedItem();
    const state = await moneyState();
    await read(await request('/api/v1/daily-ops/grocery/checkout', checkout(crypto.randomUUID(), [selected.id])), 400);
    expect(await moneyState()).toEqual(state);
    const body = checkout(checking.id, [selected.id]);
    await failCdc('grocery_items', 'DELETE', async () => {
      await read(await request('/api/v1/daily-ops/grocery/checkout', body), 500);
      expect(await moneyState()).toEqual(state);
    });
    await read(await request('/api/v1/daily-ops/grocery/checkout', body, token, apps[1]));
    expect((await read(await request('/api/v1/finance/accounts')))[0].balanceCents).toBe(-350);
  });

  it('credits chore allowance once across concurrent verification, unverify and completion toggles', async () => {
    const allowance = await account({ accountType: 'personal_allowance', ownerMemberId: actor.memberId });
    const task = await chore();
    await read(await toggle(task.id, true));
    const first = await Promise.all([verify(task.id), verify(task.id, true, token, apps[1])]);
    const rewards = await Promise.all(first.map(response => read(response)));
    expect(rewards.map(reward => reward.allowanceCreditedCents).sort((a, b) => a - b)).toEqual([0, 500]);
    expect(rewards.map(reward => reward.pointsAwarded).sort((a, b) => a - b)).toEqual([0, 10]);
    await read(await verify(task.id, false));
    await read(await toggle(task.id, false, apps[1]));
    await read(await toggle(task.id, true));
    expect(await read(await verify(task.id, true, token, apps[1])))
      .toMatchObject({ chore: { verifiedByAdmin: true }, pointsAwarded: 0, allowanceCreditedCents: 0 });
    expect((await read(await request('/api/v1/finance/accounts'))).find((row: { id: string }) => row.id === allowance.id).balanceCents).toBe(500);
    expect(await owner`SELECT id FROM finance_transactions`).toHaveLength(1);
    expect((await owner`SELECT rewarded_at FROM chores WHERE id=${task.id}`)[0].rewarded_at).toBeInstanceOf(Date);
    expect(await read(await request(`/api/v1/daily-ops/chores/points/${actor.memberId}`)))
      .toEqual({ memberId: actor.memberId, totalPoints: 10 });
  });

  it('leaves a chore unverified without an allowance account and succeeds after an account is provisioned', async () => {
    const task = await chore();
    await read(await toggle(task.id, true));
    await read(await verify(task.id), 400);
    expect((await owner`SELECT verified_by_admin,rewarded_at FROM chores WHERE id=${task.id}`)[0])
      .toEqual({ verified_by_admin: false, rewarded_at: null });
    expect(await owner`SELECT id FROM finance_transactions`).toHaveLength(0);
    const allowance = await account({ accountType: 'personal_allowance', ownerMemberId: actor.memberId });
    expect(await read(await verify(task.id, true, token, apps[1]))).toMatchObject({ allowanceCreditedCents: 500 });
    expect((await read(await request('/api/v1/finance/accounts'))).find((row: { id: string }) => row.id === allowance.id).balanceCents).toBe(500);
  });

  it('requires an active assigned member and an administrator before granting a chore reward', async () => {
    const recipient = await member('teen_child', actor.householdId);
    const allowance = await account({ accountType: 'personal_allowance', ownerMemberId: recipient.session.memberId });
    const task = await chore({ assignedMemberId: recipient.session.memberId });
    await read(await toggle(task.id, true));
    await read(await verify(task.id, true, recipient.token), 403);
    await owner`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${recipient.session.memberId}`;
    await read(await verify(task.id), 400);
    await read(await request('/api/v1/daily-ops/chores', { householdId: actor.householdId, title: 'Invalid recipient',
      assignedMemberId: recipient.session.memberId, allowanceCents: 500 }), 400);
    expect((await owner`SELECT verified_by_admin,rewarded_at FROM chores WHERE id=${task.id}`)[0])
      .toEqual({ verified_by_admin: false, rewarded_at: null });
    expect((await owner`SELECT balance_cents::text FROM finance_accounts WHERE id=${allowance.id}`)[0].balance_cents).toBe('0');
    expect(await owner`SELECT id FROM finance_transactions`).toHaveLength(0);
  });

  it.each(['account', 'ledger'] as const)('rolls back a chore reward when its recipient expires during the %s lock wait', async lock => {
    const recipient = await member('teen_child', actor.householdId);
    const allowance = await account({ accountType: 'personal_allowance', ownerMemberId: recipient.session.memberId });
    const task = await chore({ assignedMemberId: recipient.session.memberId });
    await read(await toggle(task.id, true));
    await owner`UPDATE household_members SET valid_until=clock_timestamp()+interval '3 seconds'
      WHERE id=${recipient.session.memberId}`;
    const state = await moneyState();
    let release!: () => void;
    let ready!: (pid: number) => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const acquired = new Promise<number>(resolve => { ready = resolve; });
    const blocking = owner.begin(async tx => {
      if (lock === 'account') {
        await tx`SELECT id FROM finance_accounts WHERE id=${allowance.id} FOR UPDATE`;
      } else {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${actor.householdId}:chore:${task.id}`},0))`;
      }
      ready((await tx`SELECT pg_backend_pid() AS pid`)[0].pid);
      await hold;
    });
    const blockerPid = await acquired;
    const response = verify(task.id);
    try {
      let waiting = false;
      const deadline = Date.now() + 2000;
      while (!waiting && Date.now() < deadline) {
        waiting = (await owner`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=${database} AND ${blockerPid}=ANY(pg_blocking_pids(pid))) AS waiting`)[0].waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      const [recipientExpiry] = await owner`SELECT valid_until FROM household_members WHERE id=${recipient.session.memberId}`;
      while (Date.now() <= recipientExpiry.valid_until.getTime() + 50) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally {
      release();
      await blocking;
      await response;
    }
    await read(await response, 400);
    expect(await moneyState()).toEqual(state);
    expect((await owner`SELECT verified_by_admin,rewarded_at FROM chores WHERE id=${task.id}`)[0])
      .toEqual({ verified_by_admin: false, rewarded_at: null });
  });

  it('blocks persisted caregiver sessions from financial and daily money operations', async () => {
    const checking = await account();
    const item = await checkedItem();
    const task = await chore();
    const scope = (await verifySessionJwt(token, jwtSecret))!;
    const invitationHash = digest(crypto.randomUUID());
    expect(await repository.inviteCaregiver(scope, invitationHash, { patientMemberId: actor.memberId,
      caregiverName: 'Ledger caregiver', ttlHours: 1, allowedActions: ['read'] })).not.toBeNull();
    const grant = (await repository.consumeCaregiver(invitationHash, digest(crypto.randomUUID())))!;
    const caregiverToken = await signSessionJwt({ userId: grant.userId, householdId: grant.householdId,
      memberId: grant.memberId, role: 'caregiver_guest', grantId: grant.id, isTemporaryCaregiver: true,
      patientMemberId: grant.patientMemberId, caregiverActions: grant.allowedActions }, jwtSecret);
    const state = await moneyState();
    await read(await request('/api/v1/finance/accounts', undefined, caregiverToken), 403);
    await read(await postTransaction(transaction(checking.id), caregiverToken), 403);
    await read(await request('/api/v1/daily-ops/grocery/checkout', checkout(checking.id, [item.id]), caregiverToken), 403);
    await read(await verify(task.id, true, caregiverToken), 403);
    expect(await moneyState()).toEqual(state);
  });

  it('rejects revoked sessions and expired memberships before money reads or writes', async () => {
    const checking = await account();
    const item = await checkedItem();
    const state = await moneyState();
    await owner`UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=${actor.id}`;
    await read(await request('/api/v1/finance/accounts'), 401);
    await read(await postTransaction(transaction(checking.id)), 401);
    await read(await request('/api/v1/daily-ops/grocery/checkout', checkout(checking.id, [item.id])), 401);
    const expired = await member('admin', actor.householdId);
    await owner`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${expired.session.memberId}`;
    await read(await request('/api/v1/daily-ops/grocery', undefined, expired.token, apps[1]), 401);
    await read(await postTransaction(transaction(checking.id), expired.token, apps[1]), 401);
    expect(await moneyState()).toEqual(state);
  });
});
