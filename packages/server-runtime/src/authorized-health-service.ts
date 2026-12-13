import type { SessionPayload } from './auth/jwt';
import { AccessDeniedError, assertHealthAccess, type HealthAction } from './authorization';
import type { HealthService } from './health-service';

/** Request-facing boundary. Raw HealthService is for trusted jobs/fixtures only.
 * Persistent repositories must eventually apply this scope in their RLS query
 * transaction; filtering the current in-memory adapter is not that release gate.
 */
export class AuthorizedHealthService {
  constructor(private readonly service: HealthService, private readonly session: SessionPayload) {
    if (session.role === 'caregiver_guest' && !session.patientMemberId) throw new AccessDeniedError();
  }
  private patientScope(requested?: string): string | undefined {
    const patient = requested ?? (this.session.role === 'caregiver_guest' ? this.session.patientMemberId : undefined);
    this.authorize('read', this.session.householdId, patient);
    return patient;
  }
  private authorize(action: HealthAction, householdId: string, patientMemberId?: string) {
    assertHealthAccess(this.session, action, { householdId, patientMemberId });
  }
  async getMedications(patient?: string) {
    return this.service.getMedications(this.session.householdId, this.patientScope(patient));
  }
  async getMedicationLogs(medicationId?: string) {
    const patient = this.patientScope();
    if (medicationId) {
      const medication = await this.service.getMedication(medicationId);
      if (!medication) return [];
      this.authorize('read', medication.householdId, medication.patientMemberId);
    }
    return this.service.getMedicationLogs(this.session.householdId, medicationId, patient);
  }
  async createMedication(input: Parameters<HealthService['createMedication']>[0]) {
    this.authorize('manage-medication', input.householdId, input.patientMemberId);
    return this.service.createMedication(input);
  }
  async takeMedication(id: string, input: Parameters<HealthService['takeMedication']>[2]) {
    const medication = await this.service.getMedication(id);
    if (!medication) return null;
    this.authorize('record-dose', medication.householdId, medication.patientMemberId);
    return this.service.takeMedication(id, this.session.memberId ?? this.session.userId, input);
  }
  async snoozeMedication(id: string, minutes: number) {
    const medication = await this.service.getMedication(id);
    if (!medication) return null;
    this.authorize('record-dose', medication.householdId, medication.patientMemberId);
    return this.service.snoozeMedication(id, this.session.memberId ?? this.session.userId, minutes);
  }
  async getShifts(patient?: string) {
    return this.service.getShifts(this.session.householdId, this.patientScope(patient));
  }
  async createShift(input: Parameters<HealthService['createShift']>[0]) {
    this.authorize('manage-shift', input.householdId, input.patientMemberId);
    return this.service.createShift(input);
  }
  async swapShift(id: string, targetMemberId: string, notes?: string) {
    const shift = await this.service.getShift(id);
    if (!shift) return null;
    this.authorize('manage-shift', shift.householdId, shift.patientMemberId);
    return this.service.swapShift(id, targetMemberId, notes);
  }
  async checkinShift(id: string, notes?: string) {
    const shift = await this.service.getShift(id);
    if (!shift) return null;
    // Guest identity is not yet a persisted membership/assignment. Do not infer
    // that its userId is an assignedMemberId or allow arbitrary check-ins.
    this.authorize('manage-shift', shift.householdId, shift.patientMemberId);
    return this.service.checkinShift(id, notes);
  }
  async getVitals(memberId?: string, vitalType?: string) {
    return this.service.getVitals(this.session.householdId, this.patientScope(memberId), vitalType);
  }
  async getVitalsTrends(memberId: string, vitalType: string) {
    this.patientScope(memberId);
    return this.service.getVitalsTrends(this.session.householdId, memberId, vitalType);
  }
  async logVitals(input: Parameters<HealthService['logVitals']>[0]) {
    this.authorize('record-vitals', input.householdId, input.memberId);
    return this.service.logVitals(input);
  }
  async getAllergies(memberId?: string) {
    return this.service.getAllergies(this.session.householdId, this.patientScope(memberId));
  }
  async createAllergy(input: Parameters<HealthService['createAllergy']>[0]) {
    this.authorize('manage-allergy', input.householdId, input.memberId);
    return this.service.createAllergy(input);
  }
}
