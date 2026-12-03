# Credential-exchange rate limits

The server applies one shared fixed-window budget to these eight POST endpoints before bearer-session checks, body parsing, WebAuthn verification or identity database work:

- `/api/v1/auth/passkey/bootstrap/options` and `/verify`
- `/api/v1/auth/passkey/login/options` and `/verify`
- `/api/v1/auth/passkey/register/options` and `/verify`
- `/api/v1/auth/refresh`
- `/api/v1/auth/caregiver/consume`

All eight share **60 admitted requests per socket peer** and **240 per deployment**, each in a **60-second window**. Both successful and failed admitted exchanges count, including requests that reach an unavailable authentication service. Changing paths, tokens, users or forwarded headers does not reset the budget. These are initial server defaults, not configurable per-request values or per-account lockouts.

Valkey executes one Lua admission operation for both buckets. It checks every quota/state before incrementing any; a denial neither consumes the other bucket nor creates a new peer key after deployment exhaustion. Each bucket's window starts on its first admitted request and expires without extension on rejection. Different peer windows can start at different times. This is fixed-window admission, not a rolling-window or traffic-shaping guarantee; bursts across window boundaries remain possible. Valkey supplies expiry timing, so replica clock skew does not reset a quota.

## Responses and clients

An exhausted budget returns HTTP **429** with:

```json
{ "error": "Too many authentication requests", "retryAfterSeconds": 42 }
```

`Retry-After` carries the same integer number of seconds, rounded up from the longest exhausted bucket's remaining TTL. Credential responses use `Cache-Control: no-store`; CORS exposes `Retry-After`. Clients should wait, use jitter and retain the current authentication state appropriately rather than looping immediately or locally granting access. Success does not reset counters. An infrastructure/quota-state failure returns generic **503** (`Authentication unavailable`) before credential work, without a local fallback or disclosure of cache details.

GET requests, CORS preflights and logout do not consume this credential-exchange budget. Logout remains available for authorized revocation when issuance is throttled. This does not bypass its existing authentication/cache/database requirements. The limiter wraps only its own storage work: downstream errors retain their existing handling rather than being mislabeled as rate-limit failures.

## Peer identity and deployment

The Bun entrypoint passes `server.requestIP(request)?.address` into a Hono binding using `createRequestHandler`. Only this native socket metadata selects a peer. The server ignores `Forwarded`, `X-Forwarded-For`, `X-Real-IP`, authorization values and request JSON when constructing rate-limit keys. Missing/invalid metadata shares a conservative unknown-peer bucket. Equivalent IPv6 representations are canonicalized; local scope identifiers are removed from the numeric address, conservatively sharing its quota across local interfaces.

**With the current Caddy reverse proxy, all callers through that proxy share its socket-peer budget.** This is intentional until an explicit trusted-proxy/network configuration exists. Do not advertise these as individual browser quotas or start trusting arbitrary forwarding headers to obtain that behavior. Direct API exposure still uses real socket peers. A shared deployment cap limits work from rotating peers; it does not prevent a distributed attacker from exhausting availability.

The production entrypoint injects the configured Valkey cache. All replicas must share that cache and the same signing secret. Deployment/peer key components are HMAC-SHA-256 digests keyed by that secret, with one common cluster hash tag; keys contain no raw IP address, bearer/refresh/invitation token, request payload or signing secret. Counter values must be canonical positive integer admitted counts and have bounded TTLs. Signing-secret rotation intentionally starts a new ephemeral quota namespace; do not rotate secrets as a throttle workaround. Rate counters are independent of credential, session and revocation records. Protect the shared cache; editing or flushing it resets quotas.

`InMemoryCacheClient` implements the same admission semantics for isolated tests/local app construction only. It cannot enforce deployment-wide limits across processes. Production must continue to use the injected Valkey adapter, without eviction of security state. Concurrent initial requests share one connection-readiness wait rather than installing listeners per request.

## Verification and remaining work

The tests cover exact/concurrent admission, peer/deployment composition, no partial debit on denial, no expiry extension, expiry-boundary reuse, corrupt/non-expiring/noncanonical state (including zero and zero-padded counters), unchanged existing TTLs on error, rejected invalid parameters, privacy-preserving keys and equivalent/scoped IPv6 sources. Real independent Valkey clients and app instances prove shared counters, expiry and retention after app/client reconstruction. Closed-cache HTTP coverage proves 503 without local fallback. Host-adapter tests prove that native metadata wins over spoofed headers; they are not physical Bun/container/network acceptance tests.

Run the two `test:rate-limits` package scripts with `VALKEY_URL` configured. The Valkey CI job includes both. The full PostgreSQL/Valkey suite also runs them; missing integration configuration intentionally skips those integration fixtures, so a unit-only run is not evidence of distributed behavior.

Task 3 remains open. This addresses credential-exchange quotas only. Authentication audit events, general API/SSE/ingest abuse controls, request deadlines/body limits beyond existing passkey bounds, trusted-proxy configuration, device/recovery workflows, the full permission matrix, least-privilege database access and transaction-aware production repositories remain separate release work. No frontend or Flutter retry/storage workflow is implemented by this backend change.
