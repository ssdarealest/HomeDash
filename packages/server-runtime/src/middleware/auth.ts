import type { CacheClient } from '../cache/valkey';
import type { MiddlewareHandler } from 'hono';
import { verifySessionJwt, type SessionPayload } from '../auth/jwt';

export async function isSessionActive(session: SessionPayload, cache?: CacheClient): Promise<boolean> {
  if (!session.exp || session.exp * 1000 <= Date.now()) return false;
  if (!cache) return !session.grantId;
  if (await cache.get(`revoked:session:${session.jti}`)) return false;
  if (session.grantId && !await cache.get(`auth:grant:${session.grantId}`)) return false;
  return session.exp * 1000 > Date.now();
}

export function authMiddleware(jwtSecret: string, cache?: CacheClient): MiddlewareHandler {
  return async (c, next) => {
    const token = c.req.header('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];

    if (!token) {
      return c.json({ error: 'Missing or malformed authorization header' }, 401);
    }

    const session = await verifySessionJwt(token, jwtSecret);
    const sessionCache = cache ?? c.get('authCache' as any) as CacheClient | undefined;
    if (!session || !await isSessionActive(session, sessionCache)) {
      return c.json({ error: 'Invalid or expired session token' }, 401);
    }

    c.set('session' as any, session);
    await next();
  };
}
