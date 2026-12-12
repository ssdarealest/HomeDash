import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { runMigrations } from './migrate';

const loginCapabilities = [
  { login: 'homedash_app_auth', capability: 'homedash_authenticator', passwordVariable: 'AUTH_DATABASE_PASSWORD' },
  { login: 'homedash_app_runtime', capability: 'homedash_runtime', passwordVariable: 'RUNTIME_DATABASE_PASSWORD' },
] as const;

function provisioningConfiguration(environment: Record<string, string | undefined>) {
  const migrationUrl = environment.MIGRATION_DATABASE_URL;
  let ownerPassword: string;
  try {
    if (!migrationUrl) throw new Error();
    const parsed = new URL(migrationUrl);
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || !parsed.username ||
        !parsed.pathname.slice(1) || parsed.hash) throw new Error();
    decodeURIComponent(parsed.username);
    ownerPassword = decodeURIComponent(parsed.password);
  } catch {
    throw new Error('MIGRATION_DATABASE_URL must explicitly identify the PostgreSQL migration host, owner login and database.');
  }
  const logins = loginCapabilities.map(role => {
    const password = environment[role.passwordVariable];
    if (!password || password.length < 32 || password.includes('\0')) {
      throw new Error(`${role.passwordVariable} must contain at least 32 characters without NUL bytes.`);
    }
    if (ownerPassword && password === ownerPassword) {
      throw new Error('Application passwords must be separate from the migration owner password.');
    }
    return { ...role, password };
  });
  if (logins[0].password === logins[1].password) throw new Error('Authentication and runtime login passwords must be distinct.');
  return { migrationUrl: migrationUrl!, logins };
}

/** Run only as the deployment migration owner, never inside the serving process. */
export async function provisionDatabase(environment: Record<string, string | undefined> = process.env): Promise<void> {
  const { migrationUrl, logins } = provisioningConfiguration(environment);
  await runMigrations(migrationUrl);
  const sql = postgres(migrationUrl, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    await sql.begin(async tx => {
      // Role names and membership are cluster-wide, including across databases.
      await tx`SELECT pg_catalog.pg_advisory_xact_lock(2147483645)`;
      await tx`SET LOCAL password_encryption = 'scram-sha-256'`;
      for (const role of logins) {
        const [capability] = await tx`SELECT r.*, EXISTS (
            SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid) AS has_memberships
          FROM pg_catalog.pg_roles r WHERE r.rolname=${role.capability}`;
        if (!capability || capability.rolcanlogin || capability.rolsuper || capability.rolcreatedb ||
            capability.rolcreaterole || capability.rolreplication || capability.rolbypassrls || capability.has_memberships) {
          throw new Error(`Unsafe capability role ${role.capability}; migration role repair requires operator review.`);
        }
        const [existing] = await tx`SELECT r.*, EXISTS (
            SELECT 1 FROM pg_catalog.pg_db_role_setting s WHERE s.setrole=r.oid) AS has_settings,
            EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend d WHERE d.refclassid='pg_catalog.pg_authid'::regclass
              AND d.refobjid=r.oid AND d.deptype IN ('o','a','i','r')) AS has_owned_objects_or_privileges
          FROM pg_catalog.pg_roles r WHERE r.rolname=${role.login}`;
        if (existing) {
          if (!existing.rolcanlogin || !existing.rolinherit || existing.rolsuper || existing.rolcreatedb ||
              existing.rolcreaterole || existing.rolreplication || existing.rolbypassrls || existing.has_settings) {
            throw new Error(`Unsafe attributes or settings on application login ${role.login}.`);
          }
          const memberships = await tx`SELECT parent.rolname,m.admin_option,m.inherit_option,m.set_option
            FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles parent ON parent.oid=m.roleid
            WHERE m.member=${existing.oid}`;
          if (memberships.some(m => m.rolname !== role.capability || m.admin_option || !m.inherit_option || m.set_option)) {
            throw new Error(`Unsafe membership on application login ${role.login}.`);
          }
          if (existing.has_owned_objects_or_privileges) {
            throw new Error(`Application login ${role.login} must not own objects or hold direct object privileges.`);
          }
        }
        // PostgreSQL quotes both identifiers and password literals. Raw password
        // values never enter shell interpolation, application logs or error output.
        const [passwordDdl] = existing
          ? await tx`SELECT pg_catalog.format('ALTER ROLE %I PASSWORD %L',${role.login}::text,${role.password}::text) AS ddl`
          : await tx`SELECT pg_catalog.format('CREATE ROLE %I LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
              ${role.login}::text,${role.password}::text) AS ddl`;
        await tx.unsafe(passwordDdl.ddl);
        const [membershipDdl] = await tx`SELECT pg_catalog.format('GRANT %I TO %I WITH INHERIT TRUE, SET FALSE',
          ${role.capability}::text,${role.login}::text) AS ddl`;
        await tx.unsafe(membershipDdl.ddl);
      }
    });
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  provisionDatabase().then(() => {
    console.log('Migrations and restricted database logins are ready.');
  }).catch(() => {
    // Driver errors can carry the SQL statement, including password DDL.
    console.error('Database provisioning failed. Check migration credentials and existing role privileges.');
    process.exitCode = 1;
  });
}
