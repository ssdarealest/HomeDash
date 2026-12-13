import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { runMigrations } from '../src/migrate';

const databaseUrl = process.env.POSTGRES_TEST_URL ?? process.env.DATABASE_URL;
type Sql = ReturnType<typeof postgres>;
type Transaction = postgres.TransactionSql;
type Context = { householdId: string; memberId: string; userId: string; role?: string;
  patientMemberId?: string; actions?: string[]; expiresAt?: string };

describe.skipIf(!databaseUrl)('Allergy persistence migration (PostgreSQL)', () => {
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  let directory: string;
  let previous: string;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'homedash-allergy-upgrade-'));
    previous = join(directory, 'previous');
    mkdirSync(join(previous, 'meta'), { recursive: true });
    const source = join(__dirname, '../drizzle');
    const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 8);
    writeFileSync(join(previous, 'meta/_journal.json'), JSON.stringify(journal));
    for (const entry of journal.entries) copyFileSync(join(source, `${entry.tag}.sql`), join(previous, `${entry.tag}.sql`));
  });

  afterAll(async () => {
    await admin.end();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function isolated(work: (sql: Sql) => Promise<void>) {
    const database = `hd_allergy_upgrade_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin`CREATE DATABASE ${admin(database)}`;
    const url = new URL(databaseUrl!); url.pathname = `/${database}`;
    const sql = postgres(url.toString(), { max: 1, max_lifetime: 0, idle_timeout: 0, onnotice: () => {} });
    try { await work(sql); }
    finally {
      await sql.end();
      await admin`DROP DATABASE ${admin(database)}`;
    }
  }

  async function member(sql: Sql, householdId?: string, role = 'senior') {
    const home = householdId ? { id: householdId } : (await sql`INSERT INTO households(name) VALUES('Allergy home') RETURNING id`)[0];
    const [user] = await sql`INSERT INTO users(full_name) VALUES('Allergy member') RETURNING id`;
    const [person] = await sql`INSERT INTO household_members(household_id,user_id,role)
      VALUES(${home.id},${user.id},${role}) RETURNING id`;
    return { householdId: home.id as string, memberId: person.id as string, userId: user.id as string };
  }

  async function runtime<T>(sql: Sql, context: Context, work: (transaction: Transaction) => Promise<T>): Promise<T> {
    return await sql.begin(async transaction => {
      await transaction.unsafe('SET LOCAL ROLE homedash_runtime');
      await transaction`SELECT set_config('app.current_household_id',${context.householdId},true),
        set_config('app.current_member_id',${context.memberId},true),
        set_config('app.current_user_id',${context.userId},true),
        set_config('app.current_user_role',${context.role ?? 'caregiver_guest'},true),
        set_config('app.current_patient_member_id',${context.patientMemberId ?? ''},true),
        set_config('app.current_caregiver_actions',${JSON.stringify(context.actions ?? ['read'])},true),
        set_config('app.session_expires_at',${context.expiresAt ?? '2099-01-01T00:00:00Z'},true)`;
      return await work(transaction);
    }) as T;
  }

  const installedScope = (sql: Sql) => sql`SELECT conname FROM pg_constraint
    WHERE conrelid='public.medical_allergies'::regclass AND conname='allergy_member_household_scope'`;
  const allergyPolicies = (sql: Sql) => sql`SELECT polname,polcmd,polpermissive,
    pg_get_expr(polqual,polrelid) AS using_expression,pg_get_expr(polwithcheck,polrelid) AS check_expression
    FROM pg_policy WHERE polrelid='public.medical_allergies'::regclass ORDER BY polname`;

  it('preserves populated allergies, tombstones, and journal entries when upgrading repeatedly', async () => {
    await isolated(async sql => {
      await runMigrations(sql, { migrationsFolder: previous });
      const scope = await member(sql);
      await sql`INSERT INTO medical_allergies(household_id,member_id,allergen,severity,reaction_description,created_at,deleted_at)
        VALUES(${scope.householdId},${scope.memberId},'Peanuts','critical','Anaphylaxis','2026-12-01T08:15:00Z',NULL),
          (${scope.householdId},${scope.memberId},'Pollen','mild',NULL,'2026-12-02T08:15:00Z','2026-12-03T00:00:00Z'),
          (${scope.householdId},${scope.memberId},'Latex','moderate','Rash','2026-12-03T08:15:00Z',NULL)`;
      const before = await sql`SELECT * FROM medical_allergies ORDER BY id`;
      const journalBefore = await sql`SELECT * FROM sync_changes ORDER BY id`;
      await runMigrations(sql);
      await runMigrations(sql);
      expect(await sql`SELECT * FROM medical_allergies ORDER BY id`).toEqual(before);
      expect(await sql`SELECT * FROM sync_changes ORDER BY id`).toEqual(journalBefore);
      expect(await installedScope(sql)).toHaveLength(1);
    });
  }, 30_000);

  it('enforces same-household patient references for inserts and updates after clean installation', async () => {
    await isolated(async sql => {
      await runMigrations(sql);
      await runMigrations(sql);
      const scope = await member(sql);
      const other = await member(sql);
      await expect(sql`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${scope.householdId},${other.memberId},'Peanuts')`)
        .rejects.toMatchObject({ code: '23503', constraint_name: 'allergy_member_household_scope' });
      const [allergy] = await sql`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${scope.householdId},${scope.memberId},'Peanuts') RETURNING id,severity`;
      expect(allergy.severity).toBe('critical');
      await expect(sql`UPDATE medical_allergies SET member_id=${other.memberId} WHERE id=${allergy.id}`)
        .rejects.toMatchObject({ code: '23503', constraint_name: 'allergy_member_household_scope' });
      expect((await sql`SELECT member_id FROM medical_allergies WHERE id=${allergy.id}`)[0].member_id).toBe(scope.memberId);
    });
  }, 30_000);

  it('refuses inconsistent legacy scope atomically and permits retry after explicit repair', async () => {
    await isolated(async sql => {
      await runMigrations(sql, { migrationsFolder: previous });
      const scope = await member(sql);
      const other = await member(sql);
      const [allergy] = await sql`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${scope.householdId},${other.memberId},'Legacy allergen') RETURNING id`;
      const before = await sql`SELECT * FROM medical_allergies ORDER BY id`;
      const journalBefore = await sql`SELECT * FROM sync_changes ORDER BY id`;
      const migrationsBefore = await sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`;
      const policiesBefore = await allergyPolicies(sql);
      await expect(runMigrations(sql)).rejects.toThrow(/allerg|legacy|scope/i);
      expect(await installedScope(sql)).toHaveLength(0);
      expect(await allergyPolicies(sql)).toEqual(policiesBefore);
      expect(await sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`).toEqual(migrationsBefore);
      expect(await sql`SELECT * FROM medical_allergies ORDER BY id`).toEqual(before);
      expect(await sql`SELECT * FROM sync_changes ORDER BY id`).toEqual(journalBefore);
      await sql`UPDATE medical_allergies SET member_id=${scope.memberId} WHERE id=${allergy.id}`;
      await runMigrations(sql);
      expect(await installedScope(sql)).toHaveLength(1);
      expect((await sql`SELECT member_id FROM medical_allergies WHERE id=${allergy.id}`)[0].member_id).toBe(scope.memberId);
    });
  }, 30_000);

  it('allows a read caregiver only the current patient and rejects all guest writes and journal access', async () => {
    await isolated(async sql => {
      await runMigrations(sql);
      const patient = await member(sql);
      const sibling = await member(sql, patient.householdId);
      const guest = await member(sql, patient.householdId, 'caregiver_guest');
      const other = await member(sql);
      const [allergy] = await sql`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${patient.householdId},${patient.memberId},'Patient peanut') RETURNING id`;
      await sql`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${sibling.householdId},${sibling.memberId},'Sibling pollen'),
          (${guest.householdId},${guest.memberId},'Guest latex'),
          (${other.householdId},${other.memberId},'Other milk')`;
      await sql`INSERT INTO medical_allergies(household_id,member_id,allergen,deleted_at)
        VALUES(${patient.householdId},${patient.memberId},'Deleted patient allergy',now())`;
      const context = { ...guest, patientMemberId: patient.memberId, actions: ['read', 'record-vitals'] };
      expect(await runtime(sql, context, tx => tx`SELECT allergen FROM medical_allergies ORDER BY allergen`))
        .toEqual([{ allergen: 'Patient peanut' }]);
      expect(await runtime(sql, { ...context, actions: ['record-vitals'] }, tx => tx`SELECT id FROM medical_allergies`)).toEqual([]);
      expect(await runtime(sql, { ...context, patientMemberId: guest.memberId }, tx => tx`SELECT id FROM medical_allergies`)).toEqual([]);
      expect(await runtime(sql, { ...context, patientMemberId: other.memberId }, tx => tx`SELECT id FROM medical_allergies`)).toEqual([]);
      expect(await runtime(sql, { ...context, expiresAt: '2000-01-01T00:00:00Z' }, tx => tx`SELECT id FROM medical_allergies`)).toEqual([]);
      expect(await runtime(sql, { ...context, patientMemberId: '' }, tx => tx`SELECT id FROM medical_allergies`)).toEqual([]);
      const journalBefore = await sql`SELECT * FROM sync_changes ORDER BY id`;
      await expect(runtime(sql, context, tx => tx`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${patient.householdId},${patient.memberId},'Forbidden')`)).rejects.toMatchObject({ code: '42501' });
      expect(await runtime(sql, context, tx => tx`UPDATE medical_allergies SET allergen='Forbidden' WHERE id=${allergy.id} RETURNING id`)).toEqual([]);
      expect(await runtime(sql, context, tx => tx`DELETE FROM medical_allergies WHERE id=${allergy.id} RETURNING id`)).toEqual([]);
      expect(await runtime(sql, context, tx => tx`SELECT id FROM sync_changes`)).toEqual([]);
      expect(await sql`SELECT * FROM sync_changes ORDER BY id`).toEqual(journalBefore);
      expect((await sql`SELECT allergen FROM medical_allergies WHERE id=${allergy.id}`)[0].allergen).toBe('Patient peanut');
    });
  }, 30_000);

  it.each(['revoked', 'expired', 'guest'] as const)('hides allergies when the signed patient is %s', async invalid => {
    await isolated(async sql => {
      await runMigrations(sql);
      const patient = await member(sql);
      const guest = await member(sql, patient.householdId, 'caregiver_guest');
      await sql`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${patient.householdId},${patient.memberId},'Patient peanut')`;
      if (invalid === 'revoked') await sql`UPDATE household_members SET revoked_at=now() WHERE id=${patient.memberId}`;
      if (invalid === 'expired') await sql`UPDATE household_members SET valid_until=now()-interval '1 second' WHERE id=${patient.memberId}`;
      if (invalid === 'guest') await sql`UPDATE household_members SET role='caregiver_guest' WHERE id=${patient.memberId}`;
      expect(await runtime(sql, { ...guest, patientMemberId: patient.memberId }, tx => tx`SELECT id FROM medical_allergies`)).toEqual([]);
    });
  }, 30_000);

  it.each(['admin', 'senior', 'teen_child'])('preserves %s household CRUD and invoker CDC while denying other households', async role => {
    await isolated(async sql => {
      await runMigrations(sql);
      const actor = await member(sql, undefined, role);
      const patient = await member(sql, actor.householdId);
      const other = await member(sql);
      const [foreign] = await sql`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${other.householdId},${other.memberId},'Other milk') RETURNING id`;
      const context = { ...actor, role };
      const [allergy] = await runtime(sql, context, tx => tx`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${patient.householdId},${patient.memberId},'Peanut') RETURNING id`);
      expect(await runtime(sql, context, tx => tx`SELECT allergen FROM medical_allergies`)).toEqual([{ allergen: 'Peanut' }]);
      expect(await runtime(sql, context, tx => tx`UPDATE medical_allergies SET reaction_description='Rash' WHERE id=${allergy.id} RETURNING reaction_description`))
        .toEqual([{ reaction_description: 'Rash' }]);
      expect(await runtime(sql, context, tx => tx`UPDATE medical_allergies SET allergen='Forbidden' WHERE id=${foreign.id} RETURNING id`)).toEqual([]);
      expect(await runtime(sql, context, tx => tx`DELETE FROM medical_allergies WHERE id=${foreign.id} RETURNING id`)).toEqual([]);
      await expect(runtime(sql, context, tx => tx`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${other.householdId},${other.memberId},'Forbidden')`)).rejects.toMatchObject({ code: '42501' });
      expect(await runtime(sql, context, tx => tx`DELETE FROM medical_allergies WHERE id=${allergy.id} RETURNING id`)).toEqual([{ id: allergy.id }]);
      expect(await sql`SELECT operation,record_payload FROM sync_changes WHERE entity_id=${allergy.id} ORDER BY id`)
        .toEqual([{ operation: 'INSERT', record_payload: expect.objectContaining({ id: allergy.id, allergen: 'Peanut' }) },
          { operation: 'UPDATE', record_payload: expect.objectContaining({ id: allergy.id, reaction_description: 'Rash' }) },
          { operation: 'DELETE', record_payload: null }]);
      expect(await runtime(sql, { ...context, userId: '' }, tx => tx`SELECT id FROM medical_allergies`)).toEqual([]);
      await expect(runtime(sql, { ...context, expiresAt: '2000-01-01T00:00:00Z' }, tx => tx`INSERT INTO medical_allergies(household_id,member_id,allergen)
        VALUES(${patient.householdId},${patient.memberId},'Expired')`)).rejects.toMatchObject({ code: '42501' });
    });
  }, 30_000);
});
