import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { PostgresIdentityRepository, type AccountSession, type SessionPayload } from '@homedash/server-runtime';
import { runMigrations } from '@homedash/server-schema/migrate';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const deadline = () => new Date(Date.now() + 86400_000);
const publicOperations = [
  'can_bootstrap', 'account', 'find_credential', 'credentials', 'bootstrap', 'register_credential',
  'login', 'authorize', 'refresh', 'revoke_session', 'list_account_sessions', 'list_account_session_events',
  'revoke_account_session', 'invite_caregiver', 'list_caregiver_invitations', 'consume_caregiver',
  'authorize_caregiver', 'refresh_caregiver', 'revoke_caregiver_session', 'revoke_caregiver_invitation',
].sort();

describe.skipIf(!databaseUrl)('Identity SQL boundary with an authenticator-only login', () => {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const database = `hd_identity_${suffix}`;
  const role = `hd_identity_app_${suffix}`;
  let admin: ReturnType<typeof postgres>;
  let owner: ReturnType<typeof postgres>;
  let client: ReturnType<typeof postgres>;
  let replica: ReturnType<typeof postgres>;
  let ownerUrl: string;
  let clientUrl: string;
  let repository: PostgresIdentityRepository;
  let otherRepository: PostgresIdentityRepository;

  const claims = (value: AccountSession): SessionPayload => ({ userId: value.userId, householdId: value.householdId,
    memberId: value.memberId, role: value.role, accountSessionId: value.id, exp: Math.floor(Date.now() / 1000) + 900 });
  async function bootstrap() {
    const userId = crypto.randomUUID();
    const key = { id: 'boundary-credential', userId, publicKey: 'boundary-private-key-record', counter: 0,
      transports: ['internal'], deviceType: 'multiDevice', backedUp: true };
    const value = await repository.bootstrap({ userId, fullName: 'Owner', householdName: 'Boundary home' },
      key, digest('bootstrap-refresh-secret'), deadline());
    expect(value).not.toBeNull();
    return { value: value!, claims: claims(value!), key };
  }
  async function scopedStatement(payload: SessionPayload, statement: string) {
    return client.begin(async tx => {
      await tx`SELECT set_config('app.current_household_id',${payload.householdId},true),
        set_config('app.current_user_id',${payload.userId},true),set_config('app.current_member_id',${payload.memberId!},true),
        set_config('app.current_user_role',${payload.role},true),set_config('app.session_expires_at',${deadline().toISOString()},true)`;
      return tx.unsafe(statement);
    });
  }

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(databaseUrl!); url.pathname = `/${database}`; ownerUrl = url.toString();
    await runMigrations(ownerUrl);
    owner = postgres(ownerUrl, { max: 1, onnotice: () => {} });
    const password = crypto.randomUUID().replaceAll('-', '').repeat(2);
    await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' INHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    // This is the entire application grant. Do not give the fixture table privileges.
    await admin.unsafe(`GRANT homedash_authenticator TO ${role}`);
    url.username = role; url.password = password; clientUrl = url.toString();
    client = postgres(clientUrl, { max: 1, onnotice: () => {} });
    replica = postgres(clientUrl, { max: 1, onnotice: () => {} });
    repository = new PostgresIdentityRepository(client);
    otherRepository = new PostgresIdentityRepository(replica);
  }, 30_000);

  beforeEach(async () => { await owner`TRUNCATE households, users CASCADE`; });
  afterAll(async () => {
    await Promise.all([client?.end(), replica?.end(), owner?.end()]);
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });

  it('grants only the fixed API to a non-owner login and keeps its executor constrained', async () => {
    const [identity] = await client`SELECT current_user AS name,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole
      FROM pg_roles WHERE rolname=current_user`;
    expect(identity).toEqual({ name: role, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false });
    const roles = await owner`SELECT rolname,rolcanlogin,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole
      FROM pg_roles WHERE rolname IN ('homedash_authenticator','homedash_auth_executor','homedash_runtime') ORDER BY rolname`;
    expect(roles).toHaveLength(3);
    for (const value of roles) expect(value).toMatchObject({ rolcanlogin: false, rolsuper: false,
      rolbypassrls: false, rolcreatedb: false, rolcreaterole: false });
    const [memberships] = await client`SELECT pg_has_role(current_user,'homedash_authenticator','MEMBER') AS authenticator,
      pg_has_role(current_user,'homedash_auth_executor','MEMBER') AS executor,
      pg_has_role(current_user,'homedash_runtime','MEMBER') AS runtime`;
    expect(memberships).toEqual({ authenticator: true, executor: false, runtime: false });
    await expect(client.unsafe('SET ROLE homedash_auth_executor')).rejects.toMatchObject({ code: '42501' });
    await expect(client.unsafe('SET ROLE homedash_runtime')).rejects.toMatchObject({ code: '42501' });

    const functions = await owner`SELECT p.oid,p.proname,p.prosecdef,p.proconfig,
      pg_get_userbyid(p.proowner) AS owner,pg_get_function_identity_arguments(p.oid) AS arguments,
      has_function_privilege(${role},p.oid,'EXECUTE') AS executable,
      EXISTS(SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
        WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='auth_api' ORDER BY p.proname`;
    expect(functions.map(value => value.proname)).toEqual(publicOperations);
    for (const value of functions) {
      expect(value).toMatchObject({ owner: 'homedash_auth_executor', prosecdef: true, executable: true, public_execute: false });
      expect(value.arguments).toMatch(/(?:^| )jsonb$/);
      expect(value.arguments.split(',')).toHaveLength(1);
      const path = (value.proconfig as string[]).find(setting => setting.startsWith('search_path='));
      expect(path).toBeDefined();
      const schemas = path!.slice('search_path='.length).split(',').map(schema => schema.trim());
      expect(schemas[0]).toBe('pg_catalog');
      expect(schemas).not.toContain('"$user"');
      expect(schemas.at(-1)).toBe('pg_temp');
    }
    const relations = await owner`SELECT c.relname,has_table_privilege(${role},c.oid,
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS accessible,
      pg_get_userbyid(c.relowner) AS owner,c.relrowsecurity,
      has_table_privilege('homedash_auth_executor',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS executor_access
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')`;
    expect(relations.length).toBeGreaterThan(20);
    expect(relations.filter(value => value.accessible)).toEqual([]);
    const executorTables = relations.filter(value => value.executor_access);
    expect(executorTables.map(value => value.relname).sort()).toEqual(['audit_logs','auth_credentials','auth_sessions',
      'caregiver_invitations','caregiver_sessions','household_members','household_modules','households','users']);
    for (const value of executorTables) {
      expect(value.owner).not.toBe('homedash_auth_executor');
      expect(value.relrowsecurity).toBe(true);
    }
  });

  it('denies direct credentials, token digests, domain data and writes even with a forged app scope', async () => {
    const actor = await bootstrap();
    await owner`INSERT INTO grocery_items(household_id,name) VALUES(${actor.value.householdId},'Protected groceries')`;
    const denied = [
      'SELECT public_key FROM public.auth_credentials', 'SELECT refresh_hash FROM public.auth_sessions',
      'SELECT token_hash FROM public.caregiver_invitations', 'SELECT refresh_hash FROM public.caregiver_sessions',
      'SELECT rolpassword FROM pg_catalog.pg_authid', 'SELECT * FROM public.users', 'SELECT * FROM public.households',
      'SELECT * FROM public.household_members', 'SELECT * FROM public.grocery_items', 'SELECT * FROM public.audit_logs',
      "INSERT INTO public.households(name) VALUES('Unauthorized')",
      `INSERT INTO public.grocery_items(household_id,name) VALUES('${actor.value.householdId}','Unauthorized')`,
      'UPDATE public.auth_credentials SET counter=100', 'DELETE FROM public.households', 'TRUNCATE public.auth_sessions',
    ];
    for (const statement of denied) {
      await expect(scopedStatement(actor.claims, statement), statement).rejects.toMatchObject({ code: '42501' });
    }
    expect((await owner`SELECT name FROM grocery_items`).map(value => value.name)).toEqual(['Protected groceries']);
    expect(await repository.authorize(actor.claims)).toBe(true);
  });

  it('denies private helpers and schema DDL, including replacement of an exposed function', async () => {
    const schemas = await owner`SELECT nspname FROM pg_namespace WHERE nspname='auth_api' OR nspname LIKE 'auth_private%'`;
    expect(schemas.length).toBeGreaterThanOrEqual(2);
    for (const { nspname } of [...schemas, { nspname: 'public' }]) {
      const [privilege] = await client`SELECT has_schema_privilege(current_user,${nspname},'CREATE') AS allowed`;
      expect(privilege.allowed, nspname).toBe(false);
      await expect(client.unsafe(`CREATE TABLE ${nspname}.boundary_escape(id integer)`)).rejects.toMatchObject({ code: '42501' });
    }
    const helpers = await owner`SELECT n.nspname,p.proname,has_function_privilege(${role},p.oid,'EXECUTE') AS executable,
      COALESCE((SELECT string_agg('NULL::' || format_type(arg.oid,NULL),',' ORDER BY arg.position)
        FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY arg(oid,position)),'') AS null_arguments
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname LIKE 'auth_private%'`;
    expect(helpers.length).toBeGreaterThan(0);
    for (const helper of helpers) {
      expect(helper.executable, helper.proname).toBe(false);
      await expect(client.unsafe(`SELECT ${helper.nspname}.${helper.proname}(${helper.null_arguments})`)).rejects.toMatchObject({ code: '42501' });
    }
    const [exposed] = await owner`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='auth_api' ORDER BY p.proname LIMIT 1`;
    await expect(client.unsafe(`CREATE OR REPLACE FUNCTION auth_api.${exposed.proname}(jsonb) RETURNS jsonb
      LANGUAGE sql AS 'SELECT NULL::jsonb'`)).rejects.toMatchObject({ code: '42501' });
    await expect(client.unsafe(`DROP FUNCTION auth_api.${exposed.proname}(jsonb)`)).rejects.toMatchObject({ code: '42501' });
  });

  it('supports bootstrap, credentials, login, refresh, session controls and safe audit history through restricted replicas', async () => {
    expect(await repository.canBootstrap()).toBe(true);
    const actor = await bootstrap();
    expect(await otherRepository.canBootstrap()).toBe(false);
    expect(await repository.account(actor.value.userId, actor.value.householdId)).toMatchObject({ userId: actor.value.userId,
      memberId: actor.value.memberId, role: 'admin', fullName: 'Owner' });
    expect(await repository.findCredential(actor.key.id)).toEqual(actor.key);
    expect(await repository.credentials(actor.value.userId)).toEqual([actor.key]);
    const additional = { ...actor.key, id: 'second-boundary-credential' };
    expect(await repository.registerCredential(actor.claims, additional)).toBe(true);
    expect((await otherRepository.credentials(actor.value.userId)).map(key => key.id).sort()).toEqual([actor.key.id, additional.id].sort());
    const login = (await otherRepository.login(actor.key.id, 0, 1, actor.value.householdId, digest('login-refresh-secret'), deadline()))!;
    expect(login).toMatchObject({ userId: actor.value.userId, householdId: actor.value.householdId });
    expect(login.expiresAt).toBeInstanceOf(Date);
    expect(await repository.authorize(claims(login))).toBe(true);
    expect(await repository.refresh(digest('login-refresh-secret'), digest('rotated-refresh-secret'))).toMatchObject({ id: login.id });
    expect(await otherRepository.refresh(digest('login-refresh-secret'), digest('replayed-refresh-secret'))).toBeNull();
    const page = await repository.listAccountSessions(actor.claims, { limit: 25 });
    expect(page).not.toBeTypeOf('string');
    if (typeof page === 'string') throw new Error(page);
    expect(page.sessions.map(value => value.id).sort()).toEqual([actor.value.id, login.id].sort());
    expect(page.sessions.every(value => value.createdAt instanceof Date && value.expiresAt instanceof Date)).toBe(true);
    expect(JSON.stringify(page)).not.toMatch(/credential|private-key|refresh|publicKey|userId|householdId/);
    expect(await otherRepository.revokeAccountSession(actor.claims, login.id)).toBe('revoked');
    expect(await repository.authorize(claims(login))).toBe(false);
    expect(await repository.refresh(digest('rotated-refresh-secret'), digest('revoked-refresh-secret'))).toBeNull();
    const history = await repository.listAccountSessionEvents(actor.claims, login.id, { limit: 25 });
    if (typeof history === 'string') throw new Error(history);
    expect(history.events.map(value => value.action).sort()).toEqual(['auth.session.created','auth.session.refreshed','auth.session.revoked']);
    expect(history.events.every(value => value.createdAt instanceof Date)).toBe(true);
    expect(JSON.stringify(history)).not.toMatch(/credential|private-key|refresh-secret|public_key|refresh_hash/);
    expect(await repository.revokeSession(actor.value.id, actor.value.userId, actor.value.householdId)).toBe(true);
    expect(await otherRepository.authorize(actor.claims)).toBe(false);
    expect((await owner`SELECT action FROM audit_logs WHERE target_id=${actor.value.id} ORDER BY created_at`).map(value => value.action))
      .toEqual(['auth.session.created','auth.session.revoked']);
  });

  it('supports caregiver issue, consume, refresh and both revocation paths through restricted replicas', async () => {
    const actor = await bootstrap();
    const issue = (token: string) => repository.inviteCaregiver(actor.claims, digest(token), { caregiverName: 'Boundary guest',
      patientMemberId: actor.value.memberId, ttlHours: 1, allowedActions: ['read','record-dose'] });
    const invitation = (await issue('invitation-secret'))!;
    expect(invitation.expiresAt).toBeInstanceOf(Date);
    expect((await otherRepository.listCaregiverInvitations(actor.claims))?.map(value => value.id)).toEqual([invitation.id]);
    const guest = (await otherRepository.consumeCaregiver(digest('invitation-secret'), digest('guest-refresh-secret')))!;
    expect(guest).toMatchObject({ invitationId: invitation.id, householdId: actor.value.householdId });
    expect(guest.expiresAt).toBeInstanceOf(Date);
    const guestClaims: SessionPayload = { userId: guest.userId, householdId: guest.householdId, memberId: guest.memberId,
      role: 'caregiver_guest', grantId: guest.id, patientMemberId: guest.patientMemberId, caregiverActions: guest.allowedActions,
      exp: Math.floor(Date.now() / 1000) + 900 };
    expect(await repository.authorizeCaregiver(guestClaims)).toBe(true);
    expect(await repository.authorize(guestClaims)).toBe(true);
    expect(await repository.consumeCaregiver(digest('invitation-secret'), digest('replayed-guest-refresh'))).toBeNull();
    expect(await repository.refreshCaregiver(digest('guest-refresh-secret'), digest('rotated-guest-refresh-secret'))).toMatchObject({ id: guest.id });
    expect(await otherRepository.refreshCaregiver(digest('guest-refresh-secret'), digest('replayed-guest-refresh'))).toBeNull();
    expect(await repository.revokeCaregiverSession(guestClaims)).toBe(true);
    expect(await otherRepository.authorizeCaregiver(guestClaims)).toBe(false);
    expect(await repository.refreshCaregiver(digest('rotated-guest-refresh-secret'), digest('revoked-guest-refresh'))).toBeNull();
    const next = (await issue('next-invitation-secret'))!;
    const nextGuest = (await repository.consumeCaregiver(digest('next-invitation-secret'), digest('next-guest-refresh')))!;
    expect(await otherRepository.revokeCaregiverInvitation(actor.claims, next.id)).toBe(true);
    expect(await repository.refreshCaregiver(digest('next-guest-refresh'), digest('revoked-next-guest-refresh'))).toBeNull();
    expect((await owner`SELECT revoked_at FROM caregiver_sessions WHERE id=${nextGuest.id}`)[0].revoked_at).toBeInstanceOf(Date);
    expect(JSON.stringify(await repository.listCaregiverInvitations(actor.claims))).not.toMatch(/token_hash|refresh_hash|invitation-secret/);
  });

  it('keeps API mutations within their explicit scope and treats SQL-looking values as data', async () => {
    const actor = await bootstrap();
    const [home] = await owner`INSERT INTO households(name) VALUES('Foreign home') RETURNING id`;
    const [person] = await owner`INSERT INTO users(full_name) VALUES('Foreign owner') RETURNING id`;
    const [member] = await owner`INSERT INTO household_members(household_id,user_id,role) VALUES(${home.id},${person.id},'admin') RETURNING id`;
    await owner`INSERT INTO auth_credentials(id,user_id,public_key,device_type,backed_up)
      VALUES('foreign-boundary-key',${person.id},'foreign-key','singleDevice',false)`;
    const foreign = (await repository.login('foreign-boundary-key', 0, 0, home.id, digest('foreign-refresh'), deadline()))!;
    const [item] = await owner`INSERT INTO grocery_items(household_id,name) VALUES(${home.id},'Foreign groceries') RETURNING id`;
    expect(await repository.revokeAccountSession(actor.claims, foreign.id)).toBe('not-found');
    expect(await repository.listAccountSessionEvents(actor.claims, foreign.id, { limit: 25 })).toBe('not-found');
    expect(await repository.registerCredential(actor.claims, { ...actor.key, id: 'forged-key', userId: person.id })).toBe(false);
    expect(await repository.inviteCaregiver(actor.claims, digest('foreign-invite'), { caregiverName: 'Guest', patientMemberId: member.id,
      ttlHours: 1, allowedActions: ['read'] })).toBeNull();
    expect(await repository.listAccountSessions({ ...actor.claims, householdId: home.id }, { limit: 25 })).toBe('unauthorized');
    expect(await repository.findCredential("'; DELETE FROM public.grocery_items; --")).toBeNull();
    expect(await repository.authorize(claims(foreign))).toBe(true);
    expect((await owner`SELECT name FROM grocery_items WHERE id=${item.id}`)[0].name).toBe('Foreign groceries');
    expect((await owner`SELECT revoked_at FROM auth_sessions WHERE id=${foreign.id}`)[0].revoked_at).toBeNull();
  });

  it('ignores caller search_path and temporary relations while executing the fixed API', async () => {
    const actor = await bootstrap();
    try {
      await client.unsafe('CREATE TEMP TABLE auth_credentials(id text,public_key text,revoked_at timestamptz)');
      await client.unsafe("INSERT INTO pg_temp.auth_credentials VALUES('boundary-credential','shadow-key',NULL)");
      await client.unsafe('CREATE TEMP TABLE auth_sessions(id uuid,refresh_hash text,revoked_at timestamptz)');
      await client.unsafe('CREATE TEMP TABLE users(id uuid,full_name text)');
      await client.unsafe('CREATE TEMP TABLE household_members(id uuid,role text)');
      await client.unsafe('SET search_path=pg_temp,public');
      expect(await repository.findCredential(actor.key.id)).toEqual(actor.key);
      expect(await repository.canBootstrap()).toBe(false);
      expect(await repository.authorize(actor.claims)).toBe(true);
      expect(await repository.refresh(digest('bootstrap-refresh-secret'), digest('shadow-resistant-refresh'))).toMatchObject({ id: actor.value.id });
      const page = await repository.listAccountSessions(actor.claims, { limit: 25 });
      if (typeof page === 'string') throw new Error(page);
      expect(page.sessions.map(value => value.id)).toEqual([actor.value.id]);
      expect((await client`SELECT public_key FROM pg_temp.auth_credentials`)[0].public_key).toBe('shadow-key');
    } finally {
      await client.unsafe('RESET search_path');
      await client.unsafe('DROP TABLE IF EXISTS pg_temp.auth_credentials,pg_temp.auth_sessions,pg_temp.users,pg_temp.household_members');
    }
  });

  it('upgrades populated pre-boundary identity rows and repeats startup without replacing data or grants', async () => {
    const upgradedDatabase = `hd_identity_upgrade_${suffix}`;
    const directory = mkdtempSync(join(tmpdir(), 'hd-identity-upgrade-'));
    const upgradeUrl = new URL(ownerUrl); upgradeUrl.pathname = `/${upgradedDatabase}`;
    let target: ReturnType<typeof postgres> | undefined;
    let upgradedClient: ReturnType<typeof postgres> | undefined;
    await admin.unsafe(`CREATE DATABASE ${upgradedDatabase}`);
    try {
      mkdirSync(join(directory, 'meta'));
      const source = join(__dirname, '../../../packages/server-schema/drizzle');
      const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8'));
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 4);
      writeFileSync(join(directory, 'meta/_journal.json'), JSON.stringify(journal));
      for (const entry of journal.entries) copyFileSync(join(source, `${entry.tag}.sql`), join(directory, `${entry.tag}.sql`));
      await runMigrations(upgradeUrl.toString(), { migrationsFolder: directory });
      target = postgres(upgradeUrl.toString(), { max: 1, onnotice: () => {} });
      const [home] = await target`INSERT INTO households(name) VALUES('Existing home') RETURNING id`;
      const [person] = await target`INSERT INTO users(full_name) VALUES('Existing owner') RETURNING id`;
      const [member] = await target`INSERT INTO household_members(household_id,user_id,role) VALUES(${home.id},${person.id},'admin') RETURNING id`;
      await target`INSERT INTO auth_credentials(id,user_id,public_key,counter,transports,device_type,backed_up)
        VALUES('existing-boundary-key',${person.id},'existing-public-key',7,'["internal"]'::jsonb,'multiDevice',true)`;
      const [session] = await target`INSERT INTO auth_sessions(user_id,household_id,member_id,credential_id,refresh_hash,expires_at)
        VALUES(${person.id},${home.id},${member.id},'existing-boundary-key',${digest('existing-refresh-secret')},${deadline()}) RETURNING *`;
      const [item] = await target`INSERT INTO grocery_items(household_id,name) VALUES(${home.id},'Existing groceries') RETURNING id`;
      const originalCredential = (await target`SELECT * FROM auth_credentials`)[0];
      await runMigrations(upgradeUrl.toString());
      await runMigrations(upgradeUrl.toString());
      const loginUrl = new URL(clientUrl); loginUrl.pathname = `/${upgradedDatabase}`;
      upgradedClient = postgres(loginUrl.toString(), { max: 1, onnotice: () => {} });
      const upgradedRepository = new PostgresIdentityRepository(upgradedClient);
      expect(await upgradedRepository.canBootstrap()).toBe(false);
      expect(await upgradedRepository.findCredential('existing-boundary-key')).toMatchObject({ userId: person.id,
        publicKey: 'existing-public-key', counter: 7, transports: ['internal'], deviceType: 'multiDevice', backedUp: true });
      expect((await target`SELECT * FROM auth_credentials`)[0]).toEqual(originalCredential);
      expect((await target`SELECT * FROM auth_sessions`)[0]).toEqual(session);
      expect((await target`SELECT id,name FROM grocery_items`)[0]).toEqual({ id: item.id, name: 'Existing groceries' });
      expect(await upgradedRepository.refresh(digest('existing-refresh-secret'), digest('upgraded-refresh-secret'))).toMatchObject({ id: session.id });
      expect(await upgradedRepository.login('existing-boundary-key', 7, 8, home.id, digest('upgraded-login-refresh'), deadline())).not.toBeNull();
      await expect(upgradedClient`SELECT public_key FROM public.auth_credentials`).rejects.toMatchObject({ code: '42501' });
      await expect(upgradedClient`SELECT * FROM public.grocery_items`).rejects.toMatchObject({ code: '42501' });
      const [access] = await upgradedClient`SELECT has_table_privilege(current_user,'public.auth_sessions','SELECT,INSERT,UPDATE,DELETE') AS direct,
        has_function_privilege(current_user,'auth_api.refresh(jsonb)','EXECUTE') AS api`;
      expect(access).toEqual({ direct: false, api: true });
    } finally {
      await upgradedClient?.end(); await target?.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${upgradedDatabase}`);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
