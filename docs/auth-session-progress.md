# Authentication continuation: persisted accounts and caregiver access

Task 3 remains in progress. Backend passkey authentication and persisted account/caregiver identity, invitations, sessions, refresh and revocation now exist. Caregiver health actions are checked against the signed patient and persisted granted actions. The full ordinary-role/self-resource matrix, least-privilege authentication database roles/functions and production transaction-aware domain repositories, rate limits, device-management/account-recovery workflows, shift-assignment/window policy, integration action authorization and Flutter/native integration remain release blockers in `REWORK_PLAN.md`.

## Access and renewal

- Send `Authorization: Bearer <sessionToken>` on protected HTTP and, for ordinary household members, SSE requests. Query-string bearer tokens are rejected. Caregiver sync and household SSE remain unavailable until their patient-aware authorization exists.
- Access JWTs use issuer `homedash`, audience `homedash-api`, matching subject/user ID, a unique token ID, household, current role, issue time and expiry. Default lifetime is 15 minutes; lifetimes above one hour are rejected. New account tokens also carry their persisted member ID. Caregiver tokens carry a persisted session/grant ID, guest member ID, patient ID and bounded health actions.
- POST `{ "refreshToken": "..." }` to `/api/v1/auth/refresh` to rotate an opaque refresh credential. Refresh authenticates its own credential even if common headers carry an expired access token. Only one concurrent rotation succeeds. Caregiver consumption likewise authenticates its invitation independently of stale bearer headers.
- PostgreSQL stores only SHA-256 invitation/refresh digests, never reusable plaintext. Account and caregiver refresh credentials are bounded by their original persisted session deadlines; guest access additionally depends on the current invitation, patient, inviter and guest membership state. A lost rotation response can require a new login/invitation; retry/idempotency UX remains future work.
- POST `/api/v1/auth/logout` with the current bearer token. Account logout revokes the persisted account session. Caregiver logout revokes its persisted session and guest membership, denying all access/refresh tokens for that grant across replicas and fresh caches. Other independent sessions remain active.
- Ordinary-member SSE rechecks current authorization before each invalidation and heartbeat, closes at token expiry, and detects idle logout within the 30-second heartbeat. Database/cache failures close the stream. Reconnect with a renewed access token.

## Persisted caregiver invitations

1. Use a current persisted admin account session and an active non-guest patient membership in the same household. POST `/api/v1/auth/caregiver/invite` with `{ "patientMemberId": "...", "caregiverName": "...", "ttlHours": 8, "allowedActions": ["read", "record-dose"] }`. `ttlHours` defaults to 8 and is limited to 1–72. Actions default to `["read"]`; optional `record-dose` and `record-vitals` must be explicitly requested. Unknown/duplicate actions and scopes lacking `read` are rejected.
2. The response includes an invitation `id`, a random 256-bit opaque `token`, `inviteUrl`, patient, actions and expiry. The expiry is capped by the patient's and inviting admin's current membership deadlines. Deliver the link privately; do not log its token. The URL uses the configured WebAuthn/client origin.
3. POST `{ "token": "..." }` to `/api/v1/auth/caregiver/consume`. PostgreSQL locks the invitation and atomically creates one guest user, membership and session while marking consumption. Only one caller succeeds across independent repositories/replicas. A failed session insert rolls back the identity and consumption. Caller-supplied role, patient, household or actions cannot change the invitation.
4. The response contains `sessionToken`, `refreshToken`, `expiresAt`, `refreshExpiresAt`, `userId`, `memberId`, `householdId`, `patientMemberId`, `caregiverName` and `allowedActions`. Store credentials securely. Refresh rotates once without extending the original deadline. Actual authorization can end earlier when any underlying scope is revoked or expires.
5. GET `/api/v1/auth/caregiver/invitations` as an admin for the newest 100 invitations in the current household. Metadata includes consumed/revoked state, but neither token nor digest. POST `/api/v1/auth/caregiver/invitations/:id/revoke` to revoke an unused invitation or its already-issued guest session/membership. Repeating the revocation is safe. Foreign/unknown invitation IDs return the same 404.

Every guest request and refresh checks the persisted session and invitation, current guest membership, active non-guest patient, active admin inviter, household/user/member ownership and current action scope. Revoked/expired memberships, inviter demotion or stale action claims deny access. A refresh after action narrowing uses the current permitted set. Guest promotion does not turn a caregiver session into an account session. Invitation state errors share one generic 401 response.

Old HMAC links and cache-only caregiver sessions/refresh credentials are rejected and must be reissued. They lack persisted inviter/member provenance and are not migrated into trusted grants. Caregiver endpoints return 503 if the persisted identity service is not configured; there is no cache-only production fallback. Legacy format helpers remain deprecated compatibility utilities and never authorize the HTTP routes.

