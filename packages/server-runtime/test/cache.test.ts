import { describe, it, expect, vi } from 'vitest';
import { InMemoryCacheClient, ValkeyCacheClient } from '../src/cache/valkey';

describe('Valkey / Cache Client Adapter', () => {
  it('should store, retrieve, and delete values with in-memory adapter', async () => {
    const cache = new InMemoryCacheClient();

    await cache.set('test:key:1', 'hello-world', 10);
    const val = await cache.get('test:key:1');
    expect(val).toBe('hello-world');

    await cache.del('test:key:1');
    const deletedVal = await cache.get('test:key:1');
    expect(deletedVal).toBeNull();
  });

  it('should expire keys automatically when TTL is elapsed', async () => {
    const cache = new InMemoryCacheClient();

    // Set with 0s TTL (immediately expired)
    await cache.set('temp:challenge:1', 'challenge-token', -1);
    const val = await cache.get('temp:challenge:1');
    expect(val).toBeNull();
  });

  it('should export ValkeyCacheClient that connects to Redis URL', () => {
    expect(ValkeyCacheClient).toBeDefined();
    const client = new ValkeyCacheClient('redis://localhost:6379', true); // lazyConnect = true
    expect(client).toBeDefined();
    expect(typeof client.get).toBe('function');
    expect(typeof client.set).toBe('function');
  });
});


describe('Atomic single-use cache reservations', () => {
  it('admits exactly one concurrent claimant', async () => {
    const cache = new InMemoryCacheClient();
    const results = await Promise.all(Array.from({ length: 20 }, () => cache.setIfAbsent('once', '1', 60)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await cache.get('once')).toBe('1');
  });

  it('allows a new claimant at the expiry boundary', async () => {
    vi.useFakeTimers();
    try {
      const cache = new InMemoryCacheClient();
      expect(await cache.setIfAbsent('once', 'first', 1)).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(await cache.setIfAbsent('once', 'second', 1)).toBe(true);
      expect(await cache.get('once')).toBe('second');
    } finally { vi.useRealTimers(); }
  });

  it.each([0, -1, 1.5, NaN, Infinity])('refuses invalid reservation TTL %s', async ttl => {
    const cache = new InMemoryCacheClient();
    await expect(cache.setIfAbsent('once', 'value', ttl)).rejects.toThrow();
    expect(await cache.get('once')).toBeNull();
  });
});
