# HomeDash development handover

Prepared on **December 11, 2026 (UTC)** for an agent taking over the rework on `refactor/v2`.

## Allergy persistence on December 11, 2026, Asia/Bangkok

Task 4 now persists allergy create/list through an injected `AllergyRepository` and the existing finite authenticated request transaction. Separate application instances and reconstructed restricted connections read committed records. Ordinary admin/senior/teen health permissions are preserved. Caregivers read only live allergies for their signed active non-guest patient with `read`. Guest mutations and household journal access remain denied. Medications, medication logs and shifts still need persistence.

Migration `0009_allergy_persistence` adds the composite patient/household foreign key and scoped caregiver SELECT policy. Invalid legacy cross-household references stop the upgrade atomically for correction. Valid rows and tombstones survive repeated upgrades. Migrations `0000`–`0008` retain their contents. Ordinary writes retain the existing invoker CDC trigger, so allergy and journal commit or roll back together. Patient checks hold a shared member lock and recheck active membership after insertion/CDC. Expiry during a blocked write rolls back both rows. Token expiry returns 401 and patient expiry returns 400.

Severity still defaults to `critical`. Text keeps the existing 100 UTF-16 code-unit allergen limit and optional descriptions. NUL and unpaired surrogate input is rejected before PostgreSQL can reject or replace it. UUID filters are validated, and list operations exclude soft-deleted records. Review exposed that meal planning still read the old allergy map. Its existing warning scan now receives persisted allergies through the current meal request transaction. Meal-plan storage remains in memory. A restricted HTTP regression failed before the correction and now passes across applications, including foreign-household and deleted-allergy exclusions.

The new suites cover 15 restricted-login HTTP cases, ten populated/invalid-legacy migration cases and six protocol/repository cases. Initial regressions reproduced lost records across instances, missing composite scope, accepted invalid legacy rows, missing caregiver SQL reads, exposed guest tombstones and unpersistable text. Independent review found the meal-warning regression and found no further material issue after correction. Both new PostgreSQL suites are explicitly included in CI.

Final uncached serial verification on portable Node 24.22.2 and PostgreSQL 17.7 passed **674 package tests with 11 Valkey-dependent skips**, plus the OpenAPI build fixture. Typecheck passed all 15 tasks, non-mobile builds passed eight and Drizzle reports no schema drift. All 278 installed licenses pass the allowlist; license-check regressions pass ten cases with one Windows-inapplicable skip. Dependency audit still reports eight advisories with two critical, two high and four moderate.

