export interface RateLimitBucket { key: string; limit: number; windowSeconds: number }
export interface RateLimitResult { allowed: boolean; retryAfterSeconds: number }

export function checkedRateLimitBuckets(buckets: readonly RateLimitBucket[]): RateLimitBucket[] {
  if (!Array.isArray(buckets) || !buckets.length || buckets.length > 8) throw new Error('Invalid rate-limit buckets.');
  const keys = new Set<string>();
  return buckets.map(bucket => {
    if (!bucket || typeof bucket.key !== 'string' || !bucket.key.length || bucket.key.length > 256 || keys.has(bucket.key) ||
        !Number.isSafeInteger(bucket.limit) || bucket.limit < 1 || bucket.limit > 1_000_000 ||
        !Number.isSafeInteger(bucket.windowSeconds) || bucket.windowSeconds < 1 || bucket.windowSeconds > 3600) {
      throw new Error('Invalid rate-limit bucket.');
    }
    keys.add(bucket.key);
    return { key: bucket.key, limit: bucket.limit, windowSeconds: bucket.windowSeconds };
  });
}

// Check every bucket before debiting any. Denials never create keys or renew
// expiry. Admission is atomic across replicas; Valkey owns the window clock.
export const RATE_LIMIT_LUA = `
local counts = {}
local wait = 0
for i, key in ipairs(KEYS) do
  local value = redis.call('GET', key)
  local count = 0
  if value then
    count = tonumber(value)
    local ttl = redis.call('PTTL', key)
    if not string.match(value, '^[1-9]%d*$') or not count or count > 1000000 or ttl < 0 then
      return redis.error_reply('Invalid rate-limit state')
    end
    if count >= tonumber(ARGV[i * 2 - 1]) then wait = math.max(wait, ttl, 1) end
  end
  counts[i] = count
end
if wait > 0 then return {0, math.max(1, math.ceil(wait / 1000))} end
for i, key in ipairs(KEYS) do
  if counts[i] == 0 then
    redis.call('SET', key, 1, 'EX', ARGV[i * 2])
  else
    redis.call('INCR', key)
  end
end
return {1, 0}
`;
