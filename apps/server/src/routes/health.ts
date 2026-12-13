import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  MedicationTakeSchema,
  MedicationSnoozeSchema,
  ShiftSwapSchema,
  VitalsLogCreateSchema,
  MedicalAllergyCreateSchema,
} from '@homedash/protocol';
import {
  authMiddleware,
  HealthService,
  AuthorizedHealthService,
  AccessDeniedError,
  getRlsTransaction,
  PostgresVitalsRepository,
  rlsContextMiddleware,
  VitalsInputError,
  PostgresAllergyRepository,
  AllergyInputError,
  type SessionPayload,
} from '@homedash/server-runtime';
import { z } from 'zod';
import type postgres from 'postgres';

export interface HealthRouterOptions {
  healthService: HealthService;
  jwtSecret: string;
  runtimeDatabase?: postgres.Sql;
}

const MedicationCreateInputSchema = z.object({
  householdId: z.string().uuid(),
  patientMemberId: z.string().uuid(),
  name: z.string().min(1).max(120),
  dosage: z.string().min(1).max(80),
  scheduleCron: z.string().min(1).max(50),
  remainingPills: z.number().int().nonnegative().optional(),
  refillThreshold: z.number().int().nonnegative().optional(),
  isActive: z.boolean().optional(),
});

const CaregiverShiftCreateInputSchema = z.object({
  householdId: z.string().uuid(),
  patientMemberId: z.string().uuid(),
  assignedMemberId: z.string().uuid(),
  startTime: z.string().datetime(),
  endTime: z.string().datetime(),
  notes: z.string().optional(),
});

export function createHealthRouter(opts: HealthRouterOptions) {
  const router = new Hono();
  const { healthService, jwtSecret } = opts;
  const health = (c: Context) => {
    const session = c.get('session' as any) as SessionPayload;
    const persistentRoute = c.req.path.endsWith('/vitals') || c.req.path.endsWith('/vitals/trends') || c.req.path.endsWith('/allergies');
    const service = opts.runtimeDatabase && persistentRoute
      ? new HealthService({
        vitalsRepository: new PostgresVitalsRepository(getRlsTransaction(c), session.role === 'caregiver_guest'),
        allergyRepository: new PostgresAllergyRepository(getRlsTransaction(c)),
      })
      : healthService;
    return new AuthorizedHealthService(service, session);
  };
  router.onError((error, c) => {
    if (error instanceof AccessDeniedError) return c.json({ error: error.message }, 403);
    if (error instanceof VitalsInputError) return c.json({ error: error.message }, 400);
    if (error instanceof AllergyInputError) return c.json({ error: error.message }, 400);
    throw error;
  });

  router.use('*', authMiddleware(jwtSecret));

  // Assert session household matches query if provided
  router.use('*', async (c, next) => {
    const session = c.get('session' as any) as SessionPayload;
    const queryHouseholdId = c.req.query('householdId');
    if (queryHouseholdId && session && queryHouseholdId !== session.householdId) {
      return c.json({ error: 'Forbidden: household mismatch' }, 403);
    }
    await next();
  });

  // --- Medications ---
  router.get('/medications', async (c) => {
    const meds = await health(c).getMedications(c.req.query('patientMemberId'));
    return c.json(meds);
  });

  router.post(
    '/medications',
    zValidator('json', MedicationCreateInputSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const data = c.req.valid('json');
      const med = await health(c).createMedication(data);
      return c.json(med, 201);
    }
  );

  router.post(
    '/medications/:id/take',
    zValidator('json', MedicationTakeSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const id = c.req.param('id');
      const data = c.req.valid('json');
      const result = await health(c).takeMedication(id, data);
      if (!result) return c.json({ error: 'Medication not found' }, 404);
      return c.json(result);
    }
  );

  router.post(
    '/medications/:id/snooze',
    zValidator('json', MedicationSnoozeSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const id = c.req.param('id');
      const data = c.req.valid('json');
      const result = await health(c).snoozeMedication(id, data.snoozeMinutes);
      if (!result) return c.json({ error: 'Medication not found' }, 404);
      return c.json(result);
    }
  );

  router.get('/medications/logs', async (c) => {
    const medicationId = c.req.query('medicationId');
    const logs = await health(c).getMedicationLogs(medicationId);
    return c.json(logs);
  });

  // --- Caregiver Shifts ---
  router.get('/shifts', async (c) => {
    const shifts = await health(c).getShifts(c.req.query('patientMemberId'));
    return c.json(shifts);
  });

  router.post(
    '/shifts',
    zValidator('json', CaregiverShiftCreateInputSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const data = c.req.valid('json');
      const shift = await health(c).createShift(data);
      return c.json(shift, 201);
    }
  );

  router.post(
    '/shifts/:id/swap',
    zValidator('json', ShiftSwapSchema, (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const id = c.req.param('id');
      const { targetMemberId, notes } = c.req.valid('json');
      const result = await health(c).swapShift(id, targetMemberId, notes);
      if (!result) return c.json({ error: 'Shift not found' }, 404);
      return c.json(result);
    }
  );

  router.post('/shifts/:id/checkin', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const result = await health(c).checkinShift(id, body?.notes);
    if (!result) return c.json({ error: 'Shift not found' }, 404);
    return c.json(result);
  });

  // --- Vitals ---
  if (opts.runtimeDatabase) {
    router.use('/vitals', rlsContextMiddleware(() => opts.runtimeDatabase!));
    router.use('/vitals/trends', rlsContextMiddleware(() => opts.runtimeDatabase!));
  }
  router.get('/vitals', async (c) => {
    const memberId = c.req.query('memberId');
    const vitalType = c.req.query('vitalType');
    const records = await health(c).getVitals(memberId, vitalType);
    return c.json(records);
  });

  router.post(
    '/vitals',
    zValidator('json', VitalsLogCreateSchema.extend({ householdId: z.string().uuid() }), (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const data = c.req.valid('json');
      const record = await health(c).logVitals(data);
      return c.json(record, 201);
    }
  );

  router.get('/vitals/trends', async (c) => {
    const session = c.get('session' as any) as SessionPayload;
    const memberId = c.req.query('memberId') ?? (session.role === 'caregiver_guest' ? session.patientMemberId : undefined);
    const vitalType = c.req.query('vitalType');
    // Construct the service first so a missing caregiver scope fails closed.
    const access = health(c);
    if (!memberId || !vitalType) {
      return c.json({ error: 'memberId and vitalType are required' }, 400);
    }
    const trends = await access.getVitalsTrends(memberId, vitalType);
    return c.json(trends);
  });

  // --- Allergies ---
  if (opts.runtimeDatabase) router.use('/allergies', rlsContextMiddleware(() => opts.runtimeDatabase!));
  router.get('/allergies', async (c) => {
    const memberId = c.req.query('memberId');
    const allergies = await health(c).getAllergies(memberId);
    return c.json(allergies);
  });

  router.post(
    '/allergies',
    zValidator('json', MedicalAllergyCreateSchema.extend({ householdId: z.string().uuid() }), (result, c) => {
      if (!result.success) return c.json({ error: 'Validation failed', issues: result.error.issues }, 400);
    }),
    async (c) => {
      const data = c.req.valid('json');
      const allergy = await health(c).createAllergy(data);
      return c.json(allergy, 201);
    }
  );

  return router;
}
