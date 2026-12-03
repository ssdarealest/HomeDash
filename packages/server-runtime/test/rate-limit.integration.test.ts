import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { ValkeyCacheClient } from '../src/cache/valkey';
import type { RateLimitBucket } from '../src/cache/rate-limit';

describe.skipIf(!process.env.VALKEY_URL)('Atomic rate admission across real Valkey clients', () => {
  let clients: ValkeyCacheClient[];
  let prefix: string;
  const keys = new Set<string>();
  const bucket = (name: string, limit: number, windowSeconds = 60) => {
    const key = `${prefix}:${name}`; keys.add(key); return { key, limit, windowSeconds };
  };
  beforeEach(() => {
    prefix = `test:rate:{${crypto.randomUUID()}}`;
    clients = [new ValkeyCacheClient(process.env.VALKEY_URL!), new ValkeyCacheClient(process.env.VALKEY_URL!)];
  });
  afterEach(async () => {
    try { for (const key of keys) await clients[1].del(key); }
    finally { keys.clear(); await Promise.all(clients.map(client => client.disconnect())); }
  });
  it('admits exactly the shared global/peer budgets under simultaneous independent clients', async () => {
    const global = bucket('global', 12);
    const peers = [0, 1, 2, 3].map(i => bucket(`peer-${i}`, 5));
    const results = await Promise.all(Array.from({ length: 80 }, async (_, i) => ({ peer: i % 4,
      ...await clients[i % 2].consumeRateLimit([global, peers[i % 4]]) })));
    expect(results.filter(result => result.allowed)).toHaveLength(12);
    for (let i = 0; i < 4; i++) expect(results.filter(result => result.allowed && result.peer === i).length).toBeLessThanOrEqual(5);
    expect(await clients[1].get(global.key)).toBe('12');
    expect(results.filter(result => !result.allowed).every(result => result.retryAfterSeconds > 0 && result.retryAfterSeconds <= 60)).toBe(true);
  });
  it('shares one connection-readiness wait during a startup burst without listener warnings', async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => { if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning); };
    process.on('warning', onWarning);
    try {
      await Promise.all(Array.from({ length: 40 }, () => clients[0].consumeRateLimit([bucket('startup', 100)])));
      await new Promise(resolve => setImmediate(resolve));
      expect(warnings).toEqual([]);
    } finally { process.off('warning', onWarning); }
  });
  it('does not debit other buckets on denial or create peer keys after global exhaustion', async () => {
    const global = bucket('global', 2); const peer = bucket('peer', 1);
    expect((await clients[0].consumeRateLimit([global, peer])).allowed).toBe(true);
    expect((await clients[1].consumeRateLimit([global, peer])).allowed).toBe(false);
    expect(await clients[1].get(global.key)).toBe('1');
    expect((await clients[1].consumeRateLimit([global, bucket('second', 1)])).allowed).toBe(true);
    const fresh = bucket('never-created', 1);
    expect((await clients[0].consumeRateLimit([global, fresh])).allowed).toBe(false);
    expect(await clients[1].get(fresh.key)).toBeNull();
  });
  it('expires quotas using server TTL and never renews expiry on a rejection', async () => {
    const limits = [bucket('expiry', 1, 2)];
    expect((await clients[0].consumeRateLimit(limits)).allowed).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(await clients[1].consumeRateLimit(limits)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(await clients[1].consumeRateLimit(limits)).toEqual({ allowed: true, retryAfterSeconds: 0 });
  });
  it('rejects corrupt or non-expiring state without partially debiting an earlier bucket', async () => {
    for (const value of ['garbage', '-1', '1.5']) {
      const limits = [bucket(`healthy-${value}`, 10), bucket(`corrupt-${value}`, 10)];
      await clients[0].set(limits[1].key, value, 60);
      await expect(clients[1].consumeRateLimit(limits)).rejects.toThrow();
      expect(await clients[0].get(limits[0].key)).toBeNull();
    }
    const limits: RateLimitBucket[] = [bucket('healthy', 10), bucket('unbounded', 10)];
    await clients[0].set(limits[1].key, '1');
    await expect(clients[1].consumeRateLimit(limits)).rejects.toThrow();
    expect(await clients[0].get(limits[0].key)).toBeNull();
  });
  it.each(['0', '01'])('rejects noncanonical counter %s before debiting either bucket', async value => {
    const limits = [bucket('healthy-format', 10), bucket('invalid-format', 10)];
    const observer = new Redis(process.env.VALKEY_URL!);
    try {
      await clients[0].set(limits[1].key, value, 10);
      const ttlBefore = await observer.pttl(limits[1].key);
      await expect(clients[1].consumeRateLimit(limits)).rejects.toThrow();
      expect(await clients[0].get(limits[0].key)).toBeNull();
      expect(await clients[0].get(limits[1].key)).toBe(value);
      const ttlAfter = await observer.pttl(limits[1].key);
      expect(ttlAfter).toBeGreaterThan(0);
      expect(ttlAfter).toBeLessThanOrEqual(ttlBefore);
    } finally { await observer.quit(); }
  });
});
