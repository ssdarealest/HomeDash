# Database authorization progress

Task 3 remains open. The runtime supplies `withRlsTransaction` and finite-route `rlsContextMiddleware`/`getRlsTransaction`. Migration `0003_versioned_rls_context` installs the existing RLS/CDC definitions once and adds a restrictive context guard to all 22 protected household/domain tables. Production utility bill creation and listing now use this transaction boundary and an injected PostgreSQL repository. The remaining domain flows still require persistent repository integration.

Utility bill routes authenticate current persisted sessions before opening the transaction. Their request-bound repository reads non-deleted history and inserts bills through the same transaction, with CDC committed atomically. Production passes the validated runtime pool, and app construction requires an identity repository alongside it. Admin, senior and teen permissions retain their existing behavior. Caregiver requests receive 403 before domain work. Errors roll back, including expiry during a blocked statement, which produces 401. Concurrent spike checks use the committed history visible at their read under READ COMMITTED and may see the same prior history.

Migration `0006_runtime_journal_sequence` grants runtime USAGE on `public.sync_changes_id_seq`, required by the existing CDC trigger's bigserial cursor allocation. Startup requires that permission and rejects sequence SELECT/UPDATE, access to other sequences, sequence ownership and authentication sequence access. Historical migrations remain unchanged. The SQL adapter preserves calendar dates for PostgreSQL validation and refuses stored amounts outside JavaScript's safe integer range. The bill create contract requires safe integer cents.

## Repository contract

The caller must first verify the access credential and check its current persisted session, membership, role and authority. The helper does not authenticate a JWT or look up current database membership. It accepts only trusted session fields, including UUID user/household/member identity, a known role and a current integer expiry within one hour. It copies that scope before waiting for a pool connection.

```ts
// authenticatedSession was already verified and checked against current state.
const result = await withRlsTransaction(runtimePool, authenticatedSession, async tx => {
  // Pass tx into every repository used by this operation.
  return groceryRepository.list(tx, authenticatedSession.householdId);
});
```

The callback runs on one native postgres.js transaction. Parameterized `set_config(..., true)` binds household, user, role, member, optional patient/actions and session deadline locally to that transaction. Only queries issued through its `tx` share those settings. Queries on the outer pool are outside the boundary. Await all work; do not retain the transaction or schedule work that outlives the callback. Do not send external side effects before commit.

Scope/deadline checks run before acquisition, after acquisition, after binding and after the callback. SQL policy checks use `clock_timestamp()` so an expired scope stops seeing protected rows during a long transaction; a callback that finishes after expiry rolls back. Thrown work rolls back. Context disappears when the connection returns to the pool. This does not define atomic ordering between membership revocation and an already-authorized domain transaction; that remains a repository/policy requirement.

For finite Hono routes, mount the middleware after current-session authentication and use `getRlsTransaction(c)` inside every protected repository call. Returned HTTP errors and Hono-handled exceptions roll back; the accessor becomes unavailable after the handler finishes. Never mount this middleware on SSE, streaming or long-lived handlers. Do not retain the raw transaction obtained from the accessor. Response streaming/external effects cannot be rolled back.

No global transaction middleware is mounted on the existing in-memory services. Wrapping their work in an unused SQL transaction would not make it durable or tenant-isolated. Task 4 must inject actual transaction-aware repositories, including their authorization reads and writes.

## Database policy and deployment boundary

The restrictive guard requires an ordinary known role (`admin`, `senior`, `teen_child`), nonempty UUID household/user/member context and a current deadline, in addition to each table's existing permissive policy. Missing/expired context denies access. Unknown roles and caregiver guests have no direct SQL capability on these 22 tables. Caregiver REST health authorization remains available through its scoped application service, currently backed by in-memory domain state. Patient/action-aware SQL and safe CDC must exist before allowing caregiver domain SQL or sync.

The settings are trusted application context, not database credentials or protection against arbitrary SQL execution. They do not prove that the claimed member owns the supplied household. Repositories must receive verified current scope, bind parent/child ownership and use the returned transaction. The complete ordinary-role/resource/action matrix and review of every policy remain open.

Migration `0005_identity_boundary` separates three database capabilities. The `homedash_authenticator` group can execute twenty fixed `auth_api` operations. Its login has no direct application-table privileges or private-helper access. A non-login `homedash_auth_executor` owns the functions, has no role members, owns no tables and has no superuser or RLS bypass. Its nine-table grants and executor policies support identity/bootstrap and atomic account-session audit writes. All twenty APIs and eight private helpers pin `search_path` to `pg_catalog, pg_temp` and qualify application relations.

