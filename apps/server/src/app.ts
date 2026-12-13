import { Hono } from 'hono';
import type postgres from 'postgres';
import { cors } from 'hono/cors';
import { zValidator } from '@hono/zod-validator';
import {
  BreakGlassInitiateSchema,
  createOpenAPIDocument,
} from '@homedash/protocol';
import {
  authMiddleware,
  requireRole,
  caregiverCapabilityBoundary,
  SyncService,
  SyncPubSub,
  InMemorySyncJournalStore,
  DailyOpsService,
  HealthService,
  FinanceService,
  AndroidIngestService,
  VaultBreakGlassService,
  BotNotificationDispatcher,
  type CacheClient,
  InMemoryCacheClient,
  PasskeyService,
  CaregiverService,
  type IdentityRepository,
} from '@homedash/server-runtime';
import { createAuthRouter } from './routes/auth';
import { createSyncRouter } from './routes/sync';
import { createRealtimeRouter } from './routes/realtime';
import { createDailyOpsRouter } from './routes/daily-ops';
import { createHealthRouter } from './routes/health';
import { createFinanceRouter } from './routes/finance';
import { createIngestRouter } from './routes/ingest';
import { createVaultBreakGlassRouter } from './routes/vault-break-glass';
import { createNotificationsRouter } from './routes/notifications';
import { credentialExchangeRateLimit } from './auth-rate-limit';

export interface AppOptions {
  jwtSecret?: string;
  authCache?: CacheClient;
  identityRepository?: IdentityRepository;
  runtimeDatabase?: postgres.Sql;
  bootstrapSecret?: string;
  webauthnOrigin?: string;
  rpName?: string;
  rpId?: string;
  corsOrigins?: string[];
  isReady?: () => boolean;
  syncService?: SyncService;
  pubsub?: SyncPubSub;
  dailyOpsService?: DailyOpsService;
  healthService?: HealthService;
  financeService?: FinanceService;
  androidIngestService?: AndroidIngestService;
  vaultBreakGlassService?: VaultBreakGlassService;
  botDispatcher?: BotNotificationDispatcher;
  botSecretToken?: string;
}

