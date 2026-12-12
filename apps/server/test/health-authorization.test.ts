import { beforeEach, describe, expect, it } from 'vitest';
import { AuthorizedHealthService, AccessDeniedError, HealthService, signSessionJwt, verifySessionJwt } from '@homedash/server-runtime';
import { createApp } from '../src/app';
import { createRealtimeRouter } from '../src/routes/realtime';
import { SyncPubSub } from '@homedash/server-runtime';

// Exercise real service state through HTTP: denial must precede side effects.
describe('Caregiver action and patient authorization', () => {
  const jwtSecret = 'patient-authorization-fixture-secret';
  const householdId = '11111111-1111-4111-8111-111111111111';
  const foreignHouseholdId = '22222222-2222-4222-8222-222222222222';
  const patient = '33333333-3333-4333-8333-333333333333';
  const otherPatient = '44444444-4444-4444-8444-444444444444';
  const userId = '55555555-5555-4555-8555-555555555555';
  let service: HealthService;
  let app: ReturnType<typeof createApp>;
  let caregiver: string;
  let admin: string;
  let medications: Awaited<ReturnType<HealthService['createMedication']>>[];
  let shifts: Awaited<ReturnType<HealthService['createShift']>>[];
  const headers = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
  const get = (path: string, token = caregiver) => app.request(`/api/v1/health/${path}`, { headers: headers(token) });
  const post = (path: string, body: unknown = {}, token = caregiver) => app.request(`/api/v1/health/${path}`, { method: 'POST', headers: headers(token), body: JSON.stringify(body) });
  const vital = (memberId: string, hId = householdId) => ({ householdId: hId, memberId, vitalType: 'heart_rate' as const, valuePrimary: 70, unit: 'bpm' });

  beforeEach(async () => {
    service = new HealthService();
    app = createApp({ jwtSecret, healthService: service });
    caregiver = await signSessionJwt({ userId, householdId, role: 'caregiver_guest', patientMemberId: patient, caregiverActions: ['read', 'record-dose', 'record-vitals'] }, jwtSecret);
    admin = await signSessionJwt({ userId, householdId, role: 'admin' }, jwtSecret);
    medications = []; shifts = [];
    for (const [hId, memberId] of [[householdId, patient], [householdId, otherPatient], [foreignHouseholdId, patient]]) {
      const med = await service.createMedication({ householdId: hId, patientMemberId: memberId, name: 'Fixture', dosage: '1', scheduleCron: '0 8 * * *', remainingPills: 10 });
      medications.push(med);
      await service.takeMedication(med.id, userId);
      shifts.push(await service.createShift({ householdId: hId, patientMemberId: memberId, assignedMemberId: userId, startTime: '2026-12-03T08:00:00.000Z', endTime: '2026-12-03T16:00:00.000Z' }));
      await service.logVitals(vital(memberId, hId));
      await service.createAllergy({ householdId: hId, memberId, allergen: 'Fixture', severity: 'mild' });
    }
  });

  it.each(['medications', 'medications/logs', 'shifts', 'vitals', 'allergies'])('lists only the assigned patient in %s without relying on a client filter', async path => {
    const response = await get(path);
    expect(response.status).toBe(200);
    const rows = await response.json();
    expect(rows).toHaveLength(1);
    if (path === 'medications/logs') expect(rows[0].medicationId).toBe(medications[0].id);
    else expect(rows[0].patientMemberId ?? rows[0].memberId).toBe(patient);
    expect(rows[0].householdId).toBe(householdId);
  });

  it.each([
    ['medications', 'patientMemberId'], ['shifts', 'patientMemberId'],
    ['vitals', 'memberId'], ['allergies', 'memberId'], ['vitals/trends?vitalType=heart_rate', 'memberId'],
  ])('rejects a caller-selected patient in %s', async (path, parameter) => {
    expect((await get(`${path}${path.includes('?') ? '&' : '?'}${parameter}=${otherPatient}`)).status).toBe(403);
  });

  it('does not leak another patient through a medication log filter', async () => {
    expect((await get(`medications/logs?medicationId=${medications[1].id}`)).status).toBe(403);
  });

  it('uses the signed patient for trends when the client omits memberId', async () => {
    const response = await get('vitals/trends?vitalType=heart_rate');
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.count).toBe(1);
    expect(result.latest.memberId).toBe(patient);
  });

  it('allows assigned-patient dose recording and snoozing', async () => {
    const taken = await post(`medications/${medications[0].id}/take`);
    expect(taken.status).toBe(200);
    expect((await taken.json()).remainingPills).toBe(8);
    expect((await post(`medications/${medications[0].id}/snooze`, { snoozeMinutes: 15 })).status).toBe(200);
  });

  it.each([['take', 1], ['snooze', 1], ['take', 2], ['snooze', 2]] as const)('rejects an out-of-scope %s on resource %s before changing state', async (action, index) => {
    const count = (await service.getMedicationLogs(householdId)).length;
    expect((await post(`medications/${medications[index].id}/${action}`, { snoozeMinutes: 15, patientMemberId: patient })).status).toBe(403);
    expect((await service.getMedication(medications[index].id))!.remainingPills).toBe(9);
    expect(await service.getMedicationLogs(householdId)).toHaveLength(count);
  });

  it('records only assigned-patient vitals even with conflicting query/body fields', async () => {
    expect((await post('vitals', vital(patient))).status).toBe(201);
    expect((await post(`vitals?memberId=${patient}`, vital(otherPatient))).status).toBe(403);
    expect(await service.getVitals(householdId, otherPatient)).toHaveLength(1);
  });

  it('requires a signed patient scope for caregiver health reads and writes', async () => {
    const token = await signSessionJwt({ userId, householdId, role: 'caregiver_guest' }, jwtSecret);
    expect((await get('medications', token)).status).toBe(403);
    expect((await post('vitals', vital(patient), token)).status).toBe(403);
  });

  it('denies caregiver prescription, allergy and shift management without side effects', async () => {
    const requests = [
      post('medications', { householdId, patientMemberId: patient, name: 'Not allowed', dosage: '1', scheduleCron: '*' }),
      post('allergies', { householdId, memberId: patient, allergen: 'Not allowed' }),
      post('shifts', { ...shifts[0], id: undefined }),
      post(`shifts/${shifts[0].id}/swap`, { targetMemberId: otherPatient }),
      post(`shifts/${shifts[0].id}/checkin`, { notes: 'Not allowed' }),
    ];
    for (const response of await Promise.all(requests)) expect(response.status).toBe(403);
    expect(await service.getMedications(householdId)).toHaveLength(2);
    expect(await service.getAllergies(householdId)).toHaveLength(2);
    expect(await service.getShifts(householdId)).toHaveLength(2);
    expect(shifts[0].assignedMemberId).toBe(userId);
    expect(shifts[0].status).toBe('scheduled');
    expect(shifts[0].notes).toBeUndefined();
  });

  it.each(['admin', 'senior', 'teen_child'] as const)('checks household before shift mutations for %s', async role => {
    const token = await signSessionJwt({ userId, householdId, role }, jwtSecret);
    const foreignShift = shifts[2];
    expect((await post(`shifts/${foreignShift.id}/swap`, { targetMemberId: otherPatient, notes: 'Injected' }, token)).status).toBe(403);
    expect((await post(`shifts/${foreignShift.id}/checkin`, { notes: 'Injected' }, token)).status).toBe(403);
    expect(foreignShift.assignedMemberId).toBe(userId);
    expect(foreignShift.status).toBe('scheduled');
    expect(foreignShift.notes).toBeUndefined();
  });

  it.each(['admin', 'senior', 'teen_child'] as const)('preserves existing household health reads for %s', async role => {
    const token = await signSessionJwt({ userId, householdId, role }, jwtSecret);
    const response = await get('medications', token);
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveLength(2);
  });

  it.each([
    ['POST', '/api/v1/sync/pull'], ['POST', '/api/v1/sync/push'],
    ['POST', '/sync/pull'], ['POST', '/sync/push'],
    ['GET', '/api/v1/realtime/stream'], ['GET', '/realtime/stream'],
    ['GET', '/api/v1/daily-ops/grocery'], ['GET', '/api/v1/finance/accounts'],
    ['GET', '/vault/break-glass/status/unknown'], ['POST', '/api/v1/notifications/bot/webhook'],
    ['POST', '/api/v1/ingest/android-notification'], ['GET', '/api/v1/future-module'],
  ])('fails closed for unscoped caregiver access: %s %s', async (method, path) => {
    const response = await app.request(path, { method, headers: headers(caregiver), ...(method === 'POST' ? { body: '{}' } : {}) });
    if (response.headers.get('content-type')?.includes('text/event-stream')) await response.body?.cancel();
    expect(response.status).toBe(403);
  });

  it('also denies unscoped SSE when the realtime router is mounted independently', async () => {
    const router = createRealtimeRouter({ jwtSecret, pubsub: new SyncPubSub() });
    const response = await router.request('/stream', { headers: headers(caregiver) });
    if (response.headers.get('content-type')?.includes('text/event-stream')) await response.body?.cancel();
    expect(response.status).toBe(403);
  });

  it('enforces patient and action policy at the service boundary without HTTP middleware', async () => {
    const session = (await verifySessionJwt(caregiver, jwtSecret))!;
    const access = new AuthorizedHealthService(service, session);
    expect(await access.getMedications()).toEqual([medications[0]]);
    await expect(access.takeMedication(medications[1].id, {})).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(access.swapShift(shifts[0].id, otherPatient)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(access.logVitals(vital(otherPatient))).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await service.getMedication(medications[1].id))!.remainingPills).toBe(9);
    expect(shifts[0].assignedMemberId).toBe(userId);
    expect(await service.getVitals(householdId, otherPatient)).toHaveLength(1);
  });

  it('keeps caregiver profile and logout available', async () => {
    expect((await app.request('/api/v1/auth/me', { headers: headers(caregiver) })).status).toBe(200);
    expect((await app.request('/api/v1/auth/logout', { method: 'POST', headers: headers(caregiver) })).status).toBe(204);
  });
});
