import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ValkeyCacheClient } from '../src/cache/valkey.ts';

const connectionUrl = process.env.VALKEY_URL;
if (!connectionUrl) {
  throw new Error('VALKEY_URL is required for the Valkey integration check.');
}

const cache = new ValkeyCacheClient(connectionUrl);
const replica = new ValkeyCacheClient(connectionUrl);
const key = `ci:integration:${randomUUID()}`;
try {
  await cache.set(key, 'connected', 30);
  const value = await cache.get(key);
  if (value !== 'connected') {
    throw new Error('Valkey did not return the value written by the integration check.');
  }
  const claims = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    (i % 2 ? replica : cache).setIfAbsent(`${key}:once`, 'claimed', 30),
  ));
  assert.equal(claims.filter(Boolean).length, 1, 'exactly one replica may claim a token');
  assert.equal(await replica.get(`${key}:once`), 'claimed');
  await replica.del(`${key}:once`);
  assert.equal(await cache.setIfAbsent(`${key}:once`, 'new', 30), true);
  await assert.rejects(cache.setIfAbsent(`${key}:invalid`, 'value', 0));
  assert.equal(await replica.get(`${key}:invalid`), null);
  console.log('Valkey roundtrip and atomic single-use claims across two clients passed.');
} finally {
  try {
    await cache.del(key);
    await cache.del(`${key}:once`);
  } finally {
    await Promise.all([cache.disconnect(), replica.disconnect()]);
  }
}
