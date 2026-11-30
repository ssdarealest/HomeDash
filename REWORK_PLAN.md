# HomeDash Rework Plan

**Goal:** Turn HomeDash into a secure, durable, testable, self-hostable family operations product while preserving the current pnpm/Turborepo monorepo, TypeScript backend/packages, Hono API, PostgreSQL/Drizzle server schema, and Flutter/Dart/Drift client.

**Architecture:** Keep the current package boundaries and replace demo or in-memory behavior with production implementations behind the existing service and protocol boundaries. Make the server database the durable shared source of truth, SQLite the durable offline client store, and the sync journal the controlled bridge between them. Keep sensitive vault plaintext and key material on authorized clients only.

**Tech stack:** pnpm workspaces, Turborepo, TypeScript, Hono, Zod, Drizzle ORM, PostgreSQL, Valkey, MinIO/S3, Flutter/Dart, Drift/SQLite, Docker Compose, and Caddy. Add only focused dependencies needed for real WebAuthn, cross-platform authenticated encryption, and platform integration; do not replace the existing stack.

**Scope:** Preserve apps/server, apps/mobile, packages/shared, packages/protocol, packages/crypto, packages/client-schema, packages/server-schema, packages/server-runtime, and packages/sync-engine. New files may be added within these boundaries. Do not introduce a replacement application, backend framework, database, or client framework.

## Release assumptions and decisions to lock before implementation

- The first supported release target is the self-hosted Docker server plus Android and iOS Flutter clients. Keep tablet layouts in scope. Treat Flutter Web as unsupported until its local database, secure key storage, crypto, platform capabilities, and sync behavior pass the same release gates; update the README if it is deferred.
- Preserve the advertised product areas: daily operations, family health and care, family finance, caregiver access, an encrypted vault with emergency recovery, offline sync, Android notification ingestion, and peer sync. A feature is not considered shipped because its files or schema exist; it must have a usable end-to-end workflow and meaningful tests.
- Use passkeys as the primary account authentication method, consistent with the existing project direction. Do not ship options-only passkey routes or a demo role picker as authentication.
- The README promises Shamir-based emergency recovery, while the current implementation wraps the household key for a single X25519 recipient. This plan recommends an explicitly documented 2-of-3 recovery threshold. Confirm the threshold and recovery-custodian model before implementing the new recovery format; if the product chooses a different policy, update the protocol, UI, tests, and documentation together.
- Choose one versioned vault envelope and KDF format that both TypeScript and Dart can implement with maintained cryptographic libraries. Prefer the existing TypeScript XChaCha20-Poly1305 implementation if Dart compatibility and shared test vectors pass. Never implement encryption primitives by hand. Preserve old-format decryption only if real data has already been created and needs migration.

## Current stop-ship findings

These findings set the implementation order and must have regression tests before fixes are merged.

- The default sync journal omits household identity and filters only by cursor, so one household can receive another household's pushed records. See packages/server-runtime/src/sync/service.ts and apps/server/src/app.ts.
- The Flutter vault uses a repeated HMAC-derived XOR stream without an authentication tag, while the TypeScript crypto package uses XChaCha20-Poly1305. The KDFs also differ. See apps/mobile/lib/core/crypto/vault_crypto.dart and packages/crypto/src.
- Production app construction creates in-memory services for health, finance, daily operations, break-glass, and sync. DATABASE_URL currently runs migrations but is not used to back those services. See apps/server/src/app.ts and apps/server/src/index.ts.
- The server has a known JWT-secret fallback; Compose and .env.example also contain known default credentials. Production must fail closed when secrets are absent or unsafe.
- Caregiver login paths and response fields disagree between Flutter and Hono; the Flutter client then falls back to locally granting the caregiver role. Sync cursor and SSE route names also disagree between Flutter and the server.
- The PostgreSQL RLS middleware is not mounted, its transaction scope is not guaranteed, and the raw RLS script has non-idempotent CREATE POLICY statements. Startup catches migration errors and continues.
- Flutter package build, codegen, and lint scripts are placeholders. Current mobile Vitest tests largely inspect Dart source text instead of compiling or executing Dart. There is no CI workflow in the repository.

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

- [ ] Record baseline output for pnpm install --frozen-lockfile, pnpm build, pnpm test, pnpm lint, and pnpm typecheck. Separate pre-existing failures from later regressions.
- [ ] Replace mobile echo scripts with real commands for Flutter analyze, Flutter test, Drift code generation, and supported target builds. Keep Vitest only for any remaining TypeScript tooling tests.
- [ ] Add a deterministic Drift generation command using build_runner and verify generated output is committed or regenerated in CI according to one documented policy. Resolve the missing app_database.g.dart before depending on the app build.
- [ ] Add GitHub Actions or the repository's chosen CI workflow with Node/pnpm checks, Flutter SDK setup, Dart formatting/analyzer/tests, Android build, and generated-file cleanliness. Run iOS build validation on a macOS runner if iOS is a supported release target.
- [ ] Add integration-test jobs for PostgreSQL and Valkey, and a Docker Compose configuration/smoke job. Keep fast unit tests separate from slower integration jobs.
- [ ] Add dependency audit, secret scanning, formatting, and license checks for newly added dependencies. Pin supported tool versions in repository configuration.
- [ ] Replace static source-text assertions with behavioral tests as their owning modules are reworked; fail CI if the Dart test suite is skipped.

