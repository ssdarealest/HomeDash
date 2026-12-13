import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { authMiddleware, type PasskeyService, type CacheClient, type SessionPayload } from '@homedash/server-runtime';

const BootstrapInput = z.object({ fullName: z.string().trim().min(1).max(120), householdName: z.string().trim().min(1).max(100).optional(), householdId: z.string().uuid().optional() })
  .refine(input => !!input.householdId || !!input.householdName);
const VerificationInput = z.object({ challengeId: z.string().regex(/^[a-f0-9]{64}$/),
  response: z.object({ id: z.string().min(1).max(1024), rawId: z.string().min(1).max(2048), type: z.literal('public-key'), response: z.record(z.unknown()), clientExtensionResults: z.record(z.unknown()).default({}) }).passthrough(),
  householdId: z.string().uuid().optional(),
});
const invalid = (result: { success: boolean }, c: Context) => {
  if (!result.success) return c.json({ error: 'Authentication failed' }, 401);
};

export function createPasskeyRouter(options: { service?: PasskeyService; jwtSecret: string; cache: CacheClient }) {
  const router = new Hono();
  router.use('*', bodyLimit({ maxSize: 64 * 1024, onError: c => c.json({ error: 'Request too large' }, 413) }));
  router.use('/register/*', authMiddleware(options.jwtSecret, options.cache));
  router.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!options.service) return c.json({ error: 'Authentication is not configured' }, 503);
    await next();
  });
  router.post('/bootstrap/options', zValidator('json', BootstrapInput, invalid), async c => {
    const result = await options.service!.bootstrapOptions(c.req.header('X-HomeDash-Bootstrap-Token'), c.req.valid('json'));
    return result ? c.json(result) : c.json({ error: 'Authentication failed' }, 401);
  });
  router.post('/bootstrap/verify', zValidator('json', VerificationInput, invalid), async c => {
    const { challengeId, response } = c.req.valid('json');
    const result = await options.service!.bootstrapVerify(c.req.header('X-HomeDash-Bootstrap-Token'), challengeId, response as unknown as Parameters<PasskeyService['bootstrapVerify']>[2]);
    return result ? c.json(result) : c.json({ error: 'Authentication failed' }, 401);
  });
  router.post('/register/options', async c => {
    const result = await options.service!.registerOptions(c.get('session' as any) as SessionPayload);
    return result ? c.json(result) : c.json({ error: 'Authentication failed' }, 401);
  });
  router.post('/register/verify', zValidator('json', VerificationInput, invalid), async c => {
    const { challengeId, response } = c.req.valid('json');
    const result = await options.service!.registerVerify(c.get('session' as any) as SessionPayload, challengeId, response as unknown as Parameters<PasskeyService['registerVerify']>[2]);
    return result ? c.json({ verified: true }) : c.json({ error: 'Authentication failed' }, 401);
  });
  router.post('/login/options', async c => c.json(await options.service!.loginOptions()));
  router.post('/login/verify', zValidator('json', VerificationInput, invalid), async c => {
    const { challengeId, response, householdId } = c.req.valid('json');
    const result = await options.service!.loginVerify(challengeId, response as unknown as Parameters<PasskeyService['loginVerify']>[1], householdId);
    return result ? c.json(result) : c.json({ error: 'Authentication failed' }, 401);
  });
  return router;
}
