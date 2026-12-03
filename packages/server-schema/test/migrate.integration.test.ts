import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { runMigrations } from '../src/migrate';

const url = process.env.DATABASE_URL;
describe.skipIf(!url)('migration advisory lock (PostgreSQL)', () => {
  let directory: string;
  const table = `migration_lock_${crypto.randomUUID().replaceAll('-', '')}`;
  const sql = postgres(url!, { max: 1, max_lifetime: 0, idle_timeout: 0 });
  let options: { migrationsFolder: string; rlsSqlPath: string };

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'homedash-migrations-'));
    options = { migrationsFolder: join(directory, 'absent'), rlsSqlPath: join(directory, 'rls.sql') };
    await sql.unsafe(`CREATE TABLE ${table} (attempt integer NOT NULL)`);
    writeFileSync(options.rlsSqlPath, `INSERT INTO ${table} SELECT count(*) + 1 FROM ${table}; SELECT pg_sleep(0.1);`);
  });
  afterAll(async () => {
    await sql.unsafe(`DROP TABLE IF EXISTS ${table}`);
    await sql.end();
    rmSync(directory, { recursive: true, force: true });
  });

  it('serializes real Drizzle startup on a clean database and preserves data on repeat', async () => {
    const database = `hd_migration_${crypto.randomUUID().replaceAll('-', '')}`;
    await sql.unsafe(`CREATE DATABASE ${database}`);
    const isolatedUrl = new URL(url!);
    isolatedUrl.pathname = `/${database}`;
    const isolated = postgres(isolatedUrl.toString(), { max: 1 });
    try {
      await Promise.all([runMigrations(isolatedUrl.toString()), runMigrations(isolatedUrl.toString())]);
      await isolated`INSERT INTO households (name) VALUES ('Preserved household')`;
      await runMigrations(isolatedUrl.toString());
      expect((await isolated`SELECT name FROM households`).map(row => row.name)).toEqual(['Preserved household']);
    } finally {
      await isolated.end();
      await sql.unsafe(`DROP DATABASE ${database}`);
    }
  }, 30_000);

  it('serializes two concurrent startup callers through the policy transaction', async () => {
    await Promise.all([runMigrations(url!, options), runMigrations(url!, options)]);
    const rows = await sql.unsafe(`SELECT attempt FROM ${table} ORDER BY attempt`);
    expect(rows.map(row => row.attempt)).toEqual([1, 2]);
  });

  it('rejects injected multi-connection pools before taking an unsafe session lock', async () => {
    const pool = postgres(url!, { max: 2 });
    try {
      await expect(runMigrations(pool, options)).rejects.toThrow('max: 1');
    } finally {
      await pool.end();
    }
  });

  it('rejects clients that can rotate the session between migration transactions', async () => {
    const rotating = postgres(url!, { max: 1, max_lifetime: 1 });
    try {
      await expect(runMigrations(rotating, options)).rejects.toThrow('max_lifetime: 0');
    } finally { await rotating.end(); }
  });

  it('releases its lock after a policy failure and leaves caller-owned clients usable', async () => {
    const badPath = join(directory, 'bad.sql');
    writeFileSync(badPath, 'SELECT 1 / 0');
    await expect(runMigrations(sql, { ...options, rlsSqlPath: badPath })).rejects.toThrow();
    const other = postgres(url!, { max: 1 });
    try {
      const [row] = await other`SELECT pg_try_advisory_lock(2147483647) AS acquired`;
      expect(row.acquired).toBe(true);
      await other`SELECT pg_advisory_unlock(2147483647)`;
      expect((await sql`SELECT 42 AS answer`)[0].answer).toBe(42);
    } finally {
      await other.end();
    }
  });

  it('fails startup if the advisory lock was lost before completion', async () => {
    const unlockPath = join(directory, 'unlock.sql');
    writeFileSync(unlockPath, 'SELECT pg_advisory_unlock(2147483647)');
    await expect(runMigrations(url!, { ...options, rlsSqlPath: unlockPath })).rejects.toThrow('lock was lost');
  });

  it('closes URL-owned connections on migration failure', async () => {
    const badPath = join(directory, 'bad-owned.sql');
    writeFileSync(badPath, 'SELECT 1 / 0');
    const ownedUrl = new URL(url!);
    const applicationName = `migration-cleanup-${crypto.randomUUID()}`;
    ownedUrl.searchParams.set('application_name', applicationName);
    await expect(runMigrations(ownedUrl.toString(), { ...options, rlsSqlPath: badPath })).rejects.toThrow();
    const [row] = await sql`SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name = ${applicationName}`;
    expect(row.count).toBe(0);
  });
});
