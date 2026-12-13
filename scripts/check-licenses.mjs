import { execFileSync } from 'node:child_process';

const allowedLicenses = new Set([
  '(BSD-2-Clause OR MIT OR Apache-2.0)',
  '(MIT OR WTFPL)',
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'ISC',
  'MIT',
  'MIT-0',
  'CC0-1.0',
  'Unlicense',
]);

const packageManager = process.env.npm_execpath || 'pnpm';
const isJavaScriptEntry = /\.(?:c?js|mjs)$/i.test(packageManager);
const args = ['licenses', 'list', '--json'];
const report = JSON.parse(
  execFileSync(
    isJavaScriptEntry ? process.execPath : packageManager,
    isJavaScriptEntry ? [packageManager, ...args] : args,
    { encoding: 'utf8' },
  ),
);
const unapproved = Object.entries(report)
  .filter(([license, packages]) =>
    (!allowedLicenses.has(license) &&
      !(license === 'CC-BY-4.0' && packages.every(({ name }) => name === 'caniuse-lite'))) ||
    packages.some((dependency) => dependency.license !== license),
  )
  .map(([license, packages]) => `${license}: ${packages.map(({ name }) => name).join(', ')}`);

if (unapproved.length > 0) {
  console.error('Dependencies use licenses that have not been approved:');
  console.error(unapproved.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`All ${Object.values(report).flat().length} installed packages use approved licenses.`);
}
