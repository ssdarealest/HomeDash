import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { PostgresIdentityRepository, InMemoryCacheClient, HealthService, signSessionJwt, verifySessionJwt } from '@homedash/server-runtime';
import { runMigrations } from '@homedash/server-schema/migrate';
import { createApp } from '../src/app';
import { createRestrictedPool } from './fixtures/restricted-identity';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
describe.skipIf(!databaseUrl)('Persisted caregiver invitations and sessions', () => {
  const jwtSecret = 'persisted-caregiver-lifecycle-fixture-secret';
  const database = `hd_caregiver_${crypto.randomUUID().replaceAll('-', '')}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let replicaSql: ReturnType<typeof postgres>;
  let authSql: ReturnType<typeof postgres>;
  let authReplicaSql: ReturnType<typeof postgres>;
  let restricted: Awaited<ReturnType<typeof createRestrictedPool>>;
  let restrictedReplica: Awaited<ReturnType<typeof createRestrictedPool>>;
  let repository: PostgresIdentityRepository;
  let apps: ReturnType<typeof createApp>[];
  let service: HealthService;
  let owner: NonNullable<Awaited<ReturnType<PostgresIdentityRepository['bootstrap']>>>;
  let adminToken: string;
  let patient: string;
  let foreignPatient: string;
  let foreignHousehold: string;
  const jsonHeaders = { 'Content-Type': 'application/json' };
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const post = (path: string, body: unknown, token?: string, replica = 0) => apps[replica].request(`/api/v1/auth/${path}`, {
    method: 'POST', headers: { ...jsonHeaders, ...(token ? auth(token) : {}) }, body: JSON.stringify(body),
  });
  const invite = (overrides = {}) => post('caregiver/invite', { patientMemberId: patient, caregiverName: 'Caregiver', ttlHours: 8, ...overrides }, adminToken);
  const consume = (token: string, replica = 0, extra = {}) => post('caregiver/consume', { token, ...extra }, undefined, replica);
  const me = (token: string, replica = 0) => apps[replica].request('/api/v1/auth/me', { headers: auth(token) });

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    await runMigrations(url.toString());
    sql = postgres(url.toString(), { max: 5 });
    replicaSql = postgres(url.toString(), { max: 5 });
    restricted = await createRestrictedPool(url.toString());
    restrictedReplica = await createRestrictedPool(url.toString());
    authSql = restricted.sql; authReplicaSql = restrictedReplica.sql;
    repository = new PostgresIdentityRepository(authSql);
  }, 30_000);
  beforeEach(async () => {
    await sql`DELETE FROM households`; await sql`DELETE FROM users`;
    const userId = crypto.randomUUID();
    owner = (await repository.bootstrap({ userId, fullName: 'Owner', householdName: 'Home' }, {
      id: 'fixture-public-credential', userId, publicKey: 'fixture-public-key', counter: 0,
      transports: [], deviceType: 'singleDevice', backedUp: false,
    }, digest(crypto.randomUUID()), new Date(Date.now() + 7 * 86400_000)))!;
    adminToken = await signSessionJwt({ userId, householdId: owner.householdId, role: 'admin', accountSessionId: owner.id, memberId: owner.memberId }, jwtSecret);
    const [person] = await sql`INSERT INTO users (full_name) VALUES ('Patient') RETURNING id`;
    const [member] = await sql`INSERT INTO household_members (household_id,user_id,role) VALUES (${owner.householdId},${person.id},'senior') RETURNING id`;
    patient = member.id;
    const [home] = await sql`INSERT INTO households (name) VALUES ('Other household') RETURNING id`; foreignHousehold = home.id;
    const [other] = await sql`INSERT INTO users (full_name) VALUES ('Other patient') RETURNING id`;
    const [foreign] = await sql`INSERT INTO household_members (household_id,user_id,role) VALUES (${home.id},${other.id},'senior') RETURNING id`; foreignPatient = foreign.id;
    service = new HealthService();
    apps = [authSql, authReplicaSql].map(client => createApp({ jwtSecret, identityRepository: new PostgresIdentityRepository(client), authCache: new InMemoryCacheClient(), healthService: service }));
  });
  afterAll(async () => {
    await Promise.all([restricted?.close(), restrictedReplica?.close()]);
    await replicaSql?.end(); await sql?.end();
    if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
  });

  it.each(['foreign', 'revoked', 'expired', 'guest'])('does not issue an invitation for a %s patient membership', async state => {
    if (state === 'revoked') await sql`UPDATE household_members SET revoked_at = now() WHERE id = ${patient}`;
    if (state === 'expired') await sql`UPDATE household_members SET valid_until = now() - interval '1 second' WHERE id = ${patient}`;
    if (state === 'guest') await sql`UPDATE household_members SET role = 'caregiver_guest' WHERE id = ${patient}`;
    expect((await invite({ patientMemberId: state === 'foreign' ? foreignPatient : patient })).status).toBe(403);
  });

  it('stores only an opaque invitation digest and returns a revocation identity', async () => {
    const response = await invite(); expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.token).toMatch(/^[a-f0-9]{64}$/);
    expect(body.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(body.allowedActions).toEqual(['read']);
    const [row] = await sql`SELECT * FROM caregiver_invitations WHERE id = ${body.id}`;
    expect(row.token_hash).toBe(digest(body.token));
    expect(JSON.stringify(row)).not.toContain(body.token);
  });

  it('rechecks patient membership when consuming an already-issued invitation', async () => {
    const body = await (await invite()).json();
    await sql`UPDATE household_members SET revoked_at = now() WHERE id = ${patient}`;
    expect((await consume(body.token)).status).toBe(401);
  });

  it('supports admin revocation before consumption', async () => {
    const body = await (await invite()).json();
    expect(body.id).toEqual(expect.any(String));
    expect((await post(`caregiver/invitations/${body.id}/revoke`, {}, adminToken)).status).toBe(204);
    expect((await consume(body.token)).status).toBe(401);
  });

  it('consumes once across independent repositories and persists a real guest identity', async () => {
    const body = await (await invite()).json();
    const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => consume(body.token, i % 2)));
    expect(responses.map(response => response.status).filter(status => status === 200)).toHaveLength(1);
    const issued = await responses.find(response => response.status === 200)!.json();
    const claims = (await verifySessionJwt(issued.sessionToken, jwtSecret))!;
    expect(claims).toMatchObject({ householdId: owner.householdId, patientMemberId: patient, caregiverActions: ['read'] });
    const [member] = await sql`SELECT m.*,u.full_name FROM household_members m JOIN users u ON u.id=m.user_id WHERE m.user_id=${claims.userId}`;
    expect(member).toMatchObject({ id: claims.memberId, role: 'caregiver_guest', household_id: owner.householdId, full_name: 'Caregiver' });
    expect((await me(issued.sessionToken, 1)).status).toBe(200);
    expect((await sql`SELECT count(*)::int AS count FROM caregiver_sessions`)[0].count).toBe(1);
  });
  async function issued(overrides = {}) {
    const response = await invite(overrides); expect(response.status).toBe(200);
    const invitation = await response.json();
    const consumed = await consume(invitation.token); expect(consumed.status).toBe(200);
    const session = await consumed.json();
    return { ...session, invitation, claims: (await verifySessionJwt(session.sessionToken, jwtSecret))! };
  }
  const refresh = (token: string, replica = 0, bearer?: string) => post('refresh', { refreshToken: token }, bearer, replica);
  const healthPost = (path: string, body: unknown, token: string) => apps[0].request(`/api/v1/health/${path}`, { method: 'POST', headers: { ...jsonHeaders, ...auth(token) }, body: JSON.stringify(body) });
  const medication = () => service.createMedication({ householdId: owner.householdId, patientMemberId: patient, name: 'Fixture', dosage: '1', scheduleCron: '*', remainingPills: 10 });

  it('defaults to read-only and does not permit role-wide dose or vital writes', async () => {
    const grant = await issued(); const med = await medication();
    const read = await apps[0].request('/api/v1/health/medications', { headers: auth(grant.sessionToken) });
    expect(read.status).toBe(200); expect(await read.json()).toHaveLength(1);
    expect((await healthPost(`medications/${med.id}/take`, {}, grant.sessionToken)).status).toBe(403);
    expect((await healthPost('vitals', { householdId: owner.householdId, memberId: patient, vitalType: 'heart_rate', valuePrimary: 70, unit: 'bpm' }, grant.sessionToken)).status).toBe(403);
    expect(med.remainingPills).toBe(10);
    expect(await service.getMedicationLogs(owner.householdId)).toHaveLength(0);
    expect(await service.getVitals(owner.householdId)).toHaveLength(0);
  });

  it('enforces explicitly granted actions and records the persisted member identity', async () => {
    const grant = await issued({ allowedActions: ['read', 'record-dose', 'record-vitals'] }); const med = await medication();
    const dose = await healthPost(`medications/${med.id}/take`, {}, grant.sessionToken);
    expect(dose.status).toBe(200); expect((await dose.json()).log.recordedByMemberId).toBe(grant.claims.memberId);
    expect((await healthPost('vitals', { householdId: owner.householdId, memberId: patient, vitalType: 'heart_rate', valuePrimary: 70, unit: 'bpm' }, grant.sessionToken)).status).toBe(201);
    expect((await healthPost(`medications/${med.id}/snooze`, { snoozeMinutes: 15 }, grant.sessionToken)).status).toBe(200);
  });

  it('ignores consume-time patient, role, household and action substitutions', async () => {
    const invitation = await (await invite()).json();
    const response = await consume(invitation.token, 1, { patientMemberId: foreignPatient, householdId: foreignHousehold, role: 'admin', allowedActions: ['read', 'record-dose'] });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect((await verifySessionJwt(body.sessionToken, jwtSecret))).toMatchObject({ role: 'caregiver_guest', patientMemberId: patient, householdId: owner.householdId, caregiverActions: ['read'] });
  });

  it('rotates hashed refresh credentials once across replicas without extending the deadline', async () => {
    const grant = await issued();
    const expiredAccess = await signSessionJwt(grant.claims, jwtSecret, -1);
    expect((await me(expiredAccess)).status).toBe(401);
    const responses = await Promise.all([refresh(grant.refreshToken, 0, expiredAccess), refresh(grant.refreshToken, 1, expiredAccess)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 401]);
    const renewed = await responses.find(response => response.status === 200)!.json();
    expect(renewed.refreshExpiresAt).toBe(grant.refreshExpiresAt);
    expect(renewed.refreshToken).not.toBe(grant.refreshToken);
    expect((await refresh(grant.refreshToken)).status).toBe(401);
    expect((await me(renewed.sessionToken, 1)).status).toBe(200);
    const [stored] = await sql`SELECT * FROM caregiver_sessions WHERE id=${grant.claims.grantId!}`;
    expect(stored.refresh_hash).toBe(digest(renewed.refreshToken));
    expect(JSON.stringify(stored)).not.toContain(renewed.refreshToken);
  });

  it('persists logout and guest membership revocation despite server/cache reconstruction', async () => {
    const grant = await issued();
    expect((await post('logout', {}, grant.sessionToken)).status).toBe(204);
    apps[1] = createApp({ jwtSecret, identityRepository: new PostgresIdentityRepository(authReplicaSql), authCache: new InMemoryCacheClient() });
    expect((await me(grant.sessionToken, 1)).status).toBe(401);
    expect((await refresh(grant.refreshToken, 1)).status).toBe(401);
    expect((await consume(grant.invitation.token, 1)).status).toBe(401);
    expect((await sql`SELECT revoked_at FROM household_members WHERE id=${grant.claims.memberId!}`)[0].revoked_at).not.toBeNull();
  });

  it('revokes consumed grants and all refresh credentials when the admin revokes the invitation', async () => {
    const grant = await issued();
    expect((await post(`caregiver/invitations/${grant.invitation.id}/revoke`, {}, adminToken, 1)).status).toBe(204);
    expect((await post(`caregiver/invitations/${grant.invitation.id}/revoke`, {}, adminToken)).status).toBe(204);
    expect((await me(grant.sessionToken)).status).toBe(401);
    expect((await refresh(grant.refreshToken)).status).toBe(401);
  });

  it('does not leave a usable renewed grant after concurrent admin revocation', async () => {
    const grant = await issued();
    const [renewed, revoked] = await Promise.all([refresh(grant.refreshToken), post(`caregiver/invitations/${grant.invitation.id}/revoke`, {}, adminToken, 1)]);
    expect(revoked.status).toBe(204); expect([200, 401]).toContain(renewed.status);
    if (renewed.status === 200) {
      const response = await renewed.json();
      expect((await me(response.sessionToken, 1)).status).toBe(401);
      expect((await refresh(response.refreshToken, 1)).status).toBe(401);
    }
    expect((await me(grant.sessionToken)).status).toBe(401);
  });

  it.each(['patient-revoked', 'patient-expired', 'inviter-revoked', 'inviter-demoted', 'guest-revoked', 'guest-expired', 'guest-promoted', 'session-expired', 'invitation-expired'])('denies access and refresh after %s', async state => {
    const grant = await issued();
    if (state === 'patient-revoked') await sql`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${patient}`;
    if (state === 'patient-expired') await sql`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${patient}`;
    if (state === 'inviter-revoked') await sql`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${owner.memberId}`;
    if (state === 'inviter-demoted') await sql`UPDATE household_members SET role='senior' WHERE id=${owner.memberId}`;
    if (state === 'guest-revoked') await sql`UPDATE household_members SET revoked_at=clock_timestamp() WHERE id=${grant.claims.memberId!}`;
    if (state === 'guest-expired') await sql`UPDATE household_members SET valid_until=clock_timestamp()-interval '1 second' WHERE id=${grant.claims.memberId!}`;
    if (state === 'guest-promoted') await sql`UPDATE household_members SET role='admin' WHERE id=${grant.claims.memberId!}`;
    if (state === 'session-expired') await sql`UPDATE caregiver_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${grant.claims.grantId!}`;
    if (state === 'invitation-expired') await sql`UPDATE caregiver_invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${grant.invitation.id}`;
    expect((await me(grant.sessionToken, 1)).status).toBe(401);
    expect((await refresh(grant.refreshToken)).status).toBe(401);
    expect((await consume(grant.invitation.token)).status).toBe(401);
  });

  it('caps invitation, guest membership and JWT deadlines at the earliest current membership expiry', async () => {
    await sql`UPDATE household_members SET valid_until=clock_timestamp()+interval '2 minutes' WHERE id=${patient}`;
    await sql`UPDATE household_members SET valid_until=clock_timestamp()+interval '1 minute' WHERE id=${owner.memberId}`;
    const grant = await issued();
    const deadline = new Date(grant.refreshExpiresAt).getTime();
    expect(deadline).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(deadline).toBeGreaterThan(Date.now());
    expect(grant.claims.exp! * 1000).toBeLessThanOrEqual(deadline);
    expect(new Date(grant.invitation.expiresAt).getTime()).toBe(deadline);
    const [member] = await sql`SELECT valid_until FROM household_members WHERE id=${grant.claims.memberId!}`;
    expect(member.valid_until.getTime()).toBe(deadline);
  });

  it('invalidates stale action claims and refreshes into the narrowed persisted permissions', async () => {
    const grant = await issued({ allowedActions: ['read', 'record-dose'] });
    await sql`UPDATE caregiver_invitations SET allowed_actions='["read"]'::jsonb WHERE id=${grant.invitation.id}`;
    expect((await me(grant.sessionToken)).status).toBe(401);
    const response = await refresh(grant.refreshToken); expect(response.status).toBe(200);
    const renewed = await response.json(); expect(renewed.allowedActions).toEqual(['read']);
    const med = await medication();
    expect((await healthPost(`medications/${med.id}/take`, {}, renewed.sessionToken)).status).toBe(403);
    expect(med.remainingPills).toBe(10);
  });

  it('authenticates consumption with its own invitation even when common headers carry an expired bearer', async () => {
    const invitation = await (await invite()).json();
    const expired = await signSessionJwt({ userId: owner.userId, householdId: owner.householdId, role: 'admin', accountSessionId: owner.id }, jwtSecret, -1);
    expect((await me(expired)).status).toBe(401);
    const response = await post('caregiver/consume', { token: invitation.token }, expired, 1);
    expect(response.status).toBe(200);
    expect((await me((await response.json()).sessionToken)).status).toBe(200);
  });

  it('returns identical errors for unknown, expired, revoked, legacy and consumed invitations', async () => {
    const used = await issued();
    const expired = await (await invite()).json();
    await sql`UPDATE caregiver_invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${expired.id}`;
    const revoked = await (await invite()).json(); await post(`caregiver/invitations/${revoked.id}/revoke`, {}, adminToken);
    const tokens = [crypto.randomUUID().replaceAll('-', '').repeat(2), expired.token, revoked.token, 'legacy.signed.token', used.invitation.token];
    for (const token of tokens) {
      const response = await consume(token, 1);
      expect(response.status).toBe(401); expect(await response.json()).toEqual({ error: 'Invalid or expired invitation' });
    }
  });

  it.each([['read', 'manage-medication'], ['read', 'read'], ['record-dose'], []])('rejects invalid action scope %j', async (...actions) => {
    // it.each passes array rows as positional arguments.
    expect((await invite({ allowedActions: actions })).status).toBe(400);
  });

  it('keeps listing and revocation within the current admin household and excludes credentials', async () => {
    const grant = await issued();
    const response = await apps[0].request('/api/v1/auth/caregiver/invitations', { headers: auth(adminToken) });
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
    const rows = await response.json(); expect(rows).toHaveLength(1); expect(rows[0].id).toBe(grant.invitation.id);
    expect(JSON.stringify(rows)).not.toContain(grant.invitation.token);
    expect(JSON.stringify(rows)).not.toContain(digest(grant.invitation.token));
    const [member] = await sql`INSERT INTO household_members (household_id,user_id,role) VALUES (${foreignHousehold},${owner.userId},'admin') RETURNING id`;
    const [other] = await sql`INSERT INTO auth_sessions (user_id,household_id,member_id,credential_id,refresh_hash,expires_at)
      VALUES (${owner.userId},${foreignHousehold},${member.id},${owner.credentialId},${digest(crypto.randomUUID())},clock_timestamp()+interval '1 hour') RETURNING id`;
    const token = await signSessionJwt({ userId: owner.userId, householdId: foreignHousehold, role: 'admin', accountSessionId: other.id }, jwtSecret);
    expect(await (await apps[1].request('/api/v1/auth/caregiver/invitations', { headers: auth(token) })).json()).toEqual([]);
    expect((await post(`caregiver/invitations/${grant.invitation.id}/revoke`, {}, token, 1)).status).toBe(404);
    expect((await me(grant.sessionToken)).status).toBe(200);
  });

  it('enforces household ownership with direct SQL foreign keys', async () => {
    await expect(sql`INSERT INTO caregiver_invitations (token_hash,household_id,patient_member_id,inviter_member_id,caregiver_name,expires_at)
      VALUES (${digest(crypto.randomUUID())},${owner.householdId},${foreignPatient},${owner.memberId},'Fixture',clock_timestamp()+interval '1 hour')`).rejects.toMatchObject({ code: '23503' });
    const invitation = await (await invite()).json();
    const [foreign] = await sql`SELECT user_id FROM household_members WHERE id=${foreignPatient}`;
    await expect(sql`INSERT INTO caregiver_sessions (invitation_id,user_id,member_id,household_id,refresh_hash,expires_at)
      VALUES (${invitation.id},${foreign.user_id},${foreignPatient},${owner.householdId},${digest(crypto.randomUUID())},clock_timestamp()+interval '1 hour')`).rejects.toMatchObject({ code: '23503' });
    await expect(sql`INSERT INTO caregiver_sessions (invitation_id,user_id,member_id,household_id,refresh_hash,expires_at)
      VALUES (${invitation.id},${foreign.user_id},${foreignPatient},${foreignHousehold},${digest(crypto.randomUUID())},clock_timestamp()+interval '1 hour')`).rejects.toMatchObject({ code: '23503' });
  });
  it('leaves no usable grant after consume races with admin revocation', async () => {
    const invitation = await (await invite()).json();
    const [consumed, revoked] = await Promise.all([consume(invitation.token), post(`caregiver/invitations/${invitation.id}/revoke`, {}, adminToken, 1)]);
    expect(revoked.status).toBe(204); expect([200, 401]).toContain(consumed.status);
    if (consumed.status === 200) {
      const grant = await consumed.json();
      expect((await me(grant.sessionToken, 1)).status).toBe(401);
      expect((await refresh(grant.refreshToken, 1)).status).toBe(401);
    }
    expect((await consume(invitation.token, 1)).status).toBe(401);
  });

  it('does not leave an active refresh result after concurrent logout', async () => {
    const grant = await issued();
    const [renewed, loggedOut] = await Promise.all([refresh(grant.refreshToken), post('logout', {}, grant.sessionToken, 1)]);
    expect(loggedOut.status).toBe(204); expect([200, 401]).toContain(renewed.status);
    if (renewed.status === 200) {
      const response = await renewed.json();
      expect((await me(response.sessionToken)).status).toBe(401);
      expect((await refresh(response.refreshToken)).status).toBe(401);
    }
    expect((await me(grant.sessionToken, 1)).status).toBe(401);
  });

  it('rolls back guest identity and consumption if session insertion fails, then allows a retry', async () => {
    const invitation = await (await invite()).json();
    await sql.unsafe(`CREATE FUNCTION fixture_reject_guest_session() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture insert failure'; END $$`);
    await sql.unsafe(`CREATE TRIGGER fixture_reject_guest_session BEFORE INSERT ON caregiver_sessions FOR EACH ROW EXECUTE FUNCTION fixture_reject_guest_session()`);
    // Suppress the expected infrastructure error's default stack logging only.
    apps[0].onError((_error, c) => c.json({ error: 'Fixture failure' }, 500));
    try {
      expect((await consume(invitation.token)).status).toBe(500);
      expect((await sql`SELECT consumed_at FROM caregiver_invitations WHERE id=${invitation.id}`)[0].consumed_at).toBeNull();
      expect((await sql`SELECT count(*)::int AS count FROM users WHERE full_name='Caregiver'`)[0].count).toBe(0);
      expect((await sql`SELECT count(*)::int AS count FROM household_members WHERE role='caregiver_guest'`)[0].count).toBe(0);
      expect((await sql`SELECT count(*)::int AS count FROM caregiver_sessions`)[0].count).toBe(0);
    } finally {
      await sql.unsafe('DROP TRIGGER fixture_reject_guest_session ON caregiver_sessions');
      await sql.unsafe('DROP FUNCTION fixture_reject_guest_session()');
    }
    expect((await consume(invitation.token, 1)).status).toBe(200);
  });

  it('denies invitation management to a persisted non-admin account', async () => {
    const invitation = await (await invite()).json();
    await sql`UPDATE household_members SET role='senior' WHERE id=${owner.memberId}`;
    const token = await signSessionJwt({ userId: owner.userId, memberId: owner.memberId, householdId: owner.householdId, role: 'senior', accountSessionId: owner.id }, jwtSecret);
    expect((await me(token)).status).toBe(200);
    expect((await apps[0].request('/api/v1/auth/caregiver/invitations', { headers: auth(token) })).status).toBe(403);
    expect((await post(`caregiver/invitations/${invitation.id}/revoke`, {}, token)).status).toBe(403);
    expect((await post('caregiver/invite', { patientMemberId: patient, caregiverName: 'Another' }, token)).status).toBe(403);
    expect((await sql`SELECT revoked_at FROM caregiver_invitations WHERE id=${invitation.id}`)[0].revoked_at).toBeNull();
  });

  it('keeps new authentication tables default-deny for a non-owner role with SELECT privileges', async () => {
    await issued();
    const role = `hd_auth_reader_${crypto.randomUUID().replaceAll('-', '')}`;
    const rollback = new Error('rollback fixture role and privileges');
    try {
      await sql.begin(async tx => {
        await tx.unsafe(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
        await tx.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await tx.unsafe(`GRANT SELECT ON auth_credentials,auth_sessions,caregiver_invitations,caregiver_sessions TO ${role}`);
        await tx.unsafe(`SET LOCAL ROLE ${role}`);
        for (const table of ['auth_credentials', 'auth_sessions', 'caregiver_invitations', 'caregiver_sessions']) {
          expect(await tx.unsafe(`SELECT * FROM ${table}`), table).toHaveLength(0);
        }
        throw rollback;
      });
    } catch (error) { if (error !== rollback) throw error; }
  });
});
