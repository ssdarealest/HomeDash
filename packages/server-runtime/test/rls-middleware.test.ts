import { expect,it } from 'vitest';
import { Hono } from 'hono';
import { rlsContextMiddleware } from '../src/middleware/rls';

it('rejects unauthenticated requests before acquiring a database client',async()=>{
  const app=new Hono(); let acquired=false;
  app.use('*',rlsContextMiddleware(()=>{acquired=true;throw new Error('must not acquire');}));
  app.get('/',c=>c.json({ok:true}));
  expect((await app.request('/')).status).toBe(401);
  expect(acquired).toBe(false);
});
