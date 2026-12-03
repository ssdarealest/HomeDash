import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ValkeyCacheClient, type RateLimitBucket } from '@homedash/server-runtime';
import { createApp } from '../src/app';

describe.skipIf(!process.env.VALKEY_URL)('Credential budgets across actual Valkey-backed app replicas', () => {
  const keys = new Set<string>();
  let caches: ValkeyCacheClient[];
  const secret = () => `rate-http-${crypto.randomUUID()}`;
  class RecordingCache extends ValkeyCacheClient {
    override async consumeRateLimit(buckets: readonly RateLimitBucket[]) {
      for (const bucket of buckets) keys.add(bucket.key);
      return super.consumeRateLimit(buckets);
    }
  }
  beforeEach(() => { caches = [new RecordingCache(process.env.VALKEY_URL!), new RecordingCache(process.env.VALKEY_URL!)]; });
  afterEach(async () => {
    const cleanup = new ValkeyCacheClient(process.env.VALKEY_URL!);
    try { for (const key of keys) await cleanup.del(key); }
    finally { keys.clear(); await Promise.all([...caches, cleanup].map(cache => cache.disconnect())); }
  });
  it('shares admission concurrently and preserves the budget when an app/cache client is reconstructed', async () => {
    const jwtSecret = secret();
    const apps = caches.map(authCache => createApp({ jwtSecret, authCache }));
    const results = await Promise.all(Array.from({ length: 80 }, (_, i) => apps[i % 2].request('/api/v1/auth/passkey/login/options', { method: 'POST' }, { peerAddress: '192.0.2.1' })));
    expect(results.filter(response => response.status === 503)).toHaveLength(60); // Admitted to unconfigured credential service.
    expect(results.filter(response => response.status === 429)).toHaveLength(20);
    const freshCache = new RecordingCache(process.env.VALKEY_URL!); caches.push(freshCache);
    const fresh = createApp({ jwtSecret, authCache: freshCache });
    expect((await fresh.request('/api/v1/auth/refresh', { method: 'POST', body: '{' }, { peerAddress: '192.0.2.1' })).status).toBe(429);
    expect((await fresh.request('/api/v1/auth/passkey/login/options', { method: 'POST' }, { peerAddress: '192.0.2.2' })).status).toBe(503);
  });
  it('fails closed without local fallback when the real cache client is unavailable', async () => {
    await caches[0].disconnect();
    const app = createApp({ jwtSecret: secret(), authCache: caches[0] });
    const response = await app.request('/api/v1/auth/refresh', { method: 'POST', body: '{' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Authentication unavailable' });
    expect((await app.request('/health')).status).toBe(200);
  });
});
