import { sign, verify } from 'hono/jwt';
import { CaregiverHealthActionsSchema, type CaregiverHealthAction, type UserRole } from '@homedash/protocol';

export interface SessionPayload {
  userId: string;
  householdId: string;
  role: UserRole;
  isTemporaryCaregiver?: boolean;
  patientMemberId?: string;
  grantId?: string;
  accountSessionId?: string;
  memberId?: string;
  caregiverActions?: CaregiverHealthAction[];
  iss?: string;
  aud?: string;
  sub?: string;
  jti?: string;
  exp?: number;
  iat?: number;
}

export function parseDurationToSeconds(duration: string | number): number {
  if (typeof duration === 'number') return duration;
  const match = duration.match(/^(-?\d+)\s*(s|m|h|d)?$/);
  if (!match) throw new Error('Invalid session duration.');
  const val = parseInt(match[1], 10);
  const unit = match[2];
  switch (unit) {
    case 's':
      return val;
    case 'm':
      return val * 60;
    case 'h':
      return val * 3600;
    case 'd':
      return val * 86400;
    default:
      return val;
  }
}

export async function signSessionJwt(
  payload: Omit<SessionPayload, 'exp' | 'iat'>,
  secret: string,
  expiresIn: string | number = '15m',
  notAfterEpochSeconds?: number
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const seconds = parseDurationToSeconds(expiresIn);
  if (!Number.isFinite(seconds) || !Number.isInteger(seconds) || seconds > 3600) {
    throw new Error('Session lifetime must be an integer of at most one hour.');
  }
  const jwtPayload: SessionPayload = {
    ...payload,
    iss: 'homedash',
    aud: 'homedash-api',
    sub: payload.userId,
    jti: crypto.randomUUID(),
    iat: now,
    exp: Math.min(now + seconds, notAfterEpochSeconds ?? Infinity),
  };

  return sign(jwtPayload as any, secret, 'HS256');
}

export async function verifySessionJwt(
  token: string,
  secret: string
): Promise<SessionPayload | null> {
  try {
    const payload = (await verify(token, secret, 'HS256')) as unknown as SessionPayload;
    const now = Math.floor(Date.now() / 1000);
    const nonempty = (value: unknown): value is string =>
      typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
    if (
      payload.iss !== 'homedash' || payload.aud !== 'homedash-api' ||
      !nonempty(payload.userId) || payload.sub !== payload.userId ||
      !nonempty(payload.householdId) || !nonempty(payload.jti) ||
      !['admin', 'senior', 'teen_child', 'caregiver_guest'].includes(payload.role) ||
      !Number.isInteger(payload.exp) || !Number.isInteger(payload.iat) ||
      payload.exp! <= now || payload.iat! > now ||
      payload.exp! <= payload.iat! || payload.exp! - payload.iat! > 3600 ||
      (payload.accountSessionId !== undefined && (typeof payload.accountSessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.accountSessionId))) ||
      (payload.memberId !== undefined && (typeof payload.memberId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.memberId))) ||
      (payload.accountSessionId !== undefined && payload.grantId !== undefined) ||
      (payload.caregiverActions !== undefined && !CaregiverHealthActionsSchema.safeParse(payload.caregiverActions).success) ||
      (payload.grantId !== undefined && (typeof payload.grantId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.grantId))) ||
      (payload.patientMemberId !== undefined && !nonempty(payload.patientMemberId)) ||
      (payload.isTemporaryCaregiver !== undefined && typeof payload.isTemporaryCaregiver !== 'boolean')
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export const signSessionToken = signSessionJwt;
export const verifySessionToken = verifySessionJwt;

