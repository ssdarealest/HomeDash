import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp } from '../src/app';
import {
  signSessionToken,
  SyncPubSub,
} from '@homedash/server-runtime';

describe('Server Realtime SSE Channel', () => {
  const jwtSecret = 'test_jwt_secret_key_at_least_32_bytes_long!!';
  const householdId = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  let app: ReturnType<typeof createApp>;
  let pubsub: SyncPubSub;
  let adminToken: string;

  beforeEach(async () => {
    pubsub = new SyncPubSub();
    app = createApp({
      jwtSecret,
      pubsub,
    } as any);

    adminToken = await signSessionToken(
      {
        userId: 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22',
        householdId,
        role: 'admin',
      },
      jwtSecret
    );
  });

  it('should reject unauthenticated connections to /api/v1/realtime/stream with 401', async () => {
    const res = await app.request('/api/v1/realtime/stream');
    expect(res.status).toBe(401);
  });

  it('rejects a valid bearer token passed in a query parameter', async () => {
    const res = await app.request(`/api/v1/realtime/stream?token=${adminToken}`);
    expect(res.status).toBe(401);
  });

  it('should accept authenticated SSE connections with Bearer Authorization header', async () => {
    const res = await app.request('/api/v1/realtime/stream', {
      headers: {
        Authorization: `Bearer ${adminToken}`,
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    await res.body?.cancel();
  });
});


describe('Active SSE session authorization', () => {
  const jwtSecret = 'active-sse-session-test-secret';
  const householdId = 'household-1';
  const claims = { userId: 'user-1', householdId, role: 'admin' as const };

  it('closes an open stream before delivering another event after logout', async () => {
    const pubsub = new SyncPubSub();
    const app = createApp({ jwtSecret, pubsub });
    const token = await signSessionToken(claims, jwtSecret);
    const headers = { Authorization: `Bearer ${token}` };
    const response = await app.request('/api/v1/realtime/stream', { headers });
    const reader = response.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      expect((await app.request('/api/v1/auth/logout', { method: 'POST', headers })).status).toBe(204);
      await pubsub.publishInvalidation(householdId, 1);
      expect((await reader.read()).done).toBe(true);
    } finally { await reader.cancel(); }
  });

  it('closes at session expiry even when the stream is idle', async () => {
    vi.useFakeTimers();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const app = createApp({ jwtSecret });
      const token = await signSessionToken(claims, jwtSecret, 1);
      const response = await app.request('/api/v1/realtime/stream', { headers: { Authorization: `Bearer ${token}` } });
      reader = response.body!.getReader();
      await reader.read();
      const next = reader.read();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await next).done).toBe(true);
    } finally {
      await reader?.cancel();
      vi.useRealTimers();
    }
  }, 1000);
});
