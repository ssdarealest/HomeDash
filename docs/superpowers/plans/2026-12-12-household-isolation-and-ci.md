# Household isolation and CI continuation plan

**Goal**

Close the known cross-household sync disclosure and daily-operation mutation defects, and repair the recorded pnpm setup failure in CI.

**Architecture**

Preserve the existing Hono routes, service interfaces, protocol DTOs and workspace. Keep household identity inside each journal partition. Check the authenticated household inside daily-operation service mutations before changing records or issuing allowance callbacks. Install pnpm before setup-node requests its cache.

**Spec**

`REWORK_PLAN.md`, Tasks 1, 3, 5 and 7, plus `DEVELOPMENT_HANDOVER.md`, sections 9–11.

**Execution decisions**

Continue on the existing clean `refactor/v2` checkout. The current environment has no PostgreSQL, Valkey, Flutter or Docker executable available. These fixes can be verified through real in-process Hono and service behavior. Least-privilege database provisioning needs its own database-backed implementation and acceptance work.

## Sync journal

- [x] Add failing service and HTTP regressions using interleaved household changes, pagination and empty pushes.
- [x] Partition records and highwater marks by household without changing response DTOs.
- [x] Verify that foreign writes do not change another household's cursors, pages, highwater marks or invalidation values.
- [x] Preserve same-household ordering, vault filtering, clear/reset and existing route aliases.

## Daily operations

- [x] Add failing HTTP regressions for foreign grocery checks, chore toggles and chore verification, asserting records and financial side effects.
- [x] Check household scope inside each service operation before mutation and callbacks, preserving existing trusted service callers.
- [x] Verify denied requests and same-household successful behavior.

## CI

- [x] Confirm missing-pnpm failures in current workflow logs and compare working setup sequences.
- [x] Reorder pnpm setup before setup-node cache in affected jobs.
- [x] Validate workflow structure and review the change independently.
- [x] Privately triage the historical secret-scan finding, verify an exact fingerprint exclusion with actual Gitleaks and prove a new synthetic credential still fails.
- [x] Reproduce Windows license-check invocation failure and use the package-manager lifecycle executable with behavioral command/report regressions. Run these regressions in CI.
- [x] Inspect the resulting CI run. Node, PostgreSQL and secret-scan jobs pass; Linux license-script regressions pass.
- [x] Repair the newly exposed Valkey Node/TypeScript integration launcher with a behavioral subprocess regression and preserve real-service assertions.
- [x] Replace the unavailable MinIO image with a source build pinned to the verified official release and independent base-image digests. Preserve Compose settings and smoke checks.
- [x] Observe actual Valkey and source-built MinIO acceptance in remote CI. Run `48902121847` passed Node, PostgreSQL, Valkey, secret scanning and Compose smoke. Flutter, dependency and broader release gates remain open.
- [x] Diagnose recurring HLC/P2P wall-time failures on a documentation-only CI rerun. Serialize package/file scheduling, preserving performance limits and explicit concurrency cases. The uncached local full suite passed 373 tests with 119 integration skips across 15 tasks.

## Acceptance and publication

- [x] Run focused tests RED then GREEN for each behavior change.
- [x] Run the package suite, TypeScript checks and non-mobile build, recording skipped integration coverage and existing failures.
- [x] Review all changes independently and resolve material findings.
- [x] Update the tracked rework/handover progress with exact evidence and remaining gates.
- [x] Commit the verified changes conventionally. Preserve the existing PR continuation workflow when publication is authorized.
