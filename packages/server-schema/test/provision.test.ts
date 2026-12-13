import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { provisionDatabase } from '../src/provision';

const environment = {
  MIGRATION_DATABASE_URL: 'postgres://owner:owner-only-secret@localhost/homedash',
  AUTH_DATABASE_PASSWORD: 'authentication-password-at-least-32-characters',
  RUNTIME_DATABASE_PASSWORD: 'runtime-password-at-least-32-characters',
};

describe('database login provisioning configuration', () => {
  it('requires a migration URL rather than falling back to runtime credentials', async () => {
    await expect(provisionDatabase({ ...environment, MIGRATION_DATABASE_URL: undefined,
      DATABASE_URL: environment.MIGRATION_DATABASE_URL })).rejects.toThrow(/MIGRATION_DATABASE_URL/);
  });
  it('the migration command rejects runtime-only credentials without logging them', () => {
    const password = 'runtime-only-secret-must-not-be-logged';
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/migrate.ts', import.meta.url))], {
      env: { ...process.env, MIGRATION_DATABASE_URL: undefined, DATABASE_URL: `postgres://runtime:${password}@localhost:1/homedash` },
      encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MIGRATION_DATABASE_URL');
    expect(`${result.stdout}${result.stderr}`).not.toContain(password);
  });
  it('requires the PostgreSQL protocol before opening a connection', async () => {
    await expect(provisionDatabase({ ...environment, MIGRATION_DATABASE_URL: 'https://owner:private@localhost/database' }))
      .rejects.toThrow(/MIGRATION_DATABASE_URL/);
  });
  it.each(['AUTH_DATABASE_PASSWORD', 'RUNTIME_DATABASE_PASSWORD'])('requires a long %s', async field => {
    await expect(provisionDatabase({ ...environment, [field]: 'short' })).rejects.toThrow(new RegExp(field));
  });
  it('keeps the authentication and runtime passwords distinct', async () => {
    await expect(provisionDatabase({ ...environment, RUNTIME_DATABASE_PASSWORD: environment.AUTH_DATABASE_PASSWORD }))
      .rejects.toThrow(/distinct|separate/i);
  });
  it('keeps the migration owner password separate from both application passwords', async () => {
    const url = new URL(environment.MIGRATION_DATABASE_URL);
    url.password = environment.AUTH_DATABASE_PASSWORD;
    await expect(provisionDatabase({ ...environment, MIGRATION_DATABASE_URL: url.toString() }))
      .rejects.toThrow(/migration.*password|password.*migration/i);
  });
});