**Acceptance:** A clean clone passes every required CI job; the generated Drift files produce no diff; CI fails when a Dart analyzer, TypeScript check, unit test, or supported build fails.

### Task 2: Harden configuration, schema evolution, and database setup

**Outcome:** Database upgrades are repeatable and safe; production configuration cannot silently fall back to known secrets or test defaults.

**Primary files:** packages/server-schema/src/migrate.ts, packages/server-schema/src/rls.sql, packages/server-schema/src/schema, packages/server-schema/src/seed.ts, apps/server/src/index.ts, apps/server/src/app.ts, .env.example, deploy/docker-compose.yml, deploy/docker-compose.dev.yml.

- [ ] Add a validated server configuration module that parses environment variables once at startup. Require DATABASE_URL, JWT_SECRET, Valkey, object-store credentials, allowed origins, and WebAuthn RP/origin values in production. Reject known defaults and weak or malformed secrets.
- [ ] Remove hard-coded secret and database URL fallbacks from production paths. Make .env.example clearly non-runnable until values are supplied. Make Compose require explicit production secrets rather than silently using public defaults.
- [ ] Split liveness from readiness. Readiness must report unavailable until configuration, migrations, database, and required runtime dependencies are usable.
- [ ] Make migrations an explicit release step or a single controlled startup step. Do not catch a migration failure and then report a healthy API. Prevent concurrent replicas from racing through migrations.
- [ ] Move raw RLS/policy DDL into versioned, transactional migration files. Make upgrades and repeat execution safe; do not reapply unconditional CREATE POLICY statements on every server boot.
- [ ] Add upgrade migrations for all schema changes rather than editing historical migrations. Preserve user data across upgrades and test rollback/forward recovery for any destructive change.
- [ ] Make seed routines explicitly development-only or idempotent. Do not create a known admin identity or usable default credentials in production.
- [ ] Review UUID/FK/unique/check constraints, delete behavior, indexes, timestamps/time zones, amount bounds, and cascade rules across the Drizzle schema. Add missing indexes for household + cursor and common household/date queries.
- [ ] Create and use a least-privilege application database role that does not own protected tables and does not bypass RLS. Keep migration privileges separate from runtime privileges.
- [ ] Add tests for clean install, repeated migration, previous-version upgrade with data, interrupted migration behavior, invalid production configuration, and startup failure on database/RLS errors.

**Acceptance:** Clean install and upgrade tests pass; a second migration run is safe; production boot rejects placeholder secrets and cannot serve ready traffic after migration failure.

### Task 3: Implement authentication, sessions, authorization, and RLS

**Outcome:** All API access is based on verifiable identities and explicit server-side permissions; caregiver access is scoped and one-time behavior is race-safe.

**Primary files:** apps/server/src/routes/auth.ts, apps/server/src/app.ts, packages/server-runtime/src/auth, packages/server-runtime/src/middleware, packages/server-runtime/src/cache, packages/server-schema/src/schema/households.ts, packages/server-schema/src/rls.sql, apps/mobile/lib/domain/state/session_state.dart.

- [ ] Add persisted user, household membership, passkey credential, device/session, caregiver invitation, and revocation operations using the existing users/household schema. Add versioned migrations for missing columns or indexes.
- [ ] Complete the WebAuthn flow: authenticated registration options, registration verification and credential persistence, login options, signature/assertion verification, challenge binding and single-use consumption, RP/origin verification, and session issuance. Use a maintained WebAuthn implementation rather than hand-written signature verification.
- [ ] Make passkey challenges and magic-link consumption atomic in Valkey or PostgreSQL. Bind each challenge to the user/session/operation; rate-limit options and verification endpoints; revoke and expire sessions predictably.
- [ ] Issue short-lived, signed sessions with validated issuer, audience, subject, role, household, expiry, and optional patient/member scope. Define refresh/revocation and secret-rotation behavior.
- [ ] Hash caregiver invitation tokens at rest, enforce a single successful consume under concurrency, and bind resulting sessions to the invited household, patient/member, allowed actions, and expiry. Ensure a caregiver cannot choose a patient by changing request data.
- [ ] Replace the current global route-name check as the sole policy with one authorization layer driven by the role/action/resource matrix. Require explicit permissions at every route/service boundary; cover finance, vault, health, daily ops, shifts, notification actions, and sync.
- [ ] Mount RLS context only inside the same database transaction/connection used for the protected query. Set household/user/role context transaction-locally and ensure every repository path uses that transaction.
- [ ] Review every RLS table and policy for SELECT, INSERT, UPDATE, DELETE, WITH CHECK, and caregiver/member restrictions. Ensure no policy grants access through an unrelated row or nested subquery. Add safe bootstrap behavior for creating a household before a household-scoped session exists.
- [ ] Return generic auth errors where detailed errors reveal account state. Never accept bearer tokens in query strings for long-lived URLs; use short-lived stream tickets if native event streams cannot set authorization headers.
- [ ] Remove fake session IDs, fake JWTs, and user-controlled role switching from production app startup. Keep demo personas only in an explicitly compiled demo/test environment.
- [ ] Add table-driven tests for every role against every protected route, cross-household membership denial, wrong patient scope, expired/revoked tokens, replayed challenges, concurrent magic-link consume, and direct SQL RLS behavior using the least-privilege database role.

