import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { runMigrations } from '../src/migrate';

const url = process.env.DATABASE_URL;
describe.skipIf(!url)('migration advisory lock (PostgreSQL)', () => {
  let directory: string;
  const table = `migration_lock_${crypto.randomUUID().replaceAll('-', '')}`;
  const sql = postgres(url!, { max: 1, max_lifetime: 0, idle_timeout: 0 });
  let options: { migrationsFolder: null; rlsSqlPath: string };

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'homedash-migrations-'));
    options = { migrationsFolder: null, rlsSqlPath: join(directory, 'rls.sql') };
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

  it('upgrades populated identity data and enforces composite session ownership', async () => {
    const database = `hd_upgrade_${crypto.randomUUID().replaceAll('-', '')}`;
    await sql.unsafe(`CREATE DATABASE ${database}`);
    const upgradedUrl = new URL(url!); upgradedUrl.pathname = `/${database}`;
    const target = postgres(upgradedUrl.toString(), { max: 1 });
    try {
      const legacy = join(directory, 'legacy');
      mkdirSync(join(legacy, 'meta'), { recursive: true });
      const source = join(__dirname, '../drizzle');
      const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8'));
      journal.entries = journal.entries.slice(0, 1);
      writeFileSync(join(legacy, 'meta/_journal.json'), JSON.stringify(journal));
      copyFileSync(join(source, `${journal.entries[0].tag}.sql`), join(legacy, `${journal.entries[0].tag}.sql`));
      await runMigrations(upgradedUrl.toString(), { migrationsFolder: legacy });
      const [home] = await target`INSERT INTO households (name) VALUES ('Preserved home') RETURNING id`;
      const [person] = await target`INSERT INTO users (full_name) VALUES ('Preserved member') RETURNING id`;
      const [member] = await target`INSERT INTO household_members (household_id, user_id, role) VALUES (${home.id}, ${person.id}, 'admin') RETURNING id`;
      await runMigrations(upgradedUrl.toString());
      expect((await target`SELECT id, full_name FROM users`)[0]).toMatchObject({ id: person.id, full_name: 'Preserved member' });
      expect((await target`SELECT id, revoked_at FROM household_members`)[0]).toMatchObject({ id: member.id, revoked_at: null });
      await target`INSERT INTO auth_credentials (id, user_id, public_key, device_type, backed_up) VALUES ('fixture-key', ${person.id}, 'fixture-public-key', 'singleDevice', false)`;
      const [other] = await target`INSERT INTO households (name) VALUES ('Other home') RETURNING id`;
      await expect(target`INSERT INTO auth_sessions (user_id, household_id, member_id, credential_id, refresh_hash, expires_at)
        VALUES (${person.id}, ${other.id}, ${member.id}, 'fixture-key', 'fixture-hash', now() + interval '1 hour')`).rejects.toMatchObject({ code: '23503' });
    } finally {
      await target.end();
      await sql.unsafe(`DROP DATABASE ${database}`);
    }
  }, 30_000);

  it('preserves legacy account balances and verified chore rewards when upgrading to the finance ledger', async () => {
    const database = `hd_ledger_upgrade_${crypto.randomUUID().replaceAll('-', '')}`;
    await sql.unsafe(`CREATE DATABASE ${database}`);
    const upgradedUrl = new URL(url!); upgradedUrl.pathname = `/${database}`;
    const target = postgres(upgradedUrl.toString(), { max: 1 });
    try {
      const prior = join(directory, 'prior-ledger');
      mkdirSync(join(prior, 'meta'), { recursive: true });
      const source = join(__dirname, '../drizzle');
      const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8'));
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 6);
      writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify(journal));
      for (const entry of journal.entries) {
        copyFileSync(join(source, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
      }
      await runMigrations(upgradedUrl.toString(), { migrationsFolder: prior });

      const [home] = await target`INSERT INTO households (name) VALUES ('Ledger upgrade home') RETURNING id`;
      const [person] = await target`INSERT INTO users (full_name) VALUES ('Ledger upgrade member') RETURNING id`;
      const [member] = await target`INSERT INTO household_members (household_id,user_id,role)
        VALUES (${home.id},${person.id},'admin') RETURNING id`;
      const [account] = await target`INSERT INTO finance_accounts (household_id,name,balance_cents,owner_member_id)
        VALUES (${home.id},'Existing checking',500,${member.id}) RETURNING id`;
      await target`INSERT INTO finance_transactions (household_id,account_id,amount_cents,transaction_type,category)
        VALUES (${home.id},${account.id},100,'income','Historical income'),
               (${home.id},${account.id},-30,'expense','Legacy signed expense'),
               (${home.id},${account.id},250,'transfer','Legacy unpaired transfer')`;
      const [chore] = await target`INSERT INTO chores (household_id,title,assigned_member_id,allowance_cents,
          is_completed,verified_by_admin,updated_at)
        VALUES (${home.id},'Existing verified chore',${member.id},250,true,true,'2026-12-01T10:00:00Z') RETURNING id`;

      await runMigrations(upgradedUrl.toString());

      expect((await target`SELECT balance_cents::text,opening_balance_cents::text FROM finance_accounts WHERE id=${account.id}`)[0])
        .toEqual({ balance_cents: '500', opening_balance_cents: '370' });
      expect((await target`SELECT rewarded_at FROM chores WHERE id=${chore.id}`)[0].rewarded_at)
        .toEqual(new Date('2026-12-01T10:00:00.000Z'));
      expect((await target`SELECT target_account_id FROM finance_transactions WHERE transaction_type='transfer'`)[0].target_account_id).toBeNull();
      await expect(target`INSERT INTO finance_transactions (household_id,account_id,amount_cents,transaction_type,category)
        VALUES (${home.id},${account.id},-1,'expense','Rejected negative')`).rejects.toMatchObject({ code: '23514' });

      await target`INSERT INTO finance_transactions (household_id,account_id,amount_cents,transaction_type,category,idempotency_key,request_hash)
        VALUES (${home.id},${account.id},25,'income','Retry command','upgrade-command',${'a'.repeat(64)})`;
      await expect(target`INSERT INTO finance_transactions (household_id,account_id,amount_cents,transaction_type,category,idempotency_key,request_hash)
        VALUES (${home.id},${account.id},25,'income','Retry command','upgrade-command',${'a'.repeat(64)})`)
        .rejects.toMatchObject({ code: '23505', constraint_name: 'finance_transaction_command' });
      const [otherHome] = await target`INSERT INTO households (name) VALUES ('Independent ledger home') RETURNING id`;
      const [otherAccount] = await target`INSERT INTO finance_accounts (household_id,name)
        VALUES (${otherHome.id},'Independent checking') RETURNING id`;
      await target`INSERT INTO finance_transactions (household_id,account_id,amount_cents,transaction_type,category,idempotency_key,request_hash)
        VALUES (${otherHome.id},${otherAccount.id},25,'income','Independent retry command','upgrade-command',${'a'.repeat(64)})`;
      expect((await target`SELECT count(*)::int AS count FROM finance_transactions WHERE idempotency_key='upgrade-command'`)[0].count)
        .toBe(2);
    } finally {
      await target.end();
      await sql.unsafe(`DROP DATABASE ${database}`);
    }
  }, 30_000);

  it('preserves existing passkey credentials and sessions when adding caregiver persistence', async () => {
    const database = `hd_auth_upgrade_${crypto.randomUUID().replaceAll('-', '')}`;
    await sql.unsafe(`CREATE DATABASE ${database}`);
    const upgradedUrl = new URL(url!); upgradedUrl.pathname = `/${database}`;
    const target = postgres(upgradedUrl.toString(), { max: 1 });
    try {
      const prior = join(directory, 'prior-auth'); mkdirSync(join(prior, 'meta'), { recursive: true });
      const source = join(__dirname, '../drizzle');
      const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8'));
      // Pin the pre-caregiver release; later policy-only migrations must not
      // silently change what this populated upgrade fixture represents.
      journal.entries = journal.entries.filter((entry: {idx:number}) => entry.idx <= 1);
      writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify(journal));
      for (const entry of journal.entries) copyFileSync(join(source, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
      await runMigrations(upgradedUrl.toString(), { migrationsFolder: prior });
      const [home] = await target`INSERT INTO households (name) VALUES ('Preserved passkey home') RETURNING id`;
      const [person] = await target`INSERT INTO users (full_name) VALUES ('Preserved account') RETURNING id`;
      const [member] = await target`INSERT INTO household_members (household_id,user_id,role) VALUES (${home.id},${person.id},'admin') RETURNING id`;
      await target`INSERT INTO auth_credentials (id,user_id,public_key,counter,device_type,backed_up) VALUES ('preserved-key',${person.id},'public-fixture',17,'singleDevice',false)`;
      const [session] = await target`INSERT INTO auth_sessions (user_id,household_id,member_id,credential_id,refresh_hash,expires_at)
        VALUES (${person.id},${home.id},${member.id},'preserved-key',${'a'.repeat(64)},now()+interval '1 hour') RETURNING id`;
      await runMigrations(upgradedUrl.toString());
      expect((await target`SELECT id,user_id,household_id,refresh_hash FROM auth_sessions`)[0]).toMatchObject({ id: session.id, user_id: person.id, household_id: home.id, refresh_hash: 'a'.repeat(64) });
      expect(Number((await target`SELECT counter FROM auth_credentials WHERE id='preserved-key'`)[0].counter)).toBe(17);
      await target`INSERT INTO caregiver_invitations (token_hash,household_id,patient_member_id,inviter_member_id,caregiver_name,expires_at)
        VALUES (${'b'.repeat(64)},${home.id},${member.id},${member.id},'New caregiver',now()+interval '1 hour')`;
      await runMigrations(upgradedUrl.toString());
      expect((await target`SELECT count(*)::int AS count FROM caregiver_invitations`)[0].count).toBe(1);
    } finally {
      await target.end(); await sql.unsafe(`DROP DATABASE ${database}`);
    }
  }, 30_000);

  it.each(['missing','empty'])('fails closed when required migration metadata is %s', async state => {
    const folder=join(directory,`required-${state}`);
    if(state==='empty')mkdirSync(folder);
    await expect(runMigrations(url!,{migrationsFolder:folder})).rejects.toThrow(/migration|journal|metadata/i);
  });

  it('requires an existing explicit SQL file for standalone migration fixtures', async () => {
    await expect(runMigrations(url!, { migrationsFolder: null })).rejects.toThrow('requires an explicit SQL file');
    await expect(runMigrations(url!, { migrationsFolder: null, rlsSqlPath: join(directory, 'missing.sql') })).rejects.toThrow('SQL is missing');
  });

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
