import type { MiddlewareHandler } from 'hono';
import type { SessionPayload } from '../auth/jwt';

// An explicit capability boundary, followed by action/resource authorization in
// AuthorizedHealthService. A new route is denied until its scope is implemented.
const caregiverRoutes: ReadonlyArray<readonly [string, RegExp]> = [
  ['GET', /^\/(?:health|ready|openapi\.json)$/],
  ['GET', /^\/api\/v1\/auth\/me$/],
  ['POST', /^\/api\/v1\/auth\/(?:logout|refresh)$/],
  ['GET', /^\/api\/v1\/health\/(?:medications(?:\/logs)?|shifts|vitals(?:\/trends)?|allergies)$/],
  ['POST', /^\/api\/v1\/health\/medications\/[^/]+\/(?:take|snooze)$/],
  ['POST', /^\/api\/v1\/health\/vitals$/],
];

export function caregiverCapabilityBoundary(): MiddlewareHandler {
  return async (c, next) => {
    const session = c.get('session' as any) as SessionPayload | undefined;
    if (session?.role === 'caregiver_guest' && !caregiverRoutes.some(([method, path]) => method === c.req.method && path.test(c.req.path))) {
      return c.json({ error: 'Forbidden: action or resource is outside the session scope' }, 403);
    }
    await next();
  };
}