The separate `homedash_runtime` group receives CRUD on twenty domain tables, SELECT/INSERT on `sync_changes` and SELECT on `audit_logs`, subject to the existing transaction-context policies. It cannot access credentials, account/caregiver sessions, invitations, users or authentication functions. Production domain services still use their in-memory adapters. Task 4 must pass this runtime pool's authenticated transaction to durable repositories before domain RLS protects those routes.

`packages/server-schema/src/provision.ts` runs migrations with `MIGRATION_DATABASE_URL`, then creates or rotates fixed `homedash_app_auth` and `homedash_app_runtime` logins using distinct passwords. Their capability memberships inherit privileges and disallow `SET ROLE` and administration. Provisioning rejects unsafe existing attributes, settings, memberships, ownership and direct grants. Password DDL uses PostgreSQL quoting and SCRAM verifiers. These login names are cluster-wide, so one cluster uses one application credential pair across its HomeDash databases.

The running server requires separate `AUTH_DATABASE_URL` and `DATABASE_URL`, rejects migration credentials in its environment and validates actual connected identities before app construction. Validation rejects owner/elevated roles, extra memberships or `ADMIN OPTION`, DDL, authentication table access, extra audit/sync writes, missing domain grants, and missing or unsafe APIs. Both connections must reach the same database server. Compose runs provisioning as a one-shot dependency and passes only restricted URLs to the server. Local Bun commands use explicit separate environment files to avoid automatically loading owner credentials from `.env`.

The fixed authentication API trusts the application to verify WebAuthn and JWT signatures before its calls. SQL checks current persisted session, membership, role, patient/actions and deadlines where required. It serializes refresh, consumption and revocation, rechecks expiry after lock waits and commits account-session audit events with their state changes. Restricting SQL operations preserves that application trust boundary.

## Versioned installation and evidence

The separate migration command uses the journal under the existing session advisory lock. Missing migration directories/journals fail migration. Historical migrations `0000`–`0004` are unchanged. Future policy/trigger/function changes require a new migration. Repeated migration preserves installed policy state and existing data. The serving process validates the installed boundary before accepting requests.

The previous unversioned SQL is retained only as `packages/server-schema/test/fixtures/pre-versioned-rls.sql` to exercise populated upgrades. Explicit `rlsSqlPath` is for diagnostic/upgrade fixtures only. `migrationsFolder: null` skips the schema journal only when an existing explicit SQL file is supplied; production startup must use the normal journal.

`pnpm --filter @homedash/server test:rls` with PostgreSQL creates isolated databases and an actual login role with `NOSUPERUSER NOBYPASSRLS`, distinct from the owner. Sixteen cases cover tenant CRUD/WITH CHECK, all-table caregiver/unknown-role denial, missing/expired scopes, commit/rollback, concurrent pooled connections, expiry while queued or working, finite HTTP failure handling (including replacement of finalized success responses after rollback), repeated startup and a populated legacy-policy upgrade. The PostgreSQL CI job runs this suite. The fixture's privileged setup identity is not its protected-query identity.

An existing CDC deletion defect was exposed while building the fixture: deleting a household cascades into domain DELETE triggers which try to journal against the already-deleted household, raising FK error `23503`. Fixture reset uses `TRUNCATE`; the production deletion/tombstone design remains an explicit Task 4/5 release follow-up. These tests do not prove household deletion, all ordinary-role policies, durable production domain routes or caregiver SQL support.

Review coverage follow-up: all-table denial queries currently populate only a subset of the protected tables. The migration installs guards on all 22; add populated fixtures or catalog assertions per table to strengthen that regression proof.

The identity increment adds eight real PostgreSQL boundary cases, six startup-validation cases and five expiry/lock-wait cases. Existing twenty passkey, thirty-nine caregiver and twenty-one account-session/audit cases now execute repository and HTTP authentication through actual restricted logins. Four provisioning integration cases cover safe creation, quoted passwords, SCRAM rotation and refusal of unsafe existing roles. The PostgreSQL CI job runs the new suites, and the Compose job checks production provisioning and server startup. Full role/resource policy, durable domain repositories, existing-volume production upgrades and native acceptance remain open.
