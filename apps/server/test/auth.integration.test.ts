import { describe, expect, it } from 'vitest';
import { ValkeyCacheClient, signSessionJwt } from '@homedash/server-runtime';
import { createApp } from '../src/app';

// Actual Valkey verifies shared access-token revocation. Caregiver lifecycle
// storage is now tested with independent PostgreSQL clients, not cached grants.
describe.skipIf(!process.env.VALKEY_URL)('Access revocation across real Valkey replicas', () => {
  it('shares logout revocation while keeping a different access session active', async () => {
    class FixtureCache extends ValkeyCacheClient {
      keys = new Set<string>();
      override async set(key: string, value: string, ttl?: number) {
        this.keys.add(key); return super.set(key, value, ttl);
      }
    }
    const caches = [new FixtureCache(process.env.VALKEY_URL!), new FixtureCache(process.env.VALKEY_URL!)];
    try {
      const jwtSecret = 'valkey-access-revocation-fixture-secret';
      const apps = caches.map(authCache => createApp({ jwtSecret, authCache }));
      const claims = { userId: 'fixture-user', householdId: 'fixture-home', role: 'admin' as const };
      const token = await signSessionJwt(claims, jwtSecret);
      const independent = await signSessionJwt(claims, jwtSecret);
      const headers = { Authorization: `Bearer ${token}` };
      expect((await apps[1].request('/api/v1/auth/me', { headers })).status).toBe(200);
      expect((await apps[0].request('/api/v1/auth/logout', { method: 'POST', headers })).status).toBe(204);
      for (const path of ['/api/v1/auth/me', '/api/v1/health/medications', '/api/v1/realtime/stream', '/realtime/stream']) {
        expect((await apps[1].request(path, { headers })).status, path).toBe(401);
      }
      expect((await apps[1].request('/api/v1/auth/me', { headers: { Authorization: `Bearer ${independent}` } })).status).toBe(200);
    } finally {
      try { for (const cache of caches) for (const key of cache.keys) await cache.del(key); }
      finally { await Promise.all(caches.map(cache => cache.disconnect())); }
    }
  });
});
