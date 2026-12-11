import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('loads the Valkey integration command before rejecting a missing connection URL', () => {
  const entrypoint = fileURLToPath(new URL('../scripts/valkey-integration.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [entrypoint], {
    encoding: 'utf8',
    env: { ...process.env, VALKEY_URL: '' },
    timeout: 15_000,
  });

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('VALKEY_URL is required for the Valkey integration check.');
}, 20_000);
