# Allergy persistence implementation plan

Continue Task 4 on the existing `refactor/v2` branch and PR #8 with durable allergy create/list operations. This is the next bounded increment named in the handover. Preserve the pnpm workspace, HealthService APIs and existing ordinary health permissions. The implementation choice is to inject an `AllergyRepository` into HealthService and bind the PostgreSQL adapter to the finite authenticated request transaction, following vitals.

An ordinary member can create a record for an active non-guest patient in the same household. Lock and recheck that patient before insertion and after CDC waits. Caregivers can read only their signed current patient with `read`, and cannot manage allergies. Other health operations, ordinary-role policy review, ordering already-started writes against actor/session/grant revocation, and durable HTTP sync remain follow-on work.

Keep default severity `critical`, optional descriptions, ISO creation timestamps and soft-delete filtering. Validate UUID filters and the existing shared allergy input in both adapters. Preserve the existing allergen length limit of 100 UTF-16 code units. Reject NUL and unpaired surrogates in text fields before PostgreSQL can reject or replace them. No new clinical bounds or normalization are introduced.

Review found that meal planning consumes the old shared allergy map. Supply its existing warning scan with allergies read through the current meal request transaction. Keep the existing singleton meal storage and optional callback for isolated callers. A new restricted HTTP regression must prove a saved allergy warns across apps while soft-deleted and foreign allergies do not.

Migration `0009_allergy_persistence` preflights legacy cross-household references and adds a composite patient/household foreign key. Preserve valid history and tombstones. Split the restrictive allergy context guard to allow patient-scoped caregiver SELECT while keeping its ordinary write rules. Reuse the existing scoped member SELECT policy. The existing invoker CDC trigger is sufficient because caregivers cannot write allergies. Migrations `0000`–`0008` retain their contents.

## Tasks

- [x] Add failing repository delegation/validation regressions, then implement `AllergyRepository.getAllergies(householdId, memberId?)` and `createAllergy(input)` using existing record types. Add in-memory and PostgreSQL adapters, exports and route wiring, preserving the vitals adapter.
- [x] Add failing clean/populated/invalid-legacy migration regressions, implement migration/schema/snapshot and verify Drizzle drift. Validate guest SELECT and denied mutations with real restricted SQL.
- [x] Observe persistence failure through HTTP, then verify fresh applications/connections, tenant pooling, defaults/optional text, filters, active patients, caregiver scope/actions/current authority, soft deletes, composite integrity, CDC failure and expiry during blocked writes. Include the new suites explicitly in PostgreSQL CI.
- [x] Independently review the increment and fix material findings with regressions. Run focused and full serial tests, typecheck, backend builds, migration drift and applicable license/audit checks. Final uncached serial run passes 674 package tests with 11 Valkey skips plus the OpenAPI fixture. Typecheck passes 15 tasks, backend builds pass eight, Drizzle reports no drift, licenses pass and audit retains eight advisories.
- [x] Update the handover, rework plan and relevant status docs. Commit/push this increment and update existing PR #8. Inspect current-head CI and record remaining release failures. Implementation `25151b2` passes Node, PostgreSQL, live Valkey, secret scanning and production Compose CI. Flutter parsing/formatting and eight dependency advisories remain release gates.

Use portable Node 24.22.2 and PostgreSQL 17.7 for local database checks. Continue in the clean existing checkout as in the prior increments. The user has authorized continuation and publication through the established handover workflow.
