# Family OS Mobile App (Flutter)

This directory hosts the cross-platform mobile client for iOS and Android, built with:
- **Material 3 (Material You)** dynamic theming and high-contrast Senior Mode
- **Local SQLite** via Drift for offline-first resilience
- **Android Background NotificationListenerService** platform channels for automated bank and e-wallet push notification ingestion

## Flutter checks and generated Drift source

The generated Drift database source is intentionally not committed. After
`flutter pub get`, run `pnpm codegen` from this directory to regenerate
`lib/data/database/app_database.g.dart`; `pnpm build` runs the generator before
building the supported Android APK target. CI regenerates the source twice and
compares the output hashes to catch nondeterministic generation.

`pnpm test` runs the remaining TypeScript harness tests. Run the real Dart suite
with `pnpm test:flutter`; `pnpm lint` runs Flutter analysis and
`pnpm format:check` checks Dart formatting.
