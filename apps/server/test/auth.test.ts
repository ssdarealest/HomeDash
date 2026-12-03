import { describe, it, expect, vi } from 'vitest';
import { createApp } from '../src/app';
import { InMemoryCacheClient, signSessionJwt, verifySessionJwt, generateCaregiverMagicToken } from '@homedash/server-runtime';

describe('Auth REST Endpoints (/api/v1/auth)', () => {
  const jwtSecret = 'test-jwt-secret-for-integration-testing-at-least-32-chars';
  const app = createApp({ jwtSecret });

  it('should allow admin to generate caregiver invite magic link', async () => {
    const adminToken = await signSessionJwt(
      {
        userId: '11111111-1111-1111-1111-111111111111',
        householdId: '22222222-2222-2222-2222-222222222222',
        role: 'admin',
      },
      jwtSecret
    );

    const res = await app.request('/api/v1/auth/caregiver/invite', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        patientMemberId: '33333333-3333-3333-3333-333333333333',
        caregiverName: 'Nurse Sarah',
        ttlHours: 8,
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.token).toBeDefined();
    expect(body.inviteUrl).toContain(body.token);
    expect(body.expiresAt).toBeDefined();
  });

  it('should forbid teen_child from creating caregiver invite', async () => {
    const teenToken = await signSessionJwt(
      {
        userId: '55555555-5555-5555-5555-555555555555',
        householdId: '22222222-2222-2222-2222-222222222222',
        role: 'teen_child',
      },
      jwtSecret
    );

    const res = await app.request('/api/v1/auth/caregiver/invite', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teenToken}`,
      },
      body: JSON.stringify({
        patientMemberId: '33333333-3333-3333-3333-333333333333',
        caregiverName: 'Nurse Sarah',
      }),
    });

    expect(res.status).toBe(403);
  });

  it('should consume valid caregiver magic link and return caregiver_guest session', async () => {
    // 1. Admin generates invite
    const adminToken = await signSessionJwt(
      {
        userId: '11111111-1111-1111-1111-111111111111',
        householdId: '22222222-2222-2222-2222-222222222222',
        role: 'admin',
      },
      jwtSecret
    );

    const inviteRes = await app.request('/api/v1/auth/caregiver/invite', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        patientMemberId: '33333333-3333-3333-3333-333333333333',
        caregiverName: 'Nurse Sarah',
        ttlHours: 4,
      }),
    });
    const { token: magicToken } = await inviteRes.json();

    // 2. Caregiver consumes token
    const consumeRes = await app.request('/api/v1/auth/caregiver/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: magicToken }),
    });

    expect(consumeRes.status).toBe(200);
    const consumeBody = await consumeRes.json();
    expect(consumeBody.sessionToken).toBeDefined();
    expect(consumeBody.role).toBe('caregiver_guest');
    expect(consumeBody.householdId).toBe('22222222-2222-2222-2222-222222222222');

    // 3. Verify session works on /auth/me
    const meRes = await app.request('/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${consumeBody.sessionToken}` },
    });
    expect(meRes.status).toBe(200);
    const meBody = await meRes.json();
    expect(meBody.role).toBe('caregiver_guest');
    expect(meBody.isTemporaryCaregiver).toBe(true);
  });

  it('should reject invalid caregiver token on consume', async () => {
    const res = await app.request('/api/v1/auth/caregiver/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'invalid.tampered.token' }),
    });
    expect(res.status).toBe(401);
  });

  it('should generate WebAuthn passkey registration and login options', async () => {
    const token = await signSessionJwt({ userId: 'user-1', householdId: 'household-1', role: 'admin' }, jwtSecret);
    const regRes = await app.request('/api/v1/auth/passkey/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        username: 'alice@homedash.local',
        displayName: 'Alice Johnson',
      }),
    });
    expect(regRes.status).toBe(200);
    const regBody = await regRes.json();
    expect(regBody.challenge).toBeDefined();
    expect(regBody.rp.id).toBeDefined();

    const loginRes = await app.request('/api/v1/auth/passkey/login/options', {
      method: 'POST',
    });
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    expect(loginBody.challenge).toBeDefined();
  });

  it('should prevent replay of consumed caregiver magic link token', async () => {
    const adminToken = await signSessionJwt(
      {
        userId: '11111111-1111-1111-1111-111111111111',
        householdId: '22222222-2222-2222-2222-222222222222',
        role: 'admin',
      },
      jwtSecret
    );

    const inviteRes = await app.request('/api/v1/auth/caregiver/invite', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        patientMemberId: '33333333-3333-3333-3333-333333333333',
        caregiverName: 'Nurse Replay Test',
        ttlHours: 4,
      }),
    });
    const { token } = await inviteRes.json();

    // First consumption succeeds
    const firstConsume = await app.request('/api/v1/auth/caregiver/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(firstConsume.status).toBe(200);

    // Second consumption (replay) must be rejected
    const secondConsume = await app.request('/api/v1/auth/caregiver/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(secondConsume.status).toBe(401);
  });
});


