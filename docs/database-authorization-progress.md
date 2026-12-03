# Database authorization: transaction foundation

Task 3 remains open. The runtime now supplies `withRlsTransaction` and finite-route `rlsContextMiddleware`/`getRlsTransaction`. Migration `0003_versioned_rls_context` installs the existing RLS/CDC definitions once and adds a restrictive context guard to all 22 protected household/domain tables. This is a tested integration foundation; the production domain services still use in-memory adapters and are not protected by these database transactions.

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

Runtime deployment must use a separately provisioned non-owner role without superuser, `BYPASSRLS`, inherited owner membership or policy/DDL privileges. Migration/authentication access must be separate and narrowly designed. The current authentication repository still requires trusted identity/bootstrap privileges; least-privilege authentication functions/roles and production runtime-pool provisioning are unfinished. Owners bypass ordinary RLS: fixture grants do not establish a completed production deployment. Do not grant auth-table access broadly or add permissive policies as a workaround.

## Versioned installation and evidence

Normal startup uses the migration journal under the existing session advisory lock; it no longer reapplies `src/rls.sql`. Missing migration directories/journals fail startup. Historical migrations `0000`–`0002` are unchanged. Future policy/trigger changes require a new migration rather than edits to `0003`. Repeated startup preserves installed policy state and existing data.

The previous unversioned SQL is retained only as `packages/server-schema/test/fixtures/pre-versioned-rls.sql` to exercise populated upgrades. Explicit `rlsSqlPath` is for diagnostic/upgrade fixtures only. `migrationsFolder: null` skips the schema journal only when an existing explicit SQL file is supplied; production startup must use the normal journal.

`pnpm --filter @homedash/server test:rls` with PostgreSQL creates isolated databases and an actual login role with `NOSUPERUSER NOBYPASSRLS`, distinct from the owner. Sixteen cases cover tenant CRUD/WITH CHECK, all-table caregiver/unknown-role denial, missing/expired scopes, commit/rollback, concurrent pooled connections, expiry while queued or working, finite HTTP failure handling (including replacement of finalized success responses after rollback), repeated startup and a populated legacy-policy upgrade. The PostgreSQL CI job runs this suite. The fixture's privileged setup identity is not its protected-query identity.

An existing CDC deletion defect was exposed while building the fixture: deleting a household cascades into domain DELETE triggers which try to journal against the already-deleted household, raising FK error `23503`. Fixture reset uses `TRUNCATE`; the production deletion/tombstone design remains an explicit Task 4/5 release follow-up. These tests do not prove household deletion, all ordinary-role policies, durable production domain routes or caregiver SQL support.

Review coverage follow-up: all-table denial queries currently populate only a subset of the protected tables. The migration installs guards on all 22; add populated fixtures or catalog assertions per table to strengthen that regression proof.
