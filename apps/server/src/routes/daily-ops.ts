import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  GroceryItemCreateSchema,
  GroceryItemCheckSchema,
  GroceryCheckoutSchema,
  MealPlanCreateSchema,
  ChoreToggleSchema,
  ChoreVerifySchema,
} from '@homedash/protocol';
import {
  authMiddleware,
  requireRole,
  DailyOpsService,
  AccessDeniedError,
  FinanceService,
  MoneyCommandError,
  PostgresDailyMoneyRepository,
  PostgresFinanceLedgerRepository,
  PostgresAllergyRepository,
  getRlsTransaction,
  rlsContextMiddleware,
} from '@homedash/server-runtime';
import postgres from 'postgres';
import { z } from 'zod';

export interface DailyOpsRouterOptions {
  dailyOpsService: DailyOpsService;
  jwtSecret: string;
  runtimeDatabase?: postgres.Sql;
}

const ChoreCreateInputSchema = z.object({
  householdId: z.string().uuid(),
  title: z.string().min(1).max(120),
  assignedMemberId: z.string().uuid().optional(),
  recurrenceRule: z.string().optional(),
  rewardPoints: z.number().int().nonnegative().optional(),
  allowanceCents: z.number().int().nonnegative().optional(),
});

export function createDailyOpsRouter(opts: DailyOpsRouterOptions) {
  const router = new Hono();
  const { dailyOpsService, jwtSecret } = opts;
  const requestMoneyService = (context: Parameters<typeof getRlsTransaction>[0]) => {
    if (!opts.runtimeDatabase) return dailyOpsService;
    const transaction = getRlsTransaction(context);
    const finance = new FinanceService({ ledgerRepository: new PostgresFinanceLedgerRepository(transaction) });
    return new DailyOpsService({ moneyRepository: new PostgresDailyMoneyRepository(transaction, finance) });
  };

  router.onError((error, c) => {
    if (error instanceof AccessDeniedError) {
      return c.json({ error: 'Forbidden: household mismatch' }, 403);
    }
    if (error instanceof MoneyCommandError) return c.json({ error: error.message }, error.status);
    throw error;
  });

  router.use('*', authMiddleware(jwtSecret));

  // Middleware ensuring caller's session matches any query or body householdId
  router.use('*', async (c, next) => {
    const session = c.get('session' as any);
    const queryHouseholdId = c.req.query('householdId');
    if (queryHouseholdId && session && queryHouseholdId !== session.householdId) {
      return c.json({ error: 'Forbidden: household mismatch' }, 403);
    }
    await next();
  });

  if (opts.runtimeDatabase) router.use('*', rlsContextMiddleware(() => opts.runtimeDatabase!));

  // --- Grocery ---
  router.get('/grocery', async (c) => {
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const items = await requestMoneyService(c).getGroceryItems(householdId);
    return c.json(items);
  });

  router.post(
    '/grocery',
    zValidator('json', GroceryItemCreateSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const session = c.get('session' as any);
      const data = c.req.valid('json');
      if (data.householdId !== session.householdId) {
        return c.json({ error: 'Forbidden: household mismatch' }, 403);
      }
      const item = await requestMoneyService(c).createGroceryItem(data);
      return c.json(item, 201);
    }
  );

  router.patch(
    '/grocery/:id/check',
    zValidator('json', GroceryItemCheckSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const id = c.req.param('id');
      const session = c.get('session' as any);
      const { isChecked, checkedByMemberId } = c.req.valid('json');
      if (session.memberId && checkedByMemberId && checkedByMemberId !== session.memberId) {
        return c.json({ error: 'A grocery check can only be attributed to the current member' }, 403);
      }
      const item = await requestMoneyService(c).checkGroceryItem(
        id, isChecked, session.memberId ?? checkedByMemberId ?? session.userId, session.householdId
      );
      if (!item) return c.json({ error: 'Item not found' }, 404);
      return c.json(item);
    }
  );

  router.post(
    '/grocery/checkout',
    requireRole(['admin', 'senior', 'teen_child']),
    zValidator('json', GroceryCheckoutSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const session = c.get('session' as any);
      const data = c.req.valid('json');
      if (data.householdId !== session.householdId) {
        return c.json({ error: 'Forbidden: household mismatch' }, 403);
      }
      const result = await requestMoneyService(c).checkoutGroceryList(data);
      return c.json(result);
    }
  );

  // --- Meal Plans ---
  router.get('/meal-plans', async (c) => {
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const plans = await dailyOpsService.getMealPlans(householdId);
    return c.json(plans);
  });

  router.post(
    '/meal-plans',
    zValidator('json', MealPlanCreateSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const session = c.get('session' as any);
      const data = c.req.valid('json');
      if (data.householdId !== session.householdId) {
        return c.json({ error: 'Forbidden: household mismatch' }, 403);
      }
      const allergies = opts.runtimeDatabase
        ? await new PostgresAllergyRepository(getRlsTransaction(c)).getAllergies(session.householdId)
        : undefined;
      const result = await dailyOpsService.createMealPlan(data, allergies);
      return c.json(result, 201);
    }
  );

  // --- Chores ---
  router.get('/chores', async (c) => {
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const chores = await requestMoneyService(c).getChores(householdId);
    return c.json(chores);
  });

  router.post(
    '/chores',
    zValidator('json', ChoreCreateInputSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const session = c.get('session' as any);
      const data = c.req.valid('json');
      if (data.householdId !== session.householdId) {
        return c.json({ error: 'Forbidden: household mismatch' }, 403);
      }
      const chore = await requestMoneyService(c).createChore(data);
      return c.json(chore, 201);
    }
  );

  router.patch(
    '/chores/:id/toggle',
    zValidator('json', ChoreToggleSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const id = c.req.param('id');
      const session = c.get('session' as any);
      const { isCompleted } = c.req.valid('json');
      const chore = await requestMoneyService(c).toggleChore(id, isCompleted, session.householdId);
      if (!chore) return c.json({ error: 'Chore not found' }, 404);
      return c.json(chore);
    }
  );

  router.post(
    '/chores/:id/verify',
    requireRole(['admin']),
    zValidator('json', ChoreVerifySchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const id = c.req.param('id');
      const session = c.get('session' as any);
      const { verified } = c.req.valid('json');
      const res = await requestMoneyService(c).verifyChore(id, verified, session.householdId);
      if (!res) return c.json({ error: 'Chore not found' }, 404);
      return c.json(res);
    }
  );

  router.get('/chores/points/:memberId', async (c) => {
    const memberId = c.req.param('memberId');
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const totalPoints = await requestMoneyService(c).getMemberPoints(householdId, memberId);
    return c.json({ memberId, totalPoints });
  });

  return router;
}
