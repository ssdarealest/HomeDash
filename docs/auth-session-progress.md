# Authentication continuation: session and replay contract

Task 3 remains in progress. This document describes the session/replay foundation; it does not establish production-ready authentication. Persisted identities/membership checks, full WebAuthn verification/bootstrap, route/service patient and action authorization, RLS transactions, rate limits, and client integration remain release blockers in `REWORK_PLAN.md`.

## Access and renewal

- Send `Authorization: Bearer <sessionToken>` on protected HTTP and SSE requests. Query-string bearer tokens are rejected. Browser EventSource clients need a future short-lived stream-ticket flow; do not put a session token into a URL.
- Access JWTs carry issuer `homedash`, audience `homedash-api`, matching subject/user ID, a unique session ID, household and role, issue time, and expiry. Default lifetime is 15 minutes; lifetimes above one hour are rejected.
- Consuming a valid caregiver invitation creates a shared grant tied to its household, patient, user, and absolute invitation expiry. Only one concurrent consume succeeds. Patient identity is included in the signed access token; **patient/action enforcement across the domain APIs is still pending**.
- Consume and refresh responses include `sessionToken`, `expiresAt`, `refreshToken`, and `refreshExpiresAt`. Store refresh credentials securely on the client. POST `{ "refreshToken": "..." }` to `/api/v1/auth/refresh` to rotate to a new access/refresh pair until the invitation expires. The endpoint authenticates the refresh credential even if common request headers still carry an expired access token.
- Each refresh credential works once across server replicas. Concurrent refresh attempts produce at most one successful response. The server stores only its SHA-256 digest as a cache key, never its reusable plaintext. A network/cache failure during rotation can require a new invitation; refresh retry/idempotency UX remains future work.
- POST `/api/v1/auth/logout` with the current bearer token. This revokes that access session; for caregiver sessions it deletes the shared grant, invalidating all its access and refresh credentials. Other independent sessions remain active.
- SSE rechecks authorization before each invalidation and heartbeat. It closes at token expiry; idle logout is detected within the 30-second heartbeat interval. Cache failures close the stream rather than deliver more events. The client must reconnect with a renewed access token.

## Storage, rollout, and deployment

Production startup injects the configured Valkey adapter into auth and realtime routes. All replicas must share that auth store. Production/development Compose configure AOF, `appendfsync always`, persistent `/data`, and `noeviction`. An externally managed Valkey service must provide equivalent persistence/no-eviction behavior: losing acknowledged grant, consumption, or revocation records is not a supported recovery procedure. Protect and back up this store; never expose it publicly.

Old access JWTs and caregiver invitations lack the required claims/identity and must be reissued after this upgrade. Existing clients must implement refresh and secure credential storage before the new caregiver workflow is considered usable end to end. Account-session renewal, device revocation, signing-key rotation, and account recovery remain separate unfinished Task 3 work.

Migration startup takes a PostgreSQL session advisory lock. Pass a URL (the runner owns and closes a dedicated client) or an exclusively used injected client configured with `max: 1`, `max_lifetime: 0`, and `idle_timeout: 0`. Timed or pooled clients are rejected to prevent moving the lock between backend sessions. Caller-owned clients remain caller-owned.
