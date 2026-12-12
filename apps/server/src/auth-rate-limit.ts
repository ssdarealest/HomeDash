import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { MiddlewareHandler } from 'hono';
import type { CacheClient } from '@homedash/server-runtime';

const exchangePaths = new Set([
  'passkey/bootstrap/options', 'passkey/bootstrap/verify',
  'passkey/login/options', 'passkey/login/verify',
  'passkey/register/options', 'passkey/register/verify', 'refresh', 'caregiver/consume',
].map(path => `/api/v1/auth/${path}`));

function peerIdentity(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const version = isIP(value);
  if (version === 4) return value;
  // Host-local scope identifiers are not valid URL syntax; the numeric IPv6
  // address alone is a conservative shared identity across local interfaces.
  if (version === 6) return new URL(`http://[${value.split('%')[0]}]/`).hostname;
  return 'unknown';
}

/** Socket identity comes only from the host fetch adapter. Forwarded headers
 * are intentionally untrusted; a reverse proxy shares one conservative budget.
 */
export function credentialExchangeRateLimit(cache: CacheClient, secret: string): MiddlewareHandler {
  const digest = (value: string) => createHmac('sha256', secret).update(value).digest('hex');
  const prefix = `homedash:auth-rate:v1:{${digest('deployment')}}`;
  return async (c, next) => {
    if (c.req.method !== 'POST' || !exchangePaths.has(c.req.path)) return next();
    c.header('Cache-Control', 'no-store');
    try {
      const peer = digest(`peer:${peerIdentity(c.env?.peerAddress)}`);
      const result = await cache.consumeRateLimit([
        { key: `${prefix}:global`, limit: 240, windowSeconds: 60 },
        { key: `${prefix}:peer:${peer}`, limit: 60, windowSeconds: 60 },
      ]);
      if (!result.allowed) {
        c.header('Retry-After', String(result.retryAfterSeconds));
        return c.json({ error: 'Too many authentication requests', retryAfterSeconds: result.retryAfterSeconds }, 429);
      }
    } catch {
      return c.json({ error: 'Authentication unavailable' }, 503);
    }
    await next();
  };
}