export function createApp(opts?: AppOptions) {
  const app = new Hono();
  const jwtSecret = opts?.jwtSecret || process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET must be provided when constructing the server app.');
  }
  const authCache = opts?.authCache ?? new InMemoryCacheClient();
  const identityRepository = opts?.identityRepository;
  if (opts?.runtimeDatabase && !identityRepository) {
    throw new Error('A persisted identity repository is required with the runtime database.');
  }
  const sessionAuthority = identityRepository
    ? async (session: import('@homedash/server-runtime').SessionPayload) => identityRepository.authorize(session)
    : undefined;
  const passkeyService = identityRepository ? new PasskeyService({ repository: identityRepository, cache: authCache, jwtSecret,
    rpId: opts?.rpId ?? 'localhost', rpName: opts?.rpName ?? 'HomeDash Family OS', origin: opts?.webauthnOrigin ?? 'http://localhost:3000', bootstrapSecret: opts?.bootstrapSecret }) : undefined;
  const caregiverService = identityRepository ? new CaregiverService(identityRepository, jwtSecret) : undefined;
  const pubsub = opts?.pubsub || new SyncPubSub();
  const healthService = opts?.healthService || new HealthService();
  const financeService = opts?.financeService || new FinanceService();
  const dailyOpsService =
    opts?.dailyOpsService ||
    new DailyOpsService({
      getAllergies: async (hId) => healthService.getAllergies(hId),
      logExpense: async (tx) => financeService.createTransaction(tx as any),
      creditAllowance: async (al) => {
        const accounts = await financeService.getAccounts(al.householdId);
        const allowanceAccount = accounts.find(
          (a) => a.ownerMemberId === al.memberId && a.accountType === 'personal_allowance'
        );
        if (allowanceAccount) {
          return financeService.createTransaction({
            householdId: al.householdId,
            accountId: allowanceAccount.id,
            amountCents: al.amountCents,
            transactionType: 'income',
            category: 'Allowance',
            description: `Chore reward: ${al.title}`,
            source: 'manual',
          });
        }
        return null;
      },
    });
  const androidIngestService =
    opts?.androidIngestService || new AndroidIngestService(financeService);
  const vaultBreakGlassService =
    opts?.vaultBreakGlassService || new VaultBreakGlassService();
  const botDispatcher = opts?.botDispatcher || new BotNotificationDispatcher();
  const syncService =
    opts?.syncService ||
    new SyncService({
      journalStore: new InMemorySyncJournalStore(),
      pubsub,
    });

  // Enable CORS
  app.use('*', cors({
    origin: opts?.corsOrigins?.length ? opts.corsOrigins : '*',
    exposeHeaders: ['Retry-After'],
  }));

  // Before credential parsing, presented bearer validation and database work.
  app.use('*', credentialExchangeRateLimit(authCache, jwtSecret));

  // Validate presented sessions and revocation once before any router, including
  // legacy aliases and SSE. Individual protected routers still require auth.
  app.use('*', async (c, next) => {
    c.set('authCache' as any, authCache);
    c.set('sessionAuthority' as any, sessionAuthority);
    // Public credential exchanges authenticate their own credential, even if
    // common client headers still contain a stale access token.
    if (c.req.header('Authorization') && c.req.path !== '/api/v1/auth/refresh' && c.req.path !== '/api/v1/auth/caregiver/consume' && !/^\/api\/v1\/auth\/passkey\/(?:login|bootstrap)\/(?:options|verify)$/.test(c.req.path)) {
      return authMiddleware(jwtSecret, authCache, sessionAuthority)(c, next);
    }
    await next();
  });

  // Guest capabilities are explicit; patient/resource checks live in the health boundary.
  app.use('*', caregiverCapabilityBoundary());

  // Health check
  app.get('/health', (c) => {
    return c.json({
      status: 'ok',
      service: 'homedash-api',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', (c) => {
    if (!(opts?.isReady?.() ?? true)) {
      return c.json({
        status: 'not_ready',
        service: 'homedash-api',
      }, 503);
    }

    return c.json({
      status: 'ready',
      service: 'homedash-api',
    });
  });

  // OpenAPI specification
  app.get('/openapi.json', (c) => {
    return c.json(createOpenAPIDocument());
  });

  // Mount Auth Router under /api/v1/auth
  const authRouter = createAuthRouter({
    jwtSecret,
    cache: authCache,
    passkeyService,
    caregiverService,
    identityRepository,
    baseUrl: opts?.webauthnOrigin ?? 'http://localhost:3000',
    rpId: opts?.rpId,
  });
  app.route('/api/v1/auth', authRouter);

  // Mount Sync Router under /api/v1/sync and /sync
  const syncRouter = createSyncRouter({
    syncService,
    jwtSecret,
  });
  app.route('/api/v1/sync', syncRouter);
  app.route('/sync', syncRouter);

  // Mount Realtime Router under /api/v1/realtime and /realtime
  const realtimeRouter = createRealtimeRouter({
    pubsub,
    jwtSecret,
    authCache,
    sessionAuthority,
  });
  app.route('/api/v1/realtime', realtimeRouter);
  app.route('/realtime', realtimeRouter);

  // Mount Daily Ops Router under /api/v1/daily-ops
  const dailyOpsRouter = createDailyOpsRouter({
    dailyOpsService,
    jwtSecret,
    runtimeDatabase: opts?.runtimeDatabase,
  });
  app.route('/api/v1/daily-ops', dailyOpsRouter);

  // Mount Health Router under /api/v1/health
  const healthRouter = createHealthRouter({
    healthService,
    jwtSecret,
    runtimeDatabase: opts?.runtimeDatabase,
  });
  app.route('/api/v1/health', healthRouter);

  // Mount Finance Router under /api/v1/finance
  const financeRouter = createFinanceRouter({
    financeService,
    jwtSecret,
    runtimeDatabase: opts?.runtimeDatabase,
  });
  app.route('/api/v1/finance', financeRouter);

  // Mount Ingest Router under /api/v1/ingest
  const ingestRouter = createIngestRouter({
    androidIngestService,
  });
  app.route('/api/v1/ingest', ingestRouter);

  // Mount Vault Break-Glass Router under /api/v1/vault/break-glass and /vault/break-glass
  const vaultBreakGlassRouter = createVaultBreakGlassRouter({
    vaultBreakGlassService,
    jwtSecret,
  });
  app.route('/api/v1/vault/break-glass', vaultBreakGlassRouter);
  app.route('/vault/break-glass', vaultBreakGlassRouter);

  // Mount Notifications Router under /api/v1/notifications
  const notificationsRouter = createNotificationsRouter({
    healthService,
    botDispatcher,
    botSecretToken: opts?.botSecretToken,
  });
  app.route('/api/v1/notifications', notificationsRouter);

  return app;
}
