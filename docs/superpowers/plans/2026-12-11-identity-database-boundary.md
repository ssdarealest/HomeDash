# Identity database boundary implementation plan

Continue Task 3 of REWORK_PLAN.md. Preserve passkeys, refresh rotation, account-session audit history and scoped caregiver invitations while removing owner credentials from the running server.

Use twenty fixed SQL functions for the existing identity repository operations. A non-login, non-owner executor receives only the identity tables and household metadata needed by these functions. The authentication login receives function execution privileges. Domain SQL uses a separate non-owner runtime login and the existing transaction context policies. Migrations run as a separate deployment command before server startup.

This implementation choice follows the existing repository API. A trusted owner-backed authentication pool would retain its current authority, and rewriting authentication around household context cannot support unauthenticated bootstrap and passkey discovery.

- [x] Add real PostgreSQL regressions for restricted authentication, forbidden direct table/helper access, secure function ownership/search paths and populated upgrades. Observe failure before installing the boundary.
- [x] Add migration 0005 without editing historical migrations. Install fixed public functions and private helpers, constrained executor policies, explicit privileges and ordinary runtime role grants.
- [x] Convert all twenty identity methods to parameterized function calls while preserving public return types and dates. Keep atomic rotation, revocation, invitation consumption and audit writes within SQL transactions.
- [x] Require separate AUTH_DATABASE_URL and DATABASE_URL identities. Validate effective PostgreSQL authority before serving requests. Run schema migrations separately using MIGRATION_DATABASE_URL.
- [x] Update deployment configuration and provision restricted login roles without storing their passwords in source. Exercise the existing passkey, account-session and caregiver HTTP integration suites through restricted connections.
- [x] Run targeted and full behavioral checks, type checks and applicable builds. Independently review SQL privileges, expiration after lock waits, concurrency and upgrade behavior. Record exact evidence and remaining Task 3/4 work in the handover.

Review expired/revoked actors, opposing session revocations, concurrent refresh/invitation consumption, forged household/member fields and temporary-schema shadowing. Preserve existing rows and repeat-startup behavior. Authentication functions trust the application to verify WebAuthn and JWT signatures. The SQL capability restricts available operations and checks persisted authority for operations requiring an existing session.

Verified locally with 521 package tests passing and eleven Valkey-dependent skips, fifteen typecheck tasks, eight non-mobile builds and no schema generation drift. Docker production acceptance runs in CI. Domain repository integration and the complete Task 3 policy matrix remain open.
