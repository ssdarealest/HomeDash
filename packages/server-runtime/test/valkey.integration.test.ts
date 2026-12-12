import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'vitest';
import { ValkeyCacheClient } from '../src/cache/valkey';

const connectionUrl = process.env.VALKEY_URL;
const isRequired = process.env.HOMEDASH_VALKEY_INTEGRATION_REQUIRED === '1';

it.skipIf(!connectionUrl && !isRequired)('roundtrips values and atomically claims tokens across real Valkey clients', async () => {
  if (!connectionUrl) throw new Error('VALKEY_URL is required for the Valkey integration check.');

  const cache = new ValkeyCacheClient(connectionUrl);
  const replica = new ValkeyCacheClient(connectionUrl);
  const key = `ci:integration:${randomUUID()}`;
  try {
    await cache.set(key, 'connected', 30);
    assert.equal(await cache.get(key), 'connected', 'Valkey must return the value written by the integration check');
    const claims = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      (i % 2 ? replica : cache).setIfAbsent(`${key}:once`, 'claimed', 30),
    ));
    assert.equal(claims.filter(Boolean).length, 1, 'exactly one replica may claim a token');
    assert.equal(await replica.get(`${key}:once`), 'claimed');
    await replica.del(`${key}:once`);
    assert.equal(await cache.setIfAbsent(`${key}:once`, 'new', 30), true);
    await assert.rejects(cache.setIfAbsent(`${key}:invalid`, 'value', 0));
    assert.equal(await replica.get(`${key}:invalid`), null);
  } finally {
    try {
      await cache.del(key);
      await cache.del(`${key}:once`);
    } finally {
      await Promise.all([cache.disconnect(), replica.disconnect()]);
    }
  }
});
