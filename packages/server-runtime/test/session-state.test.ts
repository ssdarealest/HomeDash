import { describe, expect, it, vi } from 'vitest';
import { InMemoryCacheClient } from '../src/cache/valkey';
import { isSessionActive } from '../src/middleware/auth';

describe('Session authorization deadline', () => {
  it('denies access if the token expires while revocation storage is being read', async () => {
    vi.useFakeTimers();
    try {
      class DelayedCache extends InMemoryCacheClient {
        override async get(key: string) {
          const result = await super.get(key);
          vi.advanceTimersByTime(2000);
          return result;
        }
      }
      const session = { userId: 'user-1', householdId: 'household-1', role: 'admin' as const, jti: 'session-1', exp: Math.floor(Date.now() / 1000) + 1 };
      expect(await isSessionActive(session, new DelayedCache())).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
