import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ValkeyCacheClient, generateCaregiverMagicToken, verifySessionJwt } from '@homedash/server-runtime';
import { createApp } from '../src/app';

// Exercise real shared storage, without leaving fixture grants in a developer's cache.
describe.skipIf(!process.env.VALKEY_URL)('Auth replicas with Valkey', () => {
  it('atomically consumes, rotates refresh credentials, and revokes shared grants', async () => {
    class FixtureCache extends ValkeyCacheClient {
      keys = new Set<string>();
      override async set(key: string, value: string, ttl?: number) {
        this.keys.add(key); return super.set(key, value, ttl);
      }
      override async setIfAbsent(key: string, value: string, ttl: number) {
        this.keys.add(key); return super.setIfAbsent(key, value, ttl);
      }
    }
    const caches = [new FixtureCache(process.env.VALKEY_URL!), new FixtureCache(process.env.VALKEY_URL!)];
    try {
      const jwtSecret = 'valkey-auth-integration-fixture-secret';
      const apps = caches.map(authCache => createApp({ jwtSecret, authCache }));
      const token = await generateCaregiverMagicToken({ householdId: 'household-1', patientMemberId: 'patient-1', caregiverName: 'Fixture' }, jwtSecret);
      const post = (index: number, path: string, body: unknown) => apps[index].request(`/api/v1/auth/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const consumes = await Promise.all(Array.from({ length: 12 }, (_, i) => post(i % 2, 'caregiver/consume', { token })));
      expect(consumes.filter(res => res.status === 200)).toHaveLength(1);
      expect(consumes.filter(res => res.status === 401)).toHaveLength(11);
      const issued = await consumes.find(res => res.status === 200)!.json();
      const refreshed = await Promise.all([post(0, 'refresh', { refreshToken: issued.refreshToken }), post(1, 'refresh', { refreshToken: issued.refreshToken })]);
      expect(refreshed.map(res => res.status).sort()).toEqual([200, 401]);
      const renewed = await refreshed.find(res => res.status === 200)!.json();
      const claims = await verifySessionJwt(renewed.sessionToken, jwtSecret);
      expect(claims?.patientMemberId).toBe('patient-1');
      expect((await apps[0].request('/api/v1/health/medications', { headers: { Authorization: `Bearer ${renewed.sessionToken}` } })).status).toBe(200);
      expect((await apps[1].request('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${renewed.sessionToken}` } })).status).toBe(204);
      expect((await post(0, 'refresh', { refreshToken: renewed.refreshToken })).status).toBe(401);
      expect(await caches[0].get(`auth:refresh:${createHash('sha256').update(issued.refreshToken).digest('hex')}`)).toBeNull();
    } finally {
      try {
        for (const cache of caches) for (const key of cache.keys) await cache.del(key);
      } finally { await Promise.all(caches.map(cache => cache.disconnect())); }
    }
  });
});
