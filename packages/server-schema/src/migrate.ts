import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

const moduleDir = dirname(fileURLToPath(import.meta.url));

export interface MigrationOptions {
  migrationsFolder?: string;
  rlsSqlPath?: string;
}

export async function runMigrations(
  databaseUrlOrClient: string | ReturnType<typeof postgres>,
  options?: MigrationOptions
): Promise<void> {
  const ownsClient = typeof databaseUrlOrClient === 'string';
  const sql = ownsClient
    ? postgres(databaseUrlOrClient, { max: 1, max_lifetime: 0, idle_timeout: 0 })
    : databaseUrlOrClient;

  // Session advisory locks require a dedicated, single-connection client.
  // Do not inject a shared runtime pool here: acquisition, migrations, and
  // unlock must use the same session without unrelated queries interleaving.
  if (sql.options.max !== 1) {
    throw new Error('Migrations require a dedicated PostgreSQL client with max: 1.');
  }

  if (sql.options.max_lifetime !== 0 || (sql.options.idle_timeout ?? 0) !== 0) {
    throw new Error('Migration clients require max_lifetime: 0 and idle_timeout: 0 to preserve the session lock.');
  }

  const migrationsFolder = options?.migrationsFolder || join(moduleDir, '../drizzle');
  const rlsPath = options?.rlsSqlPath || join(moduleDir, 'rls.sql');

  try {
    await sql`select pg_advisory_lock(2147483647)`;
    try {
      const db = drizzle(sql);
      if (existsSync(migrationsFolder)) {
        await migrate(db, { migrationsFolder });
      }
      if (existsSync(rlsPath)) {
        const rlsSql = readFileSync(rlsPath, 'utf-8');
        await sql.begin(async (transaction) => {
          await transaction.unsafe(rlsSql);
        });
      }
    } finally {
      const [result] = await sql`select pg_advisory_unlock(2147483647) as released`;
      if (!result?.released) throw new Error('Migration advisory lock was lost before completion.');
    }
  } finally {
    if (ownsClient) await sql.end();
  }
}

// Direct execution entrypoint
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('migrate.ts')) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('DATABASE_URL is required to run migrations.');
    process.exit(1);
  }
  runMigrations(dbUrl)
    .then(() => {
      console.log('Migrations and RLS policies applied successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
