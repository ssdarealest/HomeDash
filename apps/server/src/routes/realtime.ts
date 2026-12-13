import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { verifySessionToken, isSessionActive, canAccessHouseholdChannel, type CacheClient, type SessionAuthority, type SyncPubSub } from '@homedash/server-runtime';

export interface RealtimeRouterOptions {
  pubsub: SyncPubSub;
  jwtSecret: string;
  authCache?: CacheClient;
  sessionAuthority?: SessionAuthority;
}

export function createRealtimeRouter(opts: RealtimeRouterOptions) {
  const router = new Hono();
  const { pubsub, jwtSecret, authCache, sessionAuthority } = opts;

  // GET /realtime/stream
  router.get('/stream', async (c) => {
    const token = c.req.header('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];

    if (!token) {
      return c.json({ error: 'Unauthorized: missing session token' }, 401);
    }

    const payload = await verifySessionToken(token, jwtSecret);
    if (!payload || !await isSessionActive(payload, authCache, sessionAuthority)) {
      return c.json({ error: 'Unauthorized: invalid or expired session token' }, 401);
    }

    if (!canAccessHouseholdChannel(payload.role)) {
      return c.json({ error: 'Forbidden: action or resource is outside the session scope' }, 403);
    }

    const householdId = payload.householdId;

    return streamSSE(c, async (stream) => {
      let unsubscribe: (() => void) | undefined;
      try {
        // Initial handshake confirmation
        await stream.writeSSE({
          event: 'connected',
          data: JSON.stringify({
            householdId,
            userId: payload.userId,
            timestamp: new Date().toISOString(),
          }),
        });

        // Subscribe to real-time sync invalidations for this household
        unsubscribe = pubsub.subscribe(householdId, async (event) => {
          try {
            if (!await isSessionActive(payload, authCache, sessionAuthority)) {
              unsubscribe?.();
              await stream.close();
              return;
            }
            await stream.writeSSE({
              event: 'sync:invalidate',
              data: JSON.stringify(event),
            });
          } catch {
            unsubscribe?.();
            await stream.close();
          }
        });

        stream.onAbort(() => {
          unsubscribe?.();
        });

        // Heartbeat ping interval to keep connection alive across reverse proxies
        while (!stream.aborted && !stream.closed) {
          await stream.sleep(Math.min(30000, Math.max(1, payload.exp! * 1000 - Date.now())));
          if (!stream.aborted && !stream.closed) {
            try {
              if (!await isSessionActive(payload, authCache, sessionAuthority)) break;
              await stream.writeSSE({ event: 'ping', data: 'heartbeat' });
            } catch {
              break;
            }
          }
        }
      } finally {
        unsubscribe?.();
      }
    });
  });

  return router;
}
