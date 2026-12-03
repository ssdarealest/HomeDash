import { describe, expect, it, vi } from 'vitest';
import { InMemoryCacheClient, signSessionJwt, type RateLimitBucket } from '@homedash/server-runtime';
import { createApp } from '../src/app';

const secret = 'credential-rate-limit-fixture-secret';
const paths = ['passkey/bootstrap/options', 'passkey/bootstrap/verify', 'passkey/login/options', 'passkey/login/verify', 'passkey/register/options', 'passkey/register/verify', 'refresh', 'caregiver/consume'];
const makeApp = (cache = new InMemoryCacheClient()) => createApp({ jwtSecret: secret, authCache: cache });
const post = (app: ReturnType<typeof makeApp>, path = paths[2], peerAddress?: string, headers: Record<string, string> = {}) =>
  app.request(`/api/v1/auth/${path}`, { method: 'POST', headers, body: '{}' }, { peerAddress });
const exhaust = async (app: ReturnType<typeof makeApp>, peer?: string) => {
  for (let i = 0; i < 60; i++) expect((await post(app, undefined, peer)).status).not.toBe(429);
};

describe('Credential-exchange HTTP rate limits', () => {
  it('shares one peer budget across every exchange path before bearer/body/service processing', async () => {
    const app = makeApp(); await exhaust(app, '192.0.2.1');
    for (const path of paths) {
      const response = await post(app, path, '192.0.2.1', { Authorization: 'Bearer stale', 'X-Forwarded-For': crypto.randomUUID(), Forwarded: 'for=198.51.100.99' });
      expect(response.status, path).toBe(429);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      const body = await response.json();
      expect(body.error).toBe('Too many authentication requests');
      expect(Number(response.headers.get('Retry-After'))).toBe(body.retryAfterSeconds);
      expect(body.retryAfterSeconds).toBeGreaterThan(0);
      expect(body.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });
  it('uses trusted host peer identity and does not charge already-denied peers against the deployment quota', async () => {
    const app = makeApp();
    await exhaust(app, '192.0.2.1');
    for (let i = 0; i < 300; i++) expect((await post(app, undefined, '192.0.2.1', { 'X-Real-IP': `198.51.100.${i}` })).status).toBe(429);
    expect((await post(app, undefined, '192.0.2.2')).status).toBe(503); // Reaches unconfigured service.
  });
  it('caps deployment work even when the socket peer changes', async () => {
    const app = makeApp();
    for (let i = 1; i <= 4; i++) await exhaust(app, `192.0.2.${i}`);
    expect((await post(app, undefined, '192.0.2.5')).status).toBe(429);
  });
  it('shares a conservative unknown-peer bucket when native identity is missing or invalid', async () => {
    const app = makeApp(); await exhaust(app);
    expect((await post(app, undefined, 'not-an-address', { 'X-Forwarded-For': '192.0.2.5' })).status).toBe(429);
  });
  it('canonicalizes equivalent IPv6 addresses into the same peer budget', async () => {
    const app = makeApp(); await exhaust(app, '2001:0DB8:0000:0000:0000:0000:0000:0001');
    expect((await post(app, undefined, '2001:db8::1')).status).toBe(429);
  });
  it('handles IPv6 socket scope identifiers without making credential routes unavailable', async () => {
    const app = makeApp(); await exhaust(app, 'fe80::1%eth0');
    expect((await post(app, undefined, 'fe80::1%eth0')).status).toBe(429);
  });
  it('allows a new window without failed requests extending the old one', async () => {
    vi.useFakeTimers();
    try {
      const app = makeApp(); await exhaust(app);
      vi.advanceTimersByTime(50_000);
      expect((await post(app)).status).toBe(429);
      vi.advanceTimersByTime(10_000);
      expect((await post(app)).status).toBe(503);
    } finally { vi.useRealTimers(); }
  });
  it('fails closed on quota storage failure before session authority or body parsing', async () => {
    class OfflineCache extends InMemoryCacheClient {
      reads = 0;
      override async consumeRateLimit(): Promise<never> { throw new Error('fixture storage unavailable'); }
      override async get(key: string) { this.reads++; return super.get(key); }
    }
    const cache = new OfflineCache(); const app = makeApp(cache);
    const token = await signSessionJwt({ userId: 'user', householdId: 'home', role: 'admin' }, secret);
    for (const path of paths) {
      const response = await app.request(`/api/v1/auth/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{' });
      expect(response.status, path).toBe(503);
      expect(await response.json()).toEqual({ error: 'Authentication unavailable' });
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
    expect(cache.reads).toBe(0);
  });
  it('does not debit preflights, reads or logout and exposes retry headers to browsers', async () => {
    class RecordingCache extends InMemoryCacheClient {
      calls = 0;
      override async consumeRateLimit(buckets: readonly RateLimitBucket[]) { this.calls++; return super.consumeRateLimit(buckets); }
    }
    const cache = new RecordingCache(); const app = makeApp(cache);
    await app.request('/api/v1/auth/passkey/login/options');
    await app.request('/api/v1/auth/passkey/login/options', { method: 'OPTIONS', headers: { Origin: 'https://client.example', 'Access-Control-Request-Method': 'POST' } });
    const token = await signSessionJwt({ userId: 'user', householdId: 'home', role: 'admin' }, secret);
    expect((await app.request('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status).toBe(204);
    expect(cache.calls).toBe(0);
    const response = await post(app, undefined, '192.0.2.1', { Origin: 'https://client.example' });
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');
  });
  it('keeps peer addresses and request secrets out of cache keys', async () => {
    class RecordingCache extends InMemoryCacheClient {
      keys: string[] = [];
      override async consumeRateLimit(buckets: readonly RateLimitBucket[]) { this.keys.push(...buckets.map(bucket => bucket.key)); return super.consumeRateLimit(buckets); }
    }
    const cache = new RecordingCache(); const app = makeApp(cache);
    await post(app, 'refresh', '192.0.2.45', { Authorization: 'Bearer super-private-token' });
    expect(cache.keys).toHaveLength(2);
    for (const key of cache.keys) {
      expect(key).not.toContain('192.0.2.45'); expect(key).not.toContain(secret); expect(key).not.toContain('super-private-token');
    }
    const tags = cache.keys.map(key => key.match(/\{([^}]+)\}/)?.[1]);
    expect(tags[0]).toMatch(/^[a-f0-9]{64}$/); expect(tags[1]).toBe(tags[0]);
  });
});