## Caregiver health capability boundary

Caregivers can access only the patient in their signed `patientMemberId`, within the signed household. Every health route uses a session-bound `AuthorizedHealthService`; action and resource checks run before writes. List endpoints derive scope on the server even if the client supplies no filter. Medication logs resolve their medication's patient and household; unresolvable or mismatched records are excluded for caregivers. Missing caregiver patient scope is denied.

| Capability | Caregiver behavior |
| --- | --- |
| Read medications and dose logs | Assigned patient only; a caller-selected medication must match that patient and household |
| Record taken dose or snooze | Assigned patient's stored medication only; request fields cannot move its scope |
| Read vitals, trends and allergies; record vitals | Assigned patient only; trends can derive an omitted member ID from the signed scope |
| Read shifts | Assigned patient only |
| Change prescriptions, allergies or shift assignments; shift check-in | Denied. Persisted guest membership alone does not establish a verified shift assignment or active shift window |
| Finance, vault, daily operations, ingestion and notification HTTP routes | No caregiver bearer capability; their separate integration credentials are not granted by a caregiver session |
| Sync push/pull and realtime SSE, including legacy aliases | Denied until patient/action-aware journal and event authorization exist. Filtering only finance/vault tables is insufficient |
| Profile, refresh and logout | Available for the current grant |
| Newly introduced routes | Denied for caregiver bearer sessions until an explicit capability is added and scoped |

This intentionally tightens earlier caregiver sync/shift behavior. Caregiver clients must use the scoped REST endpoints and show sync/realtime as unavailable; no end-to-end Flutter compatibility is claimed. Public passkey/login/operator-bootstrap and integration endpoints retain their own authentication requirements; the bearer capability boundary does not replace them.

Existing admin/senior/teen health permissions are preserved in this slice. The complete ordinary-role/self-resource matrix, shift-assignment/window policy, integration action-token authorization and production transaction-local RLS remain separate release gates. The tested transaction foundation and versioned policy boundary are described in `docs/database-authorization-progress.md`. The current raw in-memory `HealthService` is a trusted background/fixture adapter; future persistent repositories must apply the same scope in the query/write transaction, rather than treating application filtering as database isolation.

## Storage, rollout, and deployment

Production startup injects PostgreSQL identity/session repositories and the configured Valkey adapter. All replicas share the database and passkey challenge/revocation store. PostgreSQL is authoritative for caregiver consumption, refresh and revocation, including after server/cache reconstruction. The new authentication tables default-deny under RLS; the non-owner SELECT fixture proves only that default denial, not a completed least-privilege runtime deployment.

Production/development Compose configure Valkey AOF, `appendfsync always`, persistent `/data` and `noeviction`. External Valkey must provide equivalent persistence/no-eviction: acknowledged passkey challenge/replay and access-token revocation records must not be lost. Protect and back up both stores; never expose them publicly. Caregiver grants are no longer stored in Valkey.

Prior account sessions remain backed by their existing database rows; new access tokens gain member identity on renewal. Caregiver clients need explicit action grants, secure refresh storage and the scoped REST workflow. Device-management UI/API, signing-key deployment automation and account recovery remain unfinished Task 3 work.

Migration startup takes a PostgreSQL session advisory lock. Pass a URL (the runner owns and closes a dedicated client) or an exclusively used injected client configured with `max: 1`, `max_lifetime: 0`, and `idle_timeout: 0`. Timed or pooled clients are rejected to prevent moving the lock between backend sessions. Caller-owned clients remain caller-owned. RLS/CDC definitions now run once through versioned migration `0003`, not on every startup; missing migration metadata fails closed. The transaction foundation requires already-verified current scope and every protected query to use its returned transaction. It does not provision the production runtime/authentication roles or replace the remaining in-memory domain services. See `docs/database-authorization-progress.md`.


## Persisted passkey accounts

Use a configured `WEBAUTHN_RP_ID`, canonical `WEBAUTHN_ORIGIN` within that RP domain, and `WEBAUTHN_RP_NAME`. HTTPS is required except for `http://localhost` development. Browser/native host association and passkey-provider compatibility still require platform verification; the automated fixture validates the server wire protocol and real signatures, not device UX.

The server uses SimpleWebAuthn for registration and assertions, requires user verification and discoverable credentials, and stores credential public keys, counters, backup/device metadata, current membership, and logical account sessions in PostgreSQL. Private keys stay on authenticators. Composite foreign keys prevent binding a credential or membership from a different user/household into a session. New migrations preserve existing rows; auth tables default to deny under RLS.

### First-owner setup

