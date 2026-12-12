import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const result = spawnSync(process.execPath, [
  require.resolve('vitest/vitest.mjs'), 'run', 'test/valkey.integration.test.ts',
], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  stdio: 'inherit',
  env: { ...process.env, HOMEDASH_VALKEY_INTEGRATION_REQUIRED: '1' },
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
