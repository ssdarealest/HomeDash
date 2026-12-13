# HomeDash Rework Plan

**Goal:** Turn HomeDash into a secure, durable, testable, self-hostable family operations product while preserving the current pnpm/Turborepo monorepo, TypeScript backend/packages, Hono API, PostgreSQL/Drizzle server schema, and Flutter/Dart/Drift client.

**Architecture:** Keep the current package boundaries and replace demo or in-memory behavior with production implementations behind the existing service and protocol boundaries. Make the server database the durable shared source of truth, SQLite the durable offline client store, and the sync journal the controlled bridge between them. Keep sensitive vault plaintext and key material on authorized clients only.

**Tech stack:** pnpm workspaces, Turborepo, TypeScript, Hono, Zod, Drizzle ORM, PostgreSQL, Valkey, MinIO/S3, Flutter/Dart, Drift/SQLite, Docker Compose, and Caddy. Add only focused dependencies needed for real WebAuthn, cross-platform authenticated encryption, and platform integration; do not replace the existing stack.

**Scope:** Preserve apps/server, apps/mobile, packages/shared, packages/protocol, packages/crypto, packages/client-schema, packages/server-schema, packages/server-runtime, and packages/sync-engine. New files may be added within these boundaries. Do not introduce a replacement application, backend framework, database, or client framework.

## Release assumptions and decisions to lock before implementation

- The first supported release target is the self-hosted Docker server plus Android and iOS Flutter clients. Keep tablet layouts in scope. Treat Flutter Web as unsupported until its local database, secure key storage, crypto, platform capabilities, and sync behavior pass the same release gates; update the README if it is deferred.
- Preserve the committed product areas: daily operations, family health and care, family finance, caregiver access, an encrypted vault with emergency recovery, offline sync, and Android notification ingestion. Treat peer sync as an optional target and exclude it from release claims until the physical-device acceptance gates pass. A feature is not considered shipped because its files or schema exist; it must have a usable end-to-end workflow and meaningful tests.
- Use passkeys as the primary account authentication method, consistent with the existing project direction. Do not ship options-only passkey routes or a demo role picker as authentication.
- The README promises Shamir-based emergency recovery, while the current implementation wraps the household key for a single X25519 recipient. This plan recommends an explicitly documented 2-of-3 recovery threshold. Confirm the threshold and recovery-custodian model before implementing the new recovery format; if the product chooses a different policy, update the protocol, UI, tests, and documentation together.
- Choose one versioned vault envelope and KDF format that both TypeScript and Dart can implement with maintained cryptographic libraries. Prefer the existing TypeScript XChaCha20-Poly1305 implementation if Dart compatibility and shared test vectors pass. Never implement encryption primitives by hand. Preserve old-format decryption only if real data has already been created and needs migration.

## Current stop-ship findings

These findings set the implementation order and must have regression tests before fixes are merged.

- The default sync journal now partitions records and high-water marks by household, with service and HTTP regressions for interleaved tenants. Production durability, domain mutation application and the complete sync acceptance gate remain unfinished. Clients previously using the global journal must clear its cached synced data and restart cursors at zero.
- The Flutter vault uses a repeated HMAC-derived XOR stream without an authentication tag, while the TypeScript crypto package uses XChaCha20-Poly1305. The KDFs also differ. See apps/mobile/lib/core/crypto/vault_crypto.dart and packages/crypto/src.
- Production bills, accounts/ledger, groceries, chores and vitals use request-bound PostgreSQL repositories through the separately validated restricted runtime pool. Other health operations, meal plans, break-glass, HTTP sync and remaining domains still use in-memory services. Migrations use a separate deployment process. See apps/server/src/app.ts and apps/server/src/index.ts.
- The server has a known JWT-secret fallback; Compose and .env.example also contain known default credentials. Production must fail closed when secrets are absent or unsafe.
- Caregiver login paths and response fields disagree between Flutter and Hono; the Flutter client then falls back to locally granting the caregiver role. Sync cursor and SSE route names also disagree between Flutter and the server.
- Production finance, grocery, chore and vitals routes mount authenticated RLS transactions for their PostgreSQL repositories. The transaction helper, versioned policy installation and restricted authentication/runtime credentials have non-owner PostgreSQL coverage. Remaining domain repository wiring and the full policy matrix remain release gates. Compose requires migration/provisioning success before server startup.
- The initial rework branch added real Flutter build, codegen, format, analyzer, and test commands plus CI jobs, but the complete workflow has not yet been verified as passing. The local environment lacks Flutter, and existing mobile Vitest coverage still includes Dart source-text checks rather than executing the client.

## Global implementation rules

1. Add or update a failing behavioral test before changing each bug or feature. Test observable behavior through service, route, database, Flutter unit/widget, or end-to-end boundaries; do not treat source-string checks as functional coverage.
2. Keep authentication, authorization, household scoping, and payload validation on the server. Client route hiding is usability only and is never an authorization control.
3. Make multi-row domain operations transactional. Use idempotency keys for retries that can create money movements, medication logs, notifications, webhook events, or recovery actions.
4. Keep all records household-scoped in application queries, database constraints, RLS policies, sync cursors, cache keys, object keys, and audit events.
5. Do not log credentials, bearer tokens, magic-link tokens, plaintext vault content, raw medical details, bank notification text, or encryption keys.
6. Keep the in-memory adapters for unit tests only. Production construction must require real adapters and validated configuration.
7. Keep generated files reproducible. Code generation must run in CI and leave the worktree clean.
8. Document only behavior that exists and passes release checks. Remove or qualify claims that remain deferred.

## Work sequence

### Phase 0: Define the release contract and inventory current behavior

**Outcome:** Every advertised feature has a user-visible workflow, an authorization policy, a persistence location, and a measurable acceptance test.

- [ ] Compare README.md, PROMPT.md, monorepo-architecture-blueprint.md, docs/superpowers/specs, and the actual routes, services, and Flutter screens. Create a feature matrix in the project docs with status: implemented, incomplete, or deferred.
- [ ] Specify the supported deployment and client platform matrix, minimum supported OS versions, upgrade policy, and whether a web client is in the first release.
- [ ] Define account creation, household creation/join, passkey registration/login, device enrollment/revocation, caregiver invitation/consumption/revocation, and account recovery flows.
- [ ] Define a role/resource/action matrix for admin, senior, teen/child, and caregiver guest. Add patient/member scope to caregiver access; document which medical and household data a caregiver can see or mutate.
- [ ] Define offline guarantees for each domain: which operations are available offline, how conflicts resolve, what happens when authorization changes while a device is offline, and which operations must wait for server confirmation.
- [ ] Lock the vault algorithm/KDF/envelope version and break-glass threshold before accepting real vault data. Write a short threat model covering lost devices, malicious household members, compromised server/storage, replay, rollback, and recovery-custodian collusion.
- [ ] Define retention, export, household deletion, audit-log retention, backup/restore, and data migration requirements.

**Exit gate:** Product and security decisions are written down; no deployment or marketing claim exceeds the agreed support matrix.

### Task 1: Establish real build, test, and CI gates

**Outcome:** A clean checkout can build and test both TypeScript and Dart, and pull requests cannot merge with failing checks.

**Primary files:** package.json, turbo.json, apps/mobile/package.json, apps/mobile/pubspec.yaml, apps/mobile/analysis_options.yaml, .github/workflows/ci.yml, package-specific test configurations.

**Progress note:** Commit `53a6b09` adds the CI workflow, real Flutter package commands, pinned tool versions, integration smoke jobs, license checking, and a Dart HLC unit test. The Task 1 exit gate remains open until the workflow passes, iOS build validation runs on macOS if iOS remains supported, and the remaining source-text checks are replaced with meaningful Dart behavior tests as their modules are reworked.

**Dependency audit follow-up (December 3, 2026):** Both the pre-continuation lockfile (`54a86ca`) and the Astryx lockfile report the same eight advisories: two critical (tinypool), two high (Drizzle/Zod), and four moderate (esbuild/Vitest tooling). No advisories were added by Astryx. The audit CI/release gate remains failing; plan supported dependency upgrades and rerun the complete suite before release. Do not suppress the findings or mark Task 1 complete. The non-mobile Turbo lint command currently runs zero tasks; add real TypeScript lint scripts before calling that gate meaningful.

**CI continuation (December 12, 2026):** Install pnpm before setup-node requests pnpm caching in the Node/PostgreSQL/Valkey jobs. The single historical Gitleaks finding was privately confirmed as public architecture prose. An exact commit/file/rule/line fingerprint excludes that false positive. Gitleaks 8.24.3 scanned the CI history range with one finding before the exclusion and zero after it, while a synthetic new credential still failed the scan. PR comments are disabled for the read-only scanner token. Flutter formatting/platform, dependency audit and MinIO acceptance remain open.

**Windows tooling continuation (December 12, 2026):** License checking invokes the package-manager lifecycle entry directly, using Node for JavaScript entries and preserving argument boundaries for paths containing spaces. Ten behavioral regressions pass on Windows with one POSIX-only case skipped. CI runs the same script tests. The existing allowlist approved 278 installed platform packages. Dependency versions and the lockfile are unchanged.

**Remote acceptance follow-up (December 12, 2026):** PR run `48900330842` passed Node checks, PostgreSQL integration and secret scanning. All 11 license-script tests passed on Linux. Valkey then exposed direct-Node TypeScript module resolution in its standalone launcher. It now delegates to installed Vitest, preserving the real-service assertions and explicit missing-configuration failure. Local focused checks passed 33 tests with one integration skip and runtime typecheck. Compose now builds the exact official MinIO source release from independently digest-pinned bases because the configured upstream image is unavailable. PR run `48902121847` passed Node, PostgreSQL, live Valkey, secret scanning and the original Compose smoke checks after compiling and starting MinIO. Community MinIO is archived; existing-volume upgrades, production deployment and full S3 workflows are untested. Flutter parsing/formatting, eight dependency advisories and meaningful TypeScript lint remain open.

**Performance scheduling follow-up (December 12, 2026):** A documentation-only CI rerun reproduced HLC/P2P wall-time budget failures under parallel package/file execution. CI now schedules those test processes serially through Turbo's public Node CLI, preserving the 100 ms/50 ms assertions and within-test concurrency. The uncached local full suite passed 373 tests with 119 integration skips, plus the OpenAPI fixture, across 15 tasks. Benchmark cases passed in 40 ms total. Remote timing remains subject to hosted-runner variability; inspect current PR checks.

- [ ] Record baseline output for pnpm install --frozen-lockfile, pnpm build, pnpm test, pnpm lint, and pnpm typecheck. Separate pre-existing failures from later regressions.
- [ ] Replace mobile echo scripts with real commands for Flutter analyze, Flutter test, Drift code generation, and supported target builds. Keep Vitest only for any remaining TypeScript tooling tests.
- [ ] Add a deterministic Drift generation command using build_runner and verify generated output is committed or regenerated in CI according to one documented policy. Resolve the missing app_database.g.dart before depending on the app build. The CI check must hash the generated file before and after a second generation and fail on a mismatch; do not rely on `git diff` because ignored generated files are invisible to it.
- [ ] Add GitHub Actions or the repository's chosen CI workflow with Node/pnpm checks, Flutter SDK setup, Dart formatting/analyzer/tests, Android build, and generated-file cleanliness. Run iOS build validation on a macOS runner if iOS is a supported release target.
- [ ] Add integration-test jobs for PostgreSQL and Valkey, and a Docker Compose configuration/smoke job. Keep fast unit tests separate from slower integration jobs.
- [ ] Add dependency audit, secret scanning, formatting, and license checks for newly added dependencies. Pin supported tool versions in repository configuration.
- [ ] Replace static source-text assertions with behavioral tests as their owning modules are reworked; fail CI if the Dart test suite is skipped.

**Acceptance:** A clean clone passes every required CI job; the generated Drift files produce no diff; CI fails when a Dart analyzer, TypeScript check, unit test, or supported build fails.

### Task 2: Harden configuration, schema evolution, and database setup

**Outcome:** Database upgrades are repeatable and safe; production configuration cannot silently fall back to known secrets or test defaults.

**Primary files:** packages/server-schema/src/migrate.ts, packages/server-schema/drizzle/0003_versioned_rls_context.sql, packages/server-schema/src/schema, packages/server-schema/src/seed.ts, apps/server/src/index.ts, apps/server/src/app.ts, .env.example, deploy/docker-compose.yml, deploy/docker-compose.dev.yml.

- [ ] Add a validated server configuration module that parses environment variables once at startup. Require DATABASE_URL, JWT_SECRET, Valkey, object-store credentials, allowed origins, and WebAuthn RP/origin values in production. Reject known defaults and weak or malformed secrets.
- [ ] Remove hard-coded secret and database URL fallbacks from production paths. Make .env.example clearly non-runnable until values are supplied. Make Compose require explicit production secrets rather than silently using public defaults.
- [ ] Split liveness from readiness. Readiness must report unavailable until configuration, migrations, database, and required runtime dependencies are usable.
- [ ] Make migrations an explicit release step or a single controlled startup step. Do not catch a migration failure and then report a healthy API. Prevent concurrent replicas from racing through migrations.
- [x] Move raw RLS/policy DDL into versioned, transactional migration files. Make upgrades and repeat execution safe; do not reapply unconditional CREATE POLICY statements on every server boot. **Migration `0003` has clean, populated legacy-policy upgrade and repeat-preservation coverage. Missing migration metadata fails startup.**
- [ ] Add upgrade migrations for all schema changes rather than editing historical migrations. Preserve user data across upgrades and test rollback/forward recovery for any destructive change.
- [ ] Make seed routines explicitly development-only or idempotent. Do not create a known admin identity or usable default credentials in production.
- [ ] Review UUID/FK/unique/check constraints, delete behavior, indexes, timestamps/time zones, amount bounds, and cascade rules across the Drizzle schema. Add missing indexes for household + cursor and common household/date queries.
- [ ] Create and use a least-privilege application database role that does not own protected tables and does not bypass RLS. Keep migration privileges separate from runtime privileges.
- [ ] Add tests for clean install, repeated migration, previous-version upgrade with data, interrupted migration behavior, invalid production configuration, and startup failure on database/RLS errors.

**Acceptance:** Clean install and upgrade tests pass; a second migration run is safe; production boot rejects placeholder secrets and cannot serve ready traffic after migration failure.

### Task 3: Implement authentication, sessions, authorization, and RLS

**Outcome:** All API access is based on verifiable identities and explicit server-side permissions; caregiver access is scoped and one-time behavior is race-safe.

**Primary files:** apps/server/src/routes/auth.ts, apps/server/src/app.ts, packages/server-runtime/src/auth, packages/server-runtime/src/middleware, packages/server-runtime/src/cache, packages/server-schema/src/schema/households.ts, packages/server-schema/drizzle/0003_versioned_rls_context.sql, apps/mobile/lib/domain/state/session_state.dart.

**Progress note (December 3, 2026):** Session/replay foundations now have behavioral coverage: strict issuer/audience/subject/session-ID/role/expiry validation; 15-minute default sessions (one-hour maximum); shared Valkey-backed logout revocation (Compose persists every write and disables eviction); rotating hashed refresh credentials bounded by the caregiver invitation expiry; caregiver token identities and atomic hashed-key consumption across replicas; patient scope carried in the signed caregiver session; authenticated, session-bound registration options; and header-only API/SSE authentication. Existing sessions and invitations must be reissued after this change. This is an incremental Task 3 delivery, not its exit gate: persisted identities/memberships/credentials/devices, full WebAuthn verification/bootstrap, invitation membership checks and revocation, patient/action enforcement, rate limits, persisted account-session renewal/key rotation, transactional RLS, and Flutter authentication remain open. SSE checks authorization before each event, closes at access-token expiry, and detects idle logout within its 30-second heartbeat.

