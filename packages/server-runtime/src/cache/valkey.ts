import Redis from 'ioredis';
import { checkedRateLimitBuckets, RATE_LIMIT_LUA, type RateLimitBucket, type RateLimitResult } from './rate-limit';

export interface CacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  consumeRateLimit(buckets: readonly RateLimitBucket[]): Promise<RateLimitResult>;
}

function validateReservationTtl(ttlSeconds: number): void {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('Single-use reservations require a positive integer TTL.');
  }
}

export class InMemoryCacheClient implements CacheClient {
  private store = new Map<string, { value: string; expiresAt: number | null }>();

  async consumeRateLimit(buckets: readonly RateLimitBucket[]): Promise<RateLimitResult> {
    const checked = checkedRateLimitBuckets(buckets);
    const now = Date.now();
    let wait = 0;
    const states = checked.map(bucket => {
      const entry = this.store.get(bucket.key);
      if (!entry || (entry.expiresAt !== null && entry.expiresAt <= now)) {
        return { count: 0, expiresAt: now + bucket.windowSeconds * 1000 };
      }
      const count = Number(entry.value);
      if (!/^[1-9]\d*$/.test(entry.value) || !Number.isSafeInteger(count) || count > 1_000_000 || entry.expiresAt === null) {
        throw new Error('Invalid rate-limit state.');
      }
      if (count >= bucket.limit) wait = Math.max(wait, entry.expiresAt - now);
      return { count, expiresAt: entry.expiresAt };
    });
    if (wait > 0) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) };
    // No await between checking all quotas and debiting them.
    checked.forEach((bucket, i) => this.store.set(bucket.key, { value: String(states[i].count + 1), expiresAt: states[i].expiresAt }));
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;

    if (entry.expiresAt && Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }

    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : null;
    this.store.set(key, { value, expiresAt });
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    validateReservationTtl(ttlSeconds);
    // No await between checking and reserving: one event-loop operation.
    const entry = this.store.get(key);
    if (entry && (entry.expiresAt === null || entry.expiresAt > Date.now())) return false;
    this.store.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export class ValkeyCacheClient implements CacheClient {
  private redis: Redis;
  private readiness?: Promise<void>;

  async consumeRateLimit(buckets: readonly RateLimitBucket[]): Promise<RateLimitResult> {
    const checked = checkedRateLimitBuckets(buckets);
    await this.ready();
    const result = await this.redis.eval(RATE_LIMIT_LUA, checked.length,
      ...checked.map(bucket => bucket.key), ...checked.flatMap(bucket => [bucket.limit, bucket.windowSeconds]));
    if (!Array.isArray(result) || result.length !== 2 ||
        ![0, 1].includes(result[0]) || !Number.isSafeInteger(result[1]) ||
        (result[0] === 1 ? result[1] !== 0 : result[1] < 1 || result[1] > 3600)) {
      throw new Error('Invalid rate-limit result.');
    }
    return { allowed: result[0] === 1, retryAfterSeconds: result[1] };
  }

  constructor(connectionUrl: string = 'redis://localhost:6379', lazyConnect: boolean = false) {
    this.redis = new Redis(connectionUrl, {
      lazyConnect,
      maxRetriesPerRequest: 3,
      enableOfflineQueue: false,
    });
  }

  private async ready(): Promise<void> {
    if (this.redis.status === 'ready') return;
    if (this.redis.status === 'end') throw new Error('Valkey client is closed.');
    // One connection wait per client, including during a burst of first calls.
    // Do not install a new group of EventEmitter listeners for each request.
    if (!this.readiness) {
      this.readiness = this.redis.status === 'wait' ? this.redis.connect() : new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          this.redis.off('ready', onReady);
          this.redis.off('error', onError);
          this.redis.off('end', onEnd);
        };
        const onReady = () => { cleanup(); resolve(); };
        const onError = (error: Error) => { cleanup(); reject(error); };
        const onEnd = () => onError(new Error('Valkey client is closed.'));
        this.redis.once('ready', onReady);
        this.redis.once('error', onError);
        this.redis.once('end', onEnd);
      });
    }
    const pending = this.readiness;
    try { await pending; }
    finally { if (this.readiness === pending) this.readiness = undefined; }
  }

  async get(key: string): Promise<string | null> {
    await this.ready();
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    await this.ready();
    if (ttlSeconds && ttlSeconds > 0) {
      await this.redis.set(key, value, 'EX', ttlSeconds);
    } else {
      await this.redis.set(key, value);
    }
  }

  async del(key: string): Promise<void> {
    await this.ready();
    await this.redis.del(key);
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    validateReservationTtl(ttlSeconds);
    await this.ready();
    return (await this.redis.set(key, value, 'EX', ttlSeconds, 'NX')) === 'OK';
  }

  async disconnect(): Promise<void> {
    if (this.redis.status === 'wait' || this.redis.status === 'end') {
      this.redis.disconnect();
      return;
    }
    try {
      await this.ready();
      await this.redis.quit();
    } finally {
      this.redis.disconnect();
    }
  }
}
