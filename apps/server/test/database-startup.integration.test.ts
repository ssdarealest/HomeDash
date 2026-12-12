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
