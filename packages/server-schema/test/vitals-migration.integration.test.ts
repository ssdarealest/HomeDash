import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { runMigrations } from '../src/migrate';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('Vitals persistence migration (PostgreSQL)', () => {
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  let directory: string;
  let previous: string;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'homedash-vitals-upgrade-'));
    previous = join(directory, 'previous');
    mkdirSync(join(previous, 'meta'), { recursive: true });
    const source = join(__dirname, '../drizzle');
    const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 7);
    writeFileSync(join(previous, 'meta/_journal.json'), JSON.stringify(journal));
    for (const entry of journal.entries) copyFileSync(join(source, `${entry.tag}.sql`), join(previous, `${entry.tag}.sql`));
  });

  afterAll(async () => {
    await admin.end();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function isolated(work: (sql: ReturnType<typeof postgres>, url: string) => Promise<void>) {
    const database = `hd_vitals_upgrade_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin`CREATE DATABASE ${admin(database)}`;
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    const sql = postgres(url.toString(), { max: 1, max_lifetime: 0, idle_timeout: 0, onnotice: () => {} });
    try { await work(sql, url.toString()); }
    finally {
      await sql.end();
      await admin`DROP DATABASE ${admin(database)}`;
    }
  }

  async function patient(sql: ReturnType<typeof postgres>) {
    const [home] = await sql`INSERT INTO households(name) VALUES('Vitals upgrade home') RETURNING id`;
    const [user] = await sql`INSERT INTO users(full_name) VALUES('Vitals patient') RETURNING id`;
    const [member] = await sql`INSERT INTO household_members(household_id,user_id,role)
      VALUES(${home.id},${user.id},'senior') RETURNING id`;
    return { householdId: home.id, memberId: member.id };
  }

  const installedConstraints = (sql: ReturnType<typeof postgres>) => sql`
    SELECT conname FROM pg_constraint WHERE conrelid='public.vitals_logs'::regclass
      AND conname IN ('vitals_member_household_scope','vitals_primary_finite','vitals_secondary_finite') ORDER BY conname`;

  it('preserves populated vitals and tombstones while upgrading and repeating migration', async () => {
    await isolated(async (sql, url) => {
      await runMigrations(sql, { migrationsFolder: previous });
      const scope = await patient(sql);
      await sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,value_secondary,unit,notes,recorded_at,deleted_at)
        VALUES(${scope.householdId},${scope.memberId},'blood_pressure',123.45,67.89,'mmHg','Preserved history','2026-12-01T08:15:00Z',NULL),
              (${scope.householdId},${scope.memberId},'temperature',-12.34,NULL,'C',NULL,'2026-12-02T08:15:00Z','2026-12-03T00:00:00Z')`;
      const before = await sql`SELECT * FROM vitals_logs ORDER BY id`;
      const journalBefore = await sql`SELECT * FROM sync_changes ORDER BY id`;
      await runMigrations(sql);
      await runMigrations(sql);
      expect(await sql`SELECT * FROM vitals_logs ORDER BY id`).toEqual(before);
      expect(await sql`SELECT * FROM sync_changes ORDER BY id`).toEqual(journalBefore);
      expect(await installedConstraints(sql)).toHaveLength(3);

      await sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,unit)
        VALUES(${scope.householdId},${scope.memberId},'heart_rate',72,'bpm')`;
      expect(await sql`SELECT operation FROM sync_changes WHERE entity_table='vitals_logs' ORDER BY id`)
        .toEqual([{ operation: 'INSERT' }, { operation: 'INSERT' }, { operation: 'INSERT' }]);
    });
  }, 30_000);

  it('enforces household ownership and finite numeric values after clean installation', async () => {
    await isolated(async (sql, url) => {
      await runMigrations(sql);
      await runMigrations(sql);
      const scope = await patient(sql);
      const other = await patient(sql);
      await expect(sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,unit)
        VALUES(${scope.householdId},${other.memberId},'heart_rate',72,'bpm')`)
        .rejects.toMatchObject({ code: '23503', constraint_name: 'vitals_member_household_scope' });
      await expect(sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,unit)
        VALUES(${scope.householdId},${scope.memberId},'heart_rate','NaN','bpm')`)
        .rejects.toMatchObject({ code: '23514', constraint_name: 'vitals_primary_finite' });
      await expect(sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,value_secondary,unit)
        VALUES(${scope.householdId},${scope.memberId},'blood_pressure',120,'NaN','mmHg')`)
        .rejects.toMatchObject({ code: '23514', constraint_name: 'vitals_secondary_finite' });
      await expect(sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,unit)
        VALUES(${scope.householdId},${scope.memberId},'heart_rate',10000,'bpm')`)
        .rejects.toMatchObject({ code: '22003' });
      await expect(sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,value_secondary,unit)
        VALUES(${scope.householdId},${scope.memberId},'blood_pressure',120,-10000,'mmHg')`)
        .rejects.toMatchObject({ code: '22003' });
      await sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,value_secondary,unit)
        VALUES(${scope.householdId},${scope.memberId},'temperature',-9999.99,9999.99,'C')`;
      expect((await sql`SELECT value_primary::text,value_secondary::text FROM vitals_logs`)[0])
        .toEqual({ value_primary: '-9999.99', value_secondary: '9999.99' });
    });
  }, 30_000);

  it.each(['cross-household', 'primary NaN', 'secondary NaN'] as const)('rejects legacy %s without partial migration or data loss', async invalid => {
    await isolated(async (sql, url) => {
      await runMigrations(sql, { migrationsFolder: previous });
      const scope = await patient(sql);
      const other = await patient(sql);
      const [vital] = await sql`INSERT INTO vitals_logs(household_id,member_id,vital_type,value_primary,value_secondary,unit)
        VALUES(${scope.householdId},${invalid === 'cross-household' ? other.memberId : scope.memberId},'blood_pressure',
          ${invalid === 'primary NaN' ? 'NaN' : '120'},${invalid === 'secondary NaN' ? 'NaN' : '80'},'mmHg') RETURNING id`;
      const before = await sql`SELECT * FROM vitals_logs WHERE id=${vital.id}`;
      const journalBefore = await sql`SELECT * FROM sync_changes ORDER BY id`;
      const migrationBefore = await sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`;
      await expect(runMigrations(sql)).rejects.toThrow(/vitals|legacy|finite|household/i);
      expect(await installedConstraints(sql)).toHaveLength(0);
      expect(await sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`).toEqual(migrationBefore);
      expect(await sql`SELECT * FROM vitals_logs WHERE id=${vital.id}`).toEqual(before);
      expect(await sql`SELECT * FROM sync_changes ORDER BY id`).toEqual(journalBefore);

      await sql`UPDATE vitals_logs SET member_id=${scope.memberId},value_primary=120,value_secondary=80 WHERE id=${vital.id}`;
      await runMigrations(sql);
      expect(await installedConstraints(sql)).toHaveLength(3);
      expect((await sql`SELECT member_id,value_primary::text,value_secondary::text FROM vitals_logs WHERE id=${vital.id}`)[0])
        .toEqual({ member_id: scope.memberId, value_primary: '120.00', value_secondary: '80.00' });
    });
  }, 30_000);
});
