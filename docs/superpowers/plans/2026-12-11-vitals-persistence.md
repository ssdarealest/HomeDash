# Durable vitals continuation

Continue Task 4 with vitals create, list and trends through the existing HealthService and authorized health boundary. Existing ordinary household roles retain their current permissions. Caregivers can read their signed patient with `read` and record only with `record-vitals`. Medications, allergies, shifts, HTTP sync and the complete ordinary-role matrix remain follow-on work.

Use a request-bound VitalsRepository injected into HealthService. Keep the existing in-memory adapter for isolated callers. SQL reads exclude soft deletes and preserve numbers, ISO timestamps, optional values and trend rounding. Validate UUID/type filters, finite numeric values in the numeric(6,2) range with at most two decimal places, and real timestamps in years 0001–9999. Normalize timestamps to ISO milliseconds before SQL. Ordinary writes lock and recheck the active non-guest patient. Caregiver writes have SELECT-only patient authority and recheck validity after CDC waits. An already-started request's ordering against actor/session/grant or caregiver-patient revocation remains an existing Task 3 limitation.

Migration `0008_vitals_persistence` adds the composite member/household FK and finite numeric checks after rejecting invalid legacy rows. Replace ordinary-only restrictive policies for vitals and scoped patient reads while preserving the authentication executor's access. Caregivers cannot update/delete vitals, see other members or read household CDC. A dedicated NOLOGIN non-owner CDC executor journals only the real public vitals table through a pinned-search-path trigger. Runtime/auth cannot execute or attach this trigger themselves. Validate executor authority and the exact trigger binding during startup.

## Implementation

- [x] Add protocol/repository validation regressions, run them failing, then inject and implement the in-memory/PostgreSQL vitals repositories. Interfaces expose `getVitals(householdId, memberId?, vitalType?)` and `logVitals(input)` with the existing HealthService record/input types. HealthService retains trend aggregation.
- [x] Add migration/upgrade and startup regressions, then implement scoped RLS, composite integrity, safe CDC and startup validation. Keep migrations 0000–0007 unchanged and journal timestamps increasing.
- [x] Add restricted-login HTTP regressions for restart/two replicas, ordinary and caregiver scope/actions, revoked/expired authority, pooled context isolation, numeric/timestamp/filter boundaries, active patients, direct SQL and forged temp triggers, soft deletes and CDC rollback/lock expiry. Observe persistence failures before wiring production vitals routes into the finite RLS transaction.
- [ ] Run focused and full serial suites, typecheck, backend builds and schema drift checks. Independently review, update handover and PR, commit/push and inspect CI.

Tests use the existing restricted-identity fixture and PostgreSQL 17.7. New vitals cases run in the PostgreSQL CI job. Scope stays on `refactor/v2`, continuing the existing PR and workspace. This implementation choice follows the established rework sequence and the user's instruction to continue.
