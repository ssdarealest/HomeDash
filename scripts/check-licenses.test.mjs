import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const checker = fileURLToPath(new URL('./check-licenses.mjs', import.meta.url));
const fixtureRunner = `
const expected = JSON.parse(process.env.LICENSE_TEST_ARGS);
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) {
  console.error('Unexpected package-manager arguments');
  process.exit(64);
}
if (process.env.LICENSE_TEST_FAIL === 'yes') {
  console.error('Controlled license command failure');
  process.exit(23);
}
process.stdout.write(process.env.LICENSE_TEST_REPORT);
`;

function runChecker(t, report, { extension = '.cjs', native = false, script = false, fail = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'homedash licenses & arguments '));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const entry = join(directory, script ? 'pnpm native entry' : `pnpm entry${extension}`);
  writeFileSync(entry, script ? `#!/usr/bin/env node\n${fixtureRunner}` : fixtureRunner);
  if (script) chmodSync(entry, 0o755);
  if (native) writeFileSync(join(directory, 'licenses'), fixtureRunner);

  return spawnSync(process.execPath, [checker], {
    cwd: directory,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_execpath: native ? process.execPath : entry,
      LICENSE_TEST_REPORT: JSON.stringify(report),
      LICENSE_TEST_ARGS: JSON.stringify(native ? ['list', '--json'] : ['licenses', 'list', '--json']),
      LICENSE_TEST_FAIL: fail ? 'yes' : 'no',
    },
  });
}

for (const extension of ['.js', '.cjs', '.mjs', '.CJS']) {
  test(`runs a lifecycle ${extension} entry from a path containing spaces and &`, (t) => {
    const result = runChecker(t, { MIT: [{ name: 'approved-package', license: 'MIT' }] }, { extension });

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'All 1 installed packages use approved licenses.');
  });
}

test('executes a native lifecycle entry without passing the binary to Node', (t) => {
  const result = runChecker(t, { MIT: [{ name: 'approved-package', license: 'MIT' }] }, { native: true });

  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'All 1 installed packages use approved licenses.');
});

test('executes an extensionless native script lifecycle entry', { skip: process.platform === 'win32' }, (t) => {
  const result = runChecker(t, { ISC: [{ name: 'approved-package', license: 'ISC' }] }, { script: true });

  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'All 1 installed packages use approved licenses.');
});

test('accepts every approved license and the caniuse-lite CC-BY exception', (t) => {
  const licenses = [
    '(BSD-2-Clause OR MIT OR Apache-2.0)', '(MIT OR WTFPL)', '0BSD', 'Apache-2.0',
    'BSD-2-Clause', 'BSD-3-Clause', 'BlueOak-1.0.0', 'ISC', 'MIT', 'MIT-0', 'CC0-1.0', 'Unlicense',
  ];
  const report = Object.fromEntries(licenses.map((license, i) => [license, [{ name: `package-${i}`, license }]]));
  report['CC-BY-4.0'] = [{ name: 'caniuse-lite', license: 'CC-BY-4.0' }];

  const result = runChecker(t, report);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'All 13 installed packages use approved licenses.');
});

test('rejects an unapproved license and identifies its package', (t) => {
  const result = runChecker(t, { 'GPL-3.0-only': [{ name: 'restricted-package', license: 'GPL-3.0-only' }] });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /GPL-3\.0-only: restricted-package/);
  assert.doesNotMatch(result.stdout, /use approved licenses/);
});

test('rejects a mismatched package license inside an approved report group', (t) => {
  const result = runChecker(t, { MIT: [{ name: 'mismatched-package', license: 'GPL-3.0-only' }] });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /MIT: mismatched-package/);
  assert.doesNotMatch(result.stdout, /use approved licenses/);
});

test('rejects other packages sharing the caniuse-lite CC-BY report group', (t) => {
  const result = runChecker(t, { 'CC-BY-4.0': [
    { name: 'caniuse-lite', license: 'CC-BY-4.0' },
    { name: 'different-package', license: 'CC-BY-4.0' },
  ] });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /CC-BY-4\.0: caniuse-lite, different-package/);
  assert.doesNotMatch(result.stdout, /use approved licenses/);
});

test('fails when the package-manager command fails without reporting approval', (t) => {
  const result = runChecker(t, { MIT: [{ name: 'approved-package', license: 'MIT' }] }, { fail: true });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Controlled license command failure/);
  assert.doesNotMatch(result.stdout, /use approved licenses/);
});
