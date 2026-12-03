import { describe, expect, it, vi } from 'vitest';
import { InMemoryCacheClient } from '../src/cache/valkey';

const buckets = () => [
  { key: 'rate:{fixture}:global', limit: 5, windowSeconds: 60 },
  { key: 'rate:{fixture}:peer', limit: 2, windowSeconds: 60 },
];
describe('Atomic bounded rate-limit admission', () => {
  it('admits only the peer quota under concurrent requests', async () => {
    const cache = new InMemoryCacheClient();
    const results = await Promise.all(Array.from({ length: 20 }, () => cache.consumeRateLimit(buckets())));
    expect(results.filter(result => result.allowed)).toHaveLength(2);
    expect(await cache.get(buckets()[0].key)).toBe('2');
    expect(results.filter(result => !result.allowed).every(result => result.retryAfterSeconds > 0)).toBe(true);
  });
  it('checks all buckets before debiting any, without extending the window on rejection', async () => {
    vi.useFakeTimers();
    try {
      const cache = new InMemoryCacheClient();
      await cache.consumeRateLimit(buckets()); await cache.consumeRateLimit(buckets());
      vi.advanceTimersByTime(10_000);
      expect(await cache.consumeRateLimit(buckets())).toEqual({ allowed: false, retryAfterSeconds: 50 });
      expect(await cache.get(buckets()[0].key)).toBe('2');
      vi.advanceTimersByTime(50_000);
      expect(await cache.consumeRateLimit(buckets())).toEqual({ allowed: true, retryAfterSeconds: 0 });
      expect(await cache.get(buckets()[0].key)).toBe('1');
    } finally { vi.useRealTimers(); }
  });
  it('returns the longest exhausted-bucket wait and does not create a new peer after global exhaustion', async () => {
    const cache = new InMemoryCacheClient();
    const global = { key: 'rate:{fixture}:global', limit: 1, windowSeconds: 60 };
    await cache.consumeRateLimit([global]);
    expect(await cache.consumeRateLimit([global, { ...global, key: 'rate:{fixture}:new-peer' }])).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(await cache.get('rate:{fixture}:new-peer')).toBeNull();
  });
  it.each([0, -1, 1.5, NaN, Infinity, 1_000_001])('rejects invalid limit %s without mutation', async limit => {
    const cache = new InMemoryCacheClient();
    await expect(cache.consumeRateLimit([{ ...buckets()[0], limit }])).rejects.toThrow();
    expect(await cache.get(buckets()[0].key)).toBeNull();
  });
  it.each([0, -1, 1.5, NaN, Infinity, 3601])('rejects invalid window %s without mutation', async windowSeconds => {
    const cache = new InMemoryCacheClient();
    await expect(cache.consumeRateLimit([{ ...buckets()[0], windowSeconds }])).rejects.toThrow();
    expect(await cache.get(buckets()[0].key)).toBeNull();
  });
  it('rejects empty/oversized/duplicate keys and unbounded bucket arrays', async () => {
    const cache = new InMemoryCacheClient();
    for (const value of [[], Array(9).fill(buckets()[0]), [buckets()[0], buckets()[0]], [{ ...buckets()[0], key: '' }], [{ ...buckets()[0], key: 'x'.repeat(257) }]]) {
      await expect(cache.consumeRateLimit(value)).rejects.toThrow();
    }
  });
  it.each(['garbage', '-1', '1.5', '0', '01'])('fails closed on corrupt counter %s', async value => {
    const cache = new InMemoryCacheClient();
    await cache.set(buckets()[1].key, value, 60);
    await expect(cache.consumeRateLimit(buckets())).rejects.toThrow();
    expect(await cache.get(buckets()[0].key)).toBeNull();
  });
  it('fails closed when an existing counter has no expiry', async () => {
    const cache = new InMemoryCacheClient();
    await cache.set(buckets()[1].key, '1');
    await expect(cache.consumeRateLimit(buckets())).rejects.toThrow();
    expect(await cache.get(buckets()[0].key)).toBeNull();
  });
});
