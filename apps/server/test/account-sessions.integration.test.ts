import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { InMemoryCacheClient, PostgresIdentityRepository, signSessionJwt, verifySessionJwt,
  type AccountSession, type SessionPayload } from '@homedash/server-runtime';
import { runMigrations } from '@homedash/server-schema/migrate';
import { createApp } from '../src/app';

const databaseUrl = process.env.DATABASE_URL;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
describe.skipIf(!databaseUrl)('Self-service persisted account sessions', () => {
  const database = `hd_sessions_${crypto.randomUUID().replaceAll('-', '')}`;
  const jwtSecret = 'account-session-management-integration-secret';
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let replicaSql: ReturnType<typeof postgres>;
  let repository: PostgresIdentityRepository;
  let apps: ReturnType<typeof createApp>[];
  let owner: AccountSession;
  let ownerToken: string;
  let ownerClaims: SessionPayload;
  let foreignHousehold: string;
  const headers = (token: string) => ({ Authorization: `Bearer ${token}` });
  const list = (token = ownerToken, query = '', replica = 0) => apps[replica].request(`/api/v1/auth/sessions${query}`, { headers: headers(token) });
  const revoke = (id: string, token = ownerToken, replica = 0) => apps[replica].request(`/api/v1/auth/sessions/${id}/revoke`, { method: 'POST', headers: headers(token) });
  const tokenFor = (session: AccountSession) => signSessionJwt({ userId: session.userId, memberId: session.memberId,
    householdId: session.householdId, role: session.role, accountSessionId: session.id }, jwtSecret);
  async function login(householdId = owner.householdId, credentialId = owner.credentialId) {
    const refreshToken = crypto.randomUUID().replaceAll('-', '').repeat(2);
    const value = (await repository.login(credentialId, 0, 0, householdId, digest(refreshToken), new Date(Date.now() + 7 * 86400_000)))!;
    expect(value).not.toBeNull();
    return { value, token: await tokenFor(value), refreshToken };
  }

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    await runMigrations(url.toString());
    sql = postgres(url.toString(), { max: 5 });
    replicaSql = postgres(url.toString(), { max: 5 });
    repository = new PostgresIdentityRepository(sql);
  }, 30_000);
  beforeEach(async () => {
    await sql`DELETE FROM households`; await sql`DELETE FROM users`;
    const userId = crypto.randomUUID();
    owner = (await repository.bootstrap({ userId, fullName: 'Owner', householdName: 'Home' }, {
      id: 'private-credential-id', userId, publicKey: 'private-key-record', counter: 0,
      transports: ['internal'], deviceType: 'multiDevice', backedUp: true,
    }, digest('private-refresh-credential'), new Date(Date.now() + 7 * 86400_000)))!;
    ownerToken = await tokenFor(owner);
    ownerClaims = (await verifySessionJwt(ownerToken, jwtSecret))!;
    foreignHousehold = (await sql`INSERT INTO households (name) VALUES ('Other household') RETURNING id`)[0].id;
    apps = [sql, replicaSql].map(client => createApp({ jwtSecret, identityRepository: new PostgresIdentityRepository(client), authCache: new InMemoryCacheClient() }));
  });
  afterAll(async () => {
    await Promise.all([sql?.end(), replicaSql?.end()]);
    if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
  });

  it('lists only safe session metadata and identifies the current session on each replica', async () => {
    const other = await login();
    const response = await list(ownerToken, '', 1);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = await response.json();
    expect(body.nextCursor).toBeNull();
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions.find((row: any) => row.id === owner.id)).toEqual({ id: owner.id,
      createdAt: expect.any(String), lastUsedAt: expect.any(String), expiresAt: owner.expiresAt.toISOString(),
      isCurrent: true, passkey: { deviceType: 'multiDevice', backedUp: true } });
    expect(body.sessions.find((row: any) => row.id === other.value.id).isCurrent).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/private-|refresh|credential|publicKey|userId|householdId|transports/i);
    expect((await (await list(other.token)).json()).sessions.find((row: any) => row.id === other.value.id).isCurrent).toBe(true);
  });

  it('paginates tied timestamps without dropping PostgreSQL microseconds and accepts a revoked cursor', async () => {
    const sessions = [owner, (await login()).value, (await login()).value, (await login()).value];
    await sql`UPDATE auth_sessions SET created_at = '2026-01-01T01:02:03.123456Z'`;
    await sql`UPDATE auth_sessions SET created_at = '2026-01-01T01:02:04.123456Z' WHERE id = ${owner.id}`;
    const ids = [owner.id, ...sessions.slice(1).map(value => value.id).sort().reverse()];
    const first = await list(ownerToken, '?limit=2');
    expect(first.status).toBe(200);
    const page = await first.json();
    expect(page.sessions.map((row: any) => row.id)).toEqual(ids.slice(0, 2));
    expect(page.nextCursor).toBe(ids[1]);
    await sql`UPDATE auth_sessions SET revoked_at = now() WHERE id = ${page.nextCursor}`;
    const second = await list(ownerToken, `?limit=2&cursor=${page.nextCursor}`);
    expect(second.status).toBe(200);
    const final = await second.json();
    expect(final.sessions.map((row: any) => row.id)).toEqual(ids.slice(2));
    expect(final.nextCursor).toBeNull();
  });

  it.each(['0', '101', '1.5', 'nope'])('rejects invalid page limit %s', async limit => {
    expect((await list(ownerToken, `?limit=${limit}`)).status).toBe(400);
  });

  it('does not reveal foreign or unknown cursor ownership', async () => {
    await sql`INSERT INTO household_members (household_id,user_id,role) VALUES (${foreignHousehold},${owner.userId},'senior')`;
    const other = await login(foreignHousehold);
    const foreign = await list(ownerToken, `?cursor=${other.value.id}`);
    const missing = await list(ownerToken, `?cursor=${crypto.randomUUID()}`);
    expect(foreign.status).toBe(400); expect(missing.status).toBe(400);
    expect(await foreign.json()).toEqual(await missing.json());
    expect((await list(ownerToken, '?cursor=not-a-uuid')).status).toBe(400);
  });

  it.each(['senior', 'teen_child'] as const)('allows %s to manage their own sessions', async role => {
    await sql`UPDATE household_members SET role = ${role} WHERE id = ${owner.memberId}`;
    const first = await login(); const second = await login();
    expect((await list(first.token)).status).toBe(200);
    expect((await revoke(second.value.id, first.token)).status).toBe(204);
    expect((await list(second.token, '', 1)).status).toBe(401);
  });

  it('excludes expired/revoked sessions, credentials and inactive memberships and caps effective expiry', async () => {
    const expired = await login(); const revoked = await login();
    await sql`UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE id = ${expired.value.id}`;
    await sql`UPDATE auth_sessions SET revoked_at = now() WHERE id = ${revoked.value.id}`;
    await sql`INSERT INTO auth_credentials (id,user_id,public_key,device_type,backed_up,revoked_at)
      VALUES ('revoked-key',${owner.userId},'key','singleDevice',false,now())`;
    await sql`INSERT INTO auth_sessions (user_id,household_id,member_id,credential_id,refresh_hash,expires_at)
      VALUES (${owner.userId},${owner.householdId},${owner.memberId},'revoked-key',${digest('revoked')},now() + interval '1 day')`;
    const deadline = new Date(Date.now() + 3600_000);
    await sql`UPDATE household_members SET valid_until = ${deadline} WHERE id = ${owner.memberId}`;
    const response = await list();
    expect(response.status).toBe(200);
    expect((await response.json()).sessions).toEqual([expect.objectContaining({ id: owner.id, expiresAt: deadline.toISOString() })]);
    await sql`UPDATE household_members SET revoked_at = now() WHERE id = ${owner.memberId}`;
    expect((await list()).status).toBe(401);
  });

  it('denies revocation of another user or household even for an admin and preserves their sessions', async () => {
    await sql`INSERT INTO household_members (household_id,user_id,role) VALUES (${foreignHousehold},${owner.userId},'senior')`;
    const foreign = await login(foreignHousehold);
    const [person] = await sql`INSERT INTO users (full_name) VALUES ('Another member') RETURNING id`;
    await sql`INSERT INTO household_members (household_id,user_id,role) VALUES (${owner.householdId},${person.id},'senior')`;
    await sql`INSERT INTO auth_credentials (id,user_id,public_key,device_type,backed_up) VALUES ('another-key',${person.id},'key','singleDevice',false)`;
    const other = await login(owner.householdId, 'another-key');
    const denied = await revoke(other.value.id);
    expect(denied.status).toBe(404);
    const missing = await revoke(crypto.randomUUID());
    expect(missing.status).toBe(404); expect(await denied.json()).toEqual(await missing.json());
    expect((await revoke(foreign.value.id)).status).toBe(404);
    expect((await list()).status).toBe(200);
    expect((await (await list()).json()).sessions.map((row: any) => row.id)).toEqual([owner.id]);
    expect((await list(other.token, '', 1)).status).toBe(200);
    expect((await list(foreign.token, '', 1)).status).toBe(200);
    expect((await revoke('not-a-uuid')).status).toBe(404);
  });

  it('revokes all tokens and refresh for a selected session across fresh app/cache replicas, idempotently', async () => {
    const target = await login();
    expect((await revoke(target.value.id)).status).toBe(204);
    apps[1] = createApp({ jwtSecret, identityRepository: new PostgresIdentityRepository(replicaSql), authCache: new InMemoryCacheClient() });
    expect((await list(target.token, '', 1)).status).toBe(401);
    const refresh = await apps[1].request('/api/v1/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: target.refreshToken }) });
    expect(refresh.status).toBe(401);
    expect((await revoke(target.value.id, ownerToken, 1)).status).toBe(204);
    expect((await list()).status).toBe(200);
    expect((await (await list()).json()).sessions.map((row: any) => row.id)).toEqual([owner.id]);
  });

  it('allows self-revocation but not further use of the revoked bearer', async () => {
    expect((await revoke(owner.id)).status).toBe(204);
    expect((await list(ownerToken, '', 1)).status).toBe(401);
    expect((await revoke(owner.id, ownerToken, 1)).status).toBe(401);
  });

  it('serializes opposing revocations so a revoked actor cannot revoke the survivor', async () => {
    const other = await login();
    const responses = await Promise.all([revoke(other.value.id), revoke(owner.id, other.token, 1)]);
    expect(responses.map(response => response.status).sort()).toEqual([204, 401]);
    expect((await sql`SELECT id FROM auth_sessions WHERE revoked_at IS NULL`).map(row => row.id)).toHaveLength(1);
  });

  it('rechecks actor authority after waiting for a session lock', async () => {
    const target = await login();
    let ready!: () => void; const acquired = new Promise<void>(resolve => { ready = resolve; });
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    const blocker = replicaSql.begin(async tx => {
      await tx`UPDATE auth_sessions SET revoked_at = now() WHERE id = ${owner.id}`;
      ready(); await held;
    });
    await acquired;
    let pending: Promise<unknown> | undefined;
    try {
      pending = repository.revokeAccountSession(ownerClaims, target.value.id);
      // Observe an actual lock wait, rather than rely on Promise scheduling.
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await admin`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = ${database} AND wait_event_type = 'Lock') AS waiting`)[0].waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally { release(); await blocker; }
    expect(await pending).toBe('unauthorized');
    expect((await list(target.token, '', 1)).status).toBe(200);
  });

  it('rechecks membership expiration after waiting for a session lock', async () => {
    const target = await login();
    let ready!: () => void; const acquired = new Promise<void>(resolve => { ready = resolve; });
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    const blocker = replicaSql.begin(async tx => {
      await tx`SELECT id FROM auth_sessions WHERE id = ${owner.id} FOR UPDATE`;
      ready(); await held;
    });
    await acquired;
    await sql`UPDATE household_members SET valid_until = clock_timestamp() + interval '1 second' WHERE id = ${owner.memberId}`;
    let pending: Promise<unknown> | undefined;
    try {
      pending = repository.revokeAccountSession(ownerClaims, target.value.id);
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await admin`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = ${database} AND wait_event_type = 'Lock') AS waiting`)[0].waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await sql`SELECT pg_sleep(1.1)`;
    } finally { release(); await blocker; }
    expect(await pending).toBe('unauthorized');
    expect((await sql`SELECT revoked_at FROM auth_sessions WHERE id = ${target.value.id}`)[0].revoked_at).toBeNull();
  });

  it('denies signed but stale identity fields at the repository boundary', async () => {
    const target = await login();
    for (const claims of [{ ...ownerClaims, role: 'senior' as const }, { ...ownerClaims, memberId: crypto.randomUUID() },
      { ...ownerClaims, householdId: foreignHousehold }, { ...ownerClaims, userId: crypto.randomUUID() }]) {
      expect(await repository.listAccountSessions(claims, { limit: 25 })).toBe('unauthorized');
      expect(await repository.revokeAccountSession(claims, target.value.id)).toBe('unauthorized');
    }
    expect((await list(target.token)).status).toBe(200);
  });

  it('requires authentication and keeps caregiver grants outside account session controls', async () => {
    expect((await apps[0].request('/api/v1/auth/sessions')).status).toBe(401);
    const invitation = await repository.inviteCaregiver(ownerClaims, digest('invite'), { caregiverName: 'Guest', patientMemberId: owner.memberId, ttlHours: 1, allowedActions: ['read'] });
    expect(invitation).not.toBeNull();
    const guest = (await repository.consumeCaregiver(digest('invite'), digest('guest-refresh')))!;
    const guestToken = await signSessionJwt({ userId: guest.userId, householdId: guest.householdId, role: 'caregiver_guest',
      grantId: guest.id, memberId: guest.memberId, patientMemberId: guest.patientMemberId, caregiverActions: guest.allowedActions,
      isTemporaryCaregiver: true }, jwtSecret);
    expect((await list(guestToken)).status).toBe(403);
    expect((await revoke(owner.id, guestToken)).status).toBe(403);
    expect((await list()).status).toBe(200);
  });
});
