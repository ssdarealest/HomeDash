import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { InMemoryCacheClient, PostgresIdentityRepository, SyncPubSub, verifySessionJwt } from '@homedash/server-runtime';
import { runMigrations } from '@homedash/server-schema/migrate';
import { createApp } from '../src/app';
import { TestAuthenticator } from './fixtures/passkey-authenticator';
import { createRestrictedPool } from './fixtures/restricted-identity';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;
describe.skipIf(!databaseUrl)('Persisted passkey authentication', () => {
  const jwtSecret = 'persisted-passkey-authentication-test-secret';
  const bootstrapSecret = 'operator-only-bootstrap-secret-at-least-32-characters';
  const database = `hd_auth_${crypto.randomUUID().replaceAll('-', '')}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let authSql: ReturnType<typeof postgres>;
  let restricted: Awaited<ReturnType<typeof createRestrictedPool>>;
  let repository: PostgresIdentityRepository;
  let app: ReturnType<typeof createApp>;
  let cache: InMemoryCacheClient;
  let pubsub: SyncPubSub;
  const jsonHeaders = { 'Content-Type': 'application/json' };
  const post = (path: string, body: unknown, headers = {}) => app.request(`/api/v1/auth/passkey/${path}`, {
    method: 'POST', headers: { ...jsonHeaders, ...headers }, body: JSON.stringify(body),
  });
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    await runMigrations(url.toString());
    sql = postgres(url.toString(), { max: 5 });
    restricted = await createRestrictedPool(url.toString());
    authSql = restricted.sql;
    repository = new PostgresIdentityRepository(authSql);
  }, 30_000);
  beforeEach(async () => {
    await sql`DELETE FROM households`;
    await sql`DELETE FROM users`;
    cache = new InMemoryCacheClient();
    pubsub = new SyncPubSub();
    app = createApp({ jwtSecret, authCache: cache, identityRepository: repository, pubsub, bootstrapSecret, rpId: 'localhost', webauthnOrigin: 'http://localhost:3000' });
  });
  afterAll(async () => {
    vi.useRealTimers();
    await restricted?.close();
    await sql?.end();
    if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
  });

  async function bootstrap(authenticator = new TestAuthenticator()) {
    const options = await post('bootstrap/options', { fullName: 'Owner', householdName: 'Home' }, { 'X-HomeDash-Bootstrap-Token': bootstrapSecret });
    expect(options.status).toBe(200);
    const request = await options.json();
    const response = await post('bootstrap/verify', { challengeId: request.challengeId, response: authenticator.registration(request.options.challenge) }, { 'X-HomeDash-Bootstrap-Token': bootstrapSecret });
    expect(response.status).toBe(200);
    const session = await response.json();
    const claims = (await verifySessionJwt(session.sessionToken, jwtSecret))!;
    return { authenticator, session, claims };
  }
  async function loginRequest() {
    const response = await post('login/options', {});
    expect(response.status).toBe(200);
    return response.json();
  }

  it('requires the operator secret and creates exactly one first owner', async () => {
    expect((await post('bootstrap/options', { fullName: 'Owner', householdName: 'Home' })).status).toBe(401);
    const { session, claims } = await bootstrap();
    expect(claims.role).toBe('admin');
    expect(claims.accountSessionId).toEqual(expect.any(String));
    expect(claims.memberId).toBe((await sql`SELECT id FROM household_members WHERE user_id = ${claims.userId}`)[0].id);
    expect((await sql`SELECT full_name FROM users`).map(row => row.full_name)).toEqual(['Owner']);
    expect((await sql`SELECT role FROM household_members`).map(row => row.role)).toEqual(['admin']);
    expect((await sql`SELECT count(*)::int AS count FROM auth_credentials`)[0].count).toBe(1);
    expect((await app.request('/api/v1/auth/me', { headers: auth(session.sessionToken) })).status).toBe(200);
    expect((await post('bootstrap/options', { fullName: 'Intruder', householdName: 'Other' }, { 'X-HomeDash-Bootstrap-Token': bootstrapSecret })).status).toBe(401);
  });

  it('atomically closes bootstrap across concurrent first-owner registrations', async () => {
    const headers = { 'X-HomeDash-Bootstrap-Token': bootstrapSecret };
    const requests = await Promise.all([post('bootstrap/options', { fullName: 'One', householdName: 'Home' }, headers), post('bootstrap/options', { fullName: 'Two', householdName: 'Home' }, headers)]);
    const options = await Promise.all(requests.map(res => res.json()));
    const responses = await Promise.all(options.map(option => post('bootstrap/verify', { challengeId: option.challengeId, response: new TestAuthenticator().registration(option.options.challenge) }, headers)));
    expect(responses.map(response => response.status).sort()).toEqual([200, 401]);
    expect((await sql`SELECT count(*)::int AS count FROM users`)[0].count).toBe(1);
  });

  it('preserves an existing household when its operator enrolls the first owner', async () => {
    const [{ id }] = await sql`INSERT INTO households (name) VALUES ('Existing home') RETURNING id`;
    const headers = { 'X-HomeDash-Bootstrap-Token': bootstrapSecret };
    const response = await post('bootstrap/options', { fullName: 'Owner', householdId: id }, headers);
    const options = await response.json();
    expect(response.status).toBe(200);
    const result = await post('bootstrap/verify', { challengeId: options.challengeId, response: new TestAuthenticator().registration(options.options.challenge) }, headers);
    expect(result.status).toBe(200);
    expect((await result.json()).householdId).toBe(id);
    expect((await sql`SELECT name FROM households`).map(row => row.name)).toEqual(['Existing home']);
  });

  it.each(['wrong origin', 'wrong RP', 'tampered signature', 'wrong user handle', 'missing UV'])('rejects login with %s', async fault => {
    const { authenticator, claims } = await bootstrap();
    const request = await loginRequest();
    const response = authenticator.assertion(request.options.challenge, fault === 'wrong user handle' ? crypto.randomUUID() : claims.userId, 1,
      fault === 'wrong RP' ? 'evil.example' : 'localhost', fault === 'wrong origin' ? 'https://evil.example' : 'http://localhost:3000', fault === 'missing UV' ? 0x01 : 0x05);
    if (fault === 'tampered signature') response.response.signature = Buffer.alloc(70).toString('base64url');
    expect((await post('login/verify', { challengeId: request.challengeId, response })).status).toBe(401);
  });

  it('verifies a real assertion, persists its counter, and denies replay after server reconstruction', async () => {
    const { authenticator, claims } = await bootstrap();
    const request = await loginRequest();
    const body = { challengeId: request.challengeId, response: authenticator.assertion(request.options.challenge, claims.userId, 1) };
    const response = await post('login/verify', body);
    expect(response.status).toBe(200);
    const session = await response.json();
    app = createApp({ jwtSecret, authCache: cache, identityRepository: new PostgresIdentityRepository(authSql), rpId: 'localhost', webauthnOrigin: 'http://localhost:3000' });
    expect((await app.request('/api/v1/auth/me', { headers: auth(session.sessionToken) })).status).toBe(200);
    expect((await post('login/verify', body)).status).toBe(401);
    expect(Number((await sql`SELECT counter FROM auth_credentials`)[0].counter)).toBe(1);
  });

  it('atomically consumes a login challenge and refuses a lower signature counter', async () => {
    const { authenticator, claims } = await bootstrap();
    const request = await loginRequest();
    const body = { challengeId: request.challengeId, response: authenticator.assertion(request.options.challenge, claims.userId, 5) };
    const responses = await Promise.all([post('login/verify', body), post('login/verify', body)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 401]);
    const next = await loginRequest();
    expect((await post('login/verify', { challengeId: next.challengeId, response: authenticator.assertion(next.options.challenge, claims.userId, 4) })).status).toBe(401);
  });

  it('denies an expired challenge', async () => {
    const { authenticator, claims } = await bootstrap();
    vi.useFakeTimers();
    try {
      const request = await loginRequest();
      vi.advanceTimersByTime(300_001);
      expect((await post('login/verify', { challengeId: request.challengeId, response: authenticator.assertion(request.options.challenge, claims.userId) })).status).toBe(401);
    } finally { vi.useRealTimers(); }
  });

  it('does not permit caller-selected households or roles at login', async () => {
    const { authenticator, claims } = await bootstrap();
    const [{ id }] = await sql`INSERT INTO households (name) VALUES ('Other home') RETURNING id`;
    const request = await loginRequest();
    expect((await post('login/verify', { challengeId: request.challengeId, householdId: id, role: 'admin', response: authenticator.assertion(request.options.challenge, claims.userId) })).status).toBe(401);
  });

  it('binds new credential enrollment to the authenticated account and operation', async () => {
    const { session } = await bootstrap();
    const options = await post('register/options', {}, auth(session.sessionToken));
    expect(options.status).toBe(200);
    const request = await options.json();
    const key = new TestAuthenticator();
    const response = key.registration(request.options.challenge);
    expect((await post('login/verify', { challengeId: request.challengeId, response })).status).toBe(401);
    expect((await post('register/verify', { challengeId: request.challengeId, response }, auth(session.sessionToken))).status).toBe(200);
    expect((await post('register/verify', { challengeId: request.challengeId, response }, auth(session.sessionToken))).status).toBe(401);
    expect((await sql`SELECT count(*)::int AS count FROM auth_credentials`)[0].count).toBe(2);
  });

  it('rotates persisted refresh credentials once and persists logout despite a fresh cache', async () => {
    const { session } = await bootstrap();
    const renew = () => app.request('/api/v1/auth/refresh', { method: 'POST', headers: { ...jsonHeaders, ...auth(session.sessionToken) }, body: JSON.stringify({ refreshToken: session.refreshToken }) });
    const results = await Promise.all([renew(), renew()]);
    expect(results.map(response => response.status).sort()).toEqual([200, 401]);
    const renewed = await results.find(response => response.status === 200)!.json();
    expect((await app.request('/api/v1/auth/logout', { method: 'POST', headers: auth(renewed.sessionToken) })).status).toBe(204);
    app = createApp({ jwtSecret, authCache: new InMemoryCacheClient(), identityRepository: repository });
    expect((await app.request('/api/v1/auth/me', { headers: auth(renewed.sessionToken) })).status).toBe(401);
    expect((await app.request('/api/v1/auth/refresh', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ refreshToken: renewed.refreshToken }) })).status).toBe(401);
  });

  it('denies stale roles and revoked membership on each request', async () => {
    const { session, claims } = await bootstrap();
    await sql`UPDATE household_members SET role = 'senior' WHERE user_id = ${claims.userId}`;
    expect((await app.request('/api/v1/auth/me', { headers: auth(session.sessionToken) })).status).toBe(401);
    await sql`UPDATE household_members SET role = 'admin', revoked_at = now() WHERE user_id = ${claims.userId}`;
    expect((await app.request('/api/v1/auth/me', { headers: auth(session.sessionToken) })).status).toBe(401);
  });

  it('does not let a caller promote the persisted role in a valid login', async () => {
    const { authenticator, claims } = await bootstrap();
    await sql`UPDATE household_members SET role = 'senior' WHERE user_id = ${claims.userId}`;
    const request = await loginRequest();
    const response = await post('login/verify', { challengeId: request.challengeId, role: 'admin', response: authenticator.assertion(request.options.challenge, claims.userId) });
    expect(response.status).toBe(200);
    expect((await response.json()).role).toBe('senior');
  });

  it('refuses revoked credentials at the API and refresh boundaries', async () => {
    const { authenticator, claims, session } = await bootstrap();
    await sql`UPDATE auth_credentials SET revoked_at = now() WHERE user_id = ${claims.userId}`;
    expect((await app.request('/api/v1/auth/me', { headers: auth(session.sessionToken) })).status).toBe(401);
    const request = await loginRequest();
    expect((await post('login/verify', { challengeId: request.challengeId, response: authenticator.assertion(request.options.challenge, claims.userId) })).status).toBe(401);
    expect((await app.request('/api/v1/auth/refresh', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ refreshToken: session.refreshToken }) })).status).toBe(401);
  });

  it('binds credential enrollment challenges to one logical device session', async () => {
    const { authenticator, session, claims } = await bootstrap();
    const registration = await (await post('register/options', {}, auth(session.sessionToken))).json();
    const login = await loginRequest();
    const other = await (await post('login/verify', { challengeId: login.challengeId, response: authenticator.assertion(login.options.challenge, claims.userId) })).json();
    const body = { challengeId: registration.challengeId, response: new TestAuthenticator().registration(registration.options.challenge) };
    expect((await post('register/verify', body, auth(other.sessionToken))).status).toBe(401);
    expect((await post('register/verify', body, auth(session.sessionToken))).status).toBe(200);
  });

  it('expires persisted sessions even when their access token has not expired', async () => {
    const { session } = await bootstrap();
    await sql`UPDATE auth_sessions SET expires_at = now() - interval '1 second'`;
    expect((await app.request('/api/v1/auth/me', { headers: auth(session.sessionToken) })).status).toBe(401);
    expect((await app.request('/api/v1/auth/refresh', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ refreshToken: session.refreshToken }) })).status).toBe(401);
  });

  it('rechecks persisted session revocation before delivering an SSE invalidation', async () => {
    const { session, claims } = await bootstrap();
    const response = await app.request('/api/v1/realtime/stream', { headers: auth(session.sessionToken) });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      await reader.read();
      await sql`UPDATE auth_sessions SET revoked_at = now() WHERE id = ${claims.accountSessionId!}`;
      await pubsub.publishInvalidation(claims.householdId, 1);
      expect((await reader.read()).done).toBe(true);
    } finally { await reader.cancel(); }
  });

});
