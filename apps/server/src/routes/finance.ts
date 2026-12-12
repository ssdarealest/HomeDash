import { Hono, type Context } from 'hono';
import postgres from 'postgres';
import { zValidator } from '@hono/zod-validator';
import {
  FinanceAccountCreateSchema,
  FinanceTransactionCreateSchema,
  UtilityBillCreateSchema,
} from '@homedash/protocol';
import {
  authMiddleware,
  requireRole,
  FinanceService,
  MoneyCommandError,
  PostgresFinanceLedgerRepository,
  PostgresUtilityBillRepository,
  getRlsTransaction,
  rlsContextMiddleware,
} from '@homedash/server-runtime';

export interface FinanceRouterOptions {
  financeService: FinanceService;
  jwtSecret: string;
  runtimeDatabase?: postgres.Sql;
}

export function createFinanceRouter(opts: FinanceRouterOptions) {
  const router = new Hono();
  const { financeService, jwtSecret } = opts;
  const requestFinanceService = (context: Context) => opts.runtimeDatabase
    ? new FinanceService({
      ledgerRepository: new PostgresFinanceLedgerRepository(getRlsTransaction(context)),
      utilityBillRepository: new PostgresUtilityBillRepository(getRlsTransaction(context)),
    })
    : financeService;

  router.onError((error, c) => {
    if (error instanceof MoneyCommandError) return c.json({ error: error.message }, error.status);
    if (c.req.path.endsWith('/bills') && error instanceof postgres.PostgresError &&
      ['22007', '22008', '22003'].includes(error.code)) {
      return c.json({ error: 'Invalid utility bill date or amount' }, 400);
    }
    throw error;
  });

  router.use('*', authMiddleware(jwtSecret));
  // Only household members with role admin, senior, or teen_child can access finance (caregiver guests blocked)
  router.use('*', requireRole(['admin', 'senior', 'teen_child']));

  // Assert session household matches query if provided
  router.use('*', async (c, next) => {
    const session = c.get('session' as any);
    const queryHouseholdId = c.req.query('householdId');
    if (queryHouseholdId && session && queryHouseholdId !== session.householdId) {
      return c.json({ error: 'Forbidden: household mismatch' }, 403);
    }
    await next();
  });

  if (opts.runtimeDatabase) router.use('*', rlsContextMiddleware(() => opts.runtimeDatabase!));

  // --- Accounts ---
  router.get('/accounts', async (c) => {
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const accounts = await requestFinanceService(c).getAccounts(householdId);
    return c.json(accounts);
  });

  router.post(
    '/accounts',
    zValidator('json', FinanceAccountCreateSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const session = c.get('session' as any);
      const data = c.req.valid('json');
      if (data.householdId !== session.householdId) {
        return c.json({ error: 'Forbidden: household mismatch' }, 403);
      }
      const account = await requestFinanceService(c).createAccount(data);
      return c.json(account, 201);
    }
  );

  // --- Transactions ---
  router.get('/transactions', async (c) => {
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const accountId = c.req.query('accountId');
    const transactions = await requestFinanceService(c).getTransactions(householdId, accountId);
    return c.json(transactions);
  });

  router.post(
    '/transactions',
    zValidator('json', FinanceTransactionCreateSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const session = c.get('session' as any);
      const data = c.req.valid('json');
      if (data.householdId !== session.householdId) {
        return c.json({ error: 'Forbidden: household mismatch' }, 403);
      }
      const transaction = await requestFinanceService(c).createTransaction(data);
      return c.json(transaction, 201);
    }
  );

  // --- Sinking Funds ---
  router.get('/sinking-funds', async (c) => {
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const summary = await requestFinanceService(c).getSinkingFundsSummary(householdId);
    return c.json(summary);
  });

  // --- Utility Bills ---
  router.get('/bills', async (c) => {
    const session = c.get('session' as any);
    const householdId = session.householdId;
    const billType = c.req.query('billType');
    const bills = await requestFinanceService(c).getUtilityBills(householdId, billType);
    return c.json(bills);
  });

  router.post(
    '/bills',
    zValidator('json', UtilityBillCreateSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const session = c.get('session' as any);
      const data = c.req.valid('json');
      if (data.householdId !== session.householdId) {
        return c.json({ error: 'Forbidden: household mismatch' }, 403);
      }
      const result = await requestFinanceService(c).createUtilityBill(data);
      return c.json(result, 201);
    }
  );

  return router;
}
