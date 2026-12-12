import { randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';

type RuntimeGroup = 'homedash_authenticator' | 'homedash_runtime';

/** A real application login with only its deployment group membership. */
export async function createRestrictedPool(ownerUrl: string, group: RuntimeGroup = 'homedash_authenticator') {
  const provisioner = postgres(ownerUrl, { max: 1, onnotice: () => {} });
  const role = `hd_test_app_${randomUUID().replaceAll('-', '')}`;
  // PostgreSQL role DDL requires a literal password, not a bind parameter.
  // This value is generated hex; identifiers still use postgres's identifier helper.
  const password = randomBytes(32).toString('hex');
  let created = false;
  let sql: ReturnType<typeof postgres> | undefined;
  try {
    await provisioner`CREATE ROLE ${provisioner(role)} LOGIN PASSWORD ${provisioner.unsafe(`'${password}'`)}
      INHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`;
    created = true;
    await provisioner`GRANT ${provisioner(group)} TO ${provisioner(role)}`;
    const url = new URL(ownerUrl); url.username = role; url.password = password;
    sql = postgres(url.toString(), { max: 5, onnotice: () => {} });
    const [identity] = await sql`SELECT current_user AS name,rolsuper,rolbypassrls
      FROM pg_roles WHERE rolname=current_user`;
    if (identity.name !== role || identity.rolsuper || identity.rolbypassrls) {
      throw new Error('Integration application pool did not authenticate as its restricted login.');
    }
    const restrictedSql = sql;
    return { sql: restrictedSql, url: url.toString(), async close() {
      await restrictedSql.end();
      try {
        // Also remove explicit privileges added by startup-validation fixtures.
        await provisioner`DROP OWNED BY ${provisioner(role)}`;
        await provisioner`DROP ROLE ${provisioner(role)}`;
      } finally { await provisioner.end(); }
    } };
  } catch (error) {
    await sql?.end();
    try { if (created) await provisioner`DROP ROLE ${provisioner(role)}`; }
    finally { await provisioner.end(); }
    throw error;
  }
}
