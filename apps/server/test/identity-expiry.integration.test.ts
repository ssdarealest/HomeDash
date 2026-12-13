import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { PostgresIdentityRepository, type AccountSession, type SessionPayload } from '@homedash/server-runtime';
import { runMigrations } from '@homedash/server-schema/migrate';
import { createRestrictedPool } from './fixtures/restricted-identity';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

describe.skipIf(!databaseUrl)('Identity authority at access-token expiry', () => {
  const database = `hd_identity_expiry_${crypto.randomUUID().replaceAll('-', '')}`;
  let admin: ReturnType<typeof postgres>;
  let ownerSql: ReturnType<typeof postgres>;
  let blockerSql: ReturnType<typeof postgres>;
  let restricted: Awaited<ReturnType<typeof createRestrictedPool>>;
  let repository: PostgresIdentityRepository;
  let owner: AccountSession;
  let payload: SessionPayload;

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    await runMigrations(url.toString());
    ownerSql = postgres(url.toString(), { max: 5, onnotice: () => {} });
    blockerSql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    restricted = await createRestrictedPool(url.toString());
    repository = new PostgresIdentityRepository(restricted.sql);
  }, 30_000);

  beforeEach(async () => {
    await ownerSql`TRUNCATE households,users CASCADE`;
    const userId = crypto.randomUUID();
    owner = (await repository.bootstrap({ userId, fullName: 'Owner', householdName: 'Expiry home' }, {
      id: 'expiry-credential', userId, publicKey: 'fixture-key', counter: 0,
      transports: [], deviceType: 'singleDevice', backedUp: false,
    }, digest('owner-refresh'), new Date(Date.now() + 86400_000)))!;
    payload = { userId, householdId: owner.householdId, memberId: owner.memberId, role: owner.role,
      accountSessionId: owner.id, exp: Math.floor(Date.now() / 1000) + 900 };
  });

  afterAll(async () => {
    await restricted?.close(); await blockerSql?.end(); await ownerSql?.end();
    if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
  });

  it.each(['missing', 'expired'] as const)('rejects %s access expiry for account authorization and registration', async state => {
    const exp = state === 'missing' ? undefined : Math.floor(Date.now() / 1000) - 1;
    const claims = { ...payload, exp };
    expect(await repository.authorize(claims)).toBe(false);
    expect(await repository.registerCredential(claims, { id: 'rejected-key', userId: owner.userId,
      publicKey: 'fixture-key', counter: 0, transports: [], deviceType: 'singleDevice', backedUp: false })).toBe(false);
    expect((await ownerSql`SELECT count(*)::int AS count FROM auth_credentials`)[0].count).toBe(1);
  });

  async function waitForAuthLock() {
    const role = new URL(restricted.url).username;
    for (let attempt = 0; attempt < 200; attempt++) {
      const [row] = await admin`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE datname=${database} AND usename=${role} AND wait_event_type='Lock') AS waiting`;
      if (row.waiting) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Authentication operation did not wait for the fixture row lock.');
  }

  async function expireWhileBlocked<T>(block: (tx: postgres.TransactionSql) => Promise<unknown>, operation: (claims: SessionPayload) => Promise<T>) {
    let ready!: () => void; const acquired = new Promise<void>(resolve => { ready = resolve; });
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    const blocker = blockerSql.begin(async tx => { await block(tx); ready(); await held; });
    await acquired;
    const exp = Math.ceil(Date.now() / 1000) + 1;
    const pending = operation({ ...payload, exp });
    try {
      await waitForAuthLock();
      await ownerSql`SELECT pg_sleep(GREATEST(0,${exp}::double precision - extract(epoch FROM clock_timestamp())) + 0.02)`;
    } finally { release(); await blocker; }
    return pending;
  }

  it('does not issue an invitation when the actor token expires behind a patient lock', async () => {
    const result = await expireWhileBlocked(
      tx => tx`SELECT id FROM household_members WHERE id=${owner.memberId} FOR UPDATE`,
      claims => repository.inviteCaregiver(claims, digest('queued-invite'), {
        patientMemberId: owner.memberId, caregiverName: 'Guest', ttlHours: 1, allowedActions: ['read'],
      }),
    );
    expect(result).toBeNull();
    expect((await ownerSql`SELECT count(*)::int AS count FROM caregiver_invitations`)[0].count).toBe(0);
  });

  it.each(['grant', 'member'] as const)('does not revoke an invitation or guest after its actor token expires behind a %s lock', async locked => {
    const invitation = (await repository.inviteCaregiver(payload, digest('invite'), {
      patientMemberId: owner.memberId, caregiverName: 'Guest', ttlHours: 1, allowedActions: ['read'],
    }))!;
    const guest = (await repository.consumeCaregiver(digest('invite'), digest('guest-refresh')))!;
    const result = await expireWhileBlocked(
      tx => locked === 'grant' ? tx`SELECT id FROM caregiver_sessions WHERE id=${guest.id} FOR UPDATE`
        : tx`SELECT id FROM household_members WHERE id=${guest.memberId} FOR UPDATE`,
      claims => repository.revokeCaregiverInvitation(claims, invitation.id),
    );
    expect(result).toBe(false);
    expect((await ownerSql`SELECT revoked_at FROM caregiver_invitations WHERE id=${invitation.id}`)[0].revoked_at).toBeNull();
    expect((await ownerSql`SELECT revoked_at FROM caregiver_sessions WHERE id=${guest.id}`)[0].revoked_at).toBeNull();
    expect((await ownerSql`SELECT revoked_at FROM household_members WHERE id=${guest.memberId}`)[0].revoked_at).toBeNull();
  });
});
