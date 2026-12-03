import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import {
  authMiddleware,
  requireRole,
  signSessionJwt,
  verifySessionJwt,
  generateCaregiverMagicToken,
  verifyCaregiverMagicToken,
  InMemoryCacheClient,
  type CacheClient,
  type SessionPayload,
} from '@homedash/server-runtime';

export interface AuthRouterOptions {
  jwtSecret: string;
  magicLinkSecret?: string;
  rpId?: string;
  rpName?: string;
  baseUrl?: string;
  cache?: CacheClient;
}

const CaregiverInviteSchema = z.object({
  patientMemberId: z.string().uuid(),
  caregiverName: z.string().min(1).max(100),
  ttlHours: z.number().int().min(1).max(72).default(8),
});

const CaregiverConsumeSchema = z.object({
  token: z.string().min(10),
});

const PasskeyRegisterOptionsSchema = z.object({
  username: z.string().min(3),
  displayName: z.string().min(1),
});

const RefreshSchema = z.object({ refreshToken: z.string().regex(/^[a-f0-9]{64}$/) });
const CaregiverGrantSchema = z.object({
  userId: z.string().min(1), householdId: z.string().min(1), patientMemberId: z.string().min(1),
  caregiverName: z.string().min(1), expiresAt: z.number().int().positive(),
});
type CaregiverGrant = z.infer<typeof CaregiverGrantSchema>;
const tokenDigest = (token: string) => createHash('sha256').update(token).digest('hex');