**Persisted identity continuation (December 3, 2026):** Added versioned credential/account-session tables, membership revocation, composite user/household ownership constraints, and real PostgreSQL-backed enrollment/login/refresh/logout. SimpleWebAuthn verifies registration and assertions with RP/origin, user verification, single-use operation/session-bound challenges, and guarded signature-counter updates. Optional operator bootstrap enrolls the first owner transactionally and can target an existing household without replacing its data. Production checks persisted account session, membership/role, and credential state at HTTP/SSE boundaries. Tests exercise real P-256 signatures and populated database upgrades. This does not close Task 3: caregiver identities/invitations and patient/action enforcement, least-privilege authentication DB access/RLS, rate limits, device-management/account-recovery workflows, and Flutter/native-host integration remain release gates. Authentication tables use default-deny RLS; the current trusted authentication repository must not be mistaken for a completed least-privilege deployment.

**Caregiver authorization continuation (December 3, 2026):** The health API now uses a central action/resource policy and session-bound service boundary: caregiver lists, medication logs, vitals/trends, allergies and shifts are scoped to the signed patient and household; dose/snooze and vitals writes authorize the stored/requested resource before mutation. Prescription, allergy and shift management/check-in are denied to guests until persisted assignment identity exists. Cross-household shift checks precede writes for all roles. A default-deny caregiver route capability boundary blocks unscoped household modules and new routes; sync push/pull and SSE also deny caregivers at their own service/router boundary, including aliases. Existing regular-role health behavior is preserved. This is not the complete role matrix or RLS acceptance gate: caregiver persistence/current membership checks, per-grant actions, ordinary-role/self-resource policy, integration action-token authorization, authenticated database transactions and Flutter remain open. See `docs/auth-session-progress.md` for the intentional sync/shift compatibility restriction.

**Persisted caregiver continuation (December 3, 2026):** Caregiver invitations and sessions now use PostgreSQL with hashed opaque tokens, composite household ownership constraints, real guest user/membership identities, atomic consume/refresh, fixed expiry ceilings and admin listing/revocation. Invitations require a current admin account and an active non-guest patient in the same household; access/renewal recheck the inviter, patient, guest membership, session, invitation and current granted actions. New invitations default to read-only and may explicitly grant dose/vitals recording. Logout and invitation revocation persist across replicas/cache loss. Old HMAC/cache-only grants require reissuance. This completes the backend persisted invitation/action-grant lifecycle, not Task 3: least-privilege auth DB access, transactional domain RLS, ordinary-role permissions, assignment windows, rate limits, device/recovery flows and Flutter/native integration remain open. Earlier milestone notes describe their then-current scope; this continuation supersedes their caregiver-persistence/action-grant remaining-work entries.

**RLS transaction continuation (December 3, 2026):** `withRlsTransaction` now binds validated trusted session scope and deadline on the actual native transaction; a finite HTTP adapter rolls back errors and invalidates its transaction accessor. Non-owner PostgreSQL tests cover pooled concurrency, tenant reads/writes, WITH CHECK, callback/HTTP rollback and expiry while waiting or working. Versioned migration `0003` replaces per-startup policy/CDC reinstallation and adds a restrictive valid-context guard across all 22 protected household/domain tables; direct caregiver/unknown-role SQL fails closed pending patient/action-aware policies and safe CDC. This is a foundation, not production RLS completion: domain services remain in-memory, and least-privilege auth functions/roles, runtime-pool provisioning, current-membership/write atomicity, every-repository transaction wiring and the complete ordinary-role matrix remain open. See `docs/database-authorization-progress.md` for the contract and limitations.

**Credential-exchange rate-limit continuation (December 3, 2026):** The eight passkey options/verification, refresh and caregiver-consume POST paths now share atomic Valkey admission before bearer/body/credential/database work: 60 admitted requests per native socket peer and 240 per deployment per 60-second fixed window. Unknown socket identity shares one bucket; forwarded headers are ignored, so Caddy callers share the proxy budget. Denial returns 429 with Retry-After; cache/state errors fail closed with 503. Tests cover independent clients/app replicas, concurrency, expiry, no partial debit on denial, startup readiness, source privacy and host metadata. This does not close Task 3 or provide general API abuse protection, trusted-proxy configuration, failed-attempt/caregiver audit, or Flutter retry UX. Committed account-session lifecycle events have a separate bounded continuation; see `docs/account-session-management.md`.

**Account-session controls continuation (December 3, 2026):** Ordinary account members can list their own currently usable sessions in the current household with bounded keyset pagination and revoke a selected session, including the current one. Metadata excludes refresh hashes and credential identities. PostgreSQL serializes actor/target session locks and rechecks authority after waiting; current membership/session deadlines use wall-clock time. Revocation blocks access and refresh across replicas and fresh caches. This is a backend session API, not a physical-device registry or completed device/passkey/recovery/client workflow. See `docs/account-session-management.md`.

**Account-session audit continuation (December 8, 2026):** Creation, refresh and revocation events are committed atomically with session state and can be read through bounded same-account session history, even after a target session is revoked. Details are normalized and exclude credential/token/request material. An index supports target/time pagination. Failed attempts, caregiver/credential events, export/retention, tamper-resistant archival and least-privilege DB access remain open; this is not a complete auth audit or telemetry system.

**Household mutation continuation (December 12, 2026):** Grocery checks, chore toggles and chore verification now check the authenticated household inside the service before changing state or crediting an allowance. Six HTTP regressions failed against the previous behavior and pass after the fix, asserting unchanged foreign records, points, account balances and ledger entries plus successful same-household operations. The existing trusted in-memory service callers remain compatible. The broader ordinary-role policy and durable transactional repositories remain open.

**Identity database boundary continuation (December 11, 2026, Asia/Bangkok)** Migration `0005` moves all twenty identity repository operations behind fixed SQL APIs. Authentication uses a restricted login and a non-login, non-owner executor with nine-table grants, pinned search paths and explicit RLS policies. A distinct runtime login receives domain privileges under existing context policies. Separate provisioning creates or rotates restricted logins before Compose starts the server. Startup rejects unsafe actual authority, including extra role administration or audit/sync writes. Existing authentication HTTP suites now use restricted logins, with additional boundary, upgrade, startup and post-lock expiry regressions. Task 3 remains open for the complete policy matrix, recovery/device/client workflows and production domain repository integration. See `docs/database-authorization-progress.md`.

- [ ] Add persisted user, household membership, passkey credential, device/session, caregiver invitation, and revocation operations using the existing users/household schema. Add versioned migrations for missing columns or indexes.
- [x] Expose backend self-service account-session listing and selected revocation with ownership checks, bounded pagination and cross-replica access/refresh denial. **Physical-device identity, passkey revocation, client UI and recovery remain open.**
- [x] Record successful account-session creation, refresh, logout and selected revocation atomically with the state change; expose owner-scoped, bounded event history with normalized secret-free details. **Failed/throttled authentication, caregiver/credential lifecycle events, retention/export and tamper-resistant archival remain open.**
- [x] Complete the WebAuthn flow: authenticated registration options, registration verification and credential persistence, login options, signature/assertion verification, challenge binding and single-use consumption, RP/origin verification, and session issuance. Use a maintained WebAuthn implementation rather than hand-written signature verification. **Backend implementation verified; Flutter/native-provider acceptance remains a separate open gate.**
- [x] Make passkey challenges and magic-link consumption atomic in Valkey or PostgreSQL. Bind each challenge to the user/session/operation; rate-limit options and verification endpoints; revoke and expire sessions predictably. **Backend credential-exchange gate verified with real PostgreSQL/Valkey; broader abuse controls, device management and client acceptance remain open.**
- [ ] Issue short-lived, signed sessions with validated issuer, audience, subject, role, household, expiry, and optional patient/member scope. Define refresh/revocation and secret-rotation behavior.
- [x] Hash caregiver invitation tokens at rest, enforce a single successful consume under concurrency, and bind resulting sessions to the invited household, patient/member, allowed actions, and expiry. Ensure a caregiver cannot choose a patient by changing request data.
- [ ] Replace the current global route-name check as the sole policy with one authorization layer driven by the role/action/resource matrix. Require explicit permissions at every route/service boundary; cover finance, vault, health, daily ops, shifts, notification actions, and sync.
- [ ] Mount RLS context only inside the same database transaction/connection used for the protected query. Set household/user/role context transaction-locally and ensure every repository path uses that transaction. **Production bills, accounts/ledger, groceries and chores use the verified finite HTTP boundary. Remaining domain repositories await integration. Never wrap SSE or unused in-memory adapters.**
- [ ] Review every RLS table and policy for SELECT, INSERT, UPDATE, DELETE, WITH CHECK, and caregiver/member restrictions. Ensure no policy grants access through an unrelated row or nested subquery. Add safe bootstrap behavior for creating a household before a household-scoped session exists.
- [ ] Return generic auth errors where detailed errors reveal account state. Never accept bearer tokens in query strings for long-lived URLs; use short-lived stream tickets if native event streams cannot set authorization headers.
- [ ] Remove fake session IDs, fake JWTs, and user-controlled role switching from production app startup. Keep demo personas only in an explicitly compiled demo/test environment.
- [ ] Add table-driven tests for every role against every protected route, cross-household membership denial, wrong patient scope, expired/revoked tokens, replayed challenges, concurrent magic-link consume, and direct SQL RLS behavior using the least-privilege database role.

**Acceptance:** No endpoint grants access based on Flutter visibility; one household/member cannot read or mutate another's rows; a replayed caregiver link creates at most one session; failed or offline authentication leaves the client unauthenticated.

### Task 4: Connect server services to durable PostgreSQL repositories

**Allergy continuation (December 11, 2026, Asia/Bangkok)** Production allergy create/list use an injected request-bound PostgreSQL repository. Ordinary health permissions are preserved. Caregiver SELECT is limited to live allergies for the signed active non-guest patient with `read`; caregiver mutations and journal access remain denied. Migration `0009` adds composite patient/household integrity, refuses inconsistent legacy scope atomically and preserves valid history/tombstones. Original migrations `0000`–`0008` retain their contents. Allergy and invoker CDC share the finite request transaction, with patient locking and post-CDC validity checks. Token/patient expiry during blocked writes rolls back both rows. Inputs preserve default critical severity, optional descriptions and the existing 100 UTF-16 code-unit allergen limit while rejecting NUL/unpaired surrogates. Meal warnings consume persisted allergies through their current request transaction while meal storage remains in memory. Fifteen restricted HTTP cases, ten migration cases and six protocol/repository cases cover the increment. Independent review found and corrected the stale meal-warning lookup. Final full verification and CI results follow publication. Remaining medications/logs/shifts, other repositories, native compatibility and authority/write ordering remain open.

