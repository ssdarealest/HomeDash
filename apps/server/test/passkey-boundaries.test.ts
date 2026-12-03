import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

const jwtSecret = 'passkey-boundary-fixture-secret';
describe('Passkey bootstrap boundary', () => {
  it('fails closed when the identity repository is absent', async () => {
    const response = await createApp({ jwtSecret }).request('/api/v1/auth/passkey/login/options', { method: 'POST' });
    expect(response.status).toBe(503);
  });
  it('does not expose an unconfigured bootstrap flow', async () => {
    const response = await createApp({ jwtSecret }).request('/api/v1/auth/passkey/bootstrap/options', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fullName: 'Owner', householdName: 'Home' }),
    });
    expect(response.status).toBe(503);
  });
  it('bounds public WebAuthn requests before decoding JSON or attestation data', async () => {
    const response = await createApp({ jwtSecret }).request('/api/v1/auth/passkey/login/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: 'x'.repeat(70_000) }),
    });
    expect(response.status).toBe(413);
  });

});
