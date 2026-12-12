import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { Hono } from 'hono';
import * as runtime from '@homedash/server-runtime';
import { runMigrations } from '@homedash/server-schema/migrate';

const databaseUrl = process.env.DATABASE_URL;
describe.skipIf(!databaseUrl)('Transaction-bound RLS with a non-owner login', () => {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const database = `hd_rls_${suffix}`;
  const role = `hd_rls_app_${suffix}`;
  let admin: ReturnType<typeof postgres>;
  let owner: ReturnType<typeof postgres>;
  let pool: ReturnType<typeof postgres>;
  let ownerUrl: string;
  let appUrl: string;
  let homes: string[];
  let members: string[];
  let users: string[];
  let items: string[];
  const protectedTables = ['households','household_modules','household_members','finance_accounts','finance_transactions','utility_bills','medications','medication_logs','caregiver_shifts','vitals_logs','medical_allergies','household_vault_keys','vault_items','vault_escrow_shares','break_glass_requests','asset_renewals','home_wiki_cards','grocery_items','meal_plans','chores','sync_changes','audit_logs'];
  const session = (index = 0) => ({ householdId: homes[index], memberId: members[index], userId: users[index], role: 'admin' as const, exp: Math.floor(Date.now()/1000)+900 });
  const scoped = async <T>(scope: runtime.SessionPayload, work: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
    expect(runtime.withRlsTransaction).toBeTypeOf('function');
    return runtime.withRlsTransaction(pool, scope, work);
  };
  const rawScope = async <T>(scope: runtime.SessionPayload, work: (tx: postgres.TransactionSql) => Promise<T>) => pool.begin(async tx => {
    await tx`SELECT set_config('app.current_household_id',${scope.householdId},true),set_config('app.current_user_id',${scope.userId},true),set_config('app.current_user_role',${scope.role},true),set_config('app.current_member_id',${scope.memberId ?? ''},true),set_config('app.session_expires_at',${new Date(scope.exp!*1000).toISOString()},true)`;
    return work(tx);
  });
  beforeAll(async () => {
    admin = postgres(databaseUrl!, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(databaseUrl!); url.pathname = `/${database}`; ownerUrl = url.toString();
    await runMigrations(ownerUrl);
    owner = postgres(ownerUrl, { max: 1 });
    const password = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
    await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
    await owner.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await owner.unsafe(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${protectedTables.join(',')} TO ${role}`);
    await owner.unsafe(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    url.username = role; url.password = password;
    appUrl=url.toString();
    pool = postgres(appUrl, { max: 2 });
    const [identity] = await pool`SELECT current_user AS name, rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;
    expect(identity).toMatchObject({ name: role, rolsuper: false, rolbypassrls: false });
  }, 30_000);
  beforeEach(async () => {
    // Isolated fixture reset: row DELETE triggers cannot journal a cascaded, already-deleted household.
    await owner`TRUNCATE households, users CASCADE`;
    homes=[]; members=[]; users=[]; items=[];
    for (const name of ['First','Second']) {
      const [home] = await owner`INSERT INTO households(name) VALUES(${name}) RETURNING id`;
      const [user] = await owner`INSERT INTO users(full_name) VALUES(${name}) RETURNING id`;
      const [member] = await owner`INSERT INTO household_members(household_id,user_id,role) VALUES(${home.id},${user.id},'admin') RETURNING id`;
      const [item] = await owner`INSERT INTO grocery_items(household_id,name) VALUES(${home.id},${name}) RETURNING id`;
      await owner`INSERT INTO medications(household_id,patient_member_id,name,dosage,schedule_cron) VALUES(${home.id},${member.id},${name},'1','*')`;
      homes.push(home.id); users.push(user.id); members.push(member.id); items.push(item.id);
    }
  });
  afterAll(async () => {
    await pool?.end(); await owner?.end();
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });

  it('does not reset installed policies on a repeat startup migration', async () => {
    const [original] = await owner`SELECT pg_get_expr(polqual,polrelid) AS expression FROM pg_policy WHERE polname='household_access' AND polrelid='households'::regclass`;
    await owner`ALTER POLICY household_access ON households USING(false)`;
    try {
      expect(await rawScope(session(),tx=>tx`SELECT id FROM households`)).toHaveLength(0);
      await runMigrations(ownerUrl);
      expect(await rawScope(session(),tx=>tx`SELECT id FROM households`)).toHaveLength(0);
    } finally { await owner.unsafe(`ALTER POLICY household_access ON households USING(${original.expression})`); }
  });

  it.each(['caregiver_guest','unknown'])('denies %s even when older permissive policies would admit household rows', async roleName => {
    const scope = { ...session(), role: roleName as runtime.SessionPayload['role'] };
    await rawScope(scope,async tx => {
      for (const table of protectedTables) expect(await tx.unsafe(`SELECT * FROM ${table}`),table).toHaveLength(0);
    });
    await expect(rawScope(scope,tx=>tx`INSERT INTO grocery_items(household_id,name) VALUES(${homes[0]},'Denied')`)).rejects.toMatchObject({ code: '42501' });
  });

  it('scopes queries and writes to the callback connection and commits valid changes', async () => {
    await scoped(session(),async tx => {
      const [context] = await tx`SELECT current_user AS name,current_setting('app.current_household_id') AS home, pg_backend_pid() AS pid`;
      expect(context).toMatchObject({ name: role,home: homes[0] });
      expect((await tx`SELECT id FROM grocery_items`).map(row=>row.id)).toEqual([items[0]]);
      await tx`UPDATE grocery_items SET name='Updated' WHERE id=${items[0]}`;
      await tx`INSERT INTO grocery_items(household_id,name) VALUES(${homes[0]},'Created')`;
      expect((await tx`DELETE FROM grocery_items WHERE id=${items[1]} RETURNING id`)).toHaveLength(0);
    });
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('Updated');
    expect(await pool`SELECT id FROM grocery_items`).toHaveLength(0);
  });

  it('rejects cross-household insert and row moves through WITH CHECK', async () => {
    await expect(scoped(session(),tx=>tx`INSERT INTO grocery_items(household_id,name) VALUES(${homes[1]},'Foreign')`)).rejects.toMatchObject({ code: '42501' });
    await expect(scoped(session(),tx=>tx`UPDATE grocery_items SET household_id=${homes[1]} WHERE id=${items[0]}`)).rejects.toMatchObject({ code: '42501' });
    expect((await owner`SELECT household_id FROM grocery_items WHERE id=${items[0]}`)[0].household_id).toBe(homes[0]);
  });

  it('rolls back errors and clears scope before the pooled connection is reused', async () => {
    await expect(scoped(session(),async tx=>{
      await tx`UPDATE grocery_items SET name='Rolled back' WHERE id=${items[0]}`;
      throw new Error('operation rejected');
    })).rejects.toThrow('operation rejected');
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('First');
    expect(await pool`SELECT id FROM grocery_items`).toHaveLength(0);
    expect((await scoped(session(1),tx=>tx`SELECT id FROM grocery_items`)).map(row=>row.id)).toEqual([items[1]]);
  });

  it('isolates concurrent household scopes on a multi-connection pool', async () => {
    const results = await Promise.all(Array.from({length:12},(_,i)=>scoped(session(i%2),async tx=>{
      await tx`SELECT pg_sleep(0.005)`;
      return (await tx`SELECT household_id FROM grocery_items`).map(row=>row.household_id);
    })));
    for(let i=0;i<results.length;i++) expect(results[i]).toEqual([homes[i%2]]);
    expect(await pool`SELECT id FROM grocery_items`).toHaveLength(0);
  });

  it('rejects expired or malformed session scope before invoking application work', async () => {
    expect(runtime.withRlsTransaction).toBeTypeOf('function');
    for(const overrides of [{exp:0},{memberId:undefined},{userId:"bad'); SELECT 1; --"},{role:'unknown'},{userId:[users[0]]},{memberId:[members[0]]}]) {
      let called=false;
      await expect(scoped({...session(),...overrides} as runtime.SessionPayload,async()=>{called=true;})).rejects.toThrow();
      expect(called).toBe(false);
    }
  });

  it('keeps a finite HTTP handler on the active transaction and rolls back HTTP errors', async () => {
    expect(runtime.getRlsTransaction).toBeTypeOf('function');
    const app=new Hono();
    app.use('*',async(c,next)=>{c.set('session' as any,session()); await next();});
    app.use('*',runtime.rlsContextMiddleware(()=>pool));
    let savedContext: Parameters<typeof runtime.getRlsTransaction>[0];
    app.post('/write/:status',async c=>{
      savedContext=c;
      const tx=runtime.getRlsTransaction(c);
      await tx`UPDATE grocery_items SET name='HTTP' WHERE id=${items[0]}`;
      return c.req.param('status')==='ok' ? c.json({ok:true}) : c.json({error:'Rejected'},409);
    });
    expect((await app.request('/write/error',{method:'POST'})).status).toBe(409);
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('First');
    expect((await app.request('/write/ok',{method:'POST'})).status).toBe(200);
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('HTTP');
    expect(()=>runtime.getRlsTransaction(savedContext!)).toThrow();
  });
  it('denies missing identity context and expired SQL deadlines under the non-owner role', async () => {
    expect(await pool`SELECT id FROM grocery_items`).toHaveLength(0);
    await rawScope({...session(),exp:1},async tx=>{
      expect(await tx`SELECT id FROM grocery_items`).toHaveLength(0);
    });
    await expect(rawScope({...session(),exp:1},tx=>tx`INSERT INTO grocery_items(household_id,name) VALUES(${homes[0]},'Expired')`)).rejects.toMatchObject({code:'42501'});
  });

  it('rolls back when the session expires during callback work and denies subsequent SQL reads', async () => {
    await expect(scoped({...session(),exp:Math.floor(Date.now()/1000)+2},async tx=>{
      await tx`UPDATE grocery_items SET name='Expired write' WHERE id=${items[0]}`;
      await tx`SELECT pg_sleep(2.1)`;
      expect(await tx`SELECT id FROM grocery_items`).toHaveLength(0);
    })).rejects.toBeInstanceOf(runtime.InvalidRlsScopeError);
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('First');
  });

  it('rechecks expiry after waiting for a pooled connection', async () => {
    let release!:()=>void; const gate=new Promise<void>(resolve=>{release=resolve;});
    let ready!:()=>void; const acquired=new Promise<void>(resolve=>{ready=resolve;}); let count=0;
    const holders=[0,1].map(()=>pool.begin(async tx=>{await tx`SELECT 1`;if(++count===2)ready();await gate;}));
    await acquired;
    let called=false;
    const waiting=scoped({...session(),exp:Math.floor(Date.now()/1000)+1},async()=>{called=true;});
    const denied=expect(waiting).rejects.toBeInstanceOf(runtime.InvalidRlsScopeError);
    try { await new Promise(resolve=>setTimeout(resolve,1100)); } finally { release(); }
    await Promise.all(holders); await denied;
    expect(called).toBe(false);
  });

  it('rolls back thrown HTTP-handler errors even when Hono handles the exception', async () => {
    const app=new Hono();
    app.onError((_error,c)=>c.json({error:'Expected failure'},500));
    app.use('*',async(c,next)=>{c.set('session' as any,session());await next();});
    app.use('*',runtime.rlsContextMiddleware(()=>pool));
    app.post('/',async c=>{const tx=runtime.getRlsTransaction(c);await tx`UPDATE grocery_items SET name='Failed HTTP' WHERE id=${items[0]}`;throw new Error('reject');});
    expect((await app.request('/',{method:'POST'})).status).toBe(500);
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('First');
    expect(await pool`SELECT id FROM grocery_items`).toHaveLength(0);
  });

  it('replaces an already-finalized HTTP success when the session expires before commit', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('session' as any, { ...session(), exp: Math.floor(Date.now() / 1000) + 1 });
      await next();
    });
    app.use('*', runtime.rlsContextMiddleware(() => pool));
    app.post('/', async c => {
      const tx = runtime.getRlsTransaction(c);
      await tx`UPDATE grocery_items SET name='Expired HTTP' WHERE id=${items[0]}`;
      await tx`SELECT pg_sleep(1.1)`;
      return c.json({ saved: true }, 201);
    });
    const response = await app.request('/', { method: 'POST' });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'A current authenticated member scope is required' });
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('First');
    expect(await pool`SELECT id FROM grocery_items`).toHaveLength(0);
  });

  it('replaces a success status supplied by an error handler when database work rolls back', async () => {
    const app = new Hono();
    app.onError((_error, c) => c.json({ saved: true }, 200));
    app.use('*', async (c, next) => { c.set('session' as any, session()); await next(); });
    app.use('*', runtime.rlsContextMiddleware(() => pool));
    app.post('/', async c => {
      await runtime.getRlsTransaction(c)`UPDATE grocery_items SET name='Rejected HTTP' WHERE id=${items[0]}`;
      throw new Error('Expected rejection');
    });
    const response = await app.request('/', { method: 'POST' });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Request failed' });
    expect((await owner`SELECT name FROM grocery_items WHERE id=${items[0]}`)[0].name).toBe('First');
  });

  it('upgrades a populated database with legacy policies and preserves domain rows', async () => {
    const upgradedDatabase=`hd_rls_upgrade_${suffix}`;
    const directory=mkdtempSync(join(tmpdir(),'hd-legacy-rls-'));
    const upgradeUrl=new URL(ownerUrl);upgradeUrl.pathname=`/${upgradedDatabase}`;
    let target:ReturnType<typeof postgres>|undefined;
    let client:ReturnType<typeof postgres>|undefined;
    await admin.unsafe(`CREATE DATABASE ${upgradedDatabase}`);
    try {
      mkdirSync(join(directory,'meta'));
      const source=join(__dirname,'../../../packages/server-schema/drizzle');
      const journal=JSON.parse(readFileSync(join(source,'meta/_journal.json'),'utf8'));
      journal.entries=journal.entries.filter((entry:{idx:number})=>entry.idx<=2);
      writeFileSync(join(directory,'meta/_journal.json'),JSON.stringify(journal));
      for(const entry of journal.entries)copyFileSync(join(source,`${entry.tag}.sql`),join(directory,`${entry.tag}.sql`));
      await runMigrations(upgradeUrl.toString(),{migrationsFolder:directory,rlsSqlPath:join(source,'../test/fixtures/pre-versioned-rls.sql')});
      target=postgres(upgradeUrl.toString(),{max:1});
      const [home]=await target`INSERT INTO households(name) VALUES('Existing') RETURNING id`;
      const [item]=await target`INSERT INTO grocery_items(household_id,name) VALUES(${home.id},'Preserved') RETURNING id`;
      await target.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await target.unsafe(`GRANT SELECT ON grocery_items TO ${role}`);
      const clientUrl=new URL(appUrl);clientUrl.pathname=`/${upgradedDatabase}`;
      client=postgres(clientUrl.toString(),{max:1});
      const scope={...session(),householdId:home.id,role:'caregiver_guest' as const};
      const read=()=>runtime.withRlsTransaction(client!,scope,tx=>tx`SELECT id FROM grocery_items`);
      expect((await read()).map(row=>row.id)).toEqual([item.id]);
      await runMigrations(upgradeUrl.toString());
      expect(await read()).toHaveLength(0);
      expect((await target`SELECT id,name FROM grocery_items`)[0]).toMatchObject({id:item.id,name:'Preserved'});
    } finally {
      await client?.end();await target?.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${upgradedDatabase}`);
      rmSync(directory,{recursive:true,force:true});
    }
  },30_000);
});
