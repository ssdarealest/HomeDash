import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { runMigrations } from '@homedash/server-schema/migrate';
import { validateDatabaseConnections } from '../src/database-startup';
import { createRestrictedPool } from './fixtures/restricted-identity';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('Database startup credential validation', () => {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const database = `hd_startup_${suffix}`;
  let admin: ReturnType<typeof postgres>;
  let owner: ReturnType<typeof postgres>;
  let ownerUrl: string;
  let runtime: Awaited<ReturnType<typeof createRestrictedPool>>;
  let authenticator: Awaited<ReturnType<typeof createRestrictedPool>>;
  let runtimeRole: string;
  let authRole: string;
  const validate = () => validateDatabaseConnections(runtime.sql, authenticator.sql);

  /** Each unsafe fixture must be rejected, then restore a demonstrably valid pair. */
  async function rejectsChange(change: () => Promise<unknown>, restore: () => Promise<unknown>) {
    await change();
    try { await expect(validate()).rejects.toThrow(); }
    finally { await restore(); }
    await expect(validate()).resolves.toBeUndefined();
  }

  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
    await admin`CREATE DATABASE ${admin(database)}`;
    const url = new URL(databaseUrl!); url.pathname = `/${database}`; ownerUrl = url.toString();
    await runMigrations(ownerUrl);
    owner = postgres(ownerUrl, { max: 1, onnotice: () => {} });
    runtime = await createRestrictedPool(ownerUrl, 'homedash_runtime');
    authenticator = await createRestrictedPool(ownerUrl);
    runtimeRole = new URL(runtime.url).username;
    authRole = new URL(authenticator.url).username;
  }, 30_000);

  afterAll(async () => {
    await Promise.all([runtime?.close(), authenticator?.close()]);
    await owner?.end();
    if (admin) {
      await admin`DROP DATABASE IF EXISTS ${admin(database)}`;
      await admin.end();
    }
  });

  it('accepts distinct runtime and authenticator logins with only their deployment groups', async () => {
    const [runtimeIdentity] = await runtime.sql`SELECT current_user AS role,session_user AS login`;
    const [authIdentity] = await authenticator.sql`SELECT current_user AS role,session_user AS login`;
    expect(runtimeIdentity).toEqual({ role: runtimeRole, login: runtimeRole });
    expect(authIdentity).toEqual({ role: authRole, login: authRole });
    expect(runtimeRole).not.toBe(authRole);
    await expect(validate()).resolves.toBeUndefined();
  });

  it('installs a dedicated non-login executor and an inaccessible, pinned vitals trigger', async () => {
    const [trigger] = await owner`SELECT r.rolcanlogin, r.rolbypassrls, p.prosecdef,
      p.proconfig, pg_get_userbyid(p.proowner) AS owner,
      has_function_privilege(${runtimeRole},p.oid,'EXECUTE') AS runtime_execute,
      has_function_privilege(${authRole},p.oid,'EXECUTE') AS auth_execute
      FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      JOIN pg_roles r ON r.oid=p.proowner
      WHERE t.tgrelid='public.vitals_logs'::regclass AND t.tgname='trg_sync_vitals_logs'`;
    expect(trigger).toEqual({ rolcanlogin: false, rolbypassrls: false, prosecdef: true,
      proconfig: ['search_path=pg_catalog, pg_temp'], owner: 'homedash_vitals_cdc',
      runtime_execute: false, auth_execute: false });
  });

  it('rejects changed vitals trigger code identity, execution authority and source binding', async () => {
    await rejectsChange(
      () => owner`ALTER FUNCTION public.fn_record_vitals_sync_change() SECURITY INVOKER`,
      () => owner`ALTER FUNCTION public.fn_record_vitals_sync_change() SECURITY DEFINER`,
    );
    await rejectsChange(
      () => owner`ALTER FUNCTION public.fn_record_vitals_sync_change() SET search_path=public,pg_temp`,
      () => owner`ALTER FUNCTION public.fn_record_vitals_sync_change() SET search_path=pg_catalog,pg_temp`,
    );
    await rejectsChange(
      () => owner`GRANT EXECUTE ON FUNCTION public.fn_record_vitals_sync_change() TO PUBLIC`,
      () => owner`REVOKE EXECUTE ON FUNCTION public.fn_record_vitals_sync_change() FROM PUBLIC`,
    );
    await rejectsChange(
      () => owner`ALTER TABLE public.vitals_logs DISABLE TRIGGER trg_sync_vitals_logs`,
      () => owner`ALTER TABLE public.vitals_logs ENABLE TRIGGER trg_sync_vitals_logs`,
    );
    await rejectsChange(
      () => owner`CREATE OR REPLACE TRIGGER trg_sync_vitals_logs AFTER INSERT OR UPDATE OR DELETE ON public.vitals_logs
        FOR EACH ROW EXECUTE FUNCTION public.fn_record_sync_change()`,
      () => owner`CREATE OR REPLACE TRIGGER trg_sync_vitals_logs AFTER INSERT OR UPDATE OR DELETE ON public.vitals_logs
        FOR EACH ROW EXECUTE FUNCTION public.fn_record_vitals_sync_change()`,
    );
  });

  it('rejects missing or additional authority on the vitals journal executor', async () => {
    await rejectsChange(
      () => owner`REVOKE INSERT ON public.sync_changes FROM homedash_vitals_cdc`,
      () => owner`GRANT INSERT ON public.sync_changes TO homedash_vitals_cdc`,
    );
    await rejectsChange(
      () => owner`GRANT SELECT ON public.sync_changes TO homedash_vitals_cdc`,
      () => owner`REVOKE SELECT ON public.sync_changes FROM homedash_vitals_cdc`,
    );
    await rejectsChange(
      () => owner`GRANT UPDATE ON public.vitals_logs TO homedash_vitals_cdc`,
      () => owner`REVOKE UPDATE ON public.vitals_logs FROM homedash_vitals_cdc`,
    );
    await rejectsChange(
      () => owner`GRANT SELECT ON SEQUENCE public.sync_changes_id_seq TO homedash_vitals_cdc`,
      () => owner`REVOKE SELECT ON SEQUENCE public.sync_changes_id_seq FROM homedash_vitals_cdc`,
    );
    await rejectsChange(
      () => owner`GRANT CREATE ON SCHEMA public TO homedash_vitals_cdc`,
      () => owner`REVOKE CREATE ON SCHEMA public FROM homedash_vitals_cdc`,
    );
    await rejectsChange(
      () => owner`GRANT CREATE ON SCHEMA pg_catalog TO homedash_vitals_cdc`,
      () => owner`REVOKE CREATE ON SCHEMA pg_catalog FROM homedash_vitals_cdc`,
    );
    await rejectsChange(
      () => owner`GRANT SELECT ON pg_catalog.pg_authid TO homedash_vitals_cdc`,
      () => owner`REVOKE SELECT ON pg_catalog.pg_authid FROM homedash_vitals_cdc`,
    );
    await rejectsChange(
      () => owner`ALTER ROLE homedash_vitals_cdc LOGIN`,
      () => owner`ALTER ROLE homedash_vitals_cdc NOLOGIN`,
    );
    await rejectsChange(
      () => owner`GRANT homedash_vitals_cdc TO ${owner(runtimeRole)}`,
      () => owner`REVOKE homedash_vitals_cdc FROM ${owner(runtimeRole)}`,
    );
  });

  it('provisions journal allocation without sequence read or reset privileges', async () => {
    await expect(runtime.sql`SELECT nextval('public.sync_changes_id_seq')::text AS id`)
      .resolves.toEqual([{ id: '1' }]);
    const [runtimePrivileges] = await runtime.sql`SELECT
      has_sequence_privilege(current_user,'public.sync_changes_id_seq','USAGE') AS usage,
      has_sequence_privilege(current_user,'public.sync_changes_id_seq','SELECT') AS select,
      has_sequence_privilege(current_user,'public.sync_changes_id_seq','UPDATE') AS update`;
    expect(runtimePrivileges).toEqual({ usage: true, select: false, update: false });
    const [authPrivileges] = await authenticator.sql`SELECT
      has_sequence_privilege(current_user,'public.sync_changes_id_seq','USAGE,SELECT,UPDATE') AS access`;
    expect(authPrivileges.access).toBe(false);
    await expect(runtime.sql`SELECT last_value FROM public.sync_changes_id_seq`).rejects.toMatchObject({ code: '42501' });
    await expect(runtime.sql`SELECT setval('public.sync_changes_id_seq',100)`).rejects.toMatchObject({ code: '42501' });
    await expect(authenticator.sql`SELECT nextval('public.sync_changes_id_seq')`).rejects.toMatchObject({ code: '42501' });
  });

  it('rejects a missing runtime journal allocation privilege', async () => {
    await rejectsChange(
      () => owner`REVOKE USAGE ON SEQUENCE public.sync_changes_id_seq FROM homedash_runtime`,
      () => owner`GRANT USAGE ON SEQUENCE public.sync_changes_id_seq TO homedash_runtime`,
    );
  });

  it.each(['SELECT', 'UPDATE'])('rejects extra runtime journal sequence %s privileges', async privilege => {
    await rejectsChange(
      () => owner`GRANT ${owner.unsafe(privilege)} ON SEQUENCE public.sync_changes_id_seq TO ${owner(runtimeRole)}`,
      () => owner`REVOKE ${owner.unsafe(privilege)} ON SEQUENCE public.sync_changes_id_seq FROM ${owner(runtimeRole)}`,
    );
  });

  it.each(['USAGE', 'SELECT', 'UPDATE'])('rejects authenticator journal sequence %s privileges', async privilege => {
    await rejectsChange(
      () => owner`GRANT ${owner.unsafe(privilege)} ON SEQUENCE public.sync_changes_id_seq TO ${owner(authRole)}`,
      () => owner`REVOKE ${owner.unsafe(privilege)} ON SEQUENCE public.sync_changes_id_seq FROM ${owner(authRole)}`,
    );
  });

  it('rejects privileges on other application sequences and sequence ownership', async () => {
    const [sequence] = await owner`SELECT pg_get_userbyid(relowner) AS owner
      FROM pg_class WHERE oid='public.sync_changes_id_seq'::regclass`;
    await owner`CREATE SEQUENCE public.startup_extra_sequence`;
    await owner`CREATE SEQUENCE auth_private.sync_changes_id_seq`;
    try {
      for (const name of ['public.startup_extra_sequence', 'auth_private.sync_changes_id_seq']) {
        const identifier = owner(name);
        for (const role of [runtimeRole, authRole]) {
          for (const privilege of ['USAGE', 'SELECT', 'UPDATE']) {
            await rejectsChange(
              () => owner`GRANT ${owner.unsafe(privilege)} ON SEQUENCE ${identifier} TO ${owner(role)}`,
              () => owner`REVOKE ${owner.unsafe(privilege)} ON SEQUENCE ${identifier} FROM ${owner(role)}`,
            );
          }
        }
      }
      for (const role of [runtimeRole, authRole]) {
        await rejectsChange(
          () => owner`ALTER SEQUENCE public.startup_extra_sequence OWNER TO ${owner(role)}`,
          () => owner`ALTER SEQUENCE public.startup_extra_sequence OWNER TO ${owner(sequence.owner)}`,
        );
      }
    } finally {
      await owner`DROP SEQUENCE public.startup_extra_sequence,auth_private.sync_changes_id_seq`;
    }
  });

  it('rejects owner credentials, a shared effective identity and swapped deployment groups', async () => {
    for (const [domain, auth] of [
      [owner, authenticator.sql], [runtime.sql, owner], [runtime.sql, runtime.sql],
      [authenticator.sql, authenticator.sql], [authenticator.sql, runtime.sql],
    ]) await expect(validateDatabaseConnections(domain, auth)).rejects.toThrow();
    await expect(validate()).resolves.toBeUndefined();
  });

  it('rejects additional reachable roles and elevated login attributes', async () => {
    await rejectsChange(
      () => owner`GRANT homedash_runtime TO ${owner(runtimeRole)} WITH ADMIN TRUE`,
      () => owner`REVOKE ADMIN OPTION FOR homedash_runtime FROM ${owner(runtimeRole)}`,
    );
    const extraRole = `hd_startup_extra_${suffix}`;
    await owner`CREATE ROLE ${owner(extraRole)} NOLOGIN NOSUPERUSER NOBYPASSRLS`;
    try {
      await owner`GRANT SELECT ON public.auth_sessions TO ${owner(extraRole)}`;
      await rejectsChange(
        () => owner`GRANT ${owner(extraRole)} TO ${owner(authRole)}`,
        () => owner`REVOKE ${owner(extraRole)} FROM ${owner(authRole)}`,
      );
      // BYPASSRLS is not automatically inherited, but membership permits SET ROLE.
      await owner`ALTER ROLE ${owner(extraRole)} BYPASSRLS`;
      await rejectsChange(
        () => owner`GRANT ${owner(extraRole)} TO ${owner(runtimeRole)}`,
        () => owner`REVOKE ${owner(extraRole)} FROM ${owner(runtimeRole)}`,
      );
    } finally {
      await owner`DROP OWNED BY ${owner(extraRole)}`;
      await owner`DROP ROLE ${owner(extraRole)}`;
    }
    await rejectsChange(
      () => owner`ALTER ROLE ${owner(authRole)} SUPERUSER`,
      () => owner`ALTER ROLE ${owner(authRole)} NOSUPERUSER`,
    );
    await rejectsChange(
      () => owner`ALTER ROLE ${owner(runtimeRole)} BYPASSRLS`,
      () => owner`ALTER ROLE ${owner(runtimeRole)} NOBYPASSRLS`,
    );
    await rejectsChange(
      () => owner`ALTER ROLE ${owner(runtimeRole)} CREATEROLE`,
      () => owner`ALTER ROLE ${owner(runtimeRole)} NOCREATEROLE`,
    );
  });

  it('rejects table access across the boundary, runtime API execution and schema creation grants', async () => {
    await rejectsChange(
      () => owner`GRANT INSERT,UPDATE,DELETE ON public.audit_logs TO ${owner(runtimeRole)}`,
      () => owner`REVOKE INSERT,UPDATE,DELETE ON public.audit_logs FROM ${owner(runtimeRole)}`,
    );
    await rejectsChange(
      () => owner`GRANT UPDATE ON public.sync_changes TO ${owner(runtimeRole)}`,
      () => owner`REVOKE UPDATE ON public.sync_changes FROM ${owner(runtimeRole)}`,
    );
    await rejectsChange(
      () => owner`REVOKE INSERT ON public.grocery_items FROM homedash_runtime`,
      () => owner`GRANT INSERT ON public.grocery_items TO homedash_runtime`,
    );
    await rejectsChange(
      () => owner`GRANT SELECT ON public.auth_sessions TO ${owner(authRole)}`,
      () => owner`REVOKE SELECT ON public.auth_sessions FROM ${owner(authRole)}`,
    );
    await rejectsChange(
      () => owner`GRANT SELECT ON public.auth_credentials TO ${owner(runtimeRole)}`,
      () => owner`REVOKE SELECT ON public.auth_credentials FROM ${owner(runtimeRole)}`,
    );
    await rejectsChange(
      async () => {
        await owner`GRANT USAGE ON SCHEMA auth_api TO ${owner(runtimeRole)}`;
        await owner`GRANT EXECUTE ON FUNCTION auth_api.can_bootstrap(jsonb) TO ${owner(runtimeRole)}`;
      },
      async () => {
        await owner`REVOKE EXECUTE ON FUNCTION auth_api.can_bootstrap(jsonb) FROM ${owner(runtimeRole)}`;
        await owner`REVOKE USAGE ON SCHEMA auth_api FROM ${owner(runtimeRole)}`;
      },
    );
    for (const schema of ['public', 'auth_api', 'auth_private', 'pg_catalog']) {
      await rejectsChange(
        () => owner`GRANT CREATE ON SCHEMA ${owner(schema)} TO ${owner(authRole)}`,
        () => owner`REVOKE CREATE ON SCHEMA ${owner(schema)} FROM ${owner(authRole)}`,
      );
    }
    await rejectsChange(
      () => owner`GRANT USAGE ON SCHEMA auth_private TO ${owner(authRole)}`,
      () => owner`REVOKE USAGE ON SCHEMA auth_private FROM ${owner(authRole)}`,
    );
  });

  it('rejects lost RLS, application ownership and a missing or unsafe API permission', async () => {
    const [table] = await owner`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid='public.grocery_items'::regclass`;
    const [schema] = await owner`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname='auth_api'`;
    const [databaseOwner] = await owner`SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=current_database()`;
    await rejectsChange(
      () => owner`ALTER TABLE public.grocery_items DISABLE ROW LEVEL SECURITY`,
      () => owner`ALTER TABLE public.grocery_items ENABLE ROW LEVEL SECURITY`,
    );
    await rejectsChange(
      () => owner`ALTER TABLE public.grocery_items OWNER TO ${owner(runtimeRole)}`,
      () => owner`ALTER TABLE public.grocery_items OWNER TO ${owner(table.owner)}`,
    );
    await rejectsChange(
      () => owner`ALTER SCHEMA auth_api OWNER TO ${owner(authRole)}`,
      () => owner`ALTER SCHEMA auth_api OWNER TO ${owner(schema.owner)}`,
    );
    await rejectsChange(
      () => owner`ALTER DATABASE ${owner(database)} OWNER TO ${owner(authRole)}`,
      () => owner`ALTER DATABASE ${owner(database)} OWNER TO ${owner(databaseOwner.owner)}`,
    );
    await rejectsChange(
      () => owner`REVOKE USAGE ON SCHEMA auth_api FROM homedash_authenticator`,
      () => owner`GRANT USAGE ON SCHEMA auth_api TO homedash_authenticator`,
    );
    await rejectsChange(
      () => owner`REVOKE EXECUTE ON FUNCTION auth_api.login(jsonb) FROM homedash_authenticator`,
      () => owner`GRANT EXECUTE ON FUNCTION auth_api.login(jsonb) TO homedash_authenticator`,
    );
    await rejectsChange(
      () => owner`ALTER FUNCTION auth_api.account(jsonb) SECURITY INVOKER`,
      () => owner`ALTER FUNCTION auth_api.account(jsonb) SECURITY DEFINER`,
    );
    await rejectsChange(
      () => owner.unsafe("CREATE FUNCTION auth_api.unexpected_startup_api(jsonb) RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb'"),
      () => owner`DROP FUNCTION auth_api.unexpected_startup_api(jsonb)`,
    );
  });

  it('rejects missing migrations and a pair connected to different databases', async () => {
    const otherDatabase = `hd_startup_other_${suffix}`;
    const url = new URL(ownerUrl); url.pathname = `/${otherDatabase}`;
    let otherRuntime: Awaited<ReturnType<typeof createRestrictedPool>> | undefined;
    let otherAuth: Awaited<ReturnType<typeof createRestrictedPool>> | undefined;
    await admin`CREATE DATABASE ${admin(otherDatabase)}`;
    try {
      otherRuntime = await createRestrictedPool(url.toString(), 'homedash_runtime');
      otherAuth = await createRestrictedPool(url.toString());
      await expect(validateDatabaseConnections(otherRuntime.sql, otherAuth.sql)).rejects.toThrow();
      await runMigrations(url.toString());
      await expect(validateDatabaseConnections(otherRuntime.sql, otherAuth.sql)).resolves.toBeUndefined();
      await expect(validateDatabaseConnections(runtime.sql, otherAuth.sql)).rejects.toThrow();
      await expect(validateDatabaseConnections(otherRuntime.sql, authenticator.sql)).rejects.toThrow();
    } finally {
      await Promise.all([otherRuntime?.close(), otherAuth?.close()]);
      await admin`DROP DATABASE IF EXISTS ${admin(otherDatabase)}`;
    }
  }, 30_000);
});
