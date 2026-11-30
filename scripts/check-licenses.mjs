import { execFileSync } from 'node:child_process';

const allowedLicenses = new Set([
  '(BSD-2-Clause OR MIT OR Apache-2.0)',
  '(MIT OR WTFPL)',
  'Apache-2.0',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'ISC',
  'MIT',
  'Unlicense',
]);

const report = JSON.parse(
  execFileSync('pnpm', ['licenses', 'list', '--json'], { encoding: 'utf8' }),
);
const unapproved = Object.entries(report)
  .filter(([license, packages]) =>
    !allowedLicenses.has(license) ||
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
