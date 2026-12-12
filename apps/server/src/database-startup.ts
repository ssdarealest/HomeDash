import type postgres from 'postgres';

const identityOperations = [
  'can_bootstrap', 'account', 'find_credential', 'credentials', 'bootstrap', 'register_credential',
  'login', 'authorize', 'refresh', 'revoke_session', 'list_account_sessions', 'list_account_session_events',
  'revoke_account_session', 'invite_caregiver', 'list_caregiver_invitations', 'consume_caregiver',
  'authorize_caregiver', 'refresh_caregiver', 'revoke_caregiver_session', 'revoke_caregiver_invitation',
].sort();

const runtimeTables = new Set([
  'households', 'household_modules', 'household_members', 'finance_accounts', 'finance_transactions',
  'utility_bills', 'medications', 'medication_logs', 'caregiver_shifts', 'vitals_logs', 'medical_allergies',
  'household_vault_keys', 'vault_items', 'vault_escrow_shares', 'break_glass_requests', 'asset_renewals',
  'home_wiki_cards', 'grocery_items', 'meal_plans', 'chores', 'finance_commands', 'sync_changes', 'audit_logs',
]);

async function validateConnection(sql: postgres.Sql, capability: 'homedash_runtime' | 'homedash_authenticator') {
  const fail = () => { throw new Error(`Unsafe or incomplete PostgreSQL privileges for ${capability}. Run database provisioning before startup.`); };
  const [identity] = await sql`SELECT current_user AS name,session_user AS login,current_database() AS database,
    inet_server_addr()::text AS address,inet_server_port() AS port,
    pg_has_role(session_user,${capability},'USAGE') AS capability`;
  if (identity.name !== identity.login || !identity.capability) fail();

  // MEMBER includes roles reachable through SET ROLE, including NOINHERIT grants.
  const roles = await sql`SELECT rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication
    FROM pg_roles WHERE pg_has_role(session_user,oid,'MEMBER')`;
  if (roles.some(role => ![identity.login, capability].includes(role.rolname) || role.rolsuper || role.rolbypassrls ||
    role.rolcreatedb || role.rolcreaterole || role.rolreplication)) fail();
  const [membership] = await sql`SELECT EXISTS(SELECT 1 FROM pg_auth_members m
    WHERE pg_has_role(session_user,m.member,'MEMBER') AND m.admin_option) AS can_grant_roles`;
  if (membership.can_grant_roles) fail();

  const [authority] = await sql`SELECT
    EXISTS(SELECT 1 FROM pg_database WHERE datname=current_database() AND pg_has_role(session_user,datdba,'MEMBER')) AS owns_database,
    EXISTS(SELECT 1 FROM pg_namespace WHERE nspname !~ '^pg_(temp|toast)'
      AND has_schema_privilege(current_user,oid,'CREATE')) AS schema_create,
    has_database_privilege(current_user,current_database(),'CREATE') AS database_create,
    has_schema_privilege(current_user,'auth_private','USAGE') AS private_access,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND pg_has_role(session_user,c.relowner,'MEMBER')) AS owns_relation`;
  if (Object.values(authority).some(Boolean)) fail();
  const [apiSchema] = await sql`SELECT has_schema_privilege(current_user,'auth_api','USAGE') AS accessible`;
  if (apiSchema.accessible !== (capability === 'homedash_authenticator')) fail();
  const [catalogPrivileges] = await sql`SELECT
    has_table_privilege(current_user,'pg_catalog.pg_authid','SELECT') AS reads_passwords,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='pg_catalog' AND c.relkind IN ('r','p')
        AND has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS writes_catalog`;
  if (Object.values(catalogPrivileges).some(Boolean)) fail();

  const sequences = await sql`SELECT n.nspname,c.relname,
      has_sequence_privilege(current_user,c.oid,'USAGE') AS can_use,
      has_sequence_privilege(current_user,c.oid,'SELECT') AS can_select,
      has_sequence_privilege(current_user,c.oid,'UPDATE') AS can_update
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind='S'`;
  const journalSequence = sequences.find(sequence => sequence.nspname === 'public' && sequence.relname === 'sync_changes_id_seq');
  if (capability === 'homedash_runtime' && !journalSequence) fail();
  if (sequences.some(sequence => sequence.can_select || sequence.can_update ||
    sequence.can_use !== (capability === 'homedash_runtime' && sequence === journalSequence))) fail();

  const tables = await sql`SELECT n.nspname,c.relname,c.relrowsecurity,
      has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS access,
      has_table_privilege(current_user,c.oid,'TRUNCATE,REFERENCES,TRIGGER') OR
        has_any_column_privilege(current_user,c.oid,'REFERENCES') AS ddl,
      has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES') AS column_access,
      has_table_privilege(current_user,c.oid,'SELECT') AS can_select,
      has_table_privilege(current_user,c.oid,'INSERT') AS can_insert,
      has_table_privilege(current_user,c.oid,'UPDATE') AS can_update,
      has_table_privilege(current_user,c.oid,'DELETE') AS can_delete,
      has_any_column_privilege(current_user,c.oid,'INSERT') AS column_insert,
      has_any_column_privilege(current_user,c.oid,'UPDATE') AS column_update
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f')`;
  if (capability === 'homedash_authenticator') {
    if (tables.some(table => table.access || table.column_access)) fail();
  } else {
    if (tables.some(table => (table.access || table.column_access) &&
      (table.nspname !== 'public' || !runtimeTables.has(table.relname) || !table.relrowsecurity || table.ddl))) fail();
    for (const name of runtimeTables) {
      const table = tables.find(value => value.nspname === 'public' && value.relname === name);
      const insert = name !== 'audit_logs';
      const updateAndDelete = insert && name !== 'sync_changes' && name !== 'finance_transactions' && name !== 'finance_commands';
      if (!table || !table.can_select || table.can_insert !== insert || table.column_insert !== insert ||
        table.can_update !== updateAndDelete || table.column_update !== updateAndDelete ||
        table.can_delete !== updateAndDelete) fail();
    }
  }

  const functions = await sql`SELECT p.proname,p.prosecdef,p.proconfig,
      pg_get_userbyid(p.proowner) AS owner,pg_get_function_identity_arguments(p.oid) AS arguments,
      has_function_privilege(current_user,p.oid,'EXECUTE') AS executable,
      EXISTS(SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
        WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='auth_api' ORDER BY p.proname`;
  if (functions.map(fn => fn.proname).join(',') !== identityOperations.join(',')) fail();
  const isAuthenticator = capability === 'homedash_authenticator';
  if (functions.some(fn => fn.owner !== 'homedash_auth_executor' || !fn.prosecdef || fn.public_execute ||
    fn.executable !== isAuthenticator || fn.arguments !== 'p_input jsonb' ||
    !(fn.proconfig as string[] | null)?.includes('search_path=pg_catalog, pg_temp'))) fail();
  const [otherFunctions] = await sql`SELECT EXISTS(SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE p.prosecdef AND n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','auth_api')
      AND has_function_privilege(current_user,p.oid,'EXECUTE')) AS executable`;
  if (otherFunctions.executable) fail();

  const [executor] = await sql`SELECT rolcanlogin,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,
    EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid) AS membership,
    EXISTS(SELECT 1 FROM pg_class WHERE relowner=r.oid AND relkind IN ('r','p','v','m','S','f')) AS owns_relation
    FROM pg_roles r WHERE rolname='homedash_auth_executor'`;
  if (!executor || Object.values(executor).some(Boolean)) fail();
  return identity;
}

export async function validateDatabaseConnections(runtime: postgres.Sql, auth: postgres.Sql): Promise<void> {
  const runtimeIdentity = await validateConnection(runtime, 'homedash_runtime');
  const authIdentity = await validateConnection(auth, 'homedash_authenticator');
  if (runtimeIdentity.login === authIdentity.login || runtimeIdentity.database !== authIdentity.database ||
    runtimeIdentity.address !== authIdentity.address || runtimeIdentity.port !== authIdentity.port) {
    throw new Error('PostgreSQL runtime and authentication connections must use separate logins on the same database server.');
  }
}
