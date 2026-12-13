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

describe.skipIf(!databaseUrl)('Vitals through restricted production PostgreSQL', () => {
  const database = `hd_vitals_${crypto.randomUUID().replaceAll('-', '')}`;
  const jwtSecret = 'vitals-integration-signing-value';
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
    const home = householdId ?? (await owner`INSERT INTO households (name) VALUES ('Vitals household') RETURNING id`)[0].id;
    await owner`INSERT INTO users (id,full_name) VALUES (${userId},'Vitals member')`;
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
    memberId: actor.memberId, vitalType: 'blood_pressure', valuePrimary: 120.25,
    valueSecondary: 80.5, unit: 'mmHg', ...overrides });

  async function request(path = '/api/v1/health/vitals', body?: Record<string, unknown>, bearer = token, app = apps[0]): Promise<Response> {
    return app.request(path, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const post = (body: Record<string, unknown> = input(), bearer = token, app = apps[0]) => request('/api/v1/health/vitals', body, bearer, app);
  const list = (query = '', bearer = token, app = apps[0]) => request(`/api/v1/health/vitals${query}`, undefined, bearer, app);
  const trends = (memberId = actor.memberId, vitalType = 'blood_pressure', bearer = token, app = apps[0]) =>
    request(`/api/v1/health/vitals/trends?memberId=${memberId}&vitalType=${vitalType}`, undefined, bearer, app);

  async function read(response: Response, status = 200) {
    const body = await response.text();
    expect(response.status, body).toBe(status);
    return response.headers.get('Content-Type')?.includes('application/json') ? JSON.parse(body) : body;
  }

  async function caregiver(allowedActions: ('read' | 'record-vitals')[] = ['read'], patientMemberId = actor.memberId) {
    const invitation = await read(await request('/api/v1/auth/caregiver/invite', {
      patientMemberId, caregiverName: 'Vitals caregiver', ttlHours: 1, allowedActions,
    }));
    const consumed = await apps[1].request('/api/v1/auth/caregiver/consume', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: invitation.token }),
    });
    const grant = await read(consumed);
    const claims = (await verifySessionJwt(grant.sessionToken, jwtSecret))!;
    expect(claims).not.toBeNull();
    return { ...grant, invitation, claims };
  }

  async function state() {
    const [vitals, journal] = await Promise.all([
      owner`SELECT * FROM vitals_logs ORDER BY id`,
      owner`SELECT id::text,entity_id,operation,record_payload FROM sync_changes WHERE entity_table='vitals_logs' ORDER BY id`,
    ]);
    return { vitals: [...vitals], journal: [...journal] };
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

  it('persists readings and one CDC event across fresh applications and connections', async () => {
    const record = await read(await post(input({ notes: 'Resting', recordedAt: '2026-12-10T08:09:10.123Z' })), 201);
    expect(record).toEqual({ ...input(), notes: 'Resting', recordedAt: '2026-12-10T08:09:10.123Z',
      id: expect.any(String), createdAt: expect.any(String) });
    expect(new Date(record.createdAt).toISOString()).toBe(record.createdAt);
    const fresh = postgres(runtime.url, { max: 1, onnotice: () => {} });
    try { expect(await read(await list('', token, newApp(fresh)))).toEqual([record]); }
    finally { await fresh.end(); }
    expect((await state()).journal).toEqual([{ id: expect.any(String), entity_id: record.id,
      operation: 'INSERT', record_payload: expect.objectContaining({ id: record.id, value_primary: 120.25 }) }]);
    expect((await owner`SELECT value_primary::text,value_secondary::text FROM vitals_logs`)[0])
      .toEqual({ value_primary: '120.25', value_secondary: '80.50' });
  });

  it('filters persisted history and trends by patient and type, ignores soft deletes and preserves optional defaults', async () => {
    const patient = await member('senior', actor.householdId);
    const first = await read(await post(input({ memberId: patient.session.memberId,
      valuePrimary: 120.25, recordedAt: '2026-12-10T08:00:00.000Z' })), 201);
    const latest = await read(await post(input({ memberId: patient.session.memberId,
      valuePrimary: 130.5, recordedAt: '2026-12-11T08:00:00.000Z' }), token, apps[1]), 201);
    const removed = await read(await post(input({ memberId: patient.session.memberId, valuePrimary: 999 })), 201);
    await owner`UPDATE vitals_logs SET deleted_at=clock_timestamp() WHERE id=${removed.id}`;
    await read(await post(input({ valuePrimary: 500 })), 201);
    const heart = await read(await post(input({ memberId: patient.session.memberId, vitalType: 'heart_rate',
      valuePrimary: 70, valueSecondary: undefined, unit: 'bpm' })), 201);
    expect(heart).not.toHaveProperty('valueSecondary');
    expect(heart).not.toHaveProperty('notes');
    expect(new Date(heart.recordedAt).toISOString()).toBe(heart.recordedAt);
    expect(await read(await list(`?memberId=${patient.session.memberId}&vitalType=blood_pressure`, token, apps[1])))
      .toEqual([first, latest]);
    expect(await read(await trends(patient.session.memberId, 'blood_pressure', token, apps[1])))
      .toEqual({ count: 2, avgPrimary: 125.38, minPrimary: 120.25, maxPrimary: 130.5, latest });
    expect(await read(await trends(patient.session.memberId, 'temperature')))
      .toEqual({ count: 0, avgPrimary: 0, minPrimary: 0, maxPrimary: 0, latest: null });
  });

  it('keeps concurrent pooled households separate with one journal event per committed reading', async () => {
    const foreign = await member();
    const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => {
      const alternate = index % 2 === 1;
      return post(input({ householdId: alternate ? foreign.session.householdId : actor.householdId,
        memberId: alternate ? foreign.session.memberId : actor.memberId, valuePrimary: index }),
      alternate ? foreign.token : token, apps[index % 2]);
    }));
    for (const response of responses) await read(response, 201);
    const ours = await read(await list());
    const theirs = await read(await list('', foreign.token, apps[1]));
    expect(ours).toHaveLength(5); expect(theirs).toHaveLength(5);
    expect(ours.every((row: { householdId: string }) => row.householdId === actor.householdId)).toBe(true);
    expect(theirs.every((row: { householdId: string }) => row.householdId === foreign.session.householdId)).toBe(true);
    expect((await state()).journal).toHaveLength(10);
    expect(await runtime.sql`SELECT id FROM vitals_logs`).toHaveLength(0);
  });

  it('preserves household reads and recording for admin, senior and teen roles', async () => {
    for (const role of ['admin', 'senior', 'teen_child'] as const) {
      const identity = role === 'admin' ? { session: actor, token } : await member(role, actor.householdId);
      await read(await post(input({ notes: role }), identity.token), 201);
      expect(await read(await list(`?memberId=${actor.memberId}`, identity.token, apps[1])))
        .toHaveLength(role === 'admin' ? 1 : role === 'senior' ? 2 : 3);
    }
  });

  it('rejects foreign households and enforces tenant writes and composite patient references in SQL', async () => {
    const foreign = await member();
    await read(await post(), 201);
    expect(await read(await list('', foreign.token, apps[1]))).toEqual([]);
    await read(await post(input(), foreign.token), 403);
    await read(await list(`?householdId=${actor.householdId}`, foreign.token), 403);
    const foreignScope = (await verifySessionJwt(foreign.token, jwtSecret))!;
    await expect(withRlsTransaction(runtime.sql, foreignScope, async tx => {
      await tx`INSERT INTO vitals_logs (household_id,member_id,vital_type,value_primary,unit)
        VALUES (${actor.householdId},${actor.memberId},'heart_rate',70,'bpm')`;
    })).rejects.toMatchObject({ code: '42501' });
    const scope = (await verifySessionJwt(token, jwtSecret))!;
    await expect(withRlsTransaction(runtime.sql, scope, async tx => {
      await tx`INSERT INTO vitals_logs (household_id,member_id,vital_type,value_primary,unit)
        VALUES (${actor.householdId},${foreign.session.memberId},'heart_rate',70,'bpm')`;
    })).rejects.toMatchObject({ code: '23503' });
    expect((await state()).vitals).toHaveLength(1);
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
    expect(await state()).toEqual({ vitals: [], journal: [] });
  });

  it('scopes caregiver lists and trends to the signed patient and rejects query or body substitution', async () => {
    const other = await member('senior', actor.householdId);
    const own = await read(await post(), 201);
    await read(await post(input({ memberId: other.session.memberId, valuePrimary: 200 })), 201);
    const grant = await caregiver();
    expect(await read(await list('', grant.sessionToken, apps[1]))).toEqual([own]);
    expect(await read(await request('/api/v1/health/vitals/trends?vitalType=blood_pressure', undefined, grant.sessionToken)))
      .toMatchObject({ count: 1, latest: own });
    await read(await list(`?memberId=${other.session.memberId}`, grant.sessionToken), 403);
    await read(await trends(other.session.memberId, 'blood_pressure', grant.sessionToken), 403);
    const before = await state();
    await read(await post(input({ memberId: other.session.memberId }), grant.sessionToken), 403);
    expect(await state()).toEqual(before);
    await read(await request('/api/v1/sync/pull', { householdId: actor.householdId, cursor: 0 }, grant.sessionToken), 403);
    await read(await request('/api/v1/finance/accounts', undefined, grant.sessionToken), 403);
  });

  it('persists explicitly granted caregiver recordings and CDC without permitting another patient', async () => {
    const other = await member('senior', actor.householdId);
    const grant = await caregiver(['read', 'record-vitals']);
    const record = await read(await post(input({ notes: 'Care visit' }), grant.sessionToken, apps[1]), 201);
    expect(await read(await list('', grant.sessionToken))).toEqual([record]);
    expect(await read(await list())).toEqual([record]);
    const before = await state();
    await read(await request(`/api/v1/health/vitals?memberId=${actor.memberId}`,
      input({ memberId: other.session.memberId }), grant.sessionToken), 403);
    expect(await state()).toEqual(before);
    expect(before.journal).toHaveLength(1);
  });

  it('denies read-only writes and invalidates a signed grant after persisted action changes', async () => {
    const readOnly = await caregiver();
    await read(await post(input(), readOnly.sessionToken), 403);
    const writable = await caregiver(['read', 'record-vitals']);
    await owner`UPDATE caregiver_invitations SET allowed_actions='["read"]'::jsonb WHERE id=${writable.invitation.id}`;
    await read(await list('', writable.sessionToken, apps[1]), 401);
    await read(await post(input(), writable.sessionToken), 401);
    expect(await state()).toEqual({ vitals: [], journal: [] });
  });

  it('rejects revoked and expired account or caregiver authority before reads and writes', async () => {
    await owner`UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=${actor.id}`;
    await read(await post(), 401); await read(await list('', token, apps[1]), 401);
    const next = await member('admin', actor.householdId); actor = next.session; token = next.token;
    const expired = await member('senior', actor.householdId);
    await owner`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${expired.session.memberId}`;
    await read(await post(input(), expired.token), 401);
    for (const invalid of ['revoked', 'expired', 'patient', 'changed-patient'] as const) {
      const patient = await member('senior', actor.householdId);
      const grant = await caregiver(['read', 'record-vitals'], patient.session.memberId);
      if (invalid === 'revoked') await read(await request(`/api/v1/auth/caregiver/invitations/${grant.invitation.id}/revoke`, {}, token), 204);
      if (invalid === 'expired') await owner`UPDATE caregiver_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${grant.claims.grantId!}`;
      if (invalid === 'patient') await owner`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${patient.session.memberId}`;
      if (invalid === 'changed-patient') await owner`UPDATE caregiver_invitations SET patient_member_id=${actor.memberId} WHERE id=${grant.invitation.id}`;
      await read(await list('', grant.sessionToken, apps[1]), 401);
      await read(await post(input({ memberId: patient.session.memberId }), grant.sessionToken), 401);
    }
    expect(await state()).toEqual({ vitals: [], journal: [] });
  });

  it('preserves numeric boundaries and rejects rounding, overflow, nonfinite numbers and impossible timestamps', async () => {
    for (const value of [-9999.99, 9999.99, 0, 0.01, 1.23]) {
      const record = await read(await post(input({ valuePrimary: value, valueSecondary: value })), 201);
      expect(record.valuePrimary).toBe(value); expect(record.valueSecondary).toBe(value);
    }
    const before = await state();
    for (const invalid of [10000, -10000, 1.001, 120.251, 1e-7, -1e-7, 1.23e-7, 1e-300, null]) {
      await read(await post(input({ valuePrimary: invalid })), 400);
      await read(await post(input({ valueSecondary: invalid })), 400);
    }
    const overflow = JSON.stringify(input()).replace('120.25', '1e309');
    await read(await apps[0].request('/api/v1/health/vitals', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: overflow }), 400);
    for (const recordedAt of ['2026-02-30T08:00:00.000Z', '2026-13-01T08:00:00.000Z',
      '2026-12-10T25:00:00.000Z', '0000-01-01T00:00:00Z', 'not-a-date']) {
      await read(await post(input({ recordedAt })), 400);
    }
    const scope = (await verifySessionJwt(token, jwtSecret))!;
    for (const value of ['NaN', 'Infinity', '-Infinity']) {
      await expect(withRlsTransaction(runtime.sql, scope, async tx => {
        await tx`INSERT INTO vitals_logs (household_id,member_id,vital_type,value_primary,unit)
          VALUES (${actor.householdId},${actor.memberId},'heart_rate',${value}::numeric,'bpm')`;
      })).rejects.toMatchObject({ code: value === 'NaN' ? '23514' : '22003' });
    }
    expect(await state()).toEqual(before);
  });

  it('normalizes accepted timestamp fractions before storage without carrying into another second', async () => {
    const record = await read(await post(input({ recordedAt: '2026-12-01T10:00:00.999999999Z' })), 201);
    expect(record.recordedAt).toBe('2026-12-01T10:00:00.999Z');
    expect(await read(await list('', token, apps[1]))).toEqual([record]);
    const [stored] = await owner`SELECT recorded_at FROM vitals_logs WHERE id=${record.id}`;
    expect(stored.recorded_at.toISOString()).toBe(record.recordedAt);
  });

  it('validates patient and type filters and required trend inputs before querying', async () => {
    for (const query of ['?memberId=invalid', '?vitalType=unknown', '?memberId=', '?vitalType=']) {
      await read(await list(query), 400);
    }
    for (const query of ['', '?memberId=invalid&vitalType=heart_rate', `?memberId=${actor.memberId}`,
      `?memberId=${actor.memberId}&vitalType=unknown`]) {
      await read(await request(`/api/v1/health/vitals/trends${query}`), 400);
    }
    expect(await state()).toEqual({ vitals: [], journal: [] });
  });

  it('enforces caregiver patient and action policies in direct SQL and denies journal reads and mutations', async () => {
    const other = await member('senior', actor.householdId);
    const own = await read(await post(), 201);
    await read(await post(input({ memberId: other.session.memberId })), 201);
    const grant = await caregiver(['read', 'record-vitals']);
    const before = await state();
    await withRlsTransaction(runtime.sql, grant.claims, async tx => {
      expect(await tx`SELECT id FROM vitals_logs ORDER BY id`).toEqual([{ id: own.id }]);
      expect(await tx`SELECT id FROM household_members WHERE id=${other.session.memberId}`).toEqual([]);
      expect(await tx`UPDATE vitals_logs SET value_primary=1 WHERE id=${own.id} RETURNING id`).toEqual([]);
      expect(await tx`DELETE FROM vitals_logs WHERE id=${own.id} RETURNING id`).toEqual([]);
      expect(await tx`SELECT id FROM sync_changes`).toEqual([]);
    });
    await expect(withRlsTransaction(runtime.sql, grant.claims, async tx => {
      await tx`INSERT INTO vitals_logs (household_id,member_id,vital_type,value_primary,unit)
        VALUES (${actor.householdId},${other.session.memberId},'heart_rate',70,'bpm')`;
    })).rejects.toMatchObject({ code: '42501' });
    const readOnly = await caregiver();
    await expect(withRlsTransaction(runtime.sql, readOnly.claims, async tx => {
      await tx`INSERT INTO vitals_logs (household_id,member_id,vital_type,value_primary,unit)
        VALUES (${actor.householdId},${actor.memberId},'heart_rate',70,'bpm')`;
    })).rejects.toMatchObject({ code: '42501' });
    await expect(withRlsTransaction(runtime.sql, grant.claims, async tx => {
      await tx`INSERT INTO sync_changes (household_id,entity_table,entity_id,hlc_timestamp,operation,record_payload)
        VALUES (${actor.householdId},'vitals_logs',${own.id},'forged','INSERT','{}'::jsonb)`;
    })).rejects.toMatchObject({ code: '42501' });
    expect(await state()).toEqual(before);
  });

  it('prevents runtime and authenticator logins from attaching the privileged vitals trigger to forged temporary rows', async () => {
    const [binding] = await owner`SELECT n.nspname AS schema,p.proname AS function
      FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE t.tgrelid='public.vitals_logs'::regclass AND t.tgname='trg_sync_vitals_logs'`;
    expect(binding).toBeDefined();
    expect(binding.schema).toMatch(/^[a-z_]+$/); expect(binding.function).toMatch(/^[a-z_]+$/);
    for (const sql of [runtime.sql, auth.sql]) {
      await expect(sql.begin(async tx => {
        await tx`CREATE TEMP TABLE forged_vitals (id uuid,household_id uuid,member_id uuid,value_primary numeric) ON COMMIT DROP`;
        await tx.unsafe(`CREATE TRIGGER forged_vitals_cdc AFTER INSERT ON forged_vitals
          FOR EACH ROW EXECUTE FUNCTION "${binding.schema}"."${binding.function}"()`);
      })).rejects.toMatchObject({ code: '42501' });
    }
    expect(await state()).toEqual({ vitals: [], journal: [] });
  });

  it('rolls back a caregiver reading when CDC fails and leaves a later request usable', async () => {
    const grant = await caregiver(['read', 'record-vitals']);
    await owner`CREATE FUNCTION fail_vitals_cdc() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced vitals CDC failure'; END; $$`;
    await owner`CREATE TRIGGER fail_vitals_cdc BEFORE INSERT ON sync_changes FOR EACH ROW
      WHEN (NEW.entity_table='vitals_logs') EXECUTE FUNCTION fail_vitals_cdc()`;
    try {
      await read(await post(input(), grant.sessionToken), 500);
      expect(await state()).toEqual({ vitals: [], journal: [] });
    } finally {
      await owner`DROP TRIGGER fail_vitals_cdc ON sync_changes`;
      await owner`DROP FUNCTION fail_vitals_cdc()`;
    }
    await read(await post(input(), grant.sessionToken, apps[1]), 201);
    expect((await state()).vitals).toHaveLength(1); expect((await state()).journal).toHaveLength(1);
  });

  async function whileCdcBlocked(work: (pending: Promise<Response>) => Promise<void>, bearer: string, body: Record<string, unknown>) {
    const lock = 818225;
    const blocker = postgres(runtime.url, { max: 1, onnotice: () => {} });
    await blocker`SELECT pg_advisory_lock(${lock})`;
    await owner`CREATE FUNCTION delay_vitals_cdc() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(818225); RETURN NEW; END; $$`;
    await owner`CREATE TRIGGER delay_vitals_cdc BEFORE INSERT ON sync_changes FOR EACH ROW
      WHEN (NEW.entity_table='vitals_logs') EXECUTE FUNCTION delay_vitals_cdc()`;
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
      await work(pending);
    } finally {
      await blocker`SELECT pg_advisory_unlock(${lock})`;
      await pending;
      await blocker.end();
      await owner`DROP TRIGGER delay_vitals_cdc ON sync_changes`;
      await owner`DROP FUNCTION delay_vitals_cdc()`;
    }
    return pending!;
  }

  it('rolls back a reading and CDC when the access token expires during the journal write', async () => {
    const short = await signSessionJwt({ userId: actor.userId, householdId: actor.householdId,
      memberId: actor.memberId, role: actor.role, accountSessionId: actor.id }, jwtSecret, 3);
    const scope = (await verifySessionJwt(short, jwtSecret))!;
    const response = await whileCdcBlocked(async () => {
      while (Date.now() <= scope.exp! * 1000 + 50) await new Promise(resolve => setTimeout(resolve, 20));
    }, short, input());
    await read(response, 401);
    expect(await state()).toEqual({ vitals: [], journal: [] });
  }, 10_000);

  it('rechecks patient validity after a blocked CDC write and rolls back when the patient expires', async () => {
    const patient = await member('senior', actor.householdId);
    const [expiry] = await owner`UPDATE household_members SET valid_until=clock_timestamp()+interval '3 seconds'
      WHERE id=${patient.session.memberId} RETURNING valid_until`;
    const response = await whileCdcBlocked(async () => {
      while (Date.now() <= expiry.valid_until.getTime() + 50) await new Promise(resolve => setTimeout(resolve, 20));
    }, token, input({ memberId: patient.session.memberId }));
    await read(response, 400);
    expect(await state()).toEqual({ vitals: [], journal: [] });
  }, 10_000);
});