**Acceptance:** No endpoint grants access based on Flutter visibility; one household/member cannot read or mutate another's rows; a replayed caregiver link creates at most one session; failed or offline authentication leaves the client unauthenticated.

### Task 4: Connect server services to durable PostgreSQL repositories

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

**Primary files:** packages/protocol/src/sync.ts, packages/protocol/src/p2p.ts, packages/server-runtime/src/sync, packages/server-schema/src/schema/sync.ts, packages/server-schema/src/rls.sql, packages/sync-engine/src, apps/server/src/routes/sync.ts, apps/server/src/routes/realtime.ts, apps/mobile/lib/data/sync, apps/mobile/lib/data/database/daos/outbox_dao.dart.

- [ ] Declare one canonical REST prefix and DTO. Prefer /api/v1/sync/push, /api/v1/sync/pull, and /api/v1/realtime/stream. If temporary aliases remain, verify they use identical auth, validation, and authorization middleware and document their removal.
- [ ] Fix response DTO drift: standardize the pull cursor field, error shape, conflict reporting, and HLC representation across Zod and Dart. Generate client DTOs where practical; otherwise add contract tests that serialize/parse the exact same fixtures in both runtimes.
- [ ] Persist every accepted mutation to its actual domain table, not only to a journal. Validate the table and field allowlist, operation-specific payload schema, UUIDs, household ownership, role permissions, maximum size, and timestamp bounds before mutation.
- [ ] Choose one durable CDC source. Prefer domain writes inside a transaction with the PostgreSQL trigger/journal recording exactly one corresponding change, preserving the accepted HLC/origin and avoiding duplicate journal inserts.
- [ ] Partition journal reads and high-water marks by household. Store and query household_id explicitly; ensure global sequence gaps do not skip a household's changes. Include tenant ID in all cursors or bind a cursor to its authenticated household.
- [ ] Make push idempotent by mutation ID. An identical retry returns the prior outcome; a conflicting reuse is rejected. Define partial-batch semantics and make results per mutation if a batch can partially fail.
- [ ] Define deletion/tombstone behavior, payload versioning, conflict policy, retention/compaction, and full-resync behavior. A client with an expired cursor must receive an explicit reset/full snapshot response instead of silently missing history.
- [ ] Correct client outbox lifecycle: pending -> in-flight -> synced/failed, reset in-flight work after process death, exponential backoff with jitter, bounded retries, permanent-error handling, and safe pruning only after durable acknowledgement.
- [ ] Correct page advancement: advance from the last examined record, including filtered records, so hasMore cannot cause the same page to repeat. Add tests for all-filtered pages, empty pages, invalid cursors, and multiple households with independent cursor progression.
- [ ] Fix mobile endpoint paths and SSE event names; close subscriptions on logout, token rotation, household switch, app pause, and cancellation. Avoid token leakage in URLs and logs.
- [ ] Make conflict reconciliation deterministic for inserts, updates, deletes, malformed/future HLCs, equal timestamps, and schema-version mismatches. Apply pulled batches transactionally with local database writes and cursor advancement.
- [ ] Add server/client contract tests, PostgreSQL sync integration tests, restart/retry tests, two-household isolation tests, two-device offline/edit/reconnect tests, and SSE reconnect tests.

**Acceptance:** A mutation written offline is eventually applied exactly once, its durable change is visible only to authorized members of that household, the pull cursor strictly advances through paginated/filtered results, and reconnect never loses an acknowledged mutation or loops on the same page.

### Task 6: Replace vault crypto and complete emergency recovery

**Outcome:** The client has interoperable authenticated encryption, safe key lifecycle, and a tested recovery protocol before real secrets are accepted.

**Primary files:** packages/crypto/src, packages/shared/fixtures/crypto-vectors.json, apps/mobile/lib/core/crypto/vault_crypto.dart, apps/mobile/lib/domain/state/vault_state.dart, packages/protocol/src/vault.ts, packages/server-runtime/src/vault-break-glass-service.ts, packages/server-schema/src/schema/vault.ts, packages/server-schema/src/rls.sql.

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