Allergy final local verification passed 674 package tests with 11 Valkey skips, plus the OpenAPI fixture, 15 typecheck tasks and eight backend build tasks. Drizzle reports no drift. License allowlist checks pass, and dependency audit retains eight advisories. Implementation `25151b2` passed Node, PostgreSQL, live Valkey, secret scanning and production Compose provisioning/startup in push and pull-request CI. Flutter parsing/formatting and eight dependency advisories remain failed release gates. [Allergy CI](https://github.com/ssdarealest/HomeDash/actions/runs/49061103707)

**Vitals continuation (December 11, 2026, Asia/Bangkok):** Production vitals create/list/trends use an injected request-bound PostgreSQL repository. Ordinary household access is preserved, and caregivers read/record only their signed active patient with the explicit required actions. Migration `0008` adds composite patient/household integrity, finite numeric checks, scoped caregiver policies and a dedicated trigger-only CDC executor. Startup validates the executor's effective grants and exact source-trigger binding. Guest journal access and vital UPDATE/DELETE remain denied. Reading and CDC commit or roll back together, including token or patient expiry during blocked writes. Inputs reject nonfinite/out-of-range/sub-cent numbers and year zero; UTC timestamps normalize to ISO milliseconds before storage. Populated migration and 18 restricted-login HTTP cases cover these behaviors. Ordinary patient writes lock the member; caregiver writes recheck through SELECT-only patient authority. Ordering already-started requests against authority or caregiver-patient revocation remains pending. Other health operations and remaining Task 4 domains still need repositories.

Final local verification passed 643 package tests with 11 Valkey skips, plus the OpenAPI fixture. Typecheck passed 15 tasks, backend builds passed eight and Drizzle reports no drift. Independent review found and fixed exponent-subcent input and year-zero/fractional timestamp handling. Historical migrations `0000`–`0007` retain their contents. Implementation `a0c0ed0` passed Node, PostgreSQL, live Valkey, secret scanning and production Compose provisioning/startup in push and pull-request CI. Flutter parsing/formatting and eight dependency advisories remain failed release gates. [Vitals CI](https://github.com/ssdarealest/HomeDash/actions/runs/49054243088)

**Finance ledger continuation (December 11, 2026, Asia/Bangkok):** Production accounts, transactions, groceries and chores use request-bound PostgreSQL repositories and the existing persisted authentication/RLS boundary. Transfers lock same-currency accounts in UUID order and post one source/destination ledger row. Production transaction and checkout requests require an idempotency key, and checkout requires an explicit checked-item selection. Household/key uniqueness, durable checkout receipts and permanent chore reward markers prevent repeated money effects across replicas, restarts and toggles. Ledger, balances, grocery archives, chore verification and CDC commit together. Migration `0007` preserves existing balances with an opening adjustment, retains historical unpaired transfers and rejects legacy cross-household references. Runtime ledger/receipt privileges are append-only and startup validates them. Recipient expiry after account or ledger waits rolls chore rewards back. The 22-case restricted-login API suite and populated 0006-to-0007 upgrade regression pass locally. Remaining domain repositories, complete role/resource permissions, authority/write ordering, correction workflows, HTTP sync and native compatibility remain open.

Fresh verification passed 597 package tests with 11 Valkey skips, plus the OpenAPI fixture, 15 typecheck tasks and eight backend build tasks. Schema generation reports no drift. Commit `03d08e9` passed Node, PostgreSQL, Valkey, secret scanning and production Compose provisioning/startup in CI. Flutter parsing/formatting and eight dependency advisories remain failed release gates. [CI run](https://github.com/ssdarealest/HomeDash/actions/runs/49043075510)

**Utility bill continuation (December 11, 2026, Asia/Bangkok):** Production bill create/list now use an injected request-bound PostgreSQL repository after current-session authentication, with automatic CDC in the same RLS transaction. Migration `0006` grants narrowly scoped journal sequence USAGE and startup rejects missing or excess sequence authority. Existing isolated FinanceService callers retain an in-memory bill adapter. Restricted-login HTTP tests cover fresh-instance persistence, tenant isolation, concurrent pooled requests, existing roles, revoked/expired authority, soft deletes, date/amount validation, CDC failure and expiry during a blocked insert. The complete local suite passed 545 package tests with 11 Valkey-dependent cases skipped, plus one OpenAPI fixture, on Node 24.22.2 and PostgreSQL 17.7. Typecheck passed 15 tasks, backend builds passed eight and schema generation reports no drift. Concurrent spike checks retain READ COMMITTED history semantics. Remaining domain repositories, atomic cross-domain workflows, ordinary-role policy details, authority/write ordering and durable HTTP sync remain open.

**Outcome:** API behavior survives restarts and multiple server replicas, with transactional updates and enforced tenant constraints.

**Primary files:** packages/server-runtime/src/*-service.ts, packages/server-runtime/src/repositories, packages/server-runtime/src/db, packages/server-schema/src/schema, apps/server/src/app.ts, apps/server/src/index.ts.

- [ ] Add a single PostgreSQL pool/Drizzle connection lifecycle with validated pool limits, startup connectivity checks, graceful shutdown, and transaction helpers. Keep migrations in server-schema and runtime queries behind repository interfaces.
- [ ] Add repository implementations for households/members, health, daily ops, finance, vault/break-glass, notifications/ingest, and the sync journal. Reuse current service class boundaries; avoid making route handlers issue SQL directly.
- [ ] Refactor each service to depend on injected repository interfaces. Keep in-memory repository adapters for isolated unit tests only; production app construction must require the PostgreSQL-backed adapters.
- [ ] Ensure every repository read and write applies authenticated household scope and RLS transaction context, even when IDs are supplied by the caller. Validate parent/foreign-key relationships within the same household.
- [ ] Wrap related mutations in transactions: balance/ledger updates, grocery checkout plus transaction creation, chore verification plus allowance credit, medication stock/log changes, and break-glass state transitions.
- [ ] Add database constraints and idempotency records for duplicate transaction imports, repeated medication submissions, checkout retries, shift swap approvals, webhook events, notification actions, and sync mutation IDs.
- [ ] Define immutable finance ledger rules. Handle income, expense, and transfer symmetrically; make balances reconstructible from ledger entries or transactionally maintained with reconciliation checks.
- [ ] Use the existing S3-compatible storage adapter for private attachments only after enforcing ownership, content type/size limits, short-lived presigned URLs, and non-public buckets. Keep encrypted vault blobs distinct from ordinary health/finance attachments.
- [ ] Add two-instance integration tests: write through one API instance, restart it, read through another instance; verify no in-memory default is used in production mode.

**Acceptance:** All domain writes are durable across restart, concurrent server instances see the same state, cross-household requests fail in both API and RLS tests, and money-affecting multi-row operations are atomic.

### Task 5: Repair the protocol and make sync correct end to end

**Outcome:** One canonical sync contract powers server, Flutter, offline outbox, SSE invalidations, and optional peer sync without data loss, duplication, or cross-household exposure.

**Primary files:** packages/protocol/src/sync.ts, packages/protocol/src/p2p.ts, packages/server-runtime/src/sync, packages/server-schema/src/schema/sync.ts, packages/server-schema/drizzle/0003_versioned_rls_context.sql, packages/sync-engine/src, apps/server/src/routes/sync.ts, apps/server/src/routes/realtime.ts, apps/mobile/lib/data/sync, apps/mobile/lib/data/database/daos/outbox_dao.dart.

**Household isolation continuation (December 12, 2026):** The in-memory journal stores a separate ordered partition and sequence for each household. Pull pages, cursors, hasMore, empty-household results and invalidation high-water values use that partition. Three service regressions and two default-app HTTP regressions covering both route prefixes failed before the change and pass afterward. Previously global cursors and cached synced data require clearing before reconnecting to this journal. No durable journal migration or complete offline sync acceptance is established.

- [ ] Declare one canonical REST prefix and DTO. Prefer /api/v1/sync/push, /api/v1/sync/pull, and /api/v1/realtime/stream. If temporary aliases remain, verify they use identical auth, validation, and authorization middleware and document their removal.
- [ ] Fix response DTO drift: standardize the pull cursor field, error shape, conflict reporting, and HLC representation across Zod and Dart. Generate client DTOs where practical; otherwise add contract tests that serialize/parse the exact same fixtures in both runtimes.
- [ ] Persist every accepted mutation to its actual domain table, not only to a journal. Validate the table and field allowlist, operation-specific payload schema, UUIDs, household ownership, role permissions, maximum size, and timestamp bounds before mutation.
- [ ] Choose one durable CDC source. Prefer domain writes inside a transaction with the PostgreSQL trigger/journal recording exactly one corresponding change, preserving the accepted HLC/origin and avoiding duplicate journal inserts.
- [ ] Partition journal reads and high-water marks by household. Store and query household_id explicitly; ensure global sequence gaps do not skip a household's changes. Include tenant ID in all cursors or bind a cursor to its authenticated household.
- [ ] Make push idempotent by mutation ID. An identical retry returns the prior outcome; a conflicting reuse is rejected. Define partial-batch semantics and make results per mutation if a batch can partially fail.
- [ ] Repair household deletion/CDC ordering: the current cascading DELETE triggers journal against an already-deleted household and raise FK `23503`. Define tenant-deletion/tombstone retention and prove atomic deletion with real PostgreSQL before exposing the workflow (shared with Task 4).
- [ ] Define deletion/tombstone behavior, payload versioning, conflict policy, retention/compaction, and full-resync behavior. A client with an expired cursor must receive an explicit reset/full snapshot response instead of silently missing history.
- [ ] Correct client outbox lifecycle: pending -> in-flight -> synced/failed, reset in-flight work after process death, exponential backoff with jitter, bounded retries, permanent-error handling, and safe pruning only after durable acknowledgement.
- [ ] Correct page advancement: advance from the last examined record, including filtered records, so hasMore cannot cause the same page to repeat. Add tests for all-filtered pages, empty pages, invalid cursors, and multiple households with independent cursor progression.
- [ ] Fix mobile endpoint paths and SSE event names; close subscriptions on logout, token rotation, household switch, app pause, and cancellation. Avoid token leakage in URLs and logs.
- [ ] Make conflict reconciliation deterministic for inserts, updates, deletes, malformed/future HLCs, equal timestamps, and schema-version mismatches. Apply pulled batches transactionally with local database writes and cursor advancement.
- [ ] Add server/client contract tests, PostgreSQL sync integration tests, restart/retry tests, two-household isolation tests, two-device offline/edit/reconnect tests, and SSE reconnect tests.

**Acceptance:** A mutation written offline is eventually applied exactly once, its durable change is visible only to authorized members of that household, the pull cursor strictly advances through paginated/filtered results, and reconnect never loses an acknowledged mutation or loops on the same page.

### Task 6: Replace vault crypto and complete emergency recovery

**Outcome:** The client has interoperable authenticated encryption, safe key lifecycle, and a tested recovery protocol before real secrets are accepted.

**Primary files:** packages/crypto/src, packages/shared/fixtures/crypto-vectors.json, apps/mobile/lib/core/crypto/vault_crypto.dart, apps/mobile/lib/domain/state/vault_state.dart, packages/protocol/src/vault.ts, packages/server-runtime/src/vault-break-glass-service.ts, packages/server-schema/src/schema/vault.ts, packages/server-schema/drizzle/0003_versioned_rls_context.sql.

- [ ] Select maintained implementations for the agreed AEAD and KDF in both TypeScript and Dart. Add only the required package dependencies and pin versions. Remove the custom XOR/HMAC scheme and forbid new hand-built cryptography in code review guidance.
- [ ] Define a versioned envelope with algorithm identifiers, KDF parameters, salt, nonce, ciphertext, authentication tag, key version, and associated data binding household/item identity and metadata. Authenticate metadata that affects interpretation.
- [ ] Extend shared fixtures with cross-language encrypt/decrypt vectors, wrong-key cases, changed ciphertext/tag/nonce/AAD cases, empty payloads, large payloads, Unicode, and version rejection. Verify Dart and TypeScript can open one another's output.
- [ ] Store the household wrapping key only in platform secure storage or derive it on-device from the selected recovery credential. Clear key material on logout/lock; configure app-switcher screenshots and diagnostics to avoid exposing plaintext.
- [ ] Ensure plaintext is never sent to server services, stored in the database, uploaded to object storage, included in logs, sync payload metadata, crash reports, or analytics. Add tests that inspect persisted/network payloads for known plaintext fixtures.
- [ ] Define a migration path for any existing vault rows. Since the current Dart format is not authenticated encryption, do not treat it as a trusted source; if no real user data exists, discard test-format rows. If user data exists, provide an explicit export/re-encrypt recovery flow and refuse to silently reinterpret old ciphertext.
- [ ] Implement the agreed threshold recovery scheme with independently generated shares, encrypted shares for custodians, recipient verification, minimum threshold, share rotation/revocation, and audited recovery. If the agreed design instead retains X25519 recipient wrapping, remove Shamir claims from all documentation and prove one-recipient recovery semantics.
- [ ] Implement break-glass as a persistent server state machine: initiate, pending cooldown, veto, expiry/approval, share retrieval, completion, and revocation. Enforce cooldown and authorization inside database transactions; do not permit client-supplied zero-cooldown paths in production.
- [ ] Ensure recovery request, shares, and vault items are checked against the same household, requester identity, patient/recovery policy, and approved status on every request. Use narrowly scoped RLS and verify with a non-owner DB role.
- [ ] Add key rotation, recovery drill, two-custodian threshold, denied-before-cooldown, veto race, replay, revoked-recipient, wrong-household, and audit-log tests.

**Acceptance:** No release build uses the previous custom Dart cipher; tampering and wrong keys always fail closed; server/database/object storage never see plaintext or unwrapped keys; recovery works only under the agreed threshold and after the full cooldown.

### Task 7: Make health, finance, and daily operations production-correct

**Outcome:** The advertised business workflows have explicit invariants, durable persistence, correct permissions, and safe retries.

**Primary files:** packages/server-runtime/src/health-service.ts, daily-ops-service.ts, finance-service.ts, android-ingest-service.ts, escalation-worker.ts, bot-notification-dispatcher.ts, apps/server/src/routes/health.ts, daily-ops.ts, finance.ts, ingest.ts, notifications.ts, protocol domain schemas, matching PostgreSQL schema and Flutter DAOs.

- [ ] Health: use explicit member/patient scoping on every medication, log, shift, vital, and allergy query. Validate care-giver assignment/shift windows and the role matrix. Do not allow a household-wide caregiver token to read every patient's data.
- [ ] Health: define dose occurrence/time-zone semantics, duplicate dose protection, missed-dose transition, inventory decrement rules, skipped/snoozed behavior, correction/audit behavior, and photo proof retention. Test daylight-saving changes and delayed/offline submissions.
- [ ] Health: make vitals units/ranges and allergy severity validation explicit. Alert calculations must be explainable and never presented as medical diagnosis. Meal-plan allergen checks must use stored household allergies, not a fallback test allergy; display uncertainty and allow review.
- [ ] Daily ops: implement recurrence rules with a documented timezone and recurrence library/grammar; define task generation, completion, admin verification, edits, and missed recurrence behavior. Credit allowance once, only after authorized verification.
- [ ] Grocery: make checkout atomic and idempotent. Archive only selected checked items after the expense succeeds, or roll back both changes on failure. Ensure the account belongs to the same household and total/currency bounds are validated.
- [ ] Finance: validate account ownership and role permissions for every action. Handle income/expense/transfers, amount signs, currency consistency, dates, refunds/corrections, and concurrent ledger updates. Test balances against ledger sums.
- [ ] Utility bills: define historical window and minimum sample size for spike alerts; avoid division-by-zero and stale/unrelated billing periods. Clearly distinguish detection from confirmed payment.
- [ ] Android notification ingestion: require a per-household HMAC secret, canonical signed bytes, timestamp/nonce replay window, event deduplication, strict package/app allowlist, redaction, explicit user consent, and a disconnect/revoke control. Never store raw notification text longer than required to parse it.
- [ ] Notification bridge: validate compact action tokens, bind each token to one notification/household/action, use one-time atomic consume, expire quickly, and prevent replay or cross-household actions.
- [ ] Missed-dose escalation and other delayed work: use the existing Valkey/BullMQ direction with persisted job identity, idempotent delivery, retry/dead-letter policy, timezone-aware scheduling, and graceful worker shutdown. Do not rely on an untracked in-process timer.
- [ ] Add API-level authorization matrix tests and database-backed integration tests for every listed invariant, including retry, concurrent request, and offline replay scenarios.

**Acceptance:** Finance totals reconcile, checkout and allowance cannot duplicate money movements, caregivers see only assigned patients, escalation jobs survive restart, and ingestion/action replays have no repeated side effects.

### Task 8: Finish the Flutter app as a real client

**Outcome:** Every release screen reads and writes real local data, syncs safely when connected, and accurately represents loading, empty, offline, error, and permission states.

**Primary files:** apps/mobile/lib/main.dart, domain/state, domain/models, data/database, data/sync, presentation/navigation, presentation/bento, presentation/health, presentation/grocery, presentation/logging, presentation/senior, and apps/mobile/test.

- [ ] Add a production composition root that opens/migrates Drift, constructs DAOs/repositories, initializes auth/secure storage, configures API endpoints, and wires sync lifecycle. Keep demo fixtures behind test/demo-only constructors.
- [ ] Replace hard-coded identity, household IDs, JWT strings, dashboard counts, online status, peer count, dates, names, and no-op callbacks with repository-backed state. Remove production role switching and add real sign-in, household selection, invite acceptance, and sign-out flows.
- [ ] Fix caregiver consume route and DTO parsing, store the returned sessionToken in secure storage, set the patient scope from signed claims, and fail closed on network errors, expired tokens, invalid responses, and failed refresh.
- [ ] Make all user edits transactional in local SQLite and enqueue the corresponding outbox mutation in the same local transaction. Display pending/synced/failed status and provide retry/recovery affordances.
- [ ] Complete local database versioning and upgrade migrations. Add tests that open each supported prior schema fixture, migrate it, and verify row counts, indexes, uniqueness, encrypted envelope columns, and outbox state.
- [ ] Make Drift and packages/client-schema agree through generated schema snapshots or explicit parity tests. Document which representation is canonical for local schema changes.
- [ ] Replace placeholder navigation destinations with real screens for household overview, chores, groceries/checkout, meal plans/allergies, medication/logs, vitals, shifts, finance, vault/recovery, settings, and sync diagnostics. Any deferred module must be hidden and removed from shipped claims.
- [ ] Keep accessibility requirements testable: senior text scaling/high contrast, adequate touch targets, semantic labels, screen-reader order, keyboard behavior where supported, and clear critical-alert wording.
- [ ] Add unit tests for models/repositories/sync, widget tests for each primary workflow and permission state, and integration tests over a temporary SQLite database plus mocked authenticated API.
- [ ] Validate platform-specific notification-listener permissions, consent screens, Android service lifecycle, and device testing. Handle denied permissions without breaking normal manual workflows.

**Acceptance:** Flutter analyzer and tests pass; all main screens display database-derived data; app edits remain available offline and survive restart; no UI state can mint server authorization; accessibility and senior-mode checks pass on supported platforms.

### Task 8a: Improve UI with Astryx components and conventions

**Outcome:** Future user interfaces use Astryx's accessible components, neutral theme, and documented layout conventions.

**Setup completed:** Installed `@astryxdesign/core`, `@stylexjs/stylex`, `@astryxdesign/theme-neutral`, and `@astryxdesign/cli`; ran `npx @astryxdesign/cli init` and read the generated `AGENTS.md` and `GEMINI.md`. React and React DOM satisfy the library's required peers. This installs design tooling; it does not yet migrate or theme an application.

- [ ] Inventory the actual UI entry points and agree the integration boundary: Astryx is a React library and the existing client is Flutter. Keep the current client operational; document the platform/architecture decision before a cross-framework migration.
- [ ] For applicable UI work, use Astryx components by default. Start new pages with `astryx build` and a matching template; preserve existing pages' sections when updating them. Read component props and layout docs first.
- [ ] Wire core reset/component styles and the neutral Theme at the selected UI entry point. Use component props and theme tokens; keep app-wide density, color, and typography in the theme. Add a StyleX compiler only if the selected templates need it.
- [ ] Improve navigation, forms, dense rows/tables, accessible focus/labels, and loading/empty/error/offline states using the library. Avoid decorative Card-wrapped lists and raw layout elements.
- [ ] Verify phone/tablet/desktop layouts as applicable, keyboard and screen-reader operation, large text, contrast, and reduced motion with behavior tests and rendered inspection.
- [ ] Run `pnpm exec astryx doctor --built <dir>` against the actual UI build, fix failures, and record evidence before marking the migration complete.

**Acceptance:** The chosen UI builds and passes behavioral/accessibility checks; generated agent guidance is followed; Astryx diagnostics pass for the built UI. The Flutter/React boundary and any intentionally deferred surfaces are documented.

### Task 9: Complete realtime and peer-to-peer behavior

**Outcome:** Realtime invalidations and optional same-network peer sync are real, authenticated, bounded, and safe on supported devices.

**Primary files:** packages/sync-engine/src/p2p, packages/protocol/src/p2p.ts, packages/sync-engine/test, apps/server/src/routes/realtime.ts, apps/mobile/lib/data/sync, Android/iOS platform configuration and tests.

- [ ] Stabilize the canonical P2P message schema, version negotiation, peer identity, household binding, challenge freshness, replay protection, payload limits, and explicit sync authorization. Sign or authenticate the exact canonical bytes.
- [ ] Implement peer discovery/session transport in the actual Flutter client using supported Android/iOS platform APIs. The current TypeScript sync-engine code is not directly callable from Dart; keep the shared protocol in sync and test equivalent fixtures rather than claiming that the TypeScript engine is the mobile runtime.
- [ ] Require mutually authenticated peers and derive ephemeral session keys with a vetted key agreement/KDF. Bind session keys to both identities, household, protocol version, and handshake nonces.
- [ ] Apply the same field allowlists, household scoping, role checks, tombstones, HLC validation, and encrypted-vault policy to peer payloads as server sync. Never allow peers to bypass the central authorization policy.
- [ ] Add heartbeat expiry, connection limits, transfer chunk limits, cancellation, backpressure, lifecycle cleanup, and cellular/roaming controls. Allow the user to disable discovery and revoke trusted devices.
- [ ] Make SSE reconnect with backoff and lifecycle handling. An invalidation is a hint to pull; it must never be treated as authorization or as the data itself.
- [ ] Test two-device exchange on Android and iOS across supported network conditions, WAN unavailable, interrupted transfer, duplicate delivery, peer restart, untrusted peer, clock skew, revoked device, and caregiver restrictions. Keep P2P out of release claims until this works on physical devices.

**Acceptance:** A pair of enrolled devices can sync authorized changes on a local network without WAN, reject untrusted/replayed/cross-household data, and recover safely from interruption. If the platform matrix cannot support this reliably, defer the feature explicitly rather than shipping a mock.

### Task 10: Operate, back up, and release the self-hosted product

**Outcome:** A household can install, configure, upgrade, monitor, back up, and restore the system without using known credentials or losing data.

**Primary files:** deploy/docker-compose.yml, deploy/docker-compose.dev.yml, deploy/Caddyfile, apps/server/Dockerfile, .env.example, README.md, docs, .github/workflows.

- [ ] Validate the production Compose topology, health dependencies, restart behavior, non-root containers, minimal exposed ports, persistent volumes, resource limits, and explicit environment configuration. Do not expose PostgreSQL, Valkey, or MinIO publicly by default.
- [ ] Make container startup wait on dependency readiness and fail clearly on missing configuration, database migration errors, or unavailable required services. Add graceful shutdown and database/Valkey connection cleanup.
- [ ] Configure HTTPS/TLS, strict CORS origins, security headers, request/body size limits, rate limits, secure cookies if used, and trusted proxy handling. Verify Caddy does not weaken SSE streaming or leak query-string credentials.
- [ ] Add structured redacted logs, request IDs, audit events for sensitive operations, metrics for sync and worker health, and actionable health/readiness endpoints. Avoid logging payload contents.
- [ ] Add automated PostgreSQL and MinIO backup instructions plus a tested restore drill. Back up encryption metadata and database records without adding server-side vault keys. Document backup encryption and retention responsibility.
- [ ] Add operational runbooks for install, upgrade, migration recovery, restore, secret rotation, account/device revocation, lost-device handling, and security incident response.
- [ ] Pin container images to maintained versions/digests or a deliberate update cadence; scan images and dependencies and document supported upgrade windows.
- [ ] Update README and architecture docs only after implementation passes: distinguish implemented from optional/deferred features, list exact client support, describe local-first behavior honestly, document key/recovery limits, and remove obsolete algorithm claims.
- [ ] Run a release candidate from a clean environment: configure from documented steps, start Compose, create a household/passkey, use core workflows offline and online, verify cross-device sync, test caregiver access, test encrypted vault recovery, restart services, upgrade schema, and restore a backup.

**Acceptance:** A clean self-host install succeeds using only documented steps and operator-provided secrets; readiness is truthful; database upgrades preserve data; backup restoration is demonstrated; supported client builds and security gates pass.

## Product expansion roadmap

This plan combines the existing trust, reliability, and production-hardening work with the product specification originally supplied in IDEA.md. It is the canonical planning document for both tracks. Preserve the current modular monolith and stack: pnpm/Turborepo, TypeScript, Hono, Zod, Drizzle/PostgreSQL, Valkey, S3-compatible storage, Flutter/Dart/Drift, Docker Compose, and Caddy. Add feature areas within existing packages rather than replacing applications or introducing new services without a demonstrated need.

The foundation sequence above establishes safe identity, authorization, durable storage, sync, cryptography, real mobile verification, and operations. The product work packages below add complete family workflows only after the relevant foundations are in place. A feature is not shippable until its authorization, migrations, local persistence, sync policy, Flutter workflow, and behavioral tests work together. Proposed defaults and targets remain proposals until validated with users and operators.

### How the foundation and product work fit together

The existing Phase 0 and Tasks 1–10 are the trust and release baseline. Product WP0 records decisions and evidence; Product WP1–WP11 deliver user-facing capabilities in dependency order. Product work may prototype contracts while foundation work proceeds, but no R0/R1 release may bypass a failed or deferred security gate.

| Foundation work | Product work enabled or constrained |
|---|---|
| Phase 0: release contract and behavior inventory | Product WP0: evidence matrix, release choices, and pilot boundaries |
| Task 1: real build, test, and CI gates | Every product package; real Flutter checks are required |
| Task 2: configuration, migrations, and database setup | Product WP1, WP5, WP10; all new schema and operations |
| Task 3: authentication, sessions, authorization, and RLS | Product WP1 and every scoped profile, care, finance, search, and attachment workflow |
| Task 4: durable PostgreSQL repositories | Every domain package that writes user data |
| Task 5: protocol and end-to-end sync correctness | Product WP2–WP8 and WP10; Product WP4 owns visible conflict handling |
| Task 6: vault encryption and recovery | Product WP9; scope-specific recovery must preserve the foundation's crypto guarantees |
| Task 7: health, finance, and daily-operations invariants | Product WP4 and WP6–WP8 |
| Task 8: real Flutter application workflows | Every client-facing product package |
| Task 9: realtime and peer-to-peer behavior | Product WP11 and any feature that explicitly depends on realtime/P2P |
| Task 10: deployment, backup, and release operations | Product WP0, WP1, WP5, and WP10; all supported releases |

The product roadmap is additive. If the foundation implementation changes files or contracts, refresh the repository inventory and adapt each product package to the resulting code rather than creating parallel identity, sync, ledger, storage, or recovery systems.

### Global product constraints

- Preserve the existing packages and downward dependency boundaries. Add feature directories within them rather than introducing replacement applications or services.
- First supported clients remain Android and iOS, including tablets; web and desktop require separate parity gates.
- The foundation work sequence in this plan remains authoritative for authentication, durable persistence, RLS, crypto repair, sync correctness, CI, backup, and release hardening.
- Preserve caregiver exclusion from finance and vault. New guest types must not weaken that boundary.
- Every new domain needs server authorization, migrations, local persistence, sync policy, real Flutter workflows, and behavioral tests before being advertised.
- Default to local operation, minimal collection, optional integrations, and no mandatory vendor account.
- Do not treat a schema, mock screen, generated file, or README checkbox as proof of a shipped workflow.
- All release assignments, performance targets, and product policies in this file are recommended defaults requiring validation, not user-approved commitments.

### Product review focus

1. A dependent has no login, an ordinary adult is not an administrator, and one person belongs to two households: permissions and cached data must remain distinct.
2. A reminder crosses a daylight-saving boundary, the phone is offline, and notification permission is denied: show the actual capability and freshness rather than implying delivery.
3. Two offline devices record the same dose, reward, purchase, or pantry consumption: preserve intent and reconcile through domain invariants rather than silently replacing a whole row.
4. A person leaves a household or loses a device: stop future access and explain the limits of deleting already downloaded or decrypted information.
5. An import, restore, or upgrade repeats partially completed work: preserve stable identities, prevent repeated money movements, and avoid exposing private data through exports or search.

---

### Existing foundation and product gaps

This is a complementary product plan. It does not replace the foundation work sequence or repeat all of its security tasks.

| Area | Foundation tasks in this plan | Product expansion added here |
|---|---|---|
| Identity | Passkeys, household join, device/session revocation, caregiver roles | Non-admin adults, independent dependent profiles, multi-household switching, ownership succession, safe departure |
| Daily operations | Recurring chores, allowance verification, grocery checkout, meal/allergy checks | Shared calendar, school/pickup coordination, one-off projects, recipe library, pantry, maintenance, family handoffs |
| Health | Medication occurrences, vitals, allergies, shifts, escalation | Care plans, structured shift handovers, refill workflow, appointment preparation, consented emergency summaries |
| Finance | Durable ledger, accounts, transfers, bills, ingestion correctness | Budget allocations, splits, reconciliation, recurring commitments, reimbursement, import review, useful reports |
| Vault | Interoperable encryption, key lifecycle, threshold recovery, break-glass | Document usability, recipient-level key scopes, client search/OCR, offline emergency pack, renewal workflow |
| Notifications | Bot actions, replay prevention, persistent escalation jobs | Local device reminders, delivery preferences, actionable inbox, provider capabilities, push distribution model |
| Offline | Outbox, deterministic reconciliation, snapshots, tombstones, P2P | User-visible conflict resolution, field/domain merge rules, rejected command recovery, permission-aware local caches |
| Operations | Docker, CI, health checks, logs, upgrade and restore runbooks | Setup diagnostics, storage budgets, in-app portability, release distribution, open-core boundaries, adoption measures |
| Accessibility | Senior mode, labels, contrast, touch targets | Cognitive accessibility, reduced motion, localization, non-color identifiers, shared-tablet privacy |

#### Repository observations that affect the plan

A targeted inspection of schema, routing, mobile scripts, and package layout supports these observations; this was not a full runtime or security audit:

- The inspected role enum contains admin, senior, teen_child, and caregiver_guest; there is no ordinary non-admin adult role. Age/presentation and authority therefore need to be separated.
- Household membership already supports a user in multiple households. Extend that model; do not invent a parallel identity system.
- The schema already contains assetRenewals and homeWikiCards in packages/server-schema/src/schema/vault.ts. These are seeds for complete workflows, not evidence that maintenance or a household handbook is shipped.
- Finance already has currency, category, receipt, and OCR-related fields. The missing work is product behavior, review, and correctness rather than merely adding columns with those names.
- The inspected schema index has no calendar, recipe library, or pantry domain.
- The mobile route generator still produces generic route text. Foundation Task 1 replaces placeholder package commands with Flutter build, analyze, format, and test commands and adds CI gates; those checks still need to pass in CI before product workflows can pass release gates.
- README.md describes HLC/LWW behavior as CRDT/conflict-free. HLC orders events; it does not by itself preserve all concurrent user intentions. Document actual per-domain behavior.

### Product direction and research

#### What the research establishes

- A calendar is central to comparable family organizers. Cozi connects shared schedules, reminders, lists, chores, and meals. This supports prioritizing calendar coordination before adding more dashboard decoration. [Cozi feature overview][S1]
- Mealie documents recipe organization, imports, meal planning, shopping lists, and integrations. Grocy documents stock, minimum quantities, expiry-related workflows, chores, and household equipment. These suggest a connected plan–shop–consume workflow rather than three isolated screens. [Mealie features][S2], [Grocy features][S3]
- Actual Budget documents budgeting, transaction imports, and reconciliation. Its workflows are useful references for making HomeDash finance more useful than an account balance and expense form. This is not a recommendation to reproduce a full accounting product. [Actual budgeting][S4], [Actual imports][S5]
- iCalendar defines recurrence and exception concepts; Google Calendar requires explicit handling of invalid incremental-sync tokens. Calendar integration is a synchronization subsystem, not an import button. [RFC 5545][S6], [Google incremental sync][S7]
- Apple explicitly states that notification delivery is not guaranteed; Android restricts exact alarms and requires permission handling. A persistent server worker alone cannot establish that a phone displayed a reminder. [Apple notifications][S8], [Android exact alarms][S9]
- Passkey credentials are scoped to a relying-party identity. Mobile app/website association adds deployment constraints. Self-host onboarding must validate the real domain and platform path rather than assume every arbitrary URL supports native passkeys. [WebAuthn RP identity][S10], [Android associations][S11], [Apple associated domains][S12]
- Drift supports encrypted native databases, but the application must choose and correctly configure the encrypted implementation. Vault encryption does not automatically encrypt the rest of the local SQLite database. [Drift encryption][S13]
- Accessibility needs include authentication, focus, target size, and interaction alternatives beyond text enlargement. Use WCAG 2.2 AA as a design and testing reference alongside native platform testing, not as an automatic certification. [WCAG 2.2][S14]

#### Approaches considered

| Approach | Benefit | Cost or risk | Decision |
|---|---|---|---|
| Build many independent feature modules immediately | Broad demo coverage | Multiplies incomplete permissions, reminders, imports, and sync implementations | Reject |
| Integrate external tools as the primary user experience | Less domain code | Fragmented workflows, different auth/privacy models, weaker offline behavior | Offer optional connectors later |
| Complete shared foundations, then ship complete domain slices | Reusable safeguards and coherent daily workflows | Less breadth in early releases | Recommended |

**Product promise:** A household can answer “what happens today, who owns it, what needs attention, and what can we safely access?” from one reliable local-first application.

**Non-goals for the first complete release:** A social network, full messenger, clinical decision support, emergency dispatch, bank/payment processor, surveillance tool, arbitrary plugin runtime, or mandatory cloud AI.

### Missing-feature catalog

**Classification:** New = not specified as a complete workflow in the foundation plan or inspected project documentation. Extension = mentioned at a high level, but important product behavior is missing. Existing schema = a starting point exists in code without a complete documented workflow.

**Priority:** P0 = release prerequisite or safety/permission dependency; P1 = core usefulness; P2 = valuable follow-on; P3 = optional experiment.

#### F01 — Household profiles, capabilities, and safe membership changes

**Extension · P0 · R1; richer co-parent coordination in R2**

- Separate account identity, household membership, care subject/dependent profile, and presentation preferences. Children, seniors, or pets can have a profile without an email, phone, or passkey.
- Add a regular adult/member capability set; distinguish child and teen permissions. Senior mode changes presentation, not authority. A senior can independently be an admin or a regular member.
- Support multiple households on the same instance with an explicit switcher. Keep profile IDs, encryption keys, local databases/caches, notifications, and sync state partitioned by household.
- Support owner transfer, last-admin protection, invited/not-yet-active members, temporary absence, departure, and deceased-member administration with an explicit authority policy.
- Shared custody does not automatically bridge two households. Start with explicit event sharing/export; only add selected cross-household sharing after a separate consent design.
- Preview “what this person can access.” Reducing permissions invalidates search, counts, attachment caches, and notifications as well as route access.

**Acceptance:** A non-admin adult manages permitted chores without changing membership; a child profile works without an account; switching households exposes no previous-household data; the last administrator cannot accidentally orphan the household.

#### F02 — Self-host onboarding and first-use setup

**Extension · P0 · R1**

- Add a resumable setup wizard: server address/QR, certificate and version check, account/passkey setup, household creation, members, timezone, currency, modules, and first useful action.
- A QR carries instance identity and an expiring enrollment reference, never a reusable bearer secret. Show the destination before enrollment; never bypass TLS verification.
- Expose a small unauthenticated capabilities endpoint containing only protocol compatibility and public authentication configuration; reveal household or operational details only after authorization.
- Establish a stable canonical hostname/RP ID. Explain the effects of renaming or restoring an instance before users register credentials.
- Prototype both direct native passkeys and a system-browser WebAuthn flow with a one-use, PKCE-bound callback for arbitrary self-host domains. Recommend the browser path if native association requirements cannot support the published app's deployment model; validate on physical iOS and Android devices before committing.
- Offer a second passkey and recovery-kit rehearsal. Account authentication recovery and vault decryption recovery are distinct.
- Include optional starter templates for young children, shared care, and adults sharing a home; all seed content remains editable.

**Acceptance:** A new household completes setup from a clean install; interruption resumes safely; wrong TLS, unsupported server version, malicious QR, changed hostname, and lost-all-devices states have useful recovery paths.

#### F03 — Shared family calendar and agenda

**New · P1 · R1**

- Provide agenda/week/month views, member filters with names/icons, all-day events, appointments, birthdays, school timetables, locations, notes, attendance, and responsible adult.
- Support recurring series, exceptions, cancellation, and “this event / this and following / whole series” editing. Store UTC instants, IANA timezone, and local/date-only intent where appropriate; never represent birthdays as midnight UTC.
- Model transport and pickups explicitly: responsible person, backup, confirmation, and a visible unassigned state. Detect scheduling overlap as a warning, not a unilateral reassignment.
- Project chores, care shifts, appointments, meals, and bills into a unified agenda without copying their source records into independently editable duplicates.
- An event has its own visibility and attendee scope; a private appointment may expose busy time without its title.
- Implement bounded recurrence expansion using a maintained library and the semantics in RFC 5545. [iCalendar standard][S6]

**Acceptance:** A recurring pickup retains its local time across DST, editing one occurrence does not change the series, and two adults can see an unclaimed pickup without exposing private appointment details.

#### F04 — Calendar exchange and external calendar connections

**New · P2 · R1 file exchange; R2 remote connections**

- Begin with validated .ics import and user-initiated export. Preserve external UIDs, recurrence exceptions, source calendar, update sequence, and timezone information.
- Add read-only ICS subscriptions before writable Google/Microsoft/CalDAV connectors. Clearly distinguish file import, subscription polling, and two-way synchronization.
- Give each connector an owner, minimum OAuth scope, encrypted refresh credentials outside the zero-knowledge vault, reconnect state, last success, and revoke control.
- Treat webhooks as hints; persist checkpoints, deduplicate external IDs, and recover from invalid sync tokens. Google's documentation explicitly requires full synchronization after certain 410 responses. [Google Calendar sync][S7]
- Apply the URL-fetch protections in F24 to remote feeds. Shared export links are opt-in bearer capabilities with revocation and scope, never implicitly public family calendars.

**Acceptance:** Importing a file twice creates no duplicates; disconnect retains or removes imported copies according to an explicit choice; reconnect after token invalidation preserves local-only events.

#### F05 — One-off tasks, family projects, routines, and fair workload

**Extension · P1 · R1; advanced routines in R2**

- Add one-off tasks, subtasks, due dates, checklists, shared projects, attachments, claim/reassign, and explicit completion criteria alongside recurring chores.
- Provide templates for school mornings, packing, home opening/closing, cleaning, and appointment preparation.
- Support rotation, task swaps, vacation pauses, age-appropriate assignment, and consented workload summaries; avoid public child rankings and punitive streak mechanics.
- Separate points/reward requests from money. Define caps, approval, reversal, and redemption; preserve the rework's exactly-once allowance credit.
- Keep completion history and reasons for corrections; make accidental completion undoable without deleting financial history.

**Acceptance:** A family shares a packing checklist offline; two people claiming the same task see an explicit resolution; verifying or undoing a rewarded task cannot silently create or remove money twice.

#### F06 — Household inbox, announcements, and handoffs

**New · P1 · R1**

- Provide an actionable inbox for assignments, approvals, calendar changes, rejected sync actions, care handovers, and document/renewal requests.
- Add pinned household announcements and comments attached to a specific task, event, or care handover; avoid building a general chat network.
- Support acknowledgment, assignment, mute, resolution, and a digest. A seen/read state is not proof that a task or medication action was completed.
- Generate recipient-specific views from authorized source records. A notification must not leak private content through titles, previews, counts, or deep links.
- Keep product activity/history distinct from the security audit log; users need readable explanations while operators need redacted security evidence.

**Acceptance:** One approved pickup change creates one actionable message per authorized recipient; caregivers cannot infer finance activity from inbox counts; reconnecting does not duplicate acknowledgments.

#### F07 — Device reminders and notification preferences

**Extension · P0 for advertised reminders · R1**

- Schedule local reminders from synchronized occurrences for offline use; reschedule on edits, timezone changes, reboot where supported, and permission changes.
- Add per-person channels, quiet hours, per-module preferences, snooze, digests, escalation recipients, and lock-screen redaction. Do not require unrestricted notification access for manual workflows.
- Keep occurrence IDs stable across local and remote delivery to reduce duplicates. Only a domain action acknowledgment marks a dose or task complete.
- Show separate states for scheduled locally, submitted to provider, acknowledged, failed, and unknown. Never label provider acceptance as confirmed human delivery.
- APNs/FCM are optional network dependencies, not zero-knowledge guarantees. A published app needs an explicit credential/distribution strategy: an opt-in minimal-payload relay, or operator-owned credentials for a separately signed build. Never distribute the app publisher's push signing credentials to household servers.
- Support in-app/local-only mode and optionally an authenticated ntfy adapter. Document that self-hosted ntfy iOS instant delivery can still require an APNs-connected upstream. [ntfy configuration][S15]
- Apple notification delivery is best effort and Android exact-alarm access can be denied. Show capability diagnostics and fallback instructions; do not promise clinical-grade reminders. [Apple][S8], [Android][S9]

**Acceptance:** Denying notifications leaves manual logging usable; an existing local reminder is attempted without network access; changing a dose cancels its obsolete reminder; stale caregiver state says “not confirmed,” not “definitely missed.”

#### F08 — Recipe library and connected meal planning

**Extension · P1 · R2**

- Add structured ingredients, quantities/units, servings, preparation time, instructions, tags, household favorites, and manual/imported recipes.
- Scale ingredient quantities when planning servings; generate a preview of missing ingredients for the grocery list and retain ingredient provenance.
- Support dietary preferences separately from allergies. Unknown ingredients and substitutions require review; absence of a match is not proof that a food is allergen-safe.
- Preserve source URL and attribution; parse supported structured recipe data without needing AI. Offer manual entry when parsing fails.
- Handle metric/customary units carefully: no volume-to-mass conversion without a specific conversion basis.
- Mealie provides a concrete reference for recipe–meal–shopping integration. [Mealie features][S2]

**Acceptance:** Planning two recipes merges compatible ingredient quantities, retains incompatible units separately, and shows unresolved allergen information before list generation.

#### F09 — Pantry, shopping depth, and waste reduction

**New/extension · P2 · R2**

- Add pantry locations, product/lot quantities, opened/expiry dates, minimum stock, consumption and waste history, and optional barcode lookup.
- Support multiple shopping lists/stores, item quantities, preferred products, aisle order, purchase history, and reusable staples.
- Connect checkout to optional stock intake and receipt allocation; distinguish planned quantities, purchased quantities, and final expense.
- Use stock movement records for purchase/consume/correct actions; do not synchronize a mutable quantity with row-level LWW.
- Suggestions should explain “below minimum” or “needed for selected meal.” Pantry tracking stays optional to avoid excessive data entry.
- Barcode lookups are opt-in external requests and are never used as an authoritative allergy source. Grocy offers useful stock/minimum/expiry workflow examples. [Grocy][S3]

**Acceptance:** Two offline consumption records both survive reconciliation; an accidental duplicate scan is undoable; replaying checkout creates one expense and one stock-intake operation.

#### F10 — Home maintenance, assets, and renewals

**Existing schema/extension · P2 · R2**

- Extend assetRenewals into useful asset records: appliance/vehicle/property/pet context, purchase date, warranty, receipt, service contacts, manuals, recurring maintenance, and service history.
- Cover documents and commitments with renewal dates: passports, insurance, inspections, subscriptions, and licenses. Link to a vault document by ID without copying its private contents.
- Provide lead-time reminders, assignees, estimated cost, actual expense link, and proof of completion.
- Separate known renewal dates from uncertain estimates; completing maintenance does not automatically mark an unrelated bill paid.
- Include room/location filters and exportable home inventories for insurance preparation.

**Acceptance:** A warranty reminder opens the correct authorized asset and receipt; annual maintenance creates the next occurrence once; removing a vault grant removes linked previews.

#### F11 — Household handbook, contacts, and emergency readiness

**Existing schema/new workflow · P1 · R1 basic; R2 expansion**

- Extend homeWikiCards into a household handbook with safe rendered markdown, revision history, owner, tags, and review date.
- Add a consented directory of emergency contacts, clinicians/pharmacies, school contacts, trusted neighbors, utilities, and repair services.
- A caregiver can receive a deliberately scoped handover packet without finance/vault access. Never put Wi-Fi passwords, alarm codes, or other secrets in an unencrypted general wiki.
- Provide a deliberately curated offline emergency card containing only approved fields, plus printable export with a review timestamp and privacy warning.
- Offer disaster/evacuation checklists and manual “I am safe” check-ins. SOS opens the appropriate local dialer/contact path; it does not claim monitored dispatch.
- Keep immediately needed emergency facts separate from the 48-hour vault recovery process; a medical contact card should not depend on recovery cooldown expiry.

**Acceptance:** In airplane mode an authorized person can open the last approved emergency card and see its age; an unconsented medical detail never enters the packet; caregiver packets never expose vault secrets.

#### F12 — Care plans, refills, appointments, and shift handovers

**Extension · P1 · R2**

- Add subject-centered care plans with owner, effective dates, source/provenance, structured instructions, and review history. Record instructions supplied by a person; do not generate treatment changes.
- Turn medication inventory into refill requests: package quantities, remaining stock, pharmacy/contact, prescription expiry where supplied, and assigned refill owner.
- Add care appointments, preparation tasks/questions, symptom/wellbeing notes, clinician attachments, and user-selected summaries for export.
- Add structured shift handovers: open issues, completed duties, next actions, acknowledgment, and authorized recipient scope.
- Preserve the medication safety rules already in REWORK_PLAN.md. If offline devices conflict, show an unresolved record rather than advising an extra dose.
- Do not infer diagnosis or dosage from trends. Regulatory review must cover actual functionality and claims; a disclaimer alone does not settle whether a feature is regulated. [FDA January 2026 guidance][S16]

**Acceptance:** A caregiver sees only assigned-subject handovers, a refill request cannot change a prescription, and an appointment summary includes units, author, time, and explicit selection of shared fields.

#### F13 — Budgeting, obligations, reimbursements, and understandable reports

**Extension · P1 · R2**

- Add monthly category allocations, rollover policy, sinking-fund goals, remaining/available amounts, and warnings based on recorded data.
- Keep budget allocations separate from money movements: moving a budget allocation is not a bank transfer.
- Add scheduled bills, subscription renewals, upcoming commitments, and cash-flow forecasts clearly separated from cleared balances.
- Add transaction splits, receipt allocation, reimbursements, shared-expense responsibility, and manual settlement records; no actual payment initiation in the initial scope.
- Support statement reconciliation, pending/cleared status, opening balances, immutable corrections, and explainable duplicate merging.
- Reports include spending by category, budget vs actual, upcoming obligations, and user-approved allowance summaries.
- Support the selected household currency's real minor-unit exponent. Migrate beyond the assumption that every amount has two decimals; serialize integer amounts safely across TypeScript/Dart. Different-currency accounts remain separate; FX consolidation is deferred.
- Actual's budgeting and import workflows are useful references, not specifications to copy wholesale. [Budgeting][S4], [Imports][S5]

**Acceptance:** Split totals equal the source amount; a transfer is not counted as spending twice; a reimbursement updates the appropriate obligation; reports reconcile to the ledger including a zero-decimal and a three-decimal currency fixture.

#### F14 — Financial import review and migration from existing tools

**Extension · P1 · R2**

- Start with CSV mapping and OFX import; support locale/date/decimal conventions, account selection, preview, validation, duplicate matching, and batch undo by compensating records.
- Put Android notification extraction and OCR into the same review inbox. Keep source, confidence/uncertainty, original event fingerprint, and user corrections without indefinite raw-content retention.
- A detected bank notification is evidence for a draft transaction, not proof of a bank settlement.
- Import receipts/documents through explicit user action; strip unnecessary metadata and keep parsing local when practical.
- Add a versioned HomeDash JSON export/import path for complete migration, separate from reporting CSVs and infrastructure backups.
- Repeated file imports must be safe even if dates overlap; duplicate detection should consider external IDs and account context, not only date and amount. [Actual import workflow][S5]

**Acceptance:** Importing overlapping statements creates no repeated ledger movement; an ambiguous match requires review; an interrupted batch can resume and be reversed without damaging unrelated entries.

#### F15 — Vault document experience and compartmentalized sharing

**Extension · P1 · R2, after rework crypto gates**

- Add on-device scan/upload, document categories, useful metadata, previews, versions, expiry reminders, and intentionally selected offline pinning.
- Default to encrypting sensitive filenames, titles, thumbnails, OCR, and document metadata. Explicitly disclose any metadata exposed for server scheduling.
- Provide local search only while unlocked. Decrypted indexes and thumbnails must use encrypted local storage and be locked/cleared according to the key policy.
- Support household/shared/private recipient scopes only after implementing matching cryptographic key scopes. A household-wide KEK available to everyone cannot enforce a truly private document merely by hiding its database row.
- Household recovery covers household-shared scope keys only. Private and selected-recipient scope keys are independent and must never be silently wrapped into household escrow. Their owner must explicitly select a personal recovery credential or a separately named custodian policy, with a preview of which quorum can recover which scope. If no recovery is configured, warn that loss of all authorized keys makes those documents unrecoverable; household administrators cannot override that boundary.
- Keep credentials/secrets out of ordinary notes and attachments. External sharing, if later added, needs its own recipient-key design; do not create a generic public download URL.
- New permissions prevent future reads and rotations protect future versions. Revocation cannot recall a document already decrypted, copied, or exported.
- Recovery drills should verify documents can actually be opened; a successful server backup alone does not prove keys are recoverable.

**Acceptance:** A recipient without a document's wrapping key cannot open its blob; locking removes searchable plaintext; expiry reminders use only approved metadata; rotation does not claim to erase a former recipient's copies.

#### F16 — Cross-module search, quick capture, and reliable navigation

**New · P1 · R1 ordinary search; R2 capture/vault search**

- Add household-scoped local full-text search with module/person/date filters, recent items, and deep links to authoritative records.
- Index only authorized ordinary data; query decrypted vault indexes separately while unlocked. Apply the same restriction to result counts, suggestions, and previews.
- Add one quick capture entry point for task/event/list item/note; preserve offline drafts.
- Later add Android share intents/iOS share extensions for URLs, receipts, and documents. Ask for destination and privacy scope before import; do not upload arbitrary shared content automatically.
- Make “Today” summarize confirmed facts and pending work; every card opens a real workflow. Avoid a second data model for dashboard counters.

**Acceptance:** A local task is searchable offline; changing household or permissions removes old results; locking the vault removes vault suggestions and counts; a failed capture remains an editable draft.

#### F17 — Conflict center and explainable offline behavior

**Extension · P0 foundation · R1; per-domain additions in each release**

- Show pending, accepted, needs-review, and rejected operations; retain the user's input when a server denies a formerly permitted offline action.
- Offer compare/reapply/discard for editable-field conflicts and restore/undo for accidental changes where domain rules permit.
- Field-merge ordinary descriptions where safe, use sets/occurrence IDs for checklists, and append immutable commands/events for money, doses, approvals, and inventory.
- Define deletion vs update policy and retain a recoverable version where safe; do not silently resurrect deleted sensitive records.
- Offline dose, money, reward, and privileged membership changes have different guarantees. Privileged authorization/recovery changes wait for the server; tentative local business actions remain visibly pending until validated.
- Enforce a proposed seven-day renewable offline read lease for sensitive cached domains, measured from the last authenticated refresh. It limits honest-client exposure, not a malicious device that extracted data. Expired leases require reconnect; ordinary non-sensitive lists can remain available.
- The effective lease ends at the earliest of the seven-day cap, the underlying offline/session grant expiry, membership expiry, resource-sharing expiry, and device-policy expiry. A temporary caregiver's access never lasts seven days merely because that is the default cache cap. Refresh requires current server authorization; changing the device clock does not create a new grant.
- Vault access has its own unlock policy; F11 emergency cards are a separate, explicit offline disclosure with a visible review date. Never imply remote revocation can erase historical offline copies.

**Acceptance:** Conflicting offline doses remain visible without recommending another dose; a rejected money command leaves no posted ledger entry; after lease expiry private cached data is unavailable through an honest client.

#### F18 — Consent, personal privacy, and lifecycle controls

**Extension · P0 · R1**

- Distinguish household-shared data, personal records, care-subject records, and vault items. Administrative membership authority does not automatically imply access to every private health or financial record.
- For MVP, use household-shared operational data and existing allowed account scopes; do not advertise private sub-scopes until server authorization and local filtering both enforce them.
- Record the purpose, granter, scope, expiry/revocation, and version of sharing consent; do not infer legal guardianship from being a household administrator.
- Add in-app leave/delete/export flows with ownership transfer, last-admin checks, and explicit effects on shared history, dependent profiles, scheduled jobs, and recovery custodians.
- Explain backup retention, deletion propagation, exported copies, and what cannot be erased from other devices. Minimize retained identifiers in audit trails while preserving required integrity.
- No advertising IDs, behavioral advertising, session replay of sensitive screens, or sensitive-content crash telemetry. Diagnostics are opt-in and redact on-device.
- Apple requires in-app account-deletion initiation for apps supporting account creation; make this a tested workflow. [Apple account deletion][S17]
- Before offering child accounts or hosted health services, complete a jurisdiction/operator assessment. COPPA's amended rule was published April 22, 2025, with a general compliance date of April 22, 2026; this is already past as of this research. Applicable duties depend on actual audience, collection, and operator role. Likewise, assess the current FTC Health Breach Notification Rule rather than claiming HIPAA compliance by default. [FTC COPPA rule][S18], [Published compliance date][S19], [FTC health-breach rule][S20]

**Acceptance:** A member sees a clear sharing summary, can withdraw optional sharing, can initiate account deletion in-app, and receives an accurate explanation of retained shared records and backup expiry.

#### F19 — Local data protection beyond vault encryption

**Extension · P0 · R1**

- Encrypt the native local database with a maintained Drift-compatible implementation, protecting its key with platform secure storage. Check that encrypted SQLite actually loaded in release builds; fail closed for sensitive domains.
- Cover WAL/journals, temporary exports, thumbnails, caches, widget snapshots, notification previews, device backup behavior, and support bundles.
- Provide app lock, local reauthentication for sensitive actions, configurable auto-lock, and safe shared-tablet mode.
- Shared-tablet profiles must have genuinely restricted credentials/cache access; a cosmetic role switch while retaining an admin token is insufficient.
- Separate the device database key from household vault keys. Neither app unlock nor passkey login should be presented as automatic vault recovery.
- Document that RLS is authorization, not storage encryption; require deployment-level database/object/backup encryption where that protection is promised.
- Confirm encrypted database migrations against the actual pinned dependencies; current Drift guidance has evolved, so do not blindly add an outdated SQLCipher package. [Drift encryption][S13]

**Acceptance:** A copied database/WAL cannot be read without its key; logout/profile switch removes cross-profile access; sensitive content does not appear in diagnostic bundles or unapproved device backups.

#### F20 — Accessibility, language, and low-literacy interaction

**Extension · P1 · R1 foundations; translations in R2**

- Support screen readers, large dynamic text without clipping, contrast, focus order, keyboard/switch navigation where supported, reduced motion, and persistent labels.
- Identify members and urgency with names/icons plus color. Avoid gesture-only actions, forced time limits, memory puzzles, and tiny medication confirmation controls.
- Provide simple wording and optional voice input/readout with permission and a text equivalent; audio must never reveal health information automatically on a shared device.
- Externalize strings, dates, pluralization, number formats, units, currency precision, and right-to-left layout early. Launch in the languages actually reviewed by speakers.
- Use separate read and destructive-action confirmation paths appropriate to the risk; do not make every everyday action require a modal.
- Test with seniors, low-vision users, and caregivers carrying out real tasks, not just a token checklist. [WCAG 2.2 reference][S14]

**Acceptance:** A screen-reader user can enroll, find today's task, and complete it; 200% text scaling retains essential controls on supported phone sizes; no critical state depends on color alone.

#### F21 — Portability, storage management, and support diagnostics

**Extension · P1 · R1 basic; R2 complete portability**

- Add user-facing export selection, progress, cancellation, and an export manifest describing schema version, selected scope, attachments, checksums, and encryption status.
- Provide encrypted household archives, ordinary CSV/ICS exports, and explicitly unlocked client-side vault exports. A server-generated archive must not decrypt the vault.
- Explain the difference between data export, server backup, client cache, and recovery kit.
- Provide attachment quotas, available-space warnings, offline pin management, safe orphan cleanup after a grace period, and resumable/chunked uploads for larger documents.
- Add a redacted diagnostic screen showing server/client/protocol versions, pending operations, last authenticated sync, storage usage, notification capabilities, and recovery-drill status.
- Offer a previewable support bundle with explicit consent; no automatic collection of household content.

**Acceptance:** A household can restore a versioned export into a clean compatible instance and open the vault with the separately supplied keys; checksum failure stops import; a cancelled upload is safely reclaimed.

#### F22 — Home display, widgets, and shared-device experience

**Extension/new · P2 · R3**

- Add an opt-in tablet wall display with agenda, chores, meals, and clearly redacted status.
- Configure exactly which fields may be visible to visitors; require authenticated exit and reauthentication for sensitive views.
- Add small Android/iOS widgets and quick actions only for explicitly approved content. Widgets follow OS refresh limits and show freshness.
- Avoid always-on microphone/camera, hidden presence tracking, and default display of medical/financial information.
- A responsive tablet layout is not equivalent to a safe kiosk or a supported desktop client.

**Acceptance:** A visitor can see an approved household agenda but cannot navigate to private care/finance/vault data; logout clears the widget snapshot.

#### F23 — Bounded integrations and optional automation

**New · P2 integrations / P3 automation · R3**

- Publish a versioned scoped API and signed outbound events, with service identities, consent, secret rotation, delivery history, retry limits, and disconnect controls.
- First candidate connectors: Mealie/Grocy import or links, Actual transaction export, Home Assistant events, and ntfy. Start with read-only or one-way behavior and one clear owner per record.
- Prefer user-configured webhooks over embedding a full automation engine. A Home Assistant API exists, but HomeDash must still decide its own field scopes and safe action allowlist. [Home Assistant API][S21]
- Later add bounded “when a chore is approved, notify the assignee” rules using existing domain commands. Include dry-run, loop detection, rule version, and audit history.
- Automations cannot approve medication, move actual funds, unlock vault content, initiate recovery, or silently expand access.
- Do not load arbitrary third-party code into the production server as a shortcut.

**Acceptance:** Revoking a connector immediately denies its next request, no event contains unapproved fields, and retries or two rules triggering each other cannot produce repeated side effects.

#### F24 — Safe ingestion and attachment processing

**New shared capability · P0 when enabling imports · R1/R2**

- Use one attachment lifecycle: create authorized upload, transfer, verify, process if applicable, link, retain, and garbage-collect. Bind every state to owner/household/scope.
- Limit content by verified type, size, nesting, parser resource budget, and total quota. Handle corrupt images, oversized dimensions, archive bombs, and active content.
- Server-visible attachments can be scanned/transcoded in isolated bounded workers. Zero-knowledge vault uploads cannot be server-scanned in plaintext; use client-side validation and disclose that limit.
- Recipe/feed/webhook fetches require SSRF protection: scheme restrictions, resolved-address checks, private/link-local/metadata denial, revalidation on redirect, timeouts, response limits, and no ambient credentials. Operator-configured LAN integrations use a separate explicit allowlist.
- Sanitize handbook rendering and external recipe text. Treat OCR, imported instructions, and connector payloads as untrusted data.
- OWASP identifies URL fetching as a common SSRF entry point; calendar/recipe convenience must not expose the self-host's internal network. [OWASP SSRF guidance][S22]

**Acceptance:** A malicious recipe URL cannot reach localhost or cloud metadata; a redirect cannot bypass the policy; an encrypted vault file is never sent to a plaintext-scanning service.

### Product boundaries and release defaults

#### Recommended release boundaries

| Release | User-visible outcome | Scope |
|---|---|---|
| R0 — Trustworthy foundation | Existing promises work safely | All applicable foundation gates; scope any deferments honestly |
| R1 — Useful every day | Household setup, Today, calendar, tasks, handoffs, reminders, emergency card | F01–F03, F04 file exchange, F05–F07, basic F11/F16, F17–F20, basic F21/F24 |
| R2 — Complete household operations | Connected meals/pantry, care, budgets/imports, maintenance, useful vault | F04 remote connections as validated, F08–F15, fuller F16/F20/F21/F24 |
| R3 — Optional ecosystem | Shared display and carefully bounded integrations | F22–F23; separately qualified web/desktop/P2P enhancements |

R1 is deliberately narrower than the complete product. No release label waives an R0 security gate. Work on contracts and prototypes can overlap the rework, but user-data releases cannot.

#### Decisions proposed here

| Decision | Recommended default | What would justify changing it |
|---|---|---|
| First audience | Households coordinating children and/or elder care; nontechnical members supported | Pilot research shows a narrower primary audience |
| Hosting | Self-hosted first; no mandatory HomeDash control plane | Separately approved hosted offering with its own privacy/operations model |
| Authentication on custom hosts | Stable RP/domain; validate browser-mediated WebAuthn as fallback | Proven native association and enrollment on both mobile platforms |
| Push | Local/in-app always; optional explicit relay for published builds | Operators build/sign their own app with their own provider credentials |
| Private data | Explicit capability scopes; no automatic admin access to private records | Explicit, documented, consented household policy with matching key design |
| Sensitive offline cache | Proposed seven-day renewable lease; approved emergency card remains a separate disclosure | Usability and threat-model review selects another concrete lease |
| Currency | One reporting currency per household; different currencies never silently summed | A later specified FX-rate, valuation-date, and rounding policy |
| Calendar connector | File exchange, then read-only subscription, then provider write-back | A real household need and passed provider-specific tests |
| Recovery | Use the rework's threshold decision; do not choose it a second time here | Owners change the recovery policy with protocol and migration review |
| Recovery scope | Household escrow recovers household-shared keys only; private/selected scopes need explicit owner-approved recovery | A separately disclosed scope-specific policy, never implicit inheritance |
| Location | Manual check-in only by default | Separate adult opt-in with revocation, coarse precision, expiry, and child-safety assessment |
| Business boundary | Self-hosted core, export, security fixes, accessibility, and recovery remain usable without a subscription | A separately reviewed commercial strategy that preserves user trust |

#### Explicitly deferred ideas

- Cloud/local AI assistants, natural-language scheduling, receipt extraction, and draft meal suggestions are experiments only after structured workflows work. A future design must include opt-in, redaction, untrusted-input handling, user approval, and a usable non-AI path.
- Continuous location tracking, geofences, social feeds, general chat, gamified family rankings, payment initiation, investment/tax advice, and medication recommendations are outside the initial complete product.
- FHIR/EHR, HealthKit/Health Connect, bank aggregation, and public sharing each require a separate consent, licensing/platform, data-model, and support assessment.
- Kubernetes, microservices, a general plugin marketplace, and a new frontend framework do not solve the present product gaps.

### Shared architecture and domain contracts

#### Shared primitives

Reuse the rework's authentication, RLS transaction context, durable repositories, outbox, storage adapter, queue, and sync journal. Add only these focused product primitives:

| Primitive | Responsibility | Guardrail |
|---|---|---|
| Household profile + capability policy | Account/member/subject distinctions and access decisions | Identical policy intent in API, SQL, sync, search, attachments, and UI |
| Occurrence model | Stable IDs for a calendar/chore/dose/bill instance | Store local-time intent and timezone; define finite expansion window |
| Domain command receipt | Idempotent business-action outcome | Device-generated command ID; same ID/different payload rejected |
| Activity + inbox projection | User-readable changes and required actions | Recipient-specific redaction; separate from security audit |
| Reminder plan | Channel-independent reminder intent | No promise of OS/provider delivery; stable occurrence key |
| Attachment record | Scope, ciphertext flag, versions, integrity, upload lifecycle | No shared public bucket; no implicit vault decryption |
| Import batch | Preview, mapping, provenance, application and reversal | Original identifiers; no partially hidden repeated writes |
| Consent/grant record | Sharing purpose, subjects, recipients, expiry | A grant is not a substitute for the appropriate cryptographic key scope |

**Proposed interfaces, to define in protocol contracts before implementation:**

- CommandContext: householdId, actorMemberId, deviceId, commandId, expectedVersion, clientOccurredAt.
- CommandResult: commandId, status = accepted/rejected/needs_review, authoritativeVersion, domainEventIds, safeErrorCode.
- OccurrenceKey: sourceType, sourceId, originalLocalStart, timezone, recurrenceVersion. Give exceptions stable identities across series edits.
- DomainEvent: id, householdId, aggregateType, aggregateId, aggregateVersion, actorMemberId, eventType, occurredAt, payloadVersion, authorized payload.
- Sync and P2P transport these commands/authorized state under the canonical rework contract; they do not create an alternative authorization path.

These are design shapes, not a request to replace existing compatible DTOs. Map them onto the actual reworked contracts.

#### Conflict policy by domain

| Domain | Proposed policy |
|---|---|
| Ordinary descriptive fields | Expected-version update with safe field merge; visible conflict if both change the same material field |
| Calendar series | Versioned series + explicit occurrence exceptions; never overwrite the whole calendar |
| Task assignment/approval | Server-validated transitions; offline claims pending until arbitration |
| Finance | Immutable posted ledger entries + reversing/correcting entries; balances derived/reconciled |
| Doses | Unique subject + scheduled occurrence, with auditable reports/corrections; conflicting reports need review |
| Pantry | Append-only quantity movements with deduplication; server validates resulting invariants |
| Permissions/keys/recovery | Server-confirmed transitions and current authority; no arbitrary offline privilege grant |
| Vault documents | Immutable encrypted versions; explicit current pointer and key grants |

#### Data classification

| Class | Server can inspect content? | Client behavior |
|---|---|---|
| Ordinary household operations | Yes, under the stated server trust model and access policy | Encrypted local database; authorized offline cache |
| Health/finance collaborative data | Yes unless a later separate E2EE design is explicitly implemented | Restricted scopes, app lock, offline lease, minimal notification previews |
| Vault content and sensitive metadata | No; only explicitly disclosed scheduling metadata may be visible | Authorized client decryption, separate keys, locked search |
| Emergency card | Only if its chosen storage mode permits it; no blanket zero-knowledge claim | Explicit consent, device protection, visible freshness |
| Integration credentials | Server-readable where server-side refresh/delivery is needed | Separate encrypted server secret store; never reuse household vault keys |

A future request for zero-knowledge health or finance changes server-side search, reminders, ingestion, and authorization architecture. Treat it as a separate project rather than claiming the vault's privacy model covers everything.

### Repository change map

Paths under “new” are proposed, not claims that files already exist. Reuse equivalent files introduced by the rework instead of creating duplicates.

| Boundary | Existing files/directories to extend | Proposed additions and responsibility |
|---|---|---|
| Contracts | packages/protocol/src/auth.ts, sync.ts, health.ts, finance.ts, daily-ops.ts, vault.ts | profiles.ts, calendar.ts, inbox.ts, reminders.ts, recipes.ts, pantry.ts, assets.ts, imports.ts, portability.ts, attachments.ts |
| Server schema | packages/server-schema/src/schema/households.ts, health.ts, finance.ts, daily-ops.ts, vault.ts, sync.ts, audit.ts | calendar.ts, collaboration.ts, inventory.ts, imports.ts; versioned migrations including policy/index changes |
| Server runtime | packages/server-runtime/src repositories, service and worker boundaries from rework | profile-service.ts, calendar-service.ts, inbox-service.ts, reminder-service.ts, recipe-service.ts, pantry-service.ts, asset-service.ts, import-service.ts, portability-service.ts, attachment-service.ts |
| Existing services | daily-ops-service.ts, health-service.ts, finance-service.ts, vault-break-glass-service.ts | Extend domain commands and projections; do not create second ledgers or recovery state machines |
| HTTP | apps/server/src/app.ts and routes/auth.ts, health.ts, finance.ts, daily-ops.ts, notifications.ts | routes/profiles.ts, calendar.ts, inbox.ts, recipes.ts, pantry.ts, assets.ts, imports.ts, portability.ts, attachments.ts; reuse common authorization |
| Native auth/setup | apps/mobile/lib/main.dart, domain/state/session_state.dart, Android/iOS configuration | data/auth/browser_auth.dart; presentation/onboarding and household; minimal server-hosted authentication pages if browser flow is selected |
| Client storage/sync | apps/mobile/lib/data/database/tables.dart, app_database.dart, daos; packages/client-schema; existing sync directories | Feature DAOs/repositories, migrations, capability-filtered local projections; shared Dart/TS fixtures |
| Client UI | apps/mobile/lib/presentation/navigation/app_router.dart, bento, health, grocery, logging, senior, vault | calendar, tasks, inbox, meals, pantry, assets, handbook, budgets, imports, search, settings, privacy, diagnostics |
| Device integrations | apps/mobile/lib/data/platform and native project directories | Local reminder scheduler, secure database support, share adapters, approved widgets |
| Tests/operations | Existing Vitest/Dart tests, deploy, .github/workflows, docs | Cross-domain fixtures, physical-device checklists, portability/upgrade tests, setup capability checks |

**Rule:** Every aggregate gets one owning service/repository, one persistence model per runtime, and one sync mapping. A projection may combine domains for Today/search/inbox without becoming a second owner.

### Product work packages and dependency order

The following packages are independently reviewable slices. Before each package, refresh the actual code inventory because the rework will change current files. Rework phases are prerequisites, not implied completed work.

#### Product WP0 — Lock the release contract and unblock foundations

**Depends on:** None for planning; foundation Phase 0 and Tasks 1–10 must pass or be explicitly deferred with documentation and updated release claims before an R0 release. WP0 may collect and record evidence while those foundation gates run.

**Files:** README.md and REWORK_PLAN.md; create docs/product/feature-matrix.md, docs/product/privacy-model.md, docs/architecture/product-decisions.md.

**Consumes/produces:** Existing feature claims → one status/owner/release/acceptance matrix and decisions for custom-host auth, push, offline lease, privacy scopes, supported devices, and recovery policy.

- [ ] Inventory every feature ID F01–F24 against actual code and rework ownership.
- [ ] Complete the foundation trust/build/auth/persistence/sync/crypto gates; record evidence rather than marking inherited claims complete.
- [ ] Prototype custom-host login and notification distribution on physical Android/iOS devices before committing production UX.
- [ ] Review data-flow and operator responsibilities for child/health features; decide which optional features stay disabled.
- [ ] Verify the feature matrix contains an owner, release, dependencies, and executable acceptance boundary for every committed feature.

**Exit:** R0 evidence exists; no undecided custom-host authentication or publisher-secret distribution issue is hidden under “configure later.”

#### Product WP1 — Profiles, privacy scopes, safe setup, and encrypted local storage

**Depends on:** WP0 and rework auth/crypto/database foundations.

**Features:** F01, F02, F18, F19; foundations for F20.

**Files:** Extend household/auth schemas and session state; new protocol/profiles.ts, profile-service.ts, routes/profiles.ts, onboarding/household/privacy UI, local encrypted database setup.
**Tests:** packages/server-runtime/test/profile-service.test.ts; apps/server/test/profiles.test.ts; apps/mobile/test/household_setup_test.dart; apps/mobile/test/encrypted_database_test.dart.

**Interfaces:** Produces Profile, CapabilityGrant, HouseholdContext, and scoped cache lifetime used by every later package.

- [ ] Write failing behavior tests for non-admin adults, no-account dependents, two-household switching, last-admin departure, and expired sensitive cache lease.
- [ ] Run the named tests and confirm failures expose missing behavior.
- [ ] Add migrations/policies, enrollment callbacks, key-backed local storage, resumable setup, scope previews, and leave/delete initiation.
- [ ] Run service/API/Flutter tests and real-device enrollment; verify ciphertext/WAL extraction and denied-permission paths.
- [ ] Record the accepted privacy/auth decisions and review this slice before the next feature.

**Exit:** The Review Focus membership/departure cases work through server, local store, and UI.

#### Product WP2 — Calendar, recurrence, and projected agenda

**Depends on:** WP1; canonical rework sync.

**Features:** F03, file-based F04; agenda foundation for F05/F11/F12/F13.
**Files:** New calendar contracts/schema/service/route/UI; extend local tables/DAOs and sync mappings.
**Tests:** packages/server-runtime/test/calendar-service.test.ts; apps/server/test/calendar.test.ts; apps/mobile/test/calendar_test.dart; shared recurrence fixtures.

**Interfaces:** Consumes HouseholdContext and CapabilityGrant; produces versioned CalendarEvent and OccurrenceKey projections.

- [ ] Add failing fixtures for all-day dates, DST spring/fall, series exception, future-series edit, duplicate ICS UID, private busy-only view, and unclaimed pickup.
- [ ] Establish the R1 ingestion safety foundation in packages/protocol/src/imports.ts and the local ICS parser: an ImportLimits contract, a 5 MiB file limit, at most 10,000 parsed components, and at most 2,000 expanded occurrences per bounded query. Reject over-budget input with an actionable request to narrow the date range; do not silently truncate. Test malformed/folded fields, excessive nesting, unbounded recurrence, and oversized attachments in packages/protocol/test/import-limits.test.ts and apps/mobile/test/calendar_import_safety_test.dart. R1 must not fetch embedded URLs or render active content.
- [ ] Run those fixtures in TypeScript and Dart; confirm the expected new behavior fails.
- [ ] Implement bounded recurrence, agenda projections, occurrence editing, pickup responsibility, and validated ICS exchange.
- [ ] Run contract/service/API/Flutter tests and compare both runtimes' expected occurrence timestamps.
- [ ] Review calendar/export privacy and document supported recurrence/import limitations.

**Exit:** A two-device family schedule survives offline edits and DST without repeated events or accidental private-title disclosure.

#### Product WP3 — Inbox, local reminders, and domain acknowledgment

**Depends on:** WP1–WP2 and rework durable job/idempotency infrastructure.

**Features:** F06, F07; shared support for all later domains.
**Files:** New inbox/reminder contracts and services; extend notifications routes/worker; platform scheduler and inbox/settings UI.
**Tests:** packages/server-runtime/test/reminder-service.test.ts; apps/server/test/inbox.test.ts; apps/mobile/test/reminder_scheduler_test.dart.

**Interfaces:** Consumes authorized DomainEvent/OccurrenceKey; produces recipient InboxItem, ReminderPlan, and separately recorded action acknowledgment.

- [ ] Add failing tests for denied permission, quiet hours, local/remote deduplication, cancellation after an occurrence edit, unknown provider delivery, and forbidden inbox counts.
- [ ] Run tests and verify missing behavior fails.
- [ ] Implement recipient projections, scheduling reconciliation, channel preferences, diagnostics, and the chosen optional push adapter.
- [ ] Run service/widget tests, restart the worker, and perform offline/OS-background checks on physical devices.
- [ ] Inspect outgoing payloads to prove provider/relay requests carry only approved content.

**Exit:** The Review Focus reminder case has an honest status and a usable fallback; no UI equates sent with completed.

#### Product WP4 — Daily workflow, handbook, search, and conflict center

**Depends on:** WP1–WP3.

**Features:** F05, basic F11, F16, F17; R1 completion.
**Files:** Extend daily-ops and handbook schema/services; tasks/handbook/search/sync-review UI; capability-aware local search.
**Tests:** packages/server-runtime/test/family-workflow.test.ts; apps/mobile/test/today_workflow_test.dart; apps/mobile/test/conflict_center_test.dart.

**Interfaces:** Consumes command receipts and agenda/inbox; produces task/project transitions, approved emergency packet, searchable authorized projections.

- [ ] Add failing tests for concurrent task claims, repeated reward approval, household search isolation, vault-locked search, rejected offline edits, and stale emergency summaries.
- [ ] Confirm failures, then implement the complete Today → task → handoff → acknowledgment flow and reversible draft handling.
- [ ] Add safe handbook rendering and manually curated emergency exports with consent/freshness.
- [ ] Own the R1 handbook/content safeguards: disable raw HTML and embedded active content, prevent automatic remote-image loading, and allow only explicitly opened safe-scheme links. Add adversarial markdown/link fixtures in apps/mobile/test/handbook_rendering_safety_test.dart. Reuse the shared import limits and content policy in WP5 rather than shipping an unvalidated temporary renderer.
- [ ] Run domain and Flutter tests and complete a low-vision/screen-reader household rehearsal.
- [ ] Apply the R1 release gate before starting a public pilot.

**Exit:** A household can coordinate a day without editing source data in multiple screens or losing rejected offline input.

#### Product WP5 — Safe attachment and import pipeline

**Depends on:** WP1–WP4; rework object storage/repository foundations. The R1 file limits, bounded ICS validation, and safe rendering policy are already owned by WP2/WP4 and must be reused.
**Features:** F24 and shared parts of F14/F15/F21.
**Files:** New attachments/imports contracts and services, bounded workers, routes, local resumable upload state.
**Tests:** packages/server-runtime/test/attachment-service.test.ts; apps/server/test/import-safety.test.ts; apps/mobile/test/upload_resume_test.dart.

**Interfaces:** Produces AttachmentRef and ImportBatch with ownership, digest, encryption mode, lifecycle state, and idempotent apply receipt.

- [ ] Extend the existing ImportLimits and content policy into the full attachment pipeline; do not create a second competing ingestion implementation. R1's ICS/handbook adversarial tests remain required throughout this expansion.
- [ ] Add failing tests for cross-household references, oversize/corrupt uploads, interrupted transfer, redirect/DNS SSRF, archive bombs, and ciphertext routed to a scanner.
- [ ] Confirm failure, implement bounded validation/processing, upload resume, quotas, provenance, and garbage collection.
- [ ] Run integration tests with real object storage plus isolated parser/network fixtures.
- [ ] Verify a cancellation or repeated apply leaves neither duplicate business records nor leaked permanent orphan files.

**Exit:** Later import features can safely ingest untrusted data without inventing separate storage/fetch policies.

#### Product WP6 — Meals, recipes, groceries, and pantry

**Depends on:** WP2–WP5.
**Features:** F08–F09.
**Files:** Recipes/pantry contracts/schema/services/routes/DAOs/UI; extend daily-ops checkout and allergy checks.
**Tests:** packages/server-runtime/test/meal-pantry-workflow.test.ts; apps/mobile/test/meal_shopping_test.dart.

**Interfaces:** Consumes AttachmentRef, ImportBatch, and existing checkout command; produces Recipe, MealPlan, and immutable StockMovement.

- [ ] Write and confirm failing tests for serving conversion, incompatible units, uncertain allergens, concurrent offline consumption, repeated checkout, and a returned purchase.
- [ ] Implement recipe capture, meal planning, list preview, optional stock intake, and explicit consumption/correction.
- [ ] Run transaction/API/Flutter tests; verify one purchase produces one expense and one stock receipt.
- [ ] Rehearse the entire plan → shop offline → checkout → consume workflow with pantry tracking both enabled and disabled.

**Exit:** Each module works alone and the connected workflow avoids repeated data entry or duplicated financial/stock effects.

#### Product WP7 — Budgets, financial imports, and reconciliation

**Depends on:** WP3–WP5 and rework immutable ledger invariants.
**Features:** F13–F14.
**Files:** Extend finance schema/protocol/service/routes/DAO; budget/import/reconciliation UI; finance import adapters.
**Tests:** packages/server-runtime/test/budget-import-workflow.test.ts; apps/server/test/finance-import.test.ts; apps/mobile/test/budget_reconciliation_test.dart.

**Interfaces:** Consumes ImportBatch and existing ledger command; produces budget allocations, split mappings, reconciled statements, and compensating import reversals.

- [ ] Write and confirm failing tests for split equality, allocation vs transfer, repeated/overlapping file import, pending vs cleared, reversal after partial import, and 0/2/3-decimal currency fixtures.
- [ ] Implement reviewed drafts, CSV/OFX mapping, duplicate resolution, budgets, commitments, and ledger-backed reports.
- [ ] Run database/API/Flutter tests and verify every report against a hand-calculated fixture.
- [ ] Import the same realistic statement twice, interrupt/retry it, and demonstrate batch reversal without touching unrelated entries.

**Exit:** The Review Focus import case reconciles exactly; no forecast or bank notification is mislabeled as settled cash.

#### Product WP8 — Care coordination and emergency readiness

**Depends on:** WP1–WP5 and rework dose/member authorization.
**Features:** F12 and richer F11.
**Files:** Extend health/shift protocols and services; care-plan/refill/appointment/handovers UI; approved summary export.
**Tests:** packages/server-runtime/test/care-plan-workflow.test.ts; apps/server/test/care-handovers.test.ts; apps/mobile/test/care_summary_test.dart.

**Interfaces:** Consumes subject grants, occurrences, inbox, and attachments; produces versioned CarePlan, RefillRequest, Handover, and approved summary snapshot.

- [ ] Write and confirm failing tests for a dependent without login, caregiver scope expiry, effective-date plan changes, duplicate dose reports, disputed offline reports, and unconsented export fields.
- [ ] Implement non-prescriptive care records, refill ownership, appointment preparation, and structured handover acknowledgment.
- [ ] Run authorization/database/Flutter tests and have representative caregivers rehearse offline and stale-state scenarios.
- [ ] Review the actual health claims and escalation wording against the chosen regulatory/support boundary.

**Exit:** Care information has provenance and controlled sharing; conflicts do not turn into medical instructions.

#### Product WP9 — Useful vault, assets, and renewal workflow

**Depends on:** WP1–WP5; all rework encryption/recovery gates.
**Features:** F10, F15, vault portion of F16.
**Files:** Extend vault/asset schema and client state; new asset service/routes; client document scan/preview/index/version UI and scoped key grants.
**Tests:** packages/crypto/test/document-scope.test.ts; apps/server/test/asset-renewals.test.ts; apps/mobile/test/vault_document_workflow_test.dart.

**Interfaces:** Consumes AttachmentRef and the existing envelope/recovery format; produces encrypted document versions, independent scope keys, recipient key grants, asset links, and consented renewal metadata. Household escrow can recover household-shared scopes only. Private/selected scopes use an explicit owner-approved recovery policy with a declared custodian-to-key coverage map.

- [ ] Write and confirm failing tests for unauthorized recipient decryption, stale thumbnails/search, version/rotation, missed renewal, revoked member, and recovery after restoring blobs plus metadata.
- [ ] Add a negative recovery test proving that a valid household custodian quorum cannot recover a private or selected-recipient scope it was not explicitly granted. Also prove that the selected owner-approved personal recovery path can restore its intended scopes, and that an unrecoverable scope is clearly identified before use.
- [ ] Implement client-only document processing, selected offline pinning, scope-matched key wrapping, and non-secret asset links.
- [ ] Run cross-language crypto tests, network/plaintext inspections, and recovery drills using a clean client.
- [ ] Verify the product explains the limits of revoking already decrypted copies.

**Exit:** A user can securely find and recover a real document, not merely upload ciphertext.

#### Product WP10 — Remote connectors, portability, and long-term operation

**Depends on:** WP1–WP9 for complete R2 export; individual read-only connectors can start after WP5.
**Features:** Remote F04, complete F21, operator-facing parts of F02/F19.
**Files:** Connector adapters, portability contracts/service/routes, diagnostics/export UI, deploy/runbooks, compatibility tests.
**Tests:** packages/server-runtime/test/calendar-connector.test.ts; apps/server/test/portability.test.ts; apps/mobile/test/export_restore_test.dart.

**Interfaces:** Consumes versioned domain schemas and grants; produces connector checkpoints and a versioned archive manifest with separately recoverable vault ciphertext.

- [ ] Write and confirm failing tests for expired provider tokens, 410 reset, revoked credentials, connector loops, interrupted exports, corrupt archives, old schema imports, and retained deletion tombstones.
- [ ] Implement import/export/revoke flows, complete manifests, capability diagnostics, and storage cleanup.
- [ ] Run clean-instance restore, prior-supported-version upgrade, and mixed-client compatibility scenarios.
- [ ] Verify privacy disclosures, account deletion, support bundles, signing/update procedures, and operator runbooks against the actual release.

**Exit:** A household can leave, restore, and upgrade without requiring the original operator's personal knowledge.

#### Product WP11 — Optional display and integration ecosystem

**Depends on:** An accepted R2 release and specific pilot demand.
**Features:** F22–F23.
**Files:** Scoped API/webhook adapters; shared-display/widget platform UI; connector/operator documentation.
**Tests:** apps/server/test/service-identities.test.ts; apps/mobile/test/shared_display_test.dart; adapter retry/loop tests.

**Interfaces:** Consumes already authorized projections and domain commands; produces explicitly scoped external events and approved shared-device views.

- [ ] Write and confirm failing tests for kiosk escape, widget cache after logout, connector revocation, webhook replay, and automation loops.
- [ ] Implement one optional adapter/display slice at a time behind a disabled-by-default capability.
- [ ] Run physical-device and integration checks; document external data flows and support limits.
- [ ] Expand only after the slice demonstrates concrete household value without weakening core release gates.

**Exit:** Optional features remain optional and respect the same data boundaries as the main clients.

### Product verification and release gates

#### Commands and test evidence

Use actual scripts established by the rework. New test paths above are planned deliverables, not present-day assertions that tests exist.

    pnpm install --frozen-lockfile
    pnpm build
    pnpm test
    pnpm lint
    pnpm typecheck
    pnpm codegen
    git diff --exit-code

For ignored generated outputs, `git diff` is insufficient. In `apps/mobile`, run Drift generation twice and compare the SHA-256 hashes of `lib/data/database/app_database.g.dart`, matching the CI check; fail if the hashes differ.

Run generated-file cleanliness before unrelated working changes or compare only generated paths. Product acceptance requires real Dart execution, not source-string Vitest checks:

    cd apps/mobile
    flutter analyze
    flutter test
    flutter test integration_test

The Flutter integration_test suite is a planned prerequisite; configure a supported simulator/emulator/device target rather than pretending a directory or runner already exists. Rerun relevant focused tests during each package, then the complete supported release matrix before tagging.

#### Mandatory scenario matrix

| Scenario | Required outcome | Owning packages |
|---|---|---|
| Two households, two identities, one shared device | No data, key, count, search, or preview leakage | WP1, WP4 |
| Ordinary adult, child profile, independent senior, temporary caregiver | Explicit capabilities; UI preference never becomes server authority | WP1, WP8 |
| DST transitions, leap day, all-day event, travel timezone | Stable occurrence intent and correct reminders | WP2, WP3 |
| Airplane mode, process death, OS notification denial, exhausted background time | Durable input and truthful capabilities/freshness | WP3, WP4 |
| Concurrent dose/reward/expense/pantry operations | Domain-correct result or explicit review; no silent duplicate side effect | WP4, WP6–WP8 |
| Leave household, delete account, revoke caregiver/device | Future access stops; retained copies/backup limitations explained | WP1, WP8–WP10 |
| Hostname change, clean reinstall, passkey loss | Documented auth recovery distinct from vault recovery | WP0, WP1, WP9 |
| Malicious URL/file/markdown/OCR | No SSRF, resource exhaustion, active-content execution, or unauthorized plaintext processing | WP5 |
| Overlap import, interrupted apply, retry, batch reversal | Correct provenance and reconciled ledger | WP7 |
| Clean restore, old client, new schema, corrupted archive | Supported compatibility or actionable refusal; no silent loss | WP10 |
| Locked vault and revoked document recipient | No plaintext search/cache exposure; correct key-scope denial | WP4, WP9 |
| Large text, screen reader, RTL, reduced motion | Core tasks remain understandable and operable | Every UI package |

#### Proposed quality targets, to benchmark rather than advertise prematurely

- First-use usability: at least 4 of 5 representative pilot households complete setup and assign a first real task within 15 minutes, with no developer intervention.
- Accessibility: essential workflows usable at 200% text scaling on supported phones; screen-reader and reduced-motion checks performed on both platforms.
- Performance fixture: 20 profiles, 10 enrolled devices, 10,000 calendar occurrences in the tested horizon, and 100,000 ledger entries. Scope each benchmark query and test dataset explicitly.
- Proposed client interaction targets on a named mid-range reference phone: p95 local screen/search response below 300 ms for indexed queries; cold launch below 3 seconds. Measure separately with encryption enabled.
- Proposed self-host reference: 2 vCPU/4 GiB RAM plus documented storage. Publish observed limits; do not infer Raspberry Pi/NAS support without testing their actual CPU/architecture.
- Durability: zero lost acknowledged commands in restart, retry, migration, restore, and two-device acceptance fixtures.
- Privacy: zero known-plaintext vault fixture matches in captured server traffic, databases, object metadata, logs, indexes, notifications, or support bundles.
- Notification correctness is measured as scheduling/attempt/state correctness. Do not invent a guaranteed OS delivery SLA.
- Backup objectives must match the selected job schedule and a successful restore drill. Record observed recovery time and recovery point; do not invent an availability guarantee.

#### Release approval evidence

For each release candidate, publish a feature/status matrix, supported platform matrix, redacted test evidence, known limitations, migration notes, backup/recovery drill result, dependency/security review, and reproducible signed artifacts.

R1 additionally needs an observed setup/day-in-the-life rehearsal. R2 needs complete plan–shop–consume, care handover, budget/import reconciliation, vault retrieval/recovery, and export/restore rehearsals. R3 features qualify independently; they cannot inherit untested platform support.

### Delivery order, effort, and ownership

**Critical path:** R0 trust-gate evidence collection ↔ WP0 custom-host decisions → WP1 identity/privacy/local protection → WP2 calendar → WP3 reminders/inbox → WP4 daily workflow → R1 pilot. R0 release approval still requires every applicable gate to pass or have an explicitly documented deferment with corresponding claims updated.

**R2 order:** WP5 safe ingestion first, then WP6 meals/pantry, WP7 finance, WP8 care, WP9 vault/assets, and WP10 portability/connectors. The domain slices can be staffed separately after shared contracts stabilize, but each retains one owner for its schema, API, client, sync, and acceptance evidence.

R1 is not waiting for WP5 to become safe: WP2 owns bounded ICS/file validation, and WP4 owns safe handbook rendering. WP5 extends those existing safeguards to resumable uploads, isolated parsers, and broader imports in R2.

Do not give a fixed completion date before the R0 baseline and platform prototypes. Relative effort:

| Package | Relative size | Main uncertainty |
|---|---|---|
| WP0 | Large, plus rework scope | Actual baseline and platform/auth/push viability |
| WP1 | Large | Existing identity migrations and encrypted-client rollout |
| WP2 | Large | Recurrence/exception parity and calendar UX |
| WP3 | Large | Real background behavior and push distribution |
| WP4 | Medium | Cross-module projection and conflict usability |
| WP5 | Large | Parser isolation, upload resume, and network safety |
| WP6 | Large | Ingredient units and offline inventory |
| WP7 | Large | Import/reconciliation/currency migration |
| WP8 | Large | Care scope and safe offline interpretation |
| WP9 | Large | Key scopes, metadata, and document recovery |
| WP10 | Large | Compatibility, restores, and provider variability |
| WP11 | Separate optional slices | OS lifecycle and connector support burden |

Assign an accountable product/engineering owner per package, with explicit platform and security reviewers where keys, medical records, money, or permissions change. Estimate calendar effort after one end-to-end slice demonstrates the team's real throughput.

### Pilot learning and success measures

Run a small, consented pilot spanning a household with children, an elder/caregiver household, and adults sharing a home. Include an iPhone/Android pair and a lower-performance device.

Observe actual completion of these jobs:

1. Create/join a household, add a dependent without a login, and enroll a second device.
2. Plan a week including a pickup, task, meal, and care appointment without duplicate entry.
3. Shop or complete a chore offline, reconnect, and understand any pending/conflicted action.
4. Hand over care without exposing unrelated people or finances.
5. Reconcile a small statement and explain a budget report.
6. Find a document, run recovery on a clean device, export the household, and restore it.
7. Revoke a temporary person and explain the limits of remote deletion.

Proposed product measures: time to first shared action, successful second-member enrollment, weekly completion of at least two useful workflows, conflict resolution success, notification permission/failure visibility, restore success, and support requests per active household.

Collect through moderated observation or explicit opt-in aggregate diagnostics. Do not infer adoption by silently uploading family schedules, health data, receipts, or document names.

Use pilot findings to cut low-value scope before adding optional features. “Complete” means the chosen household jobs work safely end to end, not that every possible family-related idea has been implemented.

### First product implementation handoff

The next product-planning task should be **Product WP0: verify the R0 baseline and prove custom-host authentication plus notification distribution on both mobile platforms**.

It must produce:

- A truthful implemented/incomplete/deferred feature matrix.
- Recorded rework gate results and release blockers.
- A decision record for the canonical host/RP identity, native vs browser-mediated login, callback security, and account-vs-vault recovery.
- A demonstrated optional push model with no publisher private credentials placed on family servers.
- Confirmed privacy scopes, offline lease, initial currency/platform/language matrix, and the existing recovery policy decision.
- A small, separately reviewable WP1 implementation plan using actual post-rework files and executable test commands.

Do not start by adding every table in this catalog. Start by proving the shared foundations needed to make the first real household workflow dependable.

### Product research sources and interpretation notes

The source list below was assembled November 30, 2026. Product pages establish comparable workflows, not independent evidence of quality or demand. Platform and regulator documents constrain implementation; applicability and store requirements must be rechecked before release.

| ID | Primary source | Used for |
|---|---|---|
| S1 | [Cozi — Feature overview][S1] | Calendar, lists, chores, meal coordination |
| S2 | [Mealie — Features][S2] | Structured recipe/meal/shopping workflows |
| S3 | [Grocy — Official project features][S3] | Pantry, minimum stock, expiry and household assets |
| S4 | [Actual Budget — How budgeting works][S4] | Useful budget behavior distinct from account balances |
| S5 | [Actual Budget — Importing transactions][S5] | File import, mapping, existing workflow reference |
| S6 | [IETF — RFC 5545][S6] | Recurrence, exceptions, timezone/calendar exchange |
| S7 | [Google — Incremental calendar synchronization][S7] | Pagination, token invalidation and full resync |
| S8 | [Apple — User Notifications][S8] | Local/remote notification capabilities and delivery limits |
| S9 | [Android — Exact alarm permission changes][S9] | Permission checks, denial, and graceful fallback |
| S10 | [W3C — WebAuthn Level 3][S10] | Credential scope and relying-party identity |
| S11 | [Android — Credential Manager prerequisites][S11] | App/site association for passkeys |
| S12 | [Apple — Supporting associated domains][S12] | App entitlements and site association |
| S13 | [Drift — Encryption][S13] | Native encrypted database configuration and migration |
| S14 | [W3C — WCAG 2.2][S14] | Accessibility design and measurable criteria |
| S15 | [ntfy — Server configuration][S15] | Self-hosted iOS notification upstream trade-off |
| S16 | [FDA — General Wellness guidance, January 2026][S16] | Need to review actual health functions and claims |
| S17 | [Apple — In-app account deletion][S17] | Required account-deletion initiation workflow |
| S18 | [FTC — COPPA final rule amendments][S18] | Current amended child-privacy rule |
| S19 | [Federal Register — Published COPPA rule][S19] | General April 22, 2026 compliance date and exceptions |
| S20 | [FTC — Health Breach Notification Rule][S20] | Assess covered health-data operator responsibilities |
| S21 | [Home Assistant — REST API][S21] | Existing optional integration interface |
| S22 | [OWASP — SSRF prevention][S22] | Safe calendar/recipe/integration URL fetching |
| S23 | [Apple — ASWebAuthenticationSession][S23] | Candidate system-browser authentication mechanism |
| S24 | [FTC — September 2026 withdrawal notice][S24] | Avoid reliance on the obsolete 2021 health-app policy statement |

The proposed browser-mediated custom-host flow is an engineering hypothesis combining platform authentication capabilities, not a claim of universal compatibility. WP0 must demonstrate it with the actual app, callback mechanism, passkey providers, certificate setup, and deployment model. [Apple authentication session][S23]

The source list intentionally excludes the inaccessible FamilyWall page and third-party roundup articles. For FTC health-data planning, use the current rule itself rather than the older 2021 policy statement, which the FTC withdrew as obsolete in September 2026. [FTC withdrawal notice][S24]

[S1]: https://www.cozi.com/feature-overview/
[S2]: https://mealie.io/documentation/getting-started/features/
[S3]: https://grocy.info/
[S4]: https://actualbudget.org/docs/budgeting/
[S5]: https://actualbudget.org/docs/transactions/importing/
[S6]: https://www.rfc-editor.org/rfc/rfc5545.html
[S7]: https://developers.google.com/workspace/calendar/api/guides/sync
[S8]: https://developer.apple.com/documentation/usernotifications
[S9]: https://developer.android.com/about/versions/14/changes/schedule-exact-alarms
[S10]: https://www.w3.org/TR/webauthn-3/
[S11]: https://developer.android.com/identity/credential-manager/prerequisites
[S12]: https://developer.apple.com/documentation/xcode/supporting-associated-domains
[S13]: https://drift.simonbinder.eu/platforms/encryption/
[S14]: https://www.w3.org/TR/WCAG22/
[S15]: https://docs.ntfy.sh/config/
[S16]: https://www.fda.gov/regulatory-information/search-fda-guidance-documents/general-wellness-policy-low-risk-devices
[S17]: https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion/
[S18]: https://www.ftc.gov/legal-library/browse/federal-register-notices/16-cfr-part-312-coppa-final-rule-amendments
[S19]: https://www.govinfo.gov/content/pkg/FR-2025-04-22/pdf/2025-05904.pdf
[S20]: https://www.ftc.gov/legal-library/browse/rules/health-breach-notification-rule
[S21]: https://contributors.home-assistant.io/core/internals/rest-api/
[S22]: https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
[S23]: https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession
[S24]: https://www.ftc.gov/news-events/news/press-releases/2026/09/ftc-withdraws-obsolete-policy-statement


## Cross-cutting test matrix

- **Unit:** Vitest for TypeScript domain/services/protocol/crypto; Dart test/flutter_test for client logic, widgets, and Drift adapters. Retain deterministic clocks, seeded IDs, and test-only in-memory adapters.
- **Contract:** Validate OpenAPI/Zod schemas against server routes and Dart DTO fixtures. Include every request/response field, error case, and endpoint path used by Flutter.
- **Database integration:** PostgreSQL 17 with the production-like least-privilege role; test clean migration, repeat migration, upgrade, RLS, indexes/constraints, transaction rollback, CDC, and cross-tenant denial.
- **Client integration:** Temporary SQLite database, version upgrades, atomic outbox enqueue, pagination, cursor progress, process death with in-flight writes, and re-auth after household/device changes.
- **End to end:** Household setup, passkey login, daily ops, care workflows, ledger updates, offline edits, sync conflict, caregiver scope, break-glass cooldown/veto/recovery, notification ingest, SSE reconnect, and service restart.
- **Security:** Two-household adversarial tests; role/action matrix; invalid, expired, replayed, revoked, and malformed tokens; request size/fuzz cases; vault wrong-key/tamper/AAD tests; P2P replay and identity tests; secret scanning and dependency review.
- **Platforms:** Android and iOS release builds, physical-device checks for notification listener and peer discovery, senior mode accessibility checks, and explicit web parity tests before any web support claim.
- **Operations:** Docker Compose config/build/start/readiness, migration failure behavior, restart persistence, backup/restore drill, and documented secret rotation.

## Definition of done for the first shippable release

- No known-default production secrets, fake sessions, fail-open authentication, or production in-memory data stores.
- No cross-household read/write path in API, sync, RLS, object storage, cache, or peer sync.
- No real vault data accepted until both clients use the same versioned authenticated envelope and key derivation with tested interoperability and recovery.
- Every shipped endpoint has authentication, validation, authorization, durable persistence, and behavior tests.
- Every primary mobile workflow works against real local data and has an offline/error/empty state; the Flutter app compiles and has real Dart tests.
- Clean install, repeat migration, upgrade, restore, and two-device sync scenarios pass in CI or release verification.
- Compose deployment, readiness checks, docs, client platform claims, privacy disclosures, and security/recovery behavior agree with the implementation.
- Release candidate receives an independent security/code review focused on tenant isolation, auth, crypto, money movements, data loss, and caregiver access; all high-severity findings are resolved before tagging.
