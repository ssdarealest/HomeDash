import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { provisionDatabase } from '../src/provision';

const url = process.env.POSTGRES_TEST_URL;
describe.skipIf(!url)('database login provisioning (PostgreSQL)', () => {
  const database = `hd_provision_${crypto.randomUUID().replaceAll('-', '')}`;
  const owner = postgres(url!, { max: 1 });
  let sql: ReturnType<typeof postgres>;
  let migrationUrl: string;
  let ownsFixtures = false;
  const passwords = {
    AUTH_DATABASE_PASSWORD: "auth-'quoted'\\secret:/?@-at-least-32-characters",
    RUNTIME_DATABASE_PASSWORD: "runtime-'quoted'\\secret:/?@-at-least-32-characters",
  };
  const environment = () => ({ MIGRATION_DATABASE_URL: migrationUrl, ...passwords });

  beforeAll(async () => {
    const existing = await owner`SELECT rolname FROM pg_roles WHERE rolname IN ('homedash_app_auth','homedash_app_runtime')`;
    if (existing.length) throw new Error('Provisioning tests require an isolated cluster without application login fixtures.');
    await owner.unsafe(`CREATE DATABASE ${database}`);
    ownsFixtures = true;
    const parsed = new URL(url!); parsed.pathname = `/${database}`;
    migrationUrl = parsed.toString();
    sql = postgres(migrationUrl, { max: 1 });
  });
  afterEach(async () => {
    if (!ownsFixtures) return;
    await sql.unsafe('DROP TABLE IF EXISTS public.provision_owner_fixture');
    await sql.unsafe('DROP ROLE IF EXISTS homedash_app_auth');
    await sql.unsafe('DROP ROLE IF EXISTS homedash_app_runtime');
    await sql.unsafe('DROP ROLE IF EXISTS hd_provision_unexpected_group');
  });
  afterAll(async () => {
    await sql?.end();
    if (ownsFixtures) await owner.unsafe(`DROP DATABASE ${database}`);
    await owner.end();
  });

  it('creates restricted logins and repeats safely while rotating passwords containing SQL punctuation', async () => {
    await provisionDatabase(environment());
    const roles = await sql`SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
      FROM pg_roles WHERE rolname IN ('homedash_app_auth','homedash_app_runtime') ORDER BY rolname`;
    expect(roles).toHaveLength(2);
    for (const role of roles) expect(role).toMatchObject({ rolcanlogin: true, rolsuper: false,
      rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });
    expect(await sql`SELECT login.rolname AS login,capability.rolname AS capability,m.admin_option,m.set_option,m.inherit_option
      FROM pg_auth_members m JOIN pg_roles login ON login.oid=m.member JOIN pg_roles capability ON capability.oid=m.roleid
      WHERE login.rolname IN ('homedash_app_auth','homedash_app_runtime') ORDER BY login.rolname`)
      .toEqual([{ login: 'homedash_app_auth', capability: 'homedash_authenticator', admin_option: false, set_option: false, inherit_option: true },
        { login: 'homedash_app_runtime', capability: 'homedash_runtime', admin_option: false, set_option: false, inherit_option: true }]);
    const [before] = await sql`SELECT rolpassword FROM pg_authid WHERE rolname='homedash_app_auth'`;
    await provisionDatabase({ ...environment(), AUTH_DATABASE_PASSWORD: `${passwords.AUTH_DATABASE_PASSWORD}-rotated` });
    const [after] = await sql`SELECT rolpassword FROM pg_authid WHERE rolname='homedash_app_auth'`;
    expect(after.rolpassword).not.toBe(before.rolpassword);
    expect(after.rolpassword).not.toContain(passwords.AUTH_DATABASE_PASSWORD);
    const [algorithm, parameters, keys] = (after.rolpassword as string).split('$');
    expect(algorithm).toBe('SCRAM-SHA-256');
    const [iterations, salt] = parameters.split(':');
    const saltedPassword = pbkdf2Sync(`${passwords.AUTH_DATABASE_PASSWORD}-rotated`, Buffer.from(salt, 'base64'), Number(iterations), 32, 'sha256');
    const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
    expect(keys.split(':')[0]).toBe(createHash('sha256').update(clientKey).digest('base64'));
    const authUrl = new URL(migrationUrl); authUrl.username = 'homedash_app_auth'; authUrl.password = `${passwords.AUTH_DATABASE_PASSWORD}-rotated`;
    const auth = postgres(authUrl.toString(), { max: 1 });
    try {
      expect((await auth`SELECT auth_api.can_bootstrap('{}'::jsonb) AS allowed`)[0].allowed).toBe(true);
      await expect(auth`SELECT * FROM public.auth_credentials`).rejects.toMatchObject({ code: '42501' });
    } finally { await auth.end(); }
  }, 30_000);

  it('refuses unsafe existing role attributes without silently changing the role', async () => {
    await sql.unsafe('CREATE ROLE homedash_app_auth LOGIN CREATEDB');
    await expect(provisionDatabase(environment())).rejects.toThrow(/unsafe.*attributes/i);
    expect((await sql`SELECT rolcreatedb FROM pg_roles WHERE rolname='homedash_app_auth'`)[0].rolcreatedb).toBe(true);
  }, 30_000);

  it('refuses unexpected role memberships', async () => {
    await sql.unsafe('CREATE ROLE homedash_app_auth LOGIN');
    await sql.unsafe('CREATE ROLE hd_provision_unexpected_group NOLOGIN');
    await sql.unsafe('GRANT hd_provision_unexpected_group TO homedash_app_auth');
    await expect(provisionDatabase(environment())).rejects.toThrow(/unsafe.*membership/i);
  }, 30_000);

  it('refuses application logins that own database objects', async () => {
    await sql.unsafe('CREATE ROLE homedash_app_auth LOGIN');
    await sql.unsafe('CREATE TABLE public.provision_owner_fixture (id integer)');
    await sql.unsafe('ALTER TABLE public.provision_owner_fixture OWNER TO homedash_app_auth');
    await expect(provisionDatabase(environment())).rejects.toThrow(/own|privilege/i);
  }, 30_000);
});