describe('Task 3 auth hardening', () => {
  const jwtSecret = 'task-3-auth-hardening-test-secret';
  const caregiver = { householdId: '22222222-2222-2222-2222-222222222222', patientMemberId: '33333333-3333-3333-3333-333333333333', caregiverName: 'Caregiver', ttlHours: 8 };
  const consume = (app: ReturnType<typeof createApp>, token: string) => app.request('/api/v1/auth/caregiver/consume', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });

  it('allows exactly one concurrent caregiver consume across API instances', async () => {
    const cache = new InMemoryCacheClient();
    const apps = [createApp({ jwtSecret, authCache: cache }), createApp({ jwtSecret, authCache: cache })];
    const token = await generateCaregiverMagicToken(caregiver, jwtSecret);
    const responses = await Promise.all(Array.from({ length: 16 }, (_, i) => consume(apps[i % 2], token)));
    expect(responses.filter(response => response.status === 200)).toHaveLength(1);
    expect(responses.filter(response => response.status === 401)).toHaveLength(15);
  });

  it('binds the patient into a short-lived session and stores only a token digest', async () => {
    class InspectableCache extends InMemoryCacheClient {
      keys: string[] = [];
      override async setIfAbsent(key: string, value: string, ttl: number) {
        this.keys.push(key);
        return super.setIfAbsent(key, value, ttl);
      }
    }
    const cache = new InspectableCache();
    const app = createApp({ jwtSecret, authCache: cache });
    const token = await generateCaregiverMagicToken(caregiver, jwtSecret);
    const response = await consume(app, token);
    expect(response.status).toBe(200);
    const body = await response.json();
    const claims = await verifySessionJwt(body.sessionToken, jwtSecret);
    expect(claims).toMatchObject({ patientMemberId: caregiver.patientMemberId, householdId: caregiver.householdId });
    expect(claims!.exp! - claims!.iat!).toBeLessThanOrEqual(900);
    expect(cache.keys).toHaveLength(1);
    expect(cache.keys[0]).toMatch(/^revoked:magic:[a-f0-9]{64}$/);
    expect(cache.keys[0]).not.toContain(token);
  });

  it('requires authentication for passkey registration options', async () => {
    const response = await createApp({ jwtSecret }).request('/api/v1/auth/passkey/register/options', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'user@example.test', displayName: 'User' }),
    });
    expect(response.status).toBe(401);
  });

  it.each(['/api/v1/auth/me', '/api/v1/realtime/stream', '/realtime/stream'])('rejects bearer credentials in query strings at %s', async path => {
    const token = await signSessionJwt({ userId: 'user-1', householdId: 'household-1', role: 'admin' }, jwtSecret);
    const response = await createApp({ jwtSecret }).request(`${path}?token=${token}`);
    expect(response.status).toBe(401);
  });

  it('returns the same error for an invalid and an already-consumed invitation', async () => {
    const app = createApp({ jwtSecret });
    const token = await generateCaregiverMagicToken(caregiver, jwtSecret);
    await consume(app, token);
    const replay = await consume(app, token);
    const invalid = await consume(app, 'invalid.tampered.token');
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual(await invalid.json());
  });
});