Implementation `25151b2` passed Node, PostgreSQL including both new allergy suites, live Valkey, secret scanning and production Docker Compose in both push and pull-request CI. Compose migrated/provisioned the database and received `status=ok` from the restricted server. Flutter still fails parsing/formatting in `notification_listener_channel.dart` and `grocery_checkout_sheet.dart`, with 35 formatting differences. Dependency audit retains eight advisories. [Allergy implementation CI](https://github.com/ssdarealest/HomeDash/actions/runs/49061103707)

Native/offline integration, complete role/resource policies and authority/write ordering remain open. Continue with the coupled medication stock/log/idempotency and shift assignment workflows, then meal-plan, vault/break-glass, notification/ingest and durable HTTP sync repositories. Existing Flutter parsing/formatting and eight dependency advisories remain release gates.

## Vitals persistence on December 11, 2026, Asia/Bangkok

Task 4 now persists vital create/list/trend operations through an injected `VitalsRepository` and the existing finite authenticated RLS transaction. Reconstructed applications and separate restricted connections read the same committed history. Soft-deleted readings are excluded. Existing ordinary roles retain household health access. Caregivers read only their signed active patient with `read` and record only with both `read` and `record-vitals`; they cannot update/delete readings or read/write household CDC directly. Other health operations still use their existing in-memory state.

Migration `0008_vitals_persistence` adds the composite patient/household foreign key and finite numeric checks. Invalid legacy cross-household or NaN rows stop the upgrade atomically for operator correction. Populated valid histories and tombstones survive repeated upgrades. Migrations `0000` through `0007` retain their contents. A dedicated `homedash_vitals_cdc` NOLOGIN role owns the pinned-search-path trigger, with only public-schema USAGE, journal INSERT and sequence USAGE. The trigger validates its public source relation and writes the CDC event in the source transaction. Runtime/auth cannot execute it or attach it to forged temporary rows. Startup validates the executor's effective authority and exact enabled trigger binding.

Both values accept finite numbers between -9999.99 and 9999.99 with at most two decimal places. Sub-cent exponent values are rejected before PostgreSQL can round them. UTC timestamp inputs require a real calendar date in years 0001–9999 and normalize to ISO milliseconds before storage. Patient/type filters are validated. Ordinary writes lock and recheck an active non-guest patient. Caregiver writes use scoped patient reads, with a final active-patient check after CDC waits. Expiry during a blocked write rolls back the reading and journal together. Ordering an already-started request against actor/session/grant or caregiver-patient revocation remains pending under Task 3.

The new 18-case restricted-login HTTP suite covers replicas/restarts, pooled tenant isolation, existing roles, patient/action scope, current authority, numeric/date/filter boundaries, soft deletes, direct SQL policies, trigger forgery, CDC rollback and token/patient expiry during blocked writes. Five new migration cases cover populated upgrades and rejected legacy data. Independent review found the exponent-number and year-zero/fractional-timestamp edge cases; behavioral regressions failed before their fixes and pass afterward.

Final uncached serial verification on portable Node 24.22.2 and PostgreSQL 17.7 passed **643 package tests with 11 Valkey-dependent skips**, plus the OpenAPI build fixture. This includes 18 vitals HTTP cases, 17 startup cases, 18 migration cases and the existing health/caregiver suites. Typecheck passed all 15 tasks, non-mobile builds passed eight and Drizzle reports no schema drift. All 278 installed package licenses pass the allowlist; license-check regressions pass ten cases with one Windows-inapplicable skip. Dependency audit still reports eight advisories with two critical, two high and four moderate. PostgreSQL CI explicitly includes both new vitals suites.

Implementation `a0c0ed0` passed Node, PostgreSQL including both new vitals suites, live Valkey, secret scanning and Docker Compose in both push and pull-request CI. Compose migrated/provisioned the database and received `status=ok` from the restricted server. Flutter still fails parsing/formatting in `notification_listener_channel.dart` and `grocery_checkout_sheet.dart`, with 35 formatting differences. Dependency audit still fails with the eight recorded advisories. These remain release gates. [Vitals implementation CI](https://github.com/ssdarealest/HomeDash/actions/runs/49054243088)

Continue with allergies and the coupled medication stock/log/idempotency and shift assignment workflows, then the remaining meal-plan, vault/break-glass, notification/ingest and durable HTTP sync repositories. Tasks 3 and 4 remain open. Native payload/storage compatibility, the complete role/resource matrix, authority/write ordering, generated API coverage, household-deletion CDC semantics and the existing Flutter/dependency release gates remain pending.

## Finance ledger and daily money persistence on December 11, 2026, Asia/Bangkok

Task 4 now persists accounts, transactions, groceries and chores through request-bound PostgreSQL repositories after current persisted-session authentication. Bills retain their existing durable adapter. All money effects, account balances, grocery archives, chore verification and automatic CDC share the finite RLS transaction. Two application replicas and a reconstructed connection see the same committed state.

Production transaction requests require `idempotencyKey` using 1–128 letters, digits, underscores or hyphens. Transfers also require a distinct `targetAccountId` in the same household and currency. Amounts must be positive safe integer cents and resulting balances must remain safe integers. Identical household/key/payload requests return the original transaction and changed payloads return 409. Production grocery checkout requires its own key and 1–500 selected `itemIds`. Only those checked items are archived after the expense succeeds. The durable receipt preserves the original result when later items are checked. Shared DTO fields stay optional for isolated legacy callers. Native clients need the updated payloads before using these production flows.

Chore approval pays once per chore ID using a permanent `rewarded_at` marker and deterministic ledger key. Unverify/completion toggles preserve that cash reward marker. Points remain the sum of currently completed, verified chores. Positive allowances require an active assigned member and a provisioned personal allowance account. Verification fails atomically if either is missing. A final recipient check after account, ledger and CDC waits rolls the reward back on membership expiry. Recurrence generation remains pending.

Migration `0007_finance_ledger` adds transfer/key metadata, household/key uniqueness, checkout receipts, reward markers and composite household foreign keys. Existing balances are retained through an opening adjustment against all historical income/expense entries. Historical signed amounts and unpaired transfers remain readable, with old transfers retaining zero balance impact. New inserts obey positive-safe-amount and transfer-shape checks. Legacy cross-household references stop migration with an actionable error. Runtime ledger and receipt tables permit SELECT/INSERT, and startup rejects UPDATE/DELETE authority. Migrations `0000` through `0006` retain their prior contents.

The uncached serial Windows suite passed **597 package tests with 11 Valkey-dependent cases skipped**, plus one OpenAPI build fixture, using portable Node 24.22.2 and PostgreSQL 17.7. Typecheck passed all 15 tasks, the non-mobile build passed eight and Drizzle generation reports no schema drift. The 22-case restricted-login HTTP suite covers persistence, replay, concurrency, tenant/member scope, safe amounts/dates, ledger reconciliation, append-only privileges, checkout rollback and one-time allowance rewards. Thirteen migration tests include populated 0006-to-0007 balances, historical transfers, verified chores and database command uniqueness. Independent review found and fixed missing SQL uniqueness and recipient expiry during lock waits, with regressions observed failing before the fixes.

Implementation commit `03d08e9` is published on PR #8. Both push and pull-request CI completed. The pull-request run passed Node build/tests/typechecks, PostgreSQL integration including all 22 new finance cases, live Valkey, secret scanning and Docker Compose. Compose migrated/provisioned the production database, started the restricted server and received `status=ok` from `/health`. Flutter still fails parsing/formatting in `notification_listener_channel.dart` and `grocery_checkout_sheet.dart`, with 35 formatting differences. Dependency audit still reports eight advisories, comprising two critical, two high and four moderate. These remain open release gates. [Implementation CI](https://github.com/ssdarealest/HomeDash/actions/runs/49043075510)

Continue with the remaining health, meal-plan, vault/break-glass, notification/ingest and durable sync repositories, coordinated with Task 3's complete role/resource matrix and authority/write ordering. Production Android ingestion still rejects requests until revocable companion enrollment exists. Database CDC is durable while HTTP sync still uses its in-memory journal. Native DTO/storage integration, recurrence, correction workflows, generated finance/daily-ops OpenAPI coverage and the existing Flutter/dependency release gates remain open.

## Utility bill persistence on December 11, 2026, Asia/Bangkok

Task 4 now has its first production domain repository flow. Bill create/list use the existing runtime pool through finite authenticated RLS transactions and a request-bound PostgreSQL repository. FinanceService accepts a utility bill repository, with an in-memory adapter for isolated callers. Production app construction supplies the runtime database and requires the persisted identity repository alongside it. Remaining finance account/ledger, daily-ops, health, vault, ingest and notification flows still require persistent integration.

Migration `0006_runtime_journal_sequence` grants USAGE only on `public.sync_changes_id_seq` to the runtime capability. Actual restricted-login inserts exposed that missing grant in the earlier boundary. Startup now requires it and rejects sequence SELECT/UPDATE, other sequence access, sequence ownership and authentication sequence access. The existing CDC trigger writes one journal event in the bill transaction. Historical migrations remain unchanged and Drizzle generation reports no schema drift.

The SQL adapter excludes soft deletes and preserves the API's date strings, ISO timestamps and optional fields. Date inputs pass through text casts before PostgreSQL validates them, avoiding the driver's normalization of impossible dates. Bill input requires safe integer cents, and a stored bigint outside that range fails explicitly with a server error instead of returning a rounded value. Such legacy rows require operator correction. Expiry during a blocked failing statement produces 401 after rollback. Spike calculations preserve the current all-history, case-insensitive provider/type behavior at the 1.25 threshold. Concurrent requests may use the same committed history under READ COMMITTED.

Fresh local verification passed **545 package tests with 11 Valkey-dependent cases skipped**, plus one OpenAPI build fixture, using Node 24.22.2 and PostgreSQL 17.7. The command uses `pnpm test --concurrency=1 --force --env-mode=loose` so Turbo passes database test configuration through. Typecheck passed all 15 tasks and non-mobile builds passed eight. The new restricted-login HTTP suite passed 13 cases, repository/service behavior passed three and startup validation passed 14. Regressions observed the old persistence, date, numeric and expiry failures before their fixes. Independent review found no remaining important issue in this increment.

CI includes the new real PostgreSQL bill suite. The remaining Task 3/4 gates include the complete role/resource matrix, ordering authority changes against domain writes, caregiver-aware SQL/CDC, durable HTTP sync and the other domain repositories. CDC rows from this increment are durable, while the HTTP sync service still uses its in-memory journal. Flutter/Dart parsing/formatting and the eight dependency advisories remain pending from the previous CI run. Docker, Flutter and Valkey acceptance await CI or an environment with those services. Continue by grouping finance ledger persistence with its daily-ops and ingest callers so account state stays consistent.

Implementation commit `47e9d83` is on PR #8. Its [CI run](https://github.com/ssdarealest/HomeDash/actions/runs/48976776881) passed Node checks, PostgreSQL integration, Valkey integration, secret scanning and Docker Compose, including production migration/provisioning and server startup. Flutter still fails parsing/formatting in the two previously recorded files. Dependency audit still reports eight advisories with two critical, two high and four moderate. These remain open release gates.

## Identity database boundary on December 11, 2026, Asia/Bangkok

Task 3 now has a restricted authentication SQL interface and separate runtime credentials. Migration `0005_identity_boundary` implements all twenty identity repository operations plus eight private helpers, with a constrained non-login executor, pinned search paths, explicit table/function grants and executor RLS policies. Existing credential/session/invitation data survives upgrade. The repository preserves its public API and date values through parameterized SQL function calls.

The one-shot provisioning process uses `MIGRATION_DATABASE_URL` and separate raw application passwords to migrate and create or rotate `homedash_app_auth` and `homedash_app_runtime`. The server receives only `AUTH_DATABASE_URL` and `DATABASE_URL`, validates both actual identities and privileges before app construction, and rejects migration credentials in its environment. The runtime group receives twenty domain CRUD tables, SELECT/INSERT on sync changes and SELECT on audit logs. Authentication has no direct application-table access. SQL still relies on the application to verify passkeys and JWT signatures before capability calls.

Local Bun commands use explicit `.env.migration` and `.env.runtime` files with `--no-env-file --env-file=...`. Loading the complete Compose `.env` into the server would include owner credentials and fail startup. README and `.env.example` document the separate process setup. The production Compose dependency waits for provisioning to complete. The image build excludes host dependencies/environment files and builds the server dependency closure. PostgreSQL remains version 17. No dependency version changed. `postgres` moved from server development dependencies to runtime dependencies.

Fresh Windows verification used portable Node 24.22.2 and PostgreSQL 17.7 on an isolated loopback test instance. The uncached serial full suite passed **521 package tests with 11 Valkey-dependent cases skipped**, across 15 Turbo tasks. The mobile package contributed 54 TypeScript harness tests. Full typecheck passed 15 tasks and the non-mobile build passed eight. Schema generation reports no changes after recording users RLS in the new migration snapshot. Existing migrations `0000` through `0004` remain unchanged. Bun 1.3.13 executed both CLI entry points and verified explicit environment-file isolation. Actual provisioning with `INHERIT TRUE, SET FALSE` memberships passed startup validation on separate restricted login connections.

The focused database evidence includes eight boundary/upgrade cases, six startup-validation cases, five expiry/lock-wait cases, four provisioning integration cases, the existing eighty passkey/caregiver/session HTTP cases through restricted logins, sixteen non-owner RLS cases and twelve migration cases. Independent review found and fixed missing account expiry checks, caregiver revocation after authority expired during grant/member lock waits, missing auth schema usage checks, schema creation authority, role `ADMIN OPTION`, and extra audit/sync writes. Regressions observed failure before the corresponding fixes and pass afterward.

Docker and Flutter are unavailable locally. The [CI run for `ae7b776`](https://github.com/ssdarealest/HomeDash/actions/runs/48909597634) passed Node checks, PostgreSQL integration, Valkey integration, secret scanning and Compose. The production Compose check completed provisioning, started the server with restricted credentials and received `status=ok` from `/health`. CI now generates and masks a disposable signing key. `.gitleaksignore` includes the exact historical fingerprint of the replaced synthetic CI value.

Flutter still fails Dart parsing/formatting in `notification_listener_channel.dart` and `grocery_checkout_sheet.dart`, with 35 formatting differences. Audit still reports eight advisories, comprising two critical, two high and four moderate. TypeScript lint still executes zero tasks. Durable domain repositories, the full role/resource matrix, current-authority/write ordering, caregiver-aware SQL/CDC, existing-volume production upgrades and native acceptance remain release gates. Continue with transaction-aware PostgreSQL domain repositories under Task 4 and coordinate their policy work with Task 3.

## Continuation on December 12, 2026

The continuation closes the in-memory journal's cross-household disclosure and daily-operation writes occurring before authorization. Each household now has its own journal sequence, pages and high-water marks. Grocery checks, chore toggles and chore verification validate the caller's household before state changes or allowance effects. Clients that used the previous globally numbered journal must clear cached synced data and restart cursors at zero before reconnecting. Durable domain repositories and sync reset/retention protocols remain open.

The Node/PostgreSQL/Valkey CI jobs install pnpm before requesting its setup-node cache. The historical secret-scan finding was privately confirmed as public architecture prose. `.gitleaksignore` excludes only its exact historical fingerprint. Actual Gitleaks 8.24.3 scanning changed from one finding to zero for the recorded CI range, and a synthetic new credential remained detectable. Scanner PR comments are disabled because the job has a read-only token.

The license checker now invokes the lifecycle package-manager executable directly, using Node for JavaScript entry files. This repairs Windows `spawnSync pnpm ENOENT` without a shell or allowlist changes. `pnpm check:licenses:test` passed ten command/report behavior cases, with one POSIX-only case skipped on Windows. CI runs the same regressions. The real checker approved all 278 installed packages on this platform.

Fresh verification used a checksum-verified portable Node 24.22.2 on Windows. The system Node 26.3.0 did not compile the installed optional better-sqlite3 native package. No dependency versions or lockfile changed. `pnpm test --concurrency=1 --force` passed 372 package tests with 118 integration tests skipped, plus one OpenAPI build fixture. PostgreSQL and Valkey are unavailable here. Typecheck passed 15 Turbo tasks and the non-mobile build passed eight. The mobile package result is its TypeScript harness. Flutter/Dart and Docker executables are unavailable. The dependency audit still reports two critical, two high and four moderate advisories. Non-mobile lint still executes zero tasks.

Independent review found no Critical, Important or Minor issue in the household authorization changes. Task 3 and the first-release gates remain open. The least-privilege database boundary still requires narrow authentication access and transaction-aware persistent domain repositories. The original handover sections below record the prior baseline and historical CI failures.

Implementation commits are `5571732` for journal isolation, `5c720cc` for daily-operation authorization and `4c24f65` for CI/license tooling. Continue from these increments and inspect current PR checks before repeating historical repairs.

### CI follow-up

The [PR run for `59dabe6`](https://github.com/ssdarealest/HomeDash/actions/runs/48900330842) passed Node build/tests/typechecks, secret scanning and PostgreSQL integration. PostgreSQL exercised 12 migration, 20 passkey, 39 caregiver, 21 account-session/audit and 16 non-owner RLS cases. All 11 license-checker behavior cases passed on Linux. The audit still rejected eight advisories, Flutter failed formatting/parsing, and Compose could not pull the configured MinIO image.

Valkey reached a previously hidden Node module-resolution error before its checks. The integration launcher now uses the installed Vitest runner to transform TypeScript imports, with the original real-service assertions retained. A subprocess regression proves that missing configuration reaches the required-URL error after module loading. Local focused checks passed 33 tests with the real-service case skipped, and runtime typecheck passed. The final local runtime suite passed 97 tests with eight integration cases skipped.

Both Compose files now build MinIO from official release commit `9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a`, using independently verified digest-pinned Go/Alpine bases. The build preserves upstream release flags and license files. Commands, credentials, volumes, ports and health checks retain their previous configuration. CI explicitly builds before starting and running the original smoke checks. Existing-volume upgrades and full S3 workflows are untested. The community repository is archived, leaving ongoing storage maintenance as an operational release decision. [Official release](https://github.com/minio/minio/releases/tag/RELEASE.2025-10-15T17-29-55Z)

The [PR run for `c0b660a`](https://github.com/ssdarealest/HomeDash/actions/runs/48902121847) passed five jobs, including Node checks, PostgreSQL integration, Valkey integration, secret scanning and Docker Compose infrastructure smoke. Valkey ran its roundtrip/atomic-claim case, access-session integration and both rate-limit suites with a real service. MinIO compiled, reported the pinned release/commit, started, and passed the original PostgreSQL/Valkey/MinIO health checks. Flutter still fails Dart parsing/formatting, and dependency audit still rejects eight advisories. TypeScript lint executes zero tasks despite the Node job passing. Production deployment, existing-volume upgrades, full S3 behavior and native-client acceptance remain release gates.

A subsequent documentation-only run at `d56ebe0` passed PostgreSQL, Valkey, scanning and Compose but reproduced benchmark contention in the parallel Node suite. HLC took 117 ms against 100 ms and P2P took 78 ms against 50 ms. CI now schedules package tasks and Vitest files serially, preserving both limits and every explicit concurrency test. It invokes Turbo's public Node CLI directly to preserve the argument delimiter across platforms. The complete uncached local serial suite passed 373 tests with 119 integration cases skipped, plus the OpenAPI build fixture, across 15 Turbo tasks. Both benchmark cases passed in 40 ms total. This reduces competing test-process load; hosted-runner timing remains variable. Read the current PR checks for remote acceptance of the scheduling change.

## 1. Resume from here

**Task 3 is in progress. The project is not ready for release or merge based on the recorded evidence.** Several backend authentication increments are implemented, tested locally, reviewed, committed, and pushed. Production domain persistence, complete authorization/RLS deployment, native-client acceptance, and green CI remain unfinished.

| Item | State at handover |
| --- | --- |
| Repository | [ssdarealest/HomeDash](https://github.com/ssdarealest/HomeDash) |
| Working branch | `refactor/v2`, tracking `origin/refactor/v2` |
| Existing PR | [PR #8](https://github.com/ssdarealest/HomeDash/pull/8), open against `main` |
| PR title | `refactor: establish rework gates and scoped access` |
| Latest implementation commit | `6ee3d8b3e3c51bf3e5185dccc13ecf6e83303e45` — `feat(auth): add transactional session audit events` |
| Implementation publication | That commit is pushed; PR description includes the audit increment and 479-test local result |
| Pending implementation changes | None at the start of this handover-document change |
| This document | A separate documentation commit follows the implementation baseline above; use `git log -1` for the actual current tip |
| Recommended next backend focus | Least-privilege authentication/runtime database access, coordinated with transaction-aware domain repository work |

Do not restart the verification-lock, Astryx setup, passkey, caregiver, transaction-foundation, rate-limit, account-session, or account-session-audit increments. Their remaining limitations are listed below; they are not reasons to repeat the completed implementation.

## 2. User intent and working scope

The ongoing user request is to continue [REWORK_PLAN.md](REWORK_PLAN.md) on `refactor/v2`, verify the previously uncommitted verification-lock work first, continue Task 3, test changes, use conventional commits, push, and update the existing PR #8. The lock verification and publication have already happened.

The user also directed that future user interfaces use Astryx components. The requested packages were installed, `@astryxdesign/cli init` was run, generated conventions were read, and UI follow-up **Task 8a** was added to the plan. Do not reinstall or rerun initialization as a substitute for continuing development.

The current user request is to publish this detailed handover so another agent can take over. Routine development commits, pushes to this branch, and PR-description updates were already authorized. A merge or deployment was not requested.

Preserve the pnpm/Turborepo monorepo, TypeScript/Hono backend, PostgreSQL/Drizzle schema, Valkey, and Flutter/Dart/Drift client. Do not create a replacement application or silently change the client framework.

## 3. Read these sources first

Read current code when a historical progress note conflicts with a later increment. Some early plan notes describe gaps that subsequent continuation notes close; the full task acceptance gates still apply.

1. [AGENTS.md](AGENTS.md): repository conventions and generated Astryx guidance.
2. [REWORK_PLAN.md](REWORK_PLAN.md): authoritative task sequence, remaining checklists, stop-ship findings, acceptance gates, and the later product roadmap.
3. [Authentication progress](docs/auth-session-progress.md): passkey/bootstrap, account and caregiver API contracts, rollout, expiry, and compatibility restrictions.
4. [Database authorization progress](docs/database-authorization-progress.md): trusted transaction contract, policy installation, production role/repository limitations, and deletion defect.
5. [Account session management](docs/account-session-management.md): listing, selected revocation, event history, ordering, ownership, and limits.
6. [Authentication rate limits](docs/auth-rate-limits.md): exact admission budgets, responses, proxy behavior, and cache semantics. Its general audit follow-up must be read alongside the later bounded session-audit increment.
7. [PR #8](https://github.com/ssdarealest/HomeDash/pull/8): published summary, local verification, compatibility gates, and deferred review findings.

The current machine also has ignored working notes, briefs, review packages, test logs, and PR drafts under `.superpowers/sdd/REWORK_PLAN/`. Those are useful locally but are **not available from a fresh clone**. This handover and the tracked documents above carry the portable continuation information. Historical agent chats are not required.

## 4. Workspace and toolchain

The active branch is checked out in this existing isolated worktree:

```text
/home/codespace/.codex/worktrees/b960/HomeDash
```

The original checkout at `/workspaces/HomeDash` is on `main` and has user-owned untracked `IDEA.md` and `REWORK_PLAN.md`. Do not overwrite, stage, delete, or move those files while working on the refactor branch. Run Git and development commands in the active worktree, or use a clean checkout of the remote branch on another machine.

On a fresh checkout, fetch and select `refactor/v2`, then inspect status and history before editing. On this machine, reuse the existing branch worktree rather than trying to check the same branch out twice.

Toolchain pinned/observed at handover:

- Node **24.22.2**, from `.node-version`; the local executable matches.
- pnpm **11.5.2**, from `package.json`; the local executable matches.
- PostgreSQL **17** and Valkey **8** are the integration/Compose targets.
- Bun is the production server host; it is unavailable in the current local environment.
- Flutter and Dart SDK executables are unavailable locally. CI can install Flutter, but its mobile job is failing.
- Docker CLI is present; that alone does not establish a running daemon or successful Compose acceptance.
- `rg` is unavailable in this environment; use `grep`, `find`, or Python as needed.

Use `pnpm install --frozen-lockfile` on a fresh environment. Keep dependency declarations/catalog/lockfile coherent. Do not change versions merely to reproduce the already-recorded backend milestones.

## 5. Completed implementation milestones

These commits are already on the remote branch. They establish bounded capabilities, not completion of Tasks 1–3 or the release plan.

| Commit | Milestone |
| --- | --- |
| `53a6b09` | Initial build/CI/Flutter command foundations; complete CI acceptance remains open |
| `54a86ca` | Validated server configuration foundation |
| `f69db89` | Migration advisory-lock lifecycle hardening and verification |
| `789b7c8` | Initial revocable caregiver-session foundation, later superseded by persisted caregiver grants |
| `8295f32` | Astryx initialization, generated agent conventions, and UI Task 8a |
| `664ac2f` | Persisted credentials, account sessions, and schema foundation |
| `42b0753` | Verified passkeys with persisted account sessions |
| `17a5e69` | Caregiver patient/action authorization boundary |
| `b79cca1` | Persisted scoped caregiver invitations and sessions |
| `e0e9c61` | Transaction-local RLS helper, finite HTTP boundary, and versioned policy installation |
| `0f288bb` | Shared atomic credential-exchange rate limits |
| `2309902` | Self-service account-session metadata and selected revocation |
| `6ee3d8b` | Transactional account-session audit events and owner event-history API |

### Migration/advisory-lock foundation

The runner owns and closes a dedicated client when given a URL. Injected clients must be exclusively used and configured with `max: 1`, `max_lifetime: 0`, and `idle_timeout: 0`; otherwise a session advisory lock can move or disappear between backend sessions. Caller-owned clients remain caller-owned. Clean install, concurrent migration, failure cleanup, and populated upgrades have real PostgreSQL coverage. Migration errors and missing migration metadata fail startup.

Do not edit historical migration SQL to implement new policy/schema behavior. Current migrations are `0000` through `0004`, with journal/snapshots tracked. The next schema change requires a new migration after `0004`.

### Persisted account and passkey authentication

SimpleWebAuthn verifies registration and assertions, including origin/RP, challenge operation/session binding, single-use challenge consumption, user verification, signature, handle, and guarded counter updates. Integration fixtures use real P-256 signatures and CBOR; they do not establish hardware attestation or native-provider compatibility (`fmt: none` is intentional).

An explicit operator bootstrap creates the first owner and credential transactionally, optionally in an existing household. It refuses after any credential record exists, including revoked credentials. Bootstrap is not account recovery. Authenticated registration derives identity from the current account session; callers cannot select a user/role arbitrarily.

Access tokens are signed and validated for issuer, audience, subject, session identity, role, household, and expiry. Default access lifetime is 15 minutes, with a one-hour maximum. Logical account sessions last seven days from verified login; rotating refresh credentials do not extend that deadline. PostgreSQL stores refresh digests, not plaintext refresh credentials. Current persisted session, credential, membership, and role are checked at HTTP/SSE authorization boundaries.

### Persisted caregiver grants and scoped health access

An active household admin invites an active non-guest patient in the same household. PostgreSQL stores opaque invitation/session credential hashes, consumes once under concurrency, and creates real guest user/member/session identities transactionally. Refresh is single-use rotation bounded by the original grant deadline. Current inviter, patient, guest membership, session, invitation, role, expiry, and granted actions govern access. New invitations default to `read`; dose/vitals writes require explicit actions.

Caregiver health service calls are scoped to the signed patient and household before reads/writes. Medication log scope resolves through the stored medication. Guest prescription/allergy/shift management and shift check-in remain denied until assignment/window authority is implemented. Caregiver household sync/SSE, finance, vault, daily operations, and unrecognized routes remain denied. Preserve these restrictions until scoped end-to-end implementations exist.

Old HMAC/cache-only caregiver credentials require reissuance. Clients must use the documented response fields, secure refresh storage, explicit action grants, and scoped REST routes. Existing Flutter flows are not proven compatible.

### RLS and transaction foundation

`withRlsTransaction` binds already-verified current scope and expiry on one native postgres.js transaction using transaction-local settings. Every protected query must use that returned transaction. It is not a JWT verifier, membership lookup, or defense against an application supplying forged context.

The finite Hono adapter exposes an active transaction accessor, rolls back handler failures/expired scope, and replaces already-finalized success responses after rollback. It must not wrap SSE or streaming handlers. Live deadlines use wall-clock time rather than transaction-start time.

Migration `0003_versioned_rls_context.sql` installs policy/CDC definitions once and restrictive context guards across all 22 protected household/domain tables. Missing/expired scope, unknown roles, and direct caregiver SQL fail closed. Historical unversioned SQL survives only as an upgrade fixture. Repeated startup preserves installed state.

**Production domain services still use in-memory adapters.** Restricted runtime/authentication credentials are now provisioned and validated as described above. Transaction-aware repositories, current-authority/write ordering, ordinary-role policy review and caregiver-aware SQL/CDC remain open.

### Shared credential-exchange admission

Eight POST paths share one atomic Valkey budget before authentication/body/credential/database work: passkey bootstrap/login/register options and verification, refresh, and caregiver consume. Defaults are **60 admissions per native socket peer** and **240 per deployment**, each per **60-second fixed window**.

Quota denial returns 429 with matching `Retry-After`; reported cache/state failures return generic 503 without a process-local fallback. Rejected attempts do not partially debit another bucket or extend TTL. Counter validation rejects zero/noncanonical/corrupt states before mutation. Independent Valkey clients/apps exercise shared admission, expiry, startup readiness, and persistence across reconstruction.

Only native socket metadata selects a peer. Forwarded headers are ignored; Caddy/NAT callers share a peer quota. Defaults allow boundary bursts and are initial operational choices. General API/SSE/ingest abuse protection, trusted-proxy design, transport deadlines, failover/ACL/eviction validation, and Flutter retry UX remain open.

### Self-service account-session controls

Ordinary roles share the same current-user/current-household authority:

- `GET /api/v1/auth/sessions`: bounded keyset pages of currently usable session metadata; excludes tokens, hashes, credential IDs/keys, and unrelated identity fields.
- `POST /api/v1/auth/sessions/:id/revoke`: revoke an owned logical session, including the current one. A repeated owned-target request is idempotent; foreign/missing targets receive generic errors.

Actor/target locks are acquired in UUID order and authority is rechecked after waiting. Membership expiry during an observed lock wait was a real RED→GREEN regression. Persisted revocation denies subsequent access/refresh across independent app pools and fresh caches.

These are logical login controls. A synchronized passkey is not a physical device; revoking a session does not revoke its passkey or prevent a new verified login. There is no admin-wide session management, bulk logout, device-label UI, passkey-management UI, or recovery workflow. Already-authorized work and ordinary-member SSE follow their documented authorization/30-second heartbeat boundaries; instantaneous global cancellation is not established.

### Latest increment: transactional session-audit events

Successful bootstrap/passkey session creation, refresh, logout, and selected revocation write `auth.session.created`, `auth.session.refreshed`, or `auth.session.revoked` into `audit_logs` **inside the same PostgreSQL transaction as session state**. Audit insert failure aborts the transition. Repeated revocation does not produce duplicate revoke events.

`GET /api/v1/auth/sessions/:id/events` returns bounded owner-scoped keyset pages, newest first. It works for a revoked target when the account still has another active requesting session. Cursor validity is scoped to the household, actor, target, resource type, and supported actions. Details are normalized to fixed creation `method` or revocation `reason` values; no token/hash/key, credential ID, IP, request body, or caller-supplied device name is recorded/returned.

Migration `0004_demonic_nehzno.sql` adds `audit_logs_target_time_idx` on `(target_id, created_at, id)`, with generated snapshot/journal updates. Three new real PostgreSQL/Hono tests cover lifecycle/secrecy, audit-failure rollback, and bounded owned/foreign/revoked-target history. Fresh review found no Critical, Important, or Minor finding for this increment.

This is not a complete authentication audit system. Failed/throttled attempts, caregiver/credential lifecycle, retention/export/deletion policy, independent/tamper-resistant archival, and least-privilege audit access remain open. Existing household audit cascade behavior and trusted-repository access are reused. Database audit failures can prevent session transitions; privileged database actors can alter rows.

## 6. Code and test map

| Area | Entry points |
| --- | --- |
| Startup/configuration/composition | `apps/server/src/config.ts`, `apps/server/src/index.ts`, `apps/server/src/app.ts` |
| Native host metadata | `apps/server/src/request-handler.ts` |
| Authentication HTTP routes | `apps/server/src/routes/auth.ts` |
| Durable identity/session/caregiver/audit queries | `packages/server-runtime/src/auth/identity-repository.ts` |
| Verified passkeys and account flows | `packages/server-runtime/src/auth/passkeys.ts` |
| JWT and auth middleware | `packages/server-runtime/src/auth/jwt.ts`, `packages/server-runtime/src/middleware/auth.ts` |
| Caregiver flow/capability boundary | `packages/server-runtime/src/auth/caregivers.ts`, `packages/server-runtime/src/middleware/caregiver.ts` |
| Health authorization/service boundary | `packages/server-runtime/src/authorization.ts`, `packages/server-runtime/src/authorized-health-service.ts` |
| Transaction helper/finite HTTP adapter | `packages/server-runtime/src/middleware/rls.ts` |
| Atomic cache admission | `packages/server-runtime/src/cache/rate-limit.ts`, `packages/server-runtime/src/cache/valkey.ts`, `packages/server-runtime/src/cache/index.ts` |
| Schema and migration runner | `packages/server-schema/src/schema/`, `packages/server-schema/src/migrate.ts`, `packages/server-schema/drizzle/` |
| Passkey/caregiver/session/RLS integration | `apps/server/test/passkeys.integration.test.ts`, `caregivers.integration.test.ts`, `account-sessions.integration.test.ts`, `rls.integration.test.ts` in that directory |
| Migration/upgrade/lock integration | `packages/server-schema/test/migrate.integration.test.ts` |
| Rate-limit integration and host tests | `apps/server/test/auth-rate-limit*.test.ts`, `apps/server/test/request-handler.test.ts`, `packages/server-runtime/test/rate-limit*.test.ts` |
| Performance budget regression | `packages/sync-engine/test/benchmarks.test.ts` |
| CI and local service configuration | `.github/workflows/ci.yml`, `deploy/docker-compose.dev.yml`, `deploy/docker-compose.yml` |

## 7. Recorded verification baseline

These are recorded results for the latest implementation tree, before this documentation-only handover. They do not claim a new test run during handover preparation or establish CI/native acceptance.

| Check | Recorded result |
| --- | --- |
| Full PostgreSQL/Valkey-backed serial package suite | **479 package tests passed**, plus one OpenAPI build fixture; 15 successful Turbo tasks |
| Server package | 239 tests across 25 files |
| Focused account-session/passkey/caregiver integration | 80 passed: 21 session/audit, 20 passkey, 39 caregiver |
| Non-owner transaction/RLS integration | 16 cases, included in the complete package suite |
| Migration integration | 12 passed |
| Full typecheck | Passed, 15 Turbo tasks |
| Non-mobile build | Passed, eight Turbo tasks |
| Schema generation | No schema drift after the new `0004` index migration |
| License allowlist, checked December 11 | Passed, all 277 installed packages approved |
| Dependency audit, checked December 11 | **Failed**, eight unchanged advisories: two critical, two high, four moderate |
| Meaningful TypeScript lint | Not established; current non-mobile Turbo lint runs zero tasks |
| Bun/Flutter/Dart/physical-device/Compose release acceptance | Not established |

The mobile package's contribution to the 479 total is its TypeScript harness, **not Dart execution**. Some tests inspect Dart source text; they do not establish working mobile behavior.

The initial full audit-increment test run failed the unchanged 100 ms HLC timing benchmark at about 241 ms. The unchanged isolated benchmark passed both cases in 37 ms, then the full serial rerun passed. Performance thresholds were not weakened. Preserve the initial failure when reporting evidence; investigate recurring contention rather than silently discarding it.

The eight recorded advisory IDs are `1102341`, `1116251`, `1193683`, `1193684`, `1241260`, `1241261`, `1242767`, and `1243066`. They were present before Astryx installation. Do not suppress them or call the dependency gate green; use supported upgrades and regression verification in a separate change.

## 8. Reproduce the backend checks

Use **disposable test infrastructure**. Integration fixtures create/drop databases and roles and reset test tables. The PostgreSQL setup identity needs those fixture privileges; this is distinct from the restricted query identity inside the RLS tests. Never point these commands at production or valuable development data.

Export `DATABASE_URL` and `VALKEY_URL` privately in your shell for the test environment. They are deliberately not copied into this document. Missing variables cause some Vitest integration suites to skip; a unit-only green run is not equivalent to the baseline above. Turbo must receive the variables, which is why the complete command uses `--env-mode=loose`.

```bash
pnpm install --frozen-lockfile

# Fail early if the required integration configuration is absent.
test -n "${DATABASE_URL:?Set DATABASE_URL for disposable PostgreSQL}"
test -n "${VALKEY_URL:?Set VALKEY_URL for disposable Valkey}"

pnpm --filter @homedash/server exec vitest run \
  test/account-sessions.integration.test.ts \
  test/passkeys.integration.test.ts \
  test/caregivers.integration.test.ts \
  --fileParallelism=false

pnpm --filter @homedash/server test:rls
pnpm --filter @homedash/server-schema test:integration
pnpm --filter @homedash/server-runtime test:integration
pnpm --filter @homedash/server-runtime test:rate-limits
pnpm --filter @homedash/server test:integration
pnpm --filter @homedash/server test:rate-limits

pnpm test --concurrency=1 --force --env-mode=loose -- --fileParallelism=false
pnpm typecheck --concurrency=1 --force
pnpm exec turbo run build --filter='!@homedash/mobile' --concurrency=1 --force
pnpm --filter @homedash/server-schema db:generate
pnpm check:licenses
pnpm audit --json
git diff --check
```

Run the checks appropriate to the next change; the commands above are a reference, not a requirement to repeat all focused checks after an already-passing unchanged full suite. `db:generate` may create files when a schema change is intentional: review/commit the migration, snapshot, and journal, then verify a subsequent generation has no drift. Existing migration history must remain intact.

Development infrastructure is declared in `deploy/docker-compose.dev.yml`. Its MinIO image currently fails in CI (below), so do not treat a suggested `docker compose up --wait` as a proven setup path. Resolve service availability and inspect health before claiming integration checks ran.

## 9. Current CI failures: observed, not inferred from local results

At handover, both December 11 workflow runs for implementation commit `6ee3d8b` completed with failures:

- [PR workflow run 48774136176](https://github.com/ssdarealest/HomeDash/actions/runs/48774136176)
- [Push workflow run 48774127945](https://github.com/ssdarealest/HomeDash/actions/runs/48774127945)

The PR run's failed-job logs were read during handover preparation. The following are actionable observations, not fixes already applied:

| Job | Observed failure / implication |
| --- | --- |
| Node checks | `actions/setup-node@v4` cannot locate `pnpm`. The workflow requests pnpm caching before `pnpm/action-setup` installs it. The job stops before application build/tests; investigate setup ordering. |
| PostgreSQL integration | Same missing-pnpm setup failure; this run does not establish a PostgreSQL behavioral regression or passing integration. |
| Valkey integration | Same missing-pnpm setup failure; this run does not establish a Valkey behavioral regression or passing integration. |
| Flutter | Dart formatting cannot parse `lib/data/platform/notification_listener_channel.dart` around line 63 or `lib/presentation/grocery/grocery_checkout_sheet.dart` around line 33. Formatting also reports many changed files. The job fails before analyzer/tests/Android acceptance. |
| Dependency audit/license | `pnpm audit --audit-level=high` fails. License execution is later in the job, so do not infer its CI success from the separate local license result. |
| Compose smoke | Pull access denied for the configured `minio/minio` image. Service startup fails; the smoke checks are not established. Verify a supported available image/tag before changing the pin. |
| Secret scan | PR scan reports one `generic-api-key` finding. SARIF location is `REWORK_PLAN.md`, line 248; the scan includes historical commits, so this may not identify current line 248. The push scan passed. The finding remains untriaged; inspect the artifact before classifying or remediating it. |

The PR secret scanner also reports inability to write its PR comment (`Resource not accessible by integration`), but its logs separately state **one leak detected**. Do not explain away the scan failure solely as comment permissions. The matched value is not reproduced here. The artifact is named `gitleaks-results.sarif`; inspect it privately and avoid publishing secret-bearing excerpts. A passing push scan is not proof that the historical PR finding is harmless.

CI repairs should be small, separately verified changes. Do not weaken scans, skip Dart, remove integration jobs, suppress advisories, or claim all checks pass because the local backend suite passed.

## 10. Remaining Task 3 work and dependencies

The next agent should select a bounded slice and state its acceptance criteria before coding. The recommended backend sequence is:

1. **Preserve the implemented database capability boundary.** Migration/provisioning, authentication functions and runtime authority are separate. Exercise the restricted-login suites when changing identity operations, and use a new migration for changes to installed functions or grants.
2. **Coordinate production repository integration with Task 4.** Inject actual PostgreSQL-backed domain repositories and pass the authenticated transaction to every query in an operation. Keep in-memory adapters for isolated fixtures. An unused SQL wrapper around an in-memory service establishes neither durability nor tenant isolation.
3. **Complete ordinary-role/resource/action policy.** Cover admin, senior, teen/child, self-resource restrictions, finance, vault, daily operations, health, shifts, notifications/integrations, and sync. Current caregiver restrictions and isolated transaction tests do not cover that full matrix.
4. **Define current-authority/write ordering.** Selected-session revocation is serialized, but membership/credential changes versus already-authorized domain writes are not generally ordered. Add coordinated real database tests for the chosen guarantee.
5. **Finish device/passkey/recovery/key-rollout workflows.** Session listing is not a device registry. Passkey management, bulk revocation, account recovery, secure native storage/clearing/refresh/retry, and operational signing-key rollout remain open.
6. **Expand authentication audit and general abuse controls.** Failed/throttled attempts, caregiver/credential lifecycle, retention/export/archival, API/SSE/ingest protection, and cache request deadlines/operations remain separate work.
7. **Prove native/platform behavior.** Bun socket/host integration, Android/iOS passkey providers and associations, Flutter authenticated startup, removal of production demo-role fallbacks, mobile contracts, and platform builds need actual runtime acceptance.

Restricted-login PostgreSQL tests now exercise the identity boundary. Preserve atomic session/audit rollback and bootstrap/login behavior when integrating domain repositories. Extend real database coverage to the full ordinary-role matrix and authorization changes during domain writes.

Task 3 cannot close while its full acceptance and dependent production repository/policy requirements remain unproven. Tasks 1 and 2 also retain open exit gates despite completed substeps.

## 11. Other stop-ship and roadmap work still open

- **Task 4:** durable health, finance, daily operations, vault/break-glass, notification/ingest, household/member, and journal repositories; transactional multi-row operations; tenant FK/reference constraints; restart/replica acceptance.
- **Tasks 4/5 deletion defect:** household cascade DELETE triggers can insert a journal row referencing the already-deleted household, causing FK error `23503`. The RLS fixture uses `TRUNCATE`; it does not prove household deletion. Define deletion/tombstone retention and ordering before exposing the workflow.
- **Task 5:** tenant-partitioned durable journal/cursors, actual domain mutation application, idempotent push, canonical DTO/routes, correct outbox/page lifecycle, conflict/deletion/full-resync semantics, two-device behavior. The December 12 continuation fixes default in-memory journal household scoping. The durable end-to-end gate remains open.
- **Task 6:** Flutter vault crypto uses an incompatible unauthenticated XOR construction; it is not equivalent to the TypeScript XChaCha20-Poly1305 implementation. Establish a maintained cross-runtime authenticated format/KDF and shared vectors. The proposed 2-of-3 recovery/custodian policy still needs the product decision recorded before implementation.
- **Task 7:** domain correctness for health/finance/daily operations, idempotency, schedules, integrations, and action-token replay boundaries.
- **Task 8:** functional Flutter client, local database/codegen, secure credentials, authenticated startup, matching APIs, offline behavior, and real Dart/platform tests.
- **Task 8a:** Astryx UI integration and quality work, after the Flutter/React boundary is documented.
- **Tasks 9/10:** realtime/P2P physical acceptance, deployment security, dependency/tooling gates, backups/restores, operations, upgrade/recovery runbooks, and a clean release-candidate install.
- **Product expansion:** `REWORK_PLAN.md` also contains F01–F24 and product work packages WP0–WP11. They are planning scope, not implemented features. Respect the foundation dependencies and do not treat their presence as a shipped product.

## 12. Deferred independent-review findings to preserve

The latest audit increment had no findings. Prior increments left the following documented follow-ups; do not drop them from future summaries simply because a later increment was approved:

1. Force opposing account-session revocations through observed database contention in both UUID/winner orders. Current HTTP `Promise.all` can run serially; separate coordinated tests prove post-wait revocation/expiry checks, not both opposing orders.
2. Populate more of the 22 protected domain tables or assert each restrictive guard in the PostgreSQL catalog. Many all-table denial queries currently see empty tables; migration inspection alone is not complete populated-row proof.
3. Force both caregiver race lock orders with database barriers; current `Promise.all` cases can schedule serially. No revocation escape was identified.
4. Update the stale guest check-in comment: guest identities now persist, but assignment/window authority is still missing.
5. Strengthen denied-caregiver mutation proof: compare foreign target medication/log snapshots after denied snooze; add orphan/mismatched-parent log-list fixtures.
6. Duplicate credential-ID enrollment is rejected by PostgreSQL but currently returns HTTP 500. Map the expected conflict generically without masking infrastructure failures.
7. Add distinct-challenge authenticator-counter CAS interleaving and registration-specific negative RP/origin/UV/malformed-attestation cases.
8. Retain the dedicated Drizzle/schema-error cleanup fixture follow-up and active SSE cache-outage/idle-logout heartbeat coverage follow-ups.

A true concurrency regression should observe the intended wait/interleaving. Concurrent promises alone do not prove the critical ordering occurred. Keep review findings distinct from broader scope/deployment rulings.

## 13. Astryx UI direction

Installed packages are `@astryxdesign/core`, `@stylexjs/stylex`, `@astryxdesign/theme-neutral`, and `@astryxdesign/cli`, with React/React DOM peer support in the workspace. The project has generated guidance in [AGENTS.md](AGENTS.md) and [GEMINI.md](GEMINI.md). Initialization is complete; there is no finished Astryx UI or configured StyleX compiler merely because packages exist.

The current mobile application is Flutter. Astryx is React-based. Task 8a explicitly requires an integration/platform decision before any cross-framework migration. Preserve the operational client and existing architecture while that decision is unresolved; do not assume React components can be directly used as Flutter widgets.

For an applicable future interface, follow the current generated docs and inspect component APIs rather than guessing:

```bash
pnpm exec astryx build "<page idea>"
pnpm exec astryx template <name> <path>
pnpm exec astryx component <Name>
pnpm exec astryx docs layout
pnpm exec astryx docs styling-overview
pnpm exec astryx doctor --built <output-directory>
```

Start new pages from templates; preserve existing sections when changing a page. Prefer component layout/spacing and theme tokens. Dense data should use rows/tables/lists. Read current guidance for labels, controlled values, boolean props, themes, and styling/compiler requirements. Run diagnostics on the actual built UI; installed dependencies are not UI acceptance.

## 14. Suggested next-agent execution and publication sequence

1. Confirm branch/worktree, current remote tip, clean status, PR head, and current CI. Read this handover plus the tracked documents in section 3. Preserve user files in the original checkout.
2. Verify whether the observed CI failures still reproduce; triage the secret finding without copying its matched value into logs or docs. Keep tooling/security repairs explicit and scoped.
3. Choose the next bounded domain repository/policy slice under Tasks 3 and 4. Write down its transaction and authorization acceptance before implementation.
4. Use behavioral RED→GREEN tests for implementation changes. Include real PostgreSQL/Valkey and non-owner identities when those guarantees are involved. Keep platform limitations explicit.
5. Complete appropriate focused, full-package, type/build, migration-drift, license/audit, and whitespace checks. Record exact results, skipped coverage, and existing failures. Do not lower performance/security checks to obtain green output.
6. Review the resulting bounded change, resolve material defects, and preserve deferred findings. Already-completed reviews need not be replayed merely to resume the task.
7. Update `REWORK_PLAN.md` and the relevant tracked progress/API docs to describe the final behavior and limits. Do not mark an entire task complete for a narrower increment.
8. Commit conventionally, push `refactor/v2`, and update **existing PR #8**, preserving its broader summary, verification caveats, and deferred findings. Read back the remote head and description. A new PR, merge, or deployment is unnecessary for continuation.

Publication command reference after changes are verified and committed:

```bash
git diff --check
git diff --cached --check
git push origin HEAD:refactor/v2

# Prepare the exact Markdown description in a temporary file first.
gh pr edit 8 --body-file /tmp/homedash-pr-body.md
gh pr view 8 --json state,headRefName,headRefOid,body,statusCheckRollup
git status --short --branch
git rev-parse HEAD origin/refactor/v2
```

Do not force-push as a routine continuation step. If the remote moved, inspect the new work and integrate it deliberately. Successful publication is not evidence that CI or release acceptance passed.

## 15. Short transfer prompt

> Continue HomeDash on `refactor/v2` using `DEVELOPMENT_HANDOVER.md`, `AGENTS.md`, and `REWORK_PLAN.md`. PR #8 already contains the completed verification-lock, Astryx setup, passkey/caregiver, RLS-foundation, credential-rate-limit, session-control, and transactional session-audit increments. The latest implementation baseline is `6ee3d8b`; do not repeat those milestones. Task 3 remains open. Inspect the current CI failures and secret-scan artifact, then implement a bounded next slice, preferably least-privilege authentication/runtime database access coordinated with transaction-aware repositories. Test behavior, preserve the recorded limitations and deferred findings, commit conventionally, push the existing branch, and update PR #8. Astryx is the future UI direction; the Flutter/React integration decision remains open. Do not claim native, CI, full RLS, complete audit, or release readiness from the local 479-test backend baseline.
