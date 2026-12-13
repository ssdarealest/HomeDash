import type postgres from 'postgres';
import type { Context, MiddlewareHandler } from 'hono';
import { CaregiverHealthActionsSchema, UserRoleSchema } from '@homedash/protocol';
import type { SessionPayload } from '../auth/jwt';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const contextKey = 'homedashRlsTransaction';
interface ActiveTransaction { sql: postgres.TransactionSql; active: boolean }
export class InvalidRlsScopeError extends Error {
  constructor() { super('A current authenticated member scope is required'); }
}
function checkedScope(session: SessionPayload | undefined) {
  if (!session || !isUuid(session.householdId) || !isUuid(session.userId) ||
      !isUuid(session.memberId) || !UserRoleSchema.safeParse(session.role).success ||
      !Number.isSafeInteger(session.exp) || session.exp! <= Math.floor(Date.now()/1000) ||
      session.exp! > Math.floor(Date.now()/1000) + 3600 ||
      (session.patientMemberId !== undefined && !isUuid(session.patientMemberId)) ||
      (session.caregiverActions !== undefined && !CaregiverHealthActionsSchema.safeParse(session.caregiverActions).success)) throw new InvalidRlsScopeError();
  return { householdId: session.householdId, userId: session.userId, memberId: session.memberId!, role: session.role,
    exp: session.exp!, patientMemberId: session.patientMemberId, caregiverActions: session.caregiverActions ? [...session.caregiverActions] : undefined };
}
function checkDeadline(exp: number) {
  if (exp <= Math.floor(Date.now()/1000)) throw new InvalidRlsScopeError();
}

/** Caller supplies an already verified/current session, not arbitrary request fields.
 * All protected queries must use this callback's transaction; never the outer pool.
 * Await all work and do not retain the transaction or send external/streamed effects.
 * This binds trusted app context; it is not a PostgreSQL credential verifier.
 */
export async function withRlsTransaction<T>(pool: postgres.Sql, session: SessionPayload, work: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  const scope = checkedScope(session);
  const result = await pool.begin(async tx => {
    // Pool acquisition may have waited past the token deadline.
    checkDeadline(scope.exp);
    await tx`SELECT set_config('app.current_household_id',${scope.householdId},true),
      set_config('app.current_user_id',${scope.userId},true),set_config('app.current_user_role',${scope.role},true),
      set_config('app.current_member_id',${scope.memberId},true),set_config('app.current_patient_member_id',${scope.patientMemberId ?? ''},true),
      set_config('app.current_caregiver_actions',${JSON.stringify(scope.caregiverActions ?? [])},true),
      set_config('app.session_expires_at',${new Date(scope.exp*1000).toISOString()},true)`;
    checkDeadline(scope.exp);
    let value: T;
    try {
      value = await work(tx);
    } catch (error) {
      // A statement may fail its expiry RLS guard after waiting on a lock.
      // Report the expired session consistently after the transaction rolls back.
      checkDeadline(scope.exp);
      throw error;
    }
    checkDeadline(scope.exp);
    return value;
  });
  return result as T;
}

export function getRlsTransaction(context: Context): postgres.TransactionSql {
  const transaction = context.get(contextKey as any) as ActiveTransaction | undefined;
  if (!transaction?.active) throw new Error('No active RLS transaction for this request');
  return transaction.sql;
}
class HttpRollback extends Error {
  constructor(readonly response: Response) { super('HTTP request did not complete successfully'); }
}

/** Finite HTTP routes only: never install on SSE/streaming or long-lived routes.
 * Existing in-memory domain routes are deliberately not mounted on this boundary.
 */
export function rlsContextMiddleware(getDbClient: (c: Context) => postgres.Sql | Promise<postgres.Sql>): MiddlewareHandler {
  return async (c,next) => {
    try {
      const scope = checkedScope(c.get('session' as any) as SessionPayload | undefined);
      const pool = await getDbClient(c);
      await withRlsTransaction(pool,scope,async tx => {
        const active: ActiveTransaction = { sql: tx, active: true };
        c.set(contextKey as any,active);
        try {
          await next();
          if (c.error || c.res.status >= 400) {
            throw new HttpRollback(c.error && c.res.status < 400 ? c.json({error:'Request failed'},500) : c.res);
          }
        } finally {
          active.active = false;
          c.set(contextKey as any,undefined);
        }
      });
    } catch(error) {
      // Downstream may have finalized c.res already; Hono ignores a middleware
      // return value in that case. Replace it explicitly after the rollback.
      if (error instanceof HttpRollback) {
        c.res = error.response;
        return c.res;
      }
      if (error instanceof InvalidRlsScopeError) {
        c.res = c.json({error:error.message},401);
        return c.res;
      }
      throw error;
    }
  };
}