describe('Session revocation', () => {
  it('revokes only the logged-out session across replicas, including SSE', async () => {
    const jwtSecret = 'shared-revocation-test-secret';
    const cache = new InMemoryCacheClient();
    const first = createApp({ jwtSecret, authCache: cache });
    const second = createApp({ jwtSecret, authCache: cache });
    const payload = { userId: 'user-1', householdId: 'household-1', role: 'admin' as const };
    const token = await signSessionJwt(payload, jwtSecret);
    const otherToken = await signSessionJwt(payload, jwtSecret);
    const logout = await first.request('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(logout.status).toBe(204);
    for (const path of ['/api/v1/auth/me', '/api/v1/health/medications', '/api/v1/realtime/stream', '/realtime/stream']) {
      const response = await second.request(path, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status, path).toBe(401);
    }
    expect((await second.request('/api/v1/auth/me', { headers: { Authorization: `Bearer ${otherToken}` } })).status).toBe(200);
  });
});


describe('Caregiver access renewal', () => {
  it('rotates refresh credentials until the invited expiry and revokes the grant on logout', async () => {
    vi.useFakeTimers();
    try {
      const jwtSecret = 'caregiver-renewal-secret';
      const cache = new InMemoryCacheClient();
      const apps = [createApp({ jwtSecret, authCache: cache }), createApp({ jwtSecret, authCache: cache })];
      const token = await generateCaregiverMagicToken({ householdId: 'household-1', patientMemberId: 'patient-1', caregiverName: 'Caregiver', ttlHours: 8 }, jwtSecret);
      const first = await (await apps[0].request('/api/v1/auth/caregiver/consume', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
      })).json();
      expect(first.refreshToken).toMatch(/^[a-f0-9]{64}$/);
      const refresh = (app: ReturnType<typeof createApp>, refreshToken: string) => app.request('/api/v1/auth/refresh', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${first.sessionToken}` }, body: JSON.stringify({ refreshToken }),
      });
      vi.advanceTimersByTime(16 * 60_000);
      expect((await apps[1].request('/api/v1/auth/me', { headers: { Authorization: `Bearer ${first.sessionToken}` } })).status).toBe(401);
      const responses = await Promise.all(apps.map(app => refresh(app, first.refreshToken)));
      expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
      const renewed = await responses.find(r => r.status === 200)!.json();
      expect(renewed.refreshToken).not.toBe(first.refreshToken);
      expect(renewed.refreshExpiresAt).toBe(first.refreshExpiresAt);
      const claims = await verifySessionJwt(renewed.sessionToken, jwtSecret);
      expect(claims).toMatchObject({ householdId: 'household-1', patientMemberId: 'patient-1', role: 'caregiver_guest' });
      expect((await apps[0].request('/api/v1/auth/me', { headers: { Authorization: `Bearer ${renewed.sessionToken}` } })).status).toBe(200);
      await apps[0].request('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${renewed.sessionToken}` } });
      expect((await refresh(apps[1], renewed.refreshToken)).status).toBe(401);
    } finally { vi.useRealTimers(); }
  });

  it('does not renew a grant beyond the invitation expiry', async () => {
    vi.useFakeTimers();
    try {
      const jwtSecret = 'caregiver-renewal-expiry-secret';
      const app = createApp({ jwtSecret });
      const token = await generateCaregiverMagicToken({ householdId: 'household-1', patientMemberId: 'patient-1', caregiverName: 'Caregiver', ttlHours: 1 }, jwtSecret);
      const first = await (await app.request('/api/v1/auth/caregiver/consume', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
      })).json();
      vi.advanceTimersByTime(3600_000);
      const response = await app.request('/api/v1/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: first.refreshToken }) });
      expect(response.status).toBe(401);
    } finally { vi.useRealTimers(); }
  });
});
