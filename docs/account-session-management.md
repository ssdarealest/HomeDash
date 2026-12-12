# Account session controls

Task 3 now provides a backend API for a signed-in ordinary member to inspect/revoke their own persisted account sessions and review committed events for those sessions in the current household. Admin, senior and teen/child accounts have the same self-service scope. Admin status does not grant access to another user's sessions. Caregiver grants use their separate invitation revocation and logout workflow.

These records represent logical logins, not physical devices. A synced passkey can be used on several devices; several sessions may use the same passkey. Revoking a session does not delete or revoke its passkey, prevent a new verified login, revoke sessions in another household, or implement account recovery. No Flutter/device-management UI is included.

## List sessions

Send the current bearer token with `GET /api/v1/auth/sessions`. The response has this shape:

```json
{
  "sessions": [
    {
      "id": "session UUID",
      "createdAt": "ISO timestamp",
      "lastUsedAt": "ISO timestamp",
      "expiresAt": "ISO timestamp",
      "isCurrent": true,
      "passkey": { "deviceType": "multiDevice", "backedUp": true }
    }
  ],
  "nextCursor": null
}
```

Only currently usable, unrevoked account sessions with active credentials and ordinary household memberships are listed. `expiresAt` is the earlier of session expiry and membership expiry. `lastUsedAt` is initialized at login and advances on refresh; it is not a last-request timestamp or proof of device presence. Passkey metadata reports the stored WebAuthn enrollment metadata; it is not a physical-device name or current provider status. No credential IDs, public keys, refresh tokens/digests, IP addresses, user names or other request details are returned. Successful responses use `Cache-Control: no-store`.

Pages default to 25 sessions. Supply an integer `limit` from 1 to 100. Rows are ordered by creation timestamp descending, then UUID descending; the database compares its original timestamp precision. If `nextCursor` is non-null, pass it unchanged as `cursor` on the next request. An expired or revoked owned session remains a valid cursor. Foreign/unknown cursors and malformed paging parameters return generic 400 errors. Physically deleting the cursor record requires restarting pagination. This is a live list: concurrent logins or revocations can change later pages, and `isCurrent` may appear on another page.

## Revoke a session

Send `POST /api/v1/auth/sessions/:id/revoke` with the current bearer token; no body is required. An owned session in the current household returns 204, including an already-revoked target. A malformed, unknown, other-user or other-household target returns the same generic 404. Missing/stale authentication returns 401, while caregiver grants receive 403.

Self-revocation is supported. After its 204 response, that login's access tokens and refresh credential are unusable, so the client must clear its local session and require login. Repeating self-revocation with the now-revoked bearer returns 401. Another active session can safely repeat the target's revocation and receive 204.

The repository locks actor and target sessions in UUID order, then checks the actor's live persisted identity and wall-clock deadlines after waiting. Opposing session revocations cannot both succeed: one actor survives and the revoked actor is denied. PostgreSQL revocation is authoritative for subsequent access/refresh checks across application replicas and fresh caches. An already-open ordinary-member SSE stream uses the existing per-invalidation/30-second heartbeat authorization checks; this API does not introduce instantaneous stream delivery or cancellation of work already authorized elsewhere.

## View session events

Send `GET /api/v1/auth/sessions/:id/events` while authenticated as the same account. The response contains a bounded page of that session's committed `auth.session.created`, `auth.session.refreshed`, and `auth.session.revoked` events, newest first. The endpoint also works after the target session is revoked, provided the requesting account has another active session. Event pages default to 25 and accept `limit` 1–100 and an opaque `cursor` returned as `nextCursor`. It returns the same generic 404 for a foreign/unknown session and 400 for a foreign/unknown event cursor. The event list is live rather than a snapshot.

Successful session creation (bootstrap or passkey login), refresh, logout and selected-session revocation write their event in the same PostgreSQL transaction as the session change. If an audit write fails, the authentication change rolls back. Each event includes the household, actor user, session target, action, timestamp, and only a fixed `method` or `reason` detail where applicable. No refresh token/hash, access token, passkey credential ID/key, IP address, request contents or caller-supplied device name is recorded or returned. The endpoint normalizes details against a small allowlist before returning them.

This is a bounded account-session audit trail. Failed or throttled authentication attempts, caregiver invitation/consumption/revocation, credential enrollment/revocation, event export/retention and tamper-resistant archival are not covered. Audit rows remain in the existing household audit table and follow its current household deletion behavior. Production least-privilege access for writing/reading these rows remains part of the database-role gate; this endpoint currently uses the trusted identity repository.

## Remaining release gates

This increment does not establish serialization of all membership/credential changes against all domain writes. It does not provide bulk logout, passkey revocation, a physical-device registry, per-device labels, recovery, a complete authentication audit trail, or mobile credential clearing/refresh/retry UX. Least-privilege authentication database provisioning and transaction-aware persistent domain repositories remain open. The existing trusted authentication repository still needs privileged bootstrap/auth-table access; do not bypass RLS with permissive household policies to make this API work.

The real PostgreSQL/Hono suite covers session/credential/membership filtering, private metadata, roles and ownership, microsecond/tied timestamp pagination, retired cursors, self/idempotent revocation, independent pools and app reconstruction, refresh denial, opposing revocation and observed database lock waits. These backend tests do not prove native Bun, Flutter or physical Android/iOS acceptance. See `REWORK_PLAN.md` and [authentication progress](auth-session-progress.md) for the broader gates.
