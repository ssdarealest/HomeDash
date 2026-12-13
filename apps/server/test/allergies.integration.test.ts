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

describe.skipIf(!databaseUrl)('Allergies through restricted production PostgreSQL', () => {
  const database = `hd_allergies_${crypto.randomUUID().replaceAll('-', '')}`;
  const jwtSecret = 'allergies-integration-signing-value';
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
    const home = householdId ?? (await owner`INSERT INTO households (name) VALUES ('Allergy household') RETURNING id`)[0].id;
    await owner`INSERT INTO users (id,full_name) VALUES (${userId},'Allergy member')`;
    await owner`INSERT INTO household_members (household_id,user_id,role) VALUES (${home},${userId},${role})`;
    await owner`INSERT INTO auth_credentials (id,user_id,public_key,device_type,backed_up)
      VALUES (${credentialId},${userId},'test-key','multiDevice',true)`;
    const session = (await repository.login(credentialId, 0, 0, home, digest(crypto.randomUUID()), new Date(Date.now() + 86400_000)))!;
    expect(session).not.toBeNull();
    const bearer = await signSessionJwt({ userId, householdId: home, memberId: session.memberId,
      role, accountSessionId: session.id }, jwtSecret);
    return { session, token: bearer };
  }

  const input = (overrides: Record<string, unknown> = {}) => ({ householdId: actor.householdId,
    memberId: actor.memberId, allergen: 'Peanut', ...overrides });

  async function request(path = '/api/v1/health/allergies', body?: Record<string, unknown>, bearer = token, app = apps[0]): Promise<Response> {
    return app.request(path, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const post = (body: Record<string, unknown> = input(), bearer = token, app = apps[0]) => request('/api/v1/health/allergies', body, bearer, app);
  const list = (query = '', bearer = token, app = apps[0]) => request(`/api/v1/health/allergies${query}`, undefined, bearer, app);

  async function read(response: Response, status = 200) {
    const body = await response.text();
    expect(response.status, body).toBe(status);
    return response.headers.get('Content-Type')?.includes('application/json') ? JSON.parse(body) : body;
  }

  async function caregiver(allowedActions: ('read' | 'record-dose' | 'record-vitals')[] = ['read'], patientMemberId = actor.memberId) {
    const invitation = await read(await request('/api/v1/auth/caregiver/invite', {
      patientMemberId, caregiverName: 'Allergy caregiver', ttlHours: 1, allowedActions,
    }));
    const grant = await read(await apps[1].request('/api/v1/auth/caregiver/consume', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: invitation.token }),
    }));
    const claims = (await verifySessionJwt(grant.sessionToken, jwtSecret))!;
    expect(claims).not.toBeNull();
    return { ...grant, invitation, claims };
  }

  async function state() {
    const [allergies, journal] = await Promise.all([
      owner`SELECT * FROM medical_allergies ORDER BY id`,
      owner`SELECT id::text,entity_id,operation,record_payload FROM sync_changes WHERE entity_table='medical_allergies' ORDER BY id`,
    ]);
    return { allergies: [...allergies], journal: [...journal] };
  }

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
    await admin`CREATE DATABASE ${admin(database)}`;
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    await runMigrations(url.toString());
    owner = postgres(url.toString(), { max: 3, onnotice: () => {} });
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

  it('persists allergies with defaults and one CDC event across fresh applications and connections', async () => {
    const record = await read(await post(input({ reactionDescription: 'Hives and swelling' })), 201);
    expect(record).toEqual({ householdId: actor.householdId, memberId: actor.memberId, allergen: 'Peanut',
      severity: 'critical', reactionDescription: 'Hives and swelling', id: expect.any(String), createdAt: expect.any(String) });
    expect(new Date(record.createdAt).toISOString()).toBe(record.createdAt);
    const fresh = postgres(runtime.url, { max: 1, onnotice: () => {} });
    try { expect(await read(await list('', token, newApp(fresh)))).toEqual([record]); }
    finally { await fresh.end(); }
    const stored = await state();
    expect(stored.allergies).toHaveLength(1);
    expect(stored.journal).toEqual([{ id: expect.any(String), entity_id: record.id, operation: 'INSERT',
      record_payload: expect.objectContaining({ id: record.id, allergen: 'Peanut', severity: 'critical',
        reaction_description: 'Hives and swelling' }) }]);
  });

  it('uses persisted household allergies for meal warnings across applications', async () => {
    const allergy = await read(await post(), 201);
    const removed = await read(await post(input({ allergen: 'Milk' })), 201);
    await owner`UPDATE medical_allergies SET deleted_at=clock_timestamp() WHERE id=${removed.id}`;
    const foreign = await member();
    await read(await post(input({ householdId: foreign.session.householdId,
      memberId: foreign.session.memberId, allergen: 'Egg' }), foreign.token), 201);
    const meal = await read(await request('/api/v1/daily-ops/meal-plans', {
      householdId: actor.householdId, plannedDate: '2026-12-11', mealType: 'dinner',
      recipeTitle: 'Peanut noodles with milk and egg',
    }, token, apps[1]), 201);
    expect(meal.allergenWarnings).toEqual([{ memberId: actor.memberId, allergen: allergy.allergen, severity: 'critical' }]);
    const plans = await read(await request('/api/v1/daily-ops/meal-plans', undefined, token, apps[1]));
    expect(plans).toContainEqual(meal.mealPlan);
  });

  it('filters persisted allergies by patient, ignores soft deletes and omits absent descriptions', async () => {
    const patient = await member('senior', actor.householdId);
    const first = await read(await post(input({ memberId: patient.session.memberId, severity: 'mild' })), 201);
    const second = await read(await post(input({ memberId: patient.session.memberId, allergen: 'Milk',
      severity: 'moderate', reactionDescription: '' }), token, apps[1]), 201);
    const removed = await read(await post(input({ memberId: patient.session.memberId, allergen: 'Egg' })), 201);
    await owner`UPDATE medical_allergies SET deleted_at=clock_timestamp() WHERE id=${removed.id}`;
    const other = await read(await post(input({ allergen: 'Shellfish' })), 201);
    expect(first).not.toHaveProperty('reactionDescription');
    expect(second.reactionDescription).toBe('');
    expect(other.severity).toBe('critical');
    expect(await read(await list(`?memberId=${patient.session.memberId}`, token, apps[1])))
      .toEqual([first, second]);
    const all = await read(await list('', token, apps[1]));
    expect(all).toHaveLength(3);
    expect(all).toEqual(expect.arrayContaining([first, second, other]));
    expect(await read(await list(`?memberId=${crypto.randomUUID()}`))).toEqual([]);
  });

  it('keeps concurrent pooled households separate with one journal event per committed allergy', async () => {
    const foreign = await member();
    const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => {
      const alternate = index % 2 === 1;
      return post(input({ householdId: alternate ? foreign.session.householdId : actor.householdId,
        memberId: alternate ? foreign.session.memberId : actor.memberId, allergen: `Allergen ${index}` }),
      alternate ? foreign.token : token, apps[index % 2]);
    }));
    for (const response of responses) await read(response, 201);
    const ours = await read(await list());
    const theirs = await read(await list('', foreign.token, apps[1]));
    expect(ours).toHaveLength(5); expect(theirs).toHaveLength(5);
    expect(ours.every((row: { householdId: string }) => row.householdId === actor.householdId)).toBe(true);
    expect(theirs.every((row: { householdId: string }) => row.householdId === foreign.session.householdId)).toBe(true);
    expect((await state()).journal).toHaveLength(10);
    expect(await runtime.sql`SELECT id FROM medical_allergies`).toEqual([]);
  });

  it('preserves household reads and creates for admin, senior and teen roles', async () => {
    for (const role of ['admin', 'senior', 'teen_child'] as const) {
      const identity = role === 'admin' ? { session: actor, token } : await member(role, actor.householdId);
      await read(await post(input({ reactionDescription: role }), identity.token), 201);
      expect(await read(await list(`?memberId=${actor.memberId}`, identity.token, apps[1])))
        .toHaveLength(role === 'admin' ? 1 : role === 'senior' ? 2 : 3);
    }
  });

  it('rejects foreign household substitution and enforces tenant writes and composite patient references in SQL', async () => {
    const foreign = await member();
    await read(await post(), 201);
    expect(await read(await list('', foreign.token, apps[1]))).toEqual([]);
    await read(await post(input(), foreign.token), 403);
    await read(await list(`?householdId=${actor.householdId}`, foreign.token), 403);
    const foreignScope = (await verifySessionJwt(foreign.token, jwtSecret))!;
    await expect(withRlsTransaction(runtime.sql, foreignScope, async tx => {
      await tx`INSERT INTO medical_allergies (household_id,member_id,allergen)
        VALUES (${actor.householdId},${actor.memberId},'Peanut')`;
    })).rejects.toMatchObject({ code: '42501' });
    const scope = (await verifySessionJwt(token, jwtSecret))!;
    await expect(withRlsTransaction(runtime.sql, scope, async tx => {
      await tx`INSERT INTO medical_allergies (household_id,member_id,allergen)
        VALUES (${actor.householdId},${foreign.session.memberId},'Peanut')`;
    })).rejects.toMatchObject({ code: '23503' });
    expect((await state()).allergies).toHaveLength(1);
    expect((await state()).journal).toHaveLength(1);
  });

  it('requires an existing active non-guest patient in the authenticated household', async () => {
    const foreign = await member();
    for (const invalid of ['missing', 'foreign', 'revoked', 'expired', 'guest'] as const) {
      const patient = ['missing', 'foreign'].includes(invalid) ? undefined : await member('senior', actor.householdId);
      const patientId = invalid === 'missing' ? crypto.randomUUID()
        : invalid === 'foreign' ? foreign.session.memberId : patient!.session.memberId;
      if (invalid === 'revoked') await owner`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${patientId}`;
      if (invalid === 'expired') await owner`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${patientId}`;
      if (invalid === 'guest') await owner`UPDATE household_members SET role='caregiver_guest' WHERE id=${patientId}`;
      await read(await post(input({ memberId: patientId })), 400);
    }
    expect(await state()).toEqual({ allergies: [], journal: [] });
  });

  it('scopes caregivers to their signed patient and denies allergy management despite other grants', async () => {
    const other = await member('senior', actor.householdId);
    const own = await read(await post(), 201);
    await read(await post(input({ memberId: other.session.memberId, allergen: 'Milk' })), 201);
    const before = await state();
    for (const actions of [['read'], ['read', 'record-dose', 'record-vitals']] as const) {
      const grant = await caregiver([...actions]);
      expect(await read(await list('', grant.sessionToken, apps[1]))).toEqual([own]);
      expect(await read(await list(`?memberId=${actor.memberId}`, grant.sessionToken))).toEqual([own]);
      await read(await list(`?memberId=${other.session.memberId}`, grant.sessionToken), 403);
      await read(await post(input(), grant.sessionToken), 403);
      await read(await post(input({ memberId: other.session.memberId }), grant.sessionToken), 403);
      await read(await request(`/api/v1/health/allergies?memberId=${actor.memberId}`,
        input({ memberId: other.session.memberId }), grant.sessionToken), 403);
      await read(await request('/api/v1/sync/pull', { householdId: actor.householdId, cursor: 0 }, grant.sessionToken), 403);
    }
    expect(await state()).toEqual(before);
  });

  it('invalidates a signed caregiver grant after persisted actions or patient scope changes', async () => {
    for (const changed of ['actions', 'patient'] as const) {
      const patient = await member('senior', actor.householdId);
      const grant = await caregiver(['read', 'record-vitals'], patient.session.memberId);
      if (changed === 'actions') await owner`UPDATE caregiver_invitations SET allowed_actions='["read"]'::jsonb WHERE id=${grant.invitation.id}`;
      else await owner`UPDATE caregiver_invitations SET patient_member_id=${actor.memberId} WHERE id=${grant.invitation.id}`;
      await read(await list('', grant.sessionToken, apps[1]), 401);
      await read(await post(input({ memberId: patient.session.memberId }), grant.sessionToken), 401);
    }
    expect(await state()).toEqual({ allergies: [], journal: [] });
  });

  it('rejects revoked and expired account or caregiver authority before reads and writes', async () => {
    for (const invalid of ['session-revoked', 'session-expired', 'membership-revoked', 'membership-expired', 'token-expired'] as const) {
      const identity = await member('senior', actor.householdId);
      let bearer = identity.token;
      if (invalid === 'session-revoked') await owner`UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=${identity.session.id}`;
      if (invalid === 'session-expired') await owner`UPDATE auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${identity.session.id}`;
      if (invalid === 'membership-revoked') await owner`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${identity.session.memberId}`;
      if (invalid === 'membership-expired') await owner`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${identity.session.memberId}`;
      if (invalid === 'token-expired') bearer = await signSessionJwt({ userId: identity.session.userId,
        householdId: actor.householdId, memberId: identity.session.memberId, role: identity.session.role,
        accountSessionId: identity.session.id }, jwtSecret, -1);
      await read(await list('', bearer, apps[1]), 401);
      await read(await post(input(), bearer), 401);
    }
    for (const invalid of ['revoked', 'expired', 'patient-revoked', 'patient-expired', 'patient-guest'] as const) {
      const patient = await member('senior', actor.householdId);
      const grant = await caregiver(['read'], patient.session.memberId);
      if (invalid === 'revoked') await read(await request(`/api/v1/auth/caregiver/invitations/${grant.invitation.id}/revoke`, {}, token), 204);
      if (invalid === 'expired') await owner`UPDATE caregiver_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${grant.claims.grantId!}`;
      if (invalid === 'patient-revoked') await owner`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${patient.session.memberId}`;
      if (invalid === 'patient-expired') await owner`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${patient.session.memberId}`;
      if (invalid === 'patient-guest') await owner`UPDATE household_members SET role='caregiver_guest' WHERE id=${patient.session.memberId}`;
      await read(await list('', grant.sessionToken, apps[1]), 401);
      await read(await post(input({ memberId: patient.session.memberId }), grant.sessionToken), 401);
    }
    expect(await state()).toEqual({ allergies: [], journal: [] });
  });

  it('preserves valid strings and severity while rejecting malformed create inputs and UUID filters', async () => {
    for (const [allergen, severity] of [['ก'.repeat(100), 'mild'], ['🥜'.repeat(50), 'moderate'], ['Milk', 'critical']] as const) {
      const record = await read(await post(input({ allergen, severity, reactionDescription: 'ผื่น 🥜' })), 201);
      expect(record).toMatchObject({ allergen, severity, reactionDescription: 'ผื่น 🥜' });
      expect(await read(await list('', token, apps[1]))).toContainEqual(record);
    }
    const before = await state();
    for (const invalid of [{ allergen: '' }, { allergen: 'a'.repeat(101) }, { allergen: '🥜'.repeat(51) },
      { allergen: null }, { allergen: 1 }, { allergen: 'Pea\u0000nut' }, { allergen: '\ud800' },
      { severity: 'severe' }, { severity: null }, { reactionDescription: 1 }, { reactionDescription: null },
      { reactionDescription: 'Hives\u0000' }, { reactionDescription: '\udc00' }, { memberId: 'invalid' }, { householdId: 'invalid' }]) {
      await read(await post(input(invalid)), 400);
    }
    for (const query of ['?memberId=invalid', '?memberId=']) {
      await read(await list(query), 400);
    }
    expect(await state()).toEqual(before);
  });

  it('enforces caregiver patient reads and denies guest CRUD and journal access in direct SQL', async () => {
    const other = await member('senior', actor.householdId);
    const own = await read(await post(), 201);
    await read(await post(input({ memberId: other.session.memberId })), 201);
    const removed = await read(await post(input({ allergen: 'Milk' })), 201);
    await owner`UPDATE medical_allergies SET deleted_at=clock_timestamp() WHERE id=${removed.id}`;
    const grant = await caregiver(['read', 'record-dose', 'record-vitals']);
    const before = await state();
    await withRlsTransaction(runtime.sql, grant.claims, async tx => {
      expect(await tx`SELECT id FROM medical_allergies ORDER BY id`).toEqual([{ id: own.id }]);
      expect(await tx`SELECT id FROM household_members WHERE id=${other.session.memberId}`).toEqual([]);
      expect(await tx`UPDATE medical_allergies SET allergen='Changed' WHERE id=${own.id} RETURNING id`).toEqual([]);
      expect(await tx`DELETE FROM medical_allergies WHERE id=${own.id} RETURNING id`).toEqual([]);
      expect(await tx`SELECT id FROM sync_changes`).toEqual([]);
    });
    for (const memberId of [actor.memberId, other.session.memberId]) {
      await expect(withRlsTransaction(runtime.sql, grant.claims, async tx => {
        await tx`INSERT INTO medical_allergies (household_id,member_id,allergen)
          VALUES (${actor.householdId},${memberId},'Peanut')`;
      })).rejects.toMatchObject({ code: '42501' });
    }
    await expect(withRlsTransaction(runtime.sql, grant.claims, async tx => {
      await tx`INSERT INTO sync_changes (household_id,entity_table,entity_id,hlc_timestamp,operation,record_payload)
        VALUES (${actor.householdId},'medical_allergies',${own.id},'forged','INSERT','{}'::jsonb)`;
    })).rejects.toMatchObject({ code: '42501' });
    await expect(withRlsTransaction(runtime.sql, grant.claims, async tx => {
      await tx`UPDATE sync_changes SET operation='DELETE' WHERE entity_id=${own.id}`;
    })).rejects.toMatchObject({ code: '42501' });
    await expect(withRlsTransaction(runtime.sql, grant.claims, async tx => {
      await tx`DELETE FROM sync_changes WHERE entity_id=${own.id}`;
    })).rejects.toMatchObject({ code: '42501' });
    expect(await state()).toEqual(before);
    await owner`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${actor.memberId}`;
    await withRlsTransaction(runtime.sql, grant.claims, async tx => {
      expect(await tx`SELECT id FROM medical_allergies`).toEqual([]);
    });
  });

  it('rolls back an allergy when CDC fails and leaves a later request usable', async () => {
    await owner`CREATE FUNCTION fail_allergies_cdc() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced allergies CDC failure'; END; $$`;
    await owner`CREATE TRIGGER fail_allergies_cdc BEFORE INSERT ON sync_changes FOR EACH ROW
      WHEN (NEW.entity_table='medical_allergies') EXECUTE FUNCTION fail_allergies_cdc()`;
    try {
      await read(await post(), 500);
      expect(await state()).toEqual({ allergies: [], journal: [] });
    } finally {
      await owner`DROP TRIGGER fail_allergies_cdc ON sync_changes`;
      await owner`DROP FUNCTION fail_allergies_cdc()`;
    }
    await read(await post(input(), token, apps[1]), 201);
    expect((await state()).allergies).toHaveLength(1); expect((await state()).journal).toHaveLength(1);
  });

  async function whileCdcBlocked(work: () => Promise<void>, bearer: string, body: Record<string, unknown>) {
    const lock = 818226;
    const blocker = postgres(runtime.url, { max: 1, onnotice: () => {} });
    await blocker`SELECT pg_advisory_lock(${lock})`;
    await owner`CREATE FUNCTION delay_allergies_cdc() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(818226); RETURN NEW; END; $$`;
    await owner`CREATE TRIGGER delay_allergies_cdc BEFORE INSERT ON sync_changes FOR EACH ROW
      WHEN (NEW.entity_table='medical_allergies') EXECUTE FUNCTION delay_allergies_cdc()`;
    let pending: Promise<Response> | undefined;
    try {
      pending = post(body, bearer);
      let waiting = false;
      const deadline = Date.now() + 2000;
      while (!waiting && Date.now() < deadline) {
        waiting = (await owner`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=${database}
          AND wait_event='advisory') AS waiting`)[0].waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await work();
    } finally {
      await blocker`SELECT pg_advisory_unlock(${lock})`;
      await pending;
      await blocker.end();
      await owner`DROP TRIGGER delay_allergies_cdc ON sync_changes`;
      await owner`DROP FUNCTION delay_allergies_cdc()`;
    }
    return pending!;
  }

  it('rolls back the allergy and CDC when its access token expires during the journal write', async () => {
    const short = await signSessionJwt({ userId: actor.userId, householdId: actor.householdId,
      memberId: actor.memberId, role: actor.role, accountSessionId: actor.id }, jwtSecret, 3);
    const scope = (await verifySessionJwt(short, jwtSecret))!;
    const response = await whileCdcBlocked(async () => {
      while (Date.now() <= scope.exp! * 1000 + 50) await new Promise(resolve => setTimeout(resolve, 20));
    }, short, input());
    await read(response, 401);
    expect(await state()).toEqual({ allergies: [], journal: [] });
  }, 10_000);

  it('rechecks patient validity after a blocked CDC write and rolls back when the patient expires', async () => {
    const patient = await member('senior', actor.householdId);
    const [expiry] = await owner`UPDATE household_members SET valid_until=clock_timestamp()+interval '3 seconds'
      WHERE id=${patient.session.memberId} RETURNING valid_until`;
    const response = await whileCdcBlocked(async () => {
      while (Date.now() <= expiry.valid_until.getTime() + 50) await new Promise(resolve => setTimeout(resolve, 20));
    }, token, input({ memberId: patient.session.memberId }));
    await read(response, 400);
    expect(await state()).toEqual({ allergies: [], journal: [] });
  }, 10_000);
});
