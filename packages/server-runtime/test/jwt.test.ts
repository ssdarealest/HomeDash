import { describe, it, expect } from 'vitest';
import { sign } from 'hono/jwt';
import { signSessionJwt, verifySessionJwt } from '../src/auth/jwt';

describe('Session JWT Auth', () => {
  const secret = 'super-secret-jwt-signing-key-32-bytes-minimum!';

  it('should sign and verify valid session JWT', async () => {
    const payload = {
      userId: '11111111-1111-1111-1111-111111111111',
      householdId: '22222222-2222-2222-2222-222222222222',
      role: 'admin' as const,
    };

    const token = await signSessionJwt(payload, secret, '1h');
    expect(typeof token).toBe('string');
    expect(token.split('.').length).toBe(3);

    const verified = await verifySessionJwt(token, secret);
    expect(verified).not.toBeNull();
    expect(verified?.userId).toBe(payload.userId);
    expect(verified?.householdId).toBe(payload.householdId);
    expect(verified?.role).toBe(payload.role);
  });

  it('should reject JWT signed with different secret', async () => {
    const payload = {
      userId: '11111111-1111-1111-1111-111111111111',
      householdId: '22222222-2222-2222-2222-222222222222',
      role: 'senior' as const,
    };

    const token = await signSessionJwt(payload, secret, '1h');
    const wrongSecret = 'another-wrong-secret-key-that-does-not-match!';
    const verified = await verifySessionJwt(token, wrongSecret);
    expect(verified).toBeNull();
  });

  it('should reject expired JWT token', async () => {
    const payload = {
      userId: '11111111-1111-1111-1111-111111111111',
      householdId: '22222222-2222-2222-2222-222222222222',
      role: 'teen_child' as const,
    };

    // Sign with 0s expiry (immediately expired)
    const token = await signSessionJwt(payload, secret, '-10s');
    const verified = await verifySessionJwt(token, secret);
    expect(verified).toBeNull();
  });
});


describe('Strict session claim validation', () => {
  const secret = 'strict-session-validation-secret';
  const now = Math.floor(Date.now() / 1000);
  const valid = {
    iss: 'homedash', aud: 'homedash-api', sub: 'user-1', jti: 'session-1',
    userId: 'user-1', householdId: 'household-1', role: 'admin', iat: now, exp: now + 900,
  };

  it.each([
    ['missing expiry', { exp: undefined }],
    ['missing issue time', { iat: undefined }],
    ['wrong issuer', { iss: 'another-service' }],
    ['wrong audience', { aud: 'another-api' }],
    ['mismatched subject', { sub: 'someone-else' }],
    ['missing session ID', { jti: undefined }],
    ['unknown role', { role: 'superadmin' }],
    ['empty household', { householdId: '' }],
    ['non-string user', { userId: 7 }],
    ['future issue time', { iat: now + 60 }],
    ['excessive lifetime', { exp: now + 86400 }],
    ['invalid patient scope', { patientMemberId: 7 }],
    ['invalid caregiver flag', { isTemporaryCaregiver: 'false' }],
    ['invalid member scope', { memberId: 'not-a-uuid' }],
    ['invalid caregiver session ID', { grantId: '------------------------------------' }],
    ['unknown caregiver action', { caregiverActions: ['read', 'manage-medication'] }],
    ['duplicate caregiver actions', { caregiverActions: ['read', 'read'] }],
    ['non-array caregiver actions', { caregiverActions: 'read' }],
    ['simultaneous account and caregiver sessions', { accountSessionId: '11111111-1111-4111-8111-111111111111', grantId: 'grant' }],
  ])('rejects a correctly signed token with %s', async (_name, overrides) => {
    const token = await sign({ ...valid, ...overrides }, secret, 'HS256');
    expect(await verifySessionJwt(token, secret)).toBeNull();
  });

  it('issues distinct short-lived sessions bound to issuer, audience, and subject', async () => {
    const claims = { userId: 'user-1', householdId: 'household-1', role: 'admin' as const };
    const first = await verifySessionJwt(await signSessionJwt(claims, secret), secret);
    const second = await verifySessionJwt(await signSessionJwt(claims, secret), secret);
    expect(first).toMatchObject({ iss: 'homedash', aud: 'homedash-api', sub: 'user-1' });
    expect(first!.jti).toEqual(expect.any(String));
    expect(first!.jti).not.toBe(second!.jti);
    expect(first!.exp! - first!.iat!).toBe(900);
  });
});


describe('Session signing policy', () => {
  it.each(['invalid', '7d', Infinity, 1.5])('refuses invalid or excessive duration %s', async duration => {
    await expect(signSessionJwt({ userId: 'user-1', householdId: 'household-1', role: 'admin' }, 'signing-secret', duration)).rejects.toThrow();
  });
});


describe('Absolute grant expiry', () => {
  it('caps a signed access token at the original grant deadline', async () => {
    const secret = 'absolute-grant-deadline-test';
    const deadline = Math.floor(Date.now() / 1000) + 30;
    const token = await signSessionJwt({ userId: 'user-1', householdId: 'household-1', role: 'admin' }, secret, 900, deadline);
    expect((await verifySessionJwt(token, secret))?.exp).toBe(deadline);
  });
});
