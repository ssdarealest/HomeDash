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

describe.skipIf(!databaseUrl)('Utility bills through the restricted production database', () => {
  const database = `hd_bills_${crypto.randomUUID().replaceAll('-', '')}`;
  const jwtSecret = 'utility-bill-integration-signing-value';
  let admin: ReturnType<typeof postgres>;
  let owner: ReturnType<typeof postgres>;
  let runtime: Awaited<ReturnType<typeof createRestrictedPool>>;
  let auth: Awaited<ReturnType<typeof createRestrictedPool>>;
  let replica: ReturnType<typeof postgres>;
  let repository: PostgresIdentityRepository;
  let actor: AccountSession;
  let token: string;
  let apps: ReturnType<typeof createApp>[];

  const newApp = (sql = runtime.sql) => {
    const options = { jwtSecret, runtimeDatabase: sql, identityRepository: repository, authCache: new InMemoryCacheClient() };
    return createApp(options);
  };
  async function member(role: 'admin' | 'senior' | 'teen_child' = 'admin', householdId?: string) {
    const userId = crypto.randomUUID();
    const credentialId = crypto.randomUUID();
    const home = householdId ?? (await owner`INSERT INTO households (name) VALUES ('Bill household') RETURNING id`)[0].id;
    await owner`INSERT INTO users (id,full_name) VALUES (${userId},'Bill member')`;
    await owner`INSERT INTO household_members (household_id,user_id,role) VALUES (${home},${userId},${role})`;
    await owner`INSERT INTO auth_credentials (id,user_id,public_key,device_type,backed_up)
      VALUES (${credentialId},${userId},'test-key','multiDevice',true)`;
    const session = (await repository.login(credentialId, 0, 0, home, digest(crypto.randomUUID()), new Date(Date.now() + 86400_000)))!;
    expect(session).not.toBeNull();
    const jwt = await signSessionJwt({ userId, householdId: home, memberId: session.memberId,
      role, accountSessionId: session.id }, jwtSecret);
    return { session, token: jwt };
  }
  const input = (overrides: Record<string, unknown> = {}) => ({ householdId: actor.householdId,
    providerName: 'City Power', billType: 'electricity', amountCents: 10000, dueDate: '2026-12-25', ...overrides });
  const post = (body = input(), bearer = token, app = apps[0]) => app.request('/api/v1/finance/bills', {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const list = (query = '', bearer = token, app = apps[0]) => app.request(`/api/v1/finance/bills${query}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });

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

  it('persists a bill and one CDC event across a fresh application and database connection', async () => {
    const response = await post(input({ billingPeriodStart: '2026-11-01', billingPeriodEnd: '2026-11-30' }));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toEqual({ bill: { id: expect.any(String), ...input(), billingPeriodStart: '2026-11-01',
      billingPeriodEnd: '2026-11-30', status: 'detected', createdAt: expect.any(String), updatedAt: expect.any(String) }, isSpike: false });
    expect(new Date(body.bill.createdAt).toISOString()).toBe(body.bill.createdAt);
    const freshConnection = postgres(runtime.url, { max: 1 });
    try {
      const freshApp = newApp(freshConnection);
      expect(await (await list('', token, freshApp)).json()).toEqual([body.bill]);
    } finally { await freshConnection.end(); }
    const changes = await owner`SELECT entity_id,operation FROM sync_changes WHERE entity_table='utility_bills'`;
    expect(changes).toEqual([{ entity_id: body.bill.id, operation: 'INSERT' }]);
    expect((await owner`SELECT amount_cents FROM utility_bills`)[0].amount_cents).toBe('10000');
  });

  it('uses persisted matching history, excludes soft deletes and filters by bill type', async () => {
    expect((await post()).status).toBe(201);
    expect((await post(input({ providerName: 'CITY POWER' }), token, apps[1])).status).toBe(201);
    const deleted = await post(input({ amountCents: 100000 }));
    const deletedId = (await deleted.json()).bill.id;
    await owner`UPDATE utility_bills SET deleted_at=now() WHERE id=${deletedId}`;
    await post(input({ providerName: 'Other Power', amountCents: 200000 }));
    await post(input({ billType: 'water', amountCents: 8000 }));
    const response = await post(input({ amountCents: 15000 }), token, apps[1]);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ isSpike: true, historicalAverageCents: 10000, percentageIncrease: 50 });
    const bills = await (await list('?billType=water', token, apps[1])).json();
    expect(bills).toHaveLength(1);
    expect(bills[0].billType).toBe('water');
    expect((await (await list()).json()).some((bill: { id: string }) => bill.id === deletedId)).toBe(false);
  });

  it('keeps concurrent pooled household requests separate and commits one event per bill', async () => {
    const foreign = await member();
    const responses = await Promise.all(Array.from({ length: 8 }, (_, index) => {
      const alternate = index % 2 === 1;
      return post(input({ householdId: alternate ? foreign.session.householdId : actor.householdId,
        providerName: `Provider ${index}` }), alternate ? foreign.token : token, apps[index % 2]);
    }));
    expect(responses.map(response => response.status)).toEqual(Array(8).fill(201));
    const [ours, theirs] = await Promise.all([list(), list('', foreign.token, apps[1])]);
    const ourBills = await ours.json();
    const theirBills = await theirs.json();
    expect(ourBills).toHaveLength(4);
    expect(theirBills).toHaveLength(4);
    expect(ourBills.every((bill: { householdId: string }) => bill.householdId === actor.householdId)).toBe(true);
    expect(theirBills.every((bill: { householdId: string }) => bill.householdId === foreign.session.householdId)).toBe(true);
    expect(await owner`SELECT id FROM sync_changes WHERE entity_table='utility_bills'`).toHaveLength(8);
    expect(await runtime.sql`SELECT id FROM utility_bills`).toHaveLength(0);
  });

  it('isolates household history and rejects foreign body, query and direct SQL writes', async () => {
    await post();
    const foreign = await member();
    expect(await (await list('', foreign.token, apps[1])).json()).toEqual([]);
    expect((await post(input(), foreign.token, apps[1])).status).toBe(403);
    expect((await list(`?householdId=${actor.householdId}`, foreign.token)).status).toBe(403);
    const scope = (await verifySessionJwt(foreign.token, jwtSecret))!;
    await expect(withRlsTransaction(runtime.sql, scope, async tx => {
      await tx`INSERT INTO utility_bills (household_id,provider_name,bill_type,amount_cents,due_date)
        VALUES (${actor.householdId},'Foreign','water',1,'2026-12-25')`;
    })).rejects.toMatchObject({ code: '42501' });
    expect((await owner`SELECT id FROM utility_bills`).length).toBe(1);
  });

  it('preserves senior and teen bill access through their persisted membership', async () => {
    for (const role of ['senior', 'teen_child'] as const) {
      const identity = await member(role, actor.householdId);
      expect((await post(input({ providerName: role }), identity.token)).status).toBe(201);
      expect((await list('', identity.token, apps[1])).status).toBe(200);
    }
    expect((await (await list()).json()).length).toBe(2);
  });

  it('denies revoked sessions and expired memberships before bill writes or reads', async () => {
    await owner`UPDATE auth_sessions SET revoked_at=now() WHERE id=${actor.id}`;
    expect((await post()).status).toBe(401);
    expect((await list('', token, apps[1])).status).toBe(401);
    const identity = await member('admin', actor.householdId);
    await owner`UPDATE household_members SET valid_until=now()-interval '1 second' WHERE id=${identity.session.memberId}`;
    expect((await post(input(), identity.token)).status).toBe(401);
    expect(await owner`SELECT id FROM utility_bills`).toHaveLength(0);
  });

  it('requires persisted session authority when constructing a database-backed app', () => {
    const options = { jwtSecret, runtimeDatabase: runtime.sql };
    expect(() => createApp(options)).toThrow('A persisted identity repository is required with the runtime database.');
  });

  it('keeps caregiver bill access forbidden before starting a domain transaction', async () => {
    const scope = (await verifySessionJwt(token, jwtSecret))!;
    const invitationHash = digest(crypto.randomUUID());
    const invitation = await repository.inviteCaregiver(scope, invitationHash, { patientMemberId: actor.memberId,
      caregiverName: 'Bill caregiver', ttlHours: 1, allowedActions: ['read'] });
    expect(invitation).not.toBeNull();
    const grant = (await repository.consumeCaregiver(invitationHash, digest(crypto.randomUUID())))!;
    expect(grant).not.toBeNull();
    const caregiverToken = await signSessionJwt({ userId: grant.userId, householdId: grant.householdId,
      memberId: grant.memberId, role: 'caregiver_guest', grantId: grant.id, isTemporaryCaregiver: true,
      patientMemberId: grant.patientMemberId, caregiverActions: grant.allowedActions }, jwtSecret);
    expect((await list('', caregiverToken)).status).toBe(403);
    expect((await post(input(), caregiverToken)).status).toBe(403);
    expect(await owner`SELECT id FROM utility_bills`).toHaveLength(0);
  });

  it('returns a stable validation error for impossible dates without a persisted bill or CDC row', async () => {
    for (const dates of [{ dueDate: '2026-02-30' }, { billingPeriodStart: '2026-02-30' }, { billingPeriodEnd: '2026-02-30' }]) {
      const response = await post(input(dates));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid utility bill date or amount' });
    }
    expect(await owner`SELECT id FROM utility_bills`).toHaveLength(0);
    expect(await owner`SELECT id FROM sync_changes WHERE entity_table='utility_bills'`).toHaveLength(0);
  });

  it('rejects unsafe integer input before storing a bill', async () => {
    expect((await post(input({ amountCents: Number.MAX_SAFE_INTEGER + 1 }))).status).toBe(400);
    expect(await owner`SELECT id FROM utility_bills`).toHaveLength(0);
  });

  it('refuses to round unrepresentable stored amounts', async () => {
    await owner`INSERT INTO utility_bills (household_id,provider_name,bill_type,amount_cents,due_date)
      VALUES (${actor.householdId},'Legacy Power','electricity',9007199254740993,'2026-12-25')`;
    expect((await list()).status).toBe(500);
    expect((await post()).status).toBe(500);
    expect((await owner`SELECT amount_cents FROM utility_bills`)[0].amount_cents).toBe('9007199254740993');
  });

  it('rolls back the bill if CDC fails and leaves the next request usable', async () => {
    await owner`CREATE FUNCTION fail_bill_cdc() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced CDC failure'; END; $$`;
    await owner`CREATE TRIGGER fail_bill_cdc BEFORE INSERT ON sync_changes FOR EACH ROW
      WHEN (NEW.entity_table='utility_bills') EXECUTE FUNCTION fail_bill_cdc()`;
    try {
      expect((await post()).status).toBe(500);
      expect(await owner`SELECT id FROM utility_bills`).toHaveLength(0);
      expect(await owner`SELECT id FROM sync_changes WHERE entity_table='utility_bills'`).toHaveLength(0);
    } finally {
      await owner`DROP TRIGGER fail_bill_cdc ON sync_changes`;
      await owner`DROP FUNCTION fail_bill_cdc()`;
    }
    expect((await post()).status).toBe(201);
  });

  it('rolls back a bill and its journal event if the access token expires during its database write', async () => {
    const lock = 818224;
    const blocker = postgres(runtime.url, { max: 1 });
    await blocker`SELECT pg_advisory_lock(${lock})`;
    await owner`CREATE FUNCTION delay_bill() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(818224); RETURN NEW; END; $$`;
    await owner`CREATE TRIGGER delay_bill BEFORE INSERT ON utility_bills FOR EACH ROW EXECUTE FUNCTION delay_bill()`;
    try {
      const shortToken = await signSessionJwt({ userId: actor.userId, householdId: actor.householdId,
        memberId: actor.memberId, role: actor.role, accountSessionId: actor.id }, jwtSecret, 3);
      const scope = (await verifySessionJwt(shortToken, jwtSecret))!;
      const response = post(input(), shortToken);
      try {
        let waiting = false;
        const waitUntil = Date.now() + 2000;
        while (!waiting && Date.now() < waitUntil) {
          waiting = (await owner`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=${database}
            AND wait_event='advisory') AS waiting`)[0].waiting;
          if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(waiting).toBe(true);
        while (Date.now() < scope.exp! * 1000 + 50) await new Promise(resolve => setTimeout(resolve, 20));
      } finally {
        await blocker`SELECT pg_advisory_unlock(${lock})`;
        await response;
      }
      expect((await response).status).toBe(401);
      expect(await owner`SELECT id FROM utility_bills`).toHaveLength(0);
      expect(await owner`SELECT id FROM sync_changes WHERE entity_table='utility_bills'`).toHaveLength(0);
    } finally {
      await blocker.end();
      await owner`DROP TRIGGER delay_bill ON utility_bills`;
      await owner`DROP FUNCTION delay_bill()`;
    }
  });
});
