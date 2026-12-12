import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { InMemoryCacheClient, signSessionJwt, generateCaregiverMagicToken } from '@homedash/server-runtime';

// Lifecycle/concurrency/expiry cases now use real PostgreSQL in
// caregivers.integration.test.ts. Do not retain an alternate cache-only flow.
describe('Auth REST boundaries', () => {
  const jwtSecret = 'auth-rest-boundary-fixture-secret';
  const householdId = '22222222-2222-4222-8222-222222222222';
  const patientMemberId = '33333333-3333-4333-8333-333333333333';
  const userId = '11111111-1111-4111-8111-111111111111';
  const headers = (token?: string) => ({ 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) });
  const inviteBody = { patientMemberId, caregiverName: 'Fixture caregiver' };

  it('fails closed on caregiver creation and consumption without the persisted identity service', async () => {
    const app = createApp({ jwtSecret });
    const token = await signSessionJwt({ userId, householdId, role: 'admin' }, jwtSecret);
    expect((await app.request('/api/v1/auth/caregiver/invite', { method: 'POST', headers: headers(token), body: JSON.stringify(inviteBody) })).status).toBe(503);
    expect((await app.request('/api/v1/auth/caregiver/consume', { method: 'POST', headers: headers(), body: JSON.stringify({ token: 'a'.repeat(64) }) })).status).toBe(503);
  });

  it('denies non-admin caregiver invitation management', async () => {
    const app = createApp({ jwtSecret });
    const token = await signSessionJwt({ userId, householdId, role: 'teen_child' }, jwtSecret);
    expect((await app.request('/api/v1/auth/caregiver/invite', { method: 'POST', headers: headers(token), body: JSON.stringify(inviteBody) })).status).toBe(403);
    expect((await app.request('/api/v1/auth/caregiver/invitations', { headers: headers(token) })).status).toBe(403);
  });

  it('rejects old signed caregiver links with the generic invitation error', async () => {
    const token = await generateCaregiverMagicToken({ householdId, patientMemberId, caregiverName: 'Legacy' }, jwtSecret);
    const response = await createApp({ jwtSecret }).request('/api/v1/auth/caregiver/consume', { method: 'POST', headers: headers(), body: JSON.stringify({ token }) });
    expect(response.status).toBe(401); expect(await response.json()).toEqual({ error: 'Invalid or expired invitation' });
  });

  it('never trusts a legacy cache grant without persisted session authority', async () => {
    const cache = new InMemoryCacheClient(); const grantId = crypto.randomUUID();
    await cache.set(`auth:grant:${grantId}`, '{}', 3600);
    const token = await signSessionJwt({ userId, householdId, patientMemberId, role: 'caregiver_guest', grantId, memberId: crypto.randomUUID(), caregiverActions: ['read'] }, jwtSecret);
    const response = await createApp({ jwtSecret, authCache: cache }).request('/api/v1/auth/me', { headers: headers(token) });
    expect(response.status).toBe(401);
  });

  it('requires authentication for passkey registration options', async () => {
    expect((await createApp({ jwtSecret }).request('/api/v1/auth/passkey/register/options', { method: 'POST', headers: headers(), body: '{}' })).status).toBe(401);
  });

  it('fails closed on passkey options without a persisted identity repository', async () => {
    const app = createApp({ jwtSecret });
    const token = await signSessionJwt({ userId, householdId, role: 'admin' }, jwtSecret);
    expect((await app.request('/api/v1/auth/passkey/register/options', { method: 'POST', headers: headers(token), body: '{}' })).status).toBe(503);
    expect((await app.request('/api/v1/auth/passkey/login/options', { method: 'POST' })).status).toBe(503);
  });

  it.each(['/api/v1/auth/me', '/api/v1/realtime/stream', '/realtime/stream'])('rejects query-string bearer credentials at %s', async path => {
    const token = await signSessionJwt({ userId, householdId, role: 'admin' }, jwtSecret);
    expect((await createApp({ jwtSecret }).request(`${path}?token=${token}`)).status).toBe(401);
  });

  it('rejects malformed and unknown refresh credentials generically', async () => {
    const app = createApp({ jwtSecret });
    for (const refreshToken of ['invalid', 'a'.repeat(64)]) {
      const response = await app.request('/api/v1/auth/refresh', { method: 'POST', headers: headers(), body: JSON.stringify({ refreshToken }) });
      expect(response.status).toBe(401); expect(await response.json()).toEqual({ error: 'Invalid or expired session' });
    }
  });
});

describe('Access session revocation', () => {
  it('revokes only the logged-out session across replicas, including SSE', async () => {
    const jwtSecret = 'shared-revocation-test-secret';
    const cache = new InMemoryCacheClient();
    const first = createApp({ jwtSecret, authCache: cache });
    const second = createApp({ jwtSecret, authCache: cache });
    const payload = { userId: 'user-1', householdId: 'household-1', role: 'admin' as const };
    const token = await signSessionJwt(payload, jwtSecret);
    const otherToken = await signSessionJwt(payload, jwtSecret);
    expect((await first.request('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status).toBe(204);
    for (const path of ['/api/v1/auth/me', '/api/v1/health/medications', '/api/v1/realtime/stream', '/realtime/stream']) {
      expect((await second.request(path, { headers: { Authorization: `Bearer ${token}` } })).status, path).toBe(401);
    }
    expect((await second.request('/api/v1/auth/me', { headers: { Authorization: `Bearer ${otherToken}` } })).status).toBe(200);
  });
});
