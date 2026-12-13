import { createHmac } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import {
  generateCaregiverMagicToken,
  verifyCaregiverMagicToken,
} from '../src/auth/magic-link';

describe('Caregiver Magic Link Auth', () => {
  const secret = 'caregiver-magic-link-hmac-secret-32-bytes-long!';

  it('should generate and verify valid time-bound caregiver token', async () => {
    const opts = {
      householdId: '22222222-2222-2222-2222-222222222222',
      patientMemberId: '33333333-3333-3333-3333-333333333333',
      caregiverName: 'Nurse Sarah',
      ttlHours: 8,
    };

    const token = await generateCaregiverMagicToken(opts, secret);
    expect(typeof token).toBe('string');
    expect(token).toContain('.');

    const claims = await verifyCaregiverMagicToken(token, secret);
    expect(claims).not.toBeNull();
    expect(claims?.householdId).toBe(opts.householdId);
    expect(claims?.patientMemberId).toBe(opts.patientMemberId);
    expect(claims?.caregiverName).toBe(opts.caregiverName);
    expect(claims?.role).toBe('caregiver_guest');
    expect(claims?.expiresAt).toBeGreaterThan(Date.now());
  });

  it('should reject tampered caregiver token signature', async () => {
    const opts = {
      householdId: '22222222-2222-2222-2222-222222222222',
      patientMemberId: '33333333-3333-3333-3333-333333333333',
      caregiverName: 'Nurse Sarah',
      ttlHours: 8,
    };

    const token = await generateCaregiverMagicToken(opts, secret);
    const [header, payload, sig] = token.split('.');
    const tampered = `${header}.${payload}.${sig.slice(0, -4)}abcd`;

    const claims = await verifyCaregiverMagicToken(tampered, secret);
    expect(claims).toBeNull();
  });

  it('should reject expired caregiver magic link token', async () => {
    const opts = {
      householdId: '22222222-2222-2222-2222-222222222222',
      patientMemberId: '33333333-3333-3333-3333-333333333333',
      caregiverName: 'Nurse Sarah',
      ttlHours: -1, // Expired 1 hour ago
    };

    const token = await generateCaregiverMagicToken(opts, secret);
    const claims = await verifyCaregiverMagicToken(token, secret);
    expect(claims).toBeNull();
  });
});


describe('Caregiver token claim validation', () => {
  const secret = 'caregiver-token-validation-test-secret';
  const claims = { householdId: 'household-1', patientMemberId: 'patient-1', caregiverName: 'Caregiver', role: 'caregiver_guest', tokenId: 'invite-1', expiresAt: Date.now() + 60_000 };
  const signed = (payload: unknown, header = { alg: 'HS256', typ: 'CAREGIVER_MAGIC' }) => {
    const data = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
    return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
  };
  it.each([
    { expiresAt: undefined }, { expiresAt: 'tomorrow' }, { expiresAt: null },
    { patientMemberId: '' }, { householdId: '' }, { role: 'admin' }, { tokenId: undefined },
  ])('rejects signed malformed claims %j', async override => {
    expect(await verifyCaregiverMagicToken(signed({ ...claims, ...override }), secret)).toBeNull();
  });
  it('rejects tokens belonging to another protocol', async () => {
    expect(await verifyCaregiverMagicToken(signed(claims, { alg: 'HS256', typ: 'JWT' }), secret)).toBeNull();
  });
  it('gives separate invites distinct identities even in the same millisecond', async () => {
    vi.useFakeTimers();
    try {
      const invite = { householdId: 'household-1', patientMemberId: 'patient-1', caregiverName: 'Caregiver' };
      expect(await generateCaregiverMagicToken(invite, secret)).not.toBe(await generateCaregiverMagicToken(invite, secret));
    } finally { vi.useRealTimers(); }
  });
});