export function createAuthRouter(opts: AuthRouterOptions) {
  const router = new Hono();
  const magicSecret = opts.magicLinkSecret || opts.jwtSecret;
  const rpId = opts.rpId || 'localhost';
  const rpName = opts.rpName || 'HomeDash Family OS';
  const baseUrl = opts.baseUrl || 'http://localhost:3000';
  const cache = opts.cache || new InMemoryCacheClient();

  async function issueCaregiverSession(grantId: string, grant: CaregiverGrant) {
    const remaining = Math.floor((grant.expiresAt - Date.now()) / 1000);
    if (remaining <= 0) return null;
    const sessionToken = await signSessionJwt({
      userId: grant.userId, householdId: grant.householdId, role: 'caregiver_guest',
      isTemporaryCaregiver: true, patientMemberId: grant.patientMemberId, grantId,
    }, opts.jwtSecret, Math.min(remaining, 900), Math.floor(grant.expiresAt / 1000));
    const refreshToken = randomBytes(32).toString('hex');
    await cache.set(`auth:refresh:${tokenDigest(refreshToken)}`, grantId, Math.ceil((grant.expiresAt - Date.now()) / 1000));
    const session = await verifySessionJwt(sessionToken, opts.jwtSecret);
    if (!session) return null;
    return {
      sessionToken, refreshToken, refreshExpiresAt: new Date(grant.expiresAt).toISOString(),
      role: 'caregiver_guest', householdId: grant.householdId, patientMemberId: grant.patientMemberId,
      caregiverName: grant.caregiverName, expiresAt: new Date(session.exp! * 1000).toISOString(),
    };
  }

  router.post('/refresh', zValidator('json', RefreshSchema, (result, c) => {
    if (!result.success) return c.json({ error: 'Invalid or expired session' }, 401);
  }), async (c) => {
    const digest = tokenDigest(c.req.valid('json').refreshToken);
    const grantId = await cache.get(`auth:refresh:${digest}`);
    if (!grantId) return c.json({ error: 'Invalid or expired session' }, 401);
    const raw = await cache.get(`auth:grant:${grantId}`);
    let grant: CaregiverGrant | undefined;
    try {
      const result = CaregiverGrantSchema.safeParse(JSON.parse(raw ?? 'null'));
      if (result.success) grant = result.data;
    } catch { /* Malformed or missing cached grants fail closed. */ }
    const remaining = grant ? Math.floor((grant.expiresAt - Date.now()) / 1000) : 0;
    if (!grant || remaining <= 0 || !await cache.setIfAbsent(`revoked:refresh:${digest}`, '1', Math.ceil((grant.expiresAt - Date.now()) / 1000))) {
      return c.json({ error: 'Invalid or expired session' }, 401);
    }
    await cache.del(`auth:refresh:${digest}`);
    const session = await issueCaregiverSession(grantId, grant);
    if (!session) return c.json({ error: 'Invalid or expired session' }, 401);
    return c.json(session);
  });

  // 1. Generate Caregiver Magic Link (Admin only)
  router.post(
    '/caregiver/invite',
    authMiddleware(opts.jwtSecret, cache),
    requireRole(['admin']),
    zValidator('json', CaregiverInviteSchema, (result, c) => {
      if (!result.success) {
        return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
      }
    }),
    async (c) => {
      const session = c.get('session' as any) as SessionPayload;
      const { patientMemberId, caregiverName, ttlHours } = c.req.valid('json');

      const token = await generateCaregiverMagicToken(
        {
          householdId: session.householdId,
          patientMemberId,
          caregiverName,
          ttlHours,
        },
        magicSecret
      );

      const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
      const inviteUrl = `${baseUrl}/invite/caregiver?token=${encodeURIComponent(token)}`;

      return c.json({
        token,
        inviteUrl,
        expiresAt,
        caregiverName,
        patientMemberId,
      });
    }
  );

  // 2. Consume Caregiver Magic Link with Replay Protection
  router.post(
    '/caregiver/consume',
    zValidator('json', CaregiverConsumeSchema, (result, c) => {
      if (!result.success) {
        return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
      }
    }),
    async (c) => {
      const { token } = c.req.valid('json');

      const claims = await verifyCaregiverMagicToken(token, magicSecret);
      if (!claims) {
        return c.json({ error: 'Invalid or expired invitation' }, 401);
      }
      const now = Date.now();
      const remainingSeconds = Math.floor((claims.expiresAt - now) / 1000);
      if (remainingSeconds <= 0) {
        return c.json({ error: 'Invalid or expired invitation' }, 401);
      }
      // Atomic across replicas. Cache keys contain no reusable credential.
      const digest = createHash('sha256').update(token).digest('hex');
      const reserved = await cache.setIfAbsent(`revoked:magic:${digest}`, '1', Math.ceil((claims.expiresAt - now) / 1000));
      if (!reserved) {
        return c.json({ error: 'Invalid or expired invitation' }, 401);
      }

      const grantId = crypto.randomUUID();
      const grant: CaregiverGrant = { ...claims, userId: crypto.randomUUID() };
      await cache.set(`auth:grant:${grantId}`, JSON.stringify(grant), Math.ceil((claims.expiresAt - now) / 1000));
      const session = await issueCaregiverSession(grantId, grant);
      if (!session) return c.json({ error: 'Invalid or expired invitation' }, 401);
      return c.json(session);
    }
  );

  router.post('/logout', authMiddleware(opts.jwtSecret, cache), async (c) => {
    const session = c.get('session' as any) as SessionPayload;
    if (session.grantId) await cache.del(`auth:grant:${session.grantId}`);
    const remaining = session.exp! - Math.floor(Date.now() / 1000);
    if (remaining > 0) await cache.set(`revoked:session:${session.jti}`, '1', remaining);
    return c.body(null, 204);
  });

  // 3. Current Authenticated Profile / Session Check
  router.get('/me', authMiddleware(opts.jwtSecret, cache), async (c) => {
    const session = c.get('session' as any) as SessionPayload;
    return c.json({
      userId: session.userId,
      householdId: session.householdId,
      role: session.role,
      isTemporaryCaregiver: session.isTemporaryCaregiver ?? false,
      patientMemberId: session.patientMemberId ?? null,
      expiresAt: session.exp ? new Date(session.exp * 1000).toISOString() : null,
    });
  });

  // 4. WebAuthn Passkey Registration Options (Stores challenge with 5-min TTL)
  router.post(
    '/passkey/register/options',
    authMiddleware(opts.jwtSecret, cache),
    zValidator('json', PasskeyRegisterOptionsSchema, (result, c) => {
      if (!result.success) {
        return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
      }
    }),
    async (c) => {
      const session = c.get('session' as any) as SessionPayload;
      const { username, displayName } = c.req.valid('json');
      const randomChallenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32)))
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

      // Persist challenge with 5-minute TTL to prevent replay
      await cache.set(`passkey:register:${session.householdId}:${session.userId}:${session.jti}`, randomChallenge, 300);

      const userIdBase64 = Buffer.from(session.userId).toString('base64url');

      return c.json({
        challenge: randomChallenge,
        rp: {
          name: rpName,
          id: rpId,
        },
        user: {
          id: userIdBase64,
          name: username,
          displayName,
        },
        pubKeyCredParams: [
          { alg: -7, type: 'public-key' }, // ES256
          { alg: -257, type: 'public-key' }, // RS256
        ],
        timeout: 60000,
        attestation: 'none',
      });
    }
  );

  // 5. WebAuthn Passkey Login Options (Stores challenge with 5-min TTL)
  router.post('/passkey/login/options', async (c) => {
    const randomChallenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32)))
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    // Persist login challenge with 5-minute TTL
    await cache.set(`passkey:challenge:anon:${randomChallenge}`, randomChallenge, 300);

    return c.json({
      challenge: randomChallenge,
      rpId,
      timeout: 60000,
      userVerification: 'preferred',
    });
  });

  return router;
}
