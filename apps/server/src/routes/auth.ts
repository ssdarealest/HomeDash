import { createPasskeyRouter } from './passkeys';
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { CaregiverHealthActionsSchema } from '@homedash/protocol';
import {
  authMiddleware, requireRole, InMemoryCacheClient,
  type CacheClient, type SessionPayload, type PasskeyService, type CaregiverService, type IdentityRepository,
} from '@homedash/server-runtime';

export interface AuthRouterOptions {
  jwtSecret: string;
  passkeyService?: PasskeyService;
  caregiverService?: CaregiverService;
  identityRepository?: IdentityRepository;
  rpId?: string;
  rpName?: string;
  baseUrl?: string;
  cache?: CacheClient;
}
const CaregiverInviteSchema = z.object({
  patientMemberId: z.string().uuid(), caregiverName: z.string().trim().min(1).max(100),
  ttlHours: z.number().int().min(1).max(72).default(8),
  allowedActions: CaregiverHealthActionsSchema.default(['read']),
});
const OpaqueTokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const ConsumeSchema = z.object({ token: OpaqueTokenSchema });
const RefreshSchema = z.object({ refreshToken: OpaqueTokenSchema });
const InvitationIdSchema = z.object({ id: z.string().uuid() });
const SessionsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().uuid().optional() });
const SessionEventsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().uuid().optional() });

export function createAuthRouter(opts: AuthRouterOptions) {
  const router = new Hono();
  const cache = opts.cache ?? new InMemoryCacheClient();
  const activeSession = authMiddleware(opts.jwtSecret, cache);
  router.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });

  router.get('/sessions', activeSession, requireRole(['admin', 'senior', 'teen_child']),
    zValidator('query', SessionsQuerySchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Invalid session page' }, 400);
    }), async c => {
      if (!opts.identityRepository) return c.json({ error: 'Authentication unavailable' }, 503);
      const page = await opts.identityRepository.listAccountSessions(c.get('session' as any) as SessionPayload, c.req.valid('query'));
      if (page === 'unauthorized') return c.json({ error: 'Invalid or expired session' }, 401);
      if (page === 'invalid-cursor') return c.json({ error: 'Invalid session page' }, 400);
      return c.json(page);
    });

  router.get('/sessions/:id/events', activeSession, requireRole(['admin', 'senior', 'teen_child']),
    zValidator('param', InvitationIdSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Session not found' }, 404);
    }), zValidator('query', SessionEventsQuerySchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Invalid event page' }, 400);
    }), async c => {
      if (!opts.identityRepository) return c.json({ error: 'Authentication unavailable' }, 503);
      const page = await opts.identityRepository.listAccountSessionEvents(c.get('session' as any) as SessionPayload,
        c.req.valid('param').id, c.req.valid('query'));
      if (page === 'unauthorized') return c.json({ error: 'Invalid or expired session' }, 401);
      if (page === 'not-found') return c.json({ error: 'Session not found' }, 404);
      if (page === 'invalid-cursor') return c.json({ error: 'Invalid event page' }, 400);
      return c.json(page);
    });

  router.post('/sessions/:id/revoke', activeSession, requireRole(['admin', 'senior', 'teen_child']),
    zValidator('param', InvitationIdSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Session not found' }, 404);
    }), async c => {
      if (!opts.identityRepository) return c.json({ error: 'Authentication unavailable' }, 503);
      const result = await opts.identityRepository.revokeAccountSession(c.get('session' as any) as SessionPayload, c.req.valid('param').id);
      if (result === 'unauthorized') return c.json({ error: 'Invalid or expired session' }, 401);
      return result === 'revoked' ? c.body(null, 204) : c.json({ error: 'Session not found' }, 404);
    });

  router.post('/refresh', zValidator('json', RefreshSchema, (result, c) => {
    if (!result.success) return c.json({ error: 'Invalid or expired session' }, 401);
  }), async c => {
    const token = c.req.valid('json').refreshToken;
    const session = await opts.caregiverService?.refresh(token) ?? await opts.passkeyService?.refresh(token);
    return session ? c.json(session) : c.json({ error: 'Invalid or expired session' }, 401);
  });

  router.post('/caregiver/invite', activeSession, requireRole(['admin']),
    zValidator('json', CaregiverInviteSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }), async c => {
      if (!opts.caregiverService) return c.json({ error: 'Authentication unavailable' }, 503);
      const invitation = await opts.caregiverService.invite(c.get('session' as any) as SessionPayload, c.req.valid('json'));
      if (!invitation) return c.json({ error: 'Forbidden: invitation scope is not available' }, 403);
      return c.json({ ...invitation, inviteUrl: `${opts.baseUrl ?? 'http://localhost:3000'}/invite/caregiver?token=${encodeURIComponent(invitation.token)}` });
    });

  router.post('/caregiver/consume', zValidator('json', ConsumeSchema, (result, c) => {
    if (!result.success) return c.json({ error: 'Invalid or expired invitation' }, 401);
  }), async c => {
    if (!opts.caregiverService) return c.json({ error: 'Authentication unavailable' }, 503);
    const session = await opts.caregiverService.consume(c.req.valid('json').token);
    return session ? c.json(session) : c.json({ error: 'Invalid or expired invitation' }, 401);
  });

  router.get('/caregiver/invitations', activeSession, requireRole(['admin']), async c => {
    if (!opts.identityRepository) return c.json({ error: 'Authentication unavailable' }, 503);
    const invitations = await opts.identityRepository.listCaregiverInvitations(c.get('session' as any) as SessionPayload);
    return invitations ? c.json(invitations) : c.json({ error: 'Invalid or expired session' }, 401);
  });

  router.post('/caregiver/invitations/:id/revoke', activeSession, requireRole(['admin']),
    zValidator('param', InvitationIdSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Invitation not found' }, 404);
    }), async c => {
      if (!opts.identityRepository) return c.json({ error: 'Authentication unavailable' }, 503);
      const revoked = await opts.identityRepository.revokeCaregiverInvitation(c.get('session' as any) as SessionPayload, c.req.valid('param').id);
      return revoked ? c.body(null, 204) : c.json({ error: 'Invitation not found' }, 404);
    });

  router.post('/logout', activeSession, async c => {
    const session = c.get('session' as any) as SessionPayload;
    if (session.accountSessionId) await opts.identityRepository?.revokeSession(session.accountSessionId, session.userId, session.householdId);
    if (session.grantId) await opts.identityRepository?.revokeCaregiverSession(session);
    const remaining = session.exp! - Math.floor(Date.now() / 1000);
    if (remaining > 0) await cache.set(`revoked:session:${session.jti}`, '1', remaining);
    return c.body(null, 204);
  });

  router.get('/me', activeSession, c => {
    const session = c.get('session' as any) as SessionPayload;
    return c.json({ userId: session.userId, memberId: session.memberId ?? null, householdId: session.householdId, role: session.role,
      isTemporaryCaregiver: session.isTemporaryCaregiver ?? false, patientMemberId: session.patientMemberId ?? null,
      allowedActions: session.caregiverActions ?? null, expiresAt: session.exp ? new Date(session.exp * 1000).toISOString() : null });
  });
  router.route('/passkey', createPasskeyRouter({ service: opts.passkeyService, jwtSecret: opts.jwtSecret, cache }));
  return router;
}
