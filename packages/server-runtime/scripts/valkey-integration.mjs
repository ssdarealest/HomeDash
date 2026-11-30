import { randomUUID } from 'node:crypto';
import { ValkeyCacheClient } from '../src/cache/valkey.ts';

const connectionUrl = process.env.VALKEY_URL;
if (!connectionUrl) {
  throw new Error('VALKEY_URL is required for the Valkey integration check.');
}

const cache = new ValkeyCacheClient(connectionUrl);
const key = `ci:integration:${randomUUID()}`;
try {
  await cache.set(key, 'connected', 30);
  const value = await cache.get(key);
  if (value !== 'connected') {
    throw new Error('Valkey did not return the value written by the integration check.');
  }
  console.log('Valkey accepted a write and returned the expected value.');
} finally {
  await cache.del(key);
  await cache.disconnect();
}
