export interface CaregiverTokenOptions {
  householdId: string;
  patientMemberId: string;
  caregiverName: string;
  ttlHours?: number;
}

export interface CaregiverTokenClaims {
  householdId: string;
  patientMemberId: string;
  caregiverName: string;
  role: 'caregiver_guest';
  tokenId: string;
  expiresAt: number;
}

function base64UrlEncode(str: string): string {
  return Buffer.from(str)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str: string): string {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  return Buffer.from(base64, 'base64').toString('utf-8');
}

async function computeHmacSha256(data: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret) as any,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data) as any);
  return Buffer.from(sig)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/** @deprecated Legacy HMAC format; HTTP issuance/consumption uses persisted opaque tokens. */
export async function generateCaregiverMagicToken(
  opts: CaregiverTokenOptions,
  secret: string
): Promise<string> {
  const ttl = opts.ttlHours ?? 8;
  const expiresAt = Date.now() + ttl * 3600 * 1000;

  const header = { alg: 'HS256', typ: 'CAREGIVER_MAGIC' };
  const payload: CaregiverTokenClaims = {
    householdId: opts.householdId,
    patientMemberId: opts.patientMemberId,
    caregiverName: opts.caregiverName,
    role: 'caregiver_guest',
    tokenId: crypto.randomUUID(),
    expiresAt,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const signature = await computeHmacSha256(dataToSign, secret);

  return `${dataToSign}.${signature}`;
}

/** @deprecated Verifies only the legacy format; this never authorizes HTTP access. */
export async function verifyCaregiverMagicToken(
  token: string,
  secret: string
): Promise<CaregiverTokenClaims | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [encodedHeader, encodedPayload, signature] = parts;
    const dataToSign = `${encodedHeader}.${encodedPayload}`;
    const expectedSig = await computeHmacSha256(dataToSign, secret);

    const sigBuf = Buffer.from(signature);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length) {
      return null;
    }
    // Constant-time comparison to prevent timing attacks
    let match = 0;
    for (let i = 0; i < sigBuf.length; i++) {
      match |= sigBuf[i] ^ expectedBuf[i];
    }
    if (match !== 0) {
      return null;
    }

    const header = JSON.parse(base64UrlDecode(encodedHeader));
    const payload: CaregiverTokenClaims = JSON.parse(base64UrlDecode(encodedPayload));
    const nonempty = (value: unknown): value is string =>
      typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
    if (
      header.alg !== 'HS256' || header.typ !== 'CAREGIVER_MAGIC' ||
      payload.role !== 'caregiver_guest' || !nonempty(payload.tokenId) ||
      !nonempty(payload.householdId) || !nonempty(payload.patientMemberId) ||
      !nonempty(payload.caregiverName) || !Number.isSafeInteger(payload.expiresAt) ||
      Date.now() >= payload.expiresAt
    ) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}