1. Apply migrations to the existing database with the migration role. Provision the trusted authentication database permissions before exercising these routes. **Least-privilege authentication functions/roles and ordinary request RLS are not yet a completed release gate.** The current repository needs trusted authentication-table and bootstrap access; do not add permissive tenant policies as a workaround.
2. Generate a separate random operator secret, for example with `openssl rand -base64 32`. Set `BOOTSTRAP_SECRET` only for initial setup. It must differ from `JWT_SECRET`; do not publish it, put it in a URL, or log it.
3. POST `/api/v1/auth/passkey/bootstrap/options` with the `X-HomeDash-Bootstrap-Token` header and `{ "fullName": "...", "householdName": "..." }`. On a populated database, supply the explicit existing `householdId` instead of creating a replacement household. Existing household data and members are preserved.
4. The response is `{ "challengeId": "...", "options": { ... } }`. Complete the platform's WebAuthn registration with those options, then POST `{ "challengeId": "...", "response": <RegistrationResponseJSON> }` to `/api/v1/auth/passkey/bootstrap/verify` with the same operator header.
5. The verified credential, user, admin membership and initial session are committed in one transaction. PostgreSQL serializes concurrent bootstrap attempts; only one first credential succeeds. Bootstrap refuses once any credential record exists, including revoked credentials. Remove `BOOTSTRAP_SECRET` after setup; it is not an account-recovery mechanism.

### Enrollment, login, refresh and logout

- POST `/api/v1/auth/passkey/register/options` with the current account bearer token. The server selects the persisted user identity and excludes their existing credentials; caller-supplied names/roles/user IDs do not choose an identity. Complete registration, then POST `{ "challengeId": "...", "response": <RegistrationResponseJSON> }` to `/register/verify` under the same `/api/v1/auth/passkey` prefix and logical account session. Credential writes recheck the live account session transactionally. Caregiver grants cannot enroll persistent credentials.
- POST `/api/v1/auth/passkey/login/options`, then complete a discoverable WebAuthn assertion and POST `{ "challengeId": "...", "response": <AuthenticationResponseJSON>, "householdId": "optional known membership" }` to `/login/verify`. User handle, signature, RP, origin, user verification, challenge expiry/operation and authenticator counter must match. An assertion cannot select another household or elevate a role. A user with multiple active memberships must supply the intended household ID; account/household discovery UX remains future work.
- Login/bootstrap return `sessionToken`, `expiresAt`, `refreshToken`, `refreshExpiresAt`, `userId`, `householdId`, and the current persisted `role`. Access tokens last at most 15 minutes. Logical account sessions last seven days from verified login; rotation does not extend that deadline.
- POST the opaque `refreshToken` to `/api/v1/auth/refresh`. Only its SHA-256 digest is stored. PostgreSQL locks and rotates the digest atomically, so concurrent use succeeds once. Refresh uses current membership/role and refuses expired/revoked sessions, memberships and credentials. A lost refresh response may require another passkey login; retry recovery is not yet an idempotent workflow.
- Every account request and SSE authorization check requires the matching live database session, user, household, current role, membership and credential. Reconstructing a server/cache does not restore a revoked database session. POST `/api/v1/auth/logout` revokes the database session as well as its access-token cache entry; other account sessions remain independent.
- Replacing `JWT_SECRET` stops acceptance of old access signatures. Opaque refresh credentials remain governed by their persisted session/grant state and can obtain access tokens signed with the new key. For a suspected refresh/session-store compromise, revoke the affected PostgreSQL sessions and caregiver grants as well; key replacement alone is not grant revocation. Multi-key rollout/operational tooling is still pending.

Public passkey requests are limited to 64 KiB before decoding JSON/attestation data. Challenges expire after five minutes and work once across replicas. Missing identity configuration returns 503; verification failures return a generic 401. Request-rate controls and authentication audit trails remain release work.

The PostgreSQL CI suites include 39 caregiver lifecycle cases covering independent repositories, current membership/actions, refresh/revocation races, insertion-failure rollback, scoped metadata, ownership constraints and default-deny auth-table reads. The passkey suite uses real P-256 signatures, standard CBOR authenticator fixtures, clean/populated migrations, challenge and refresh concurrency, assertion origin/RP/UV/handle/signature rejection, replay/counter/expiry checks, current membership/role enforcement, credential revocation, server reconstruction and active-stream revocation. Physical Android/iOS/WebAuthn-provider compatibility and Flutter secure credential storage/refresh/reconnect remain unverified here.


Known proof/error-handling follow-ups from independent review: duplicate credential-ID enrollment is rejected by PostgreSQL but currently surfaces as HTTP 500; counter-concurrency coverage uses a shared challenge rather than forced distinct-challenge interleaving; negative registration RP/origin/UV/malformed-attestation fixtures remain to be added. No hardware-attestation claim is made (`fmt: none` is intentional).
