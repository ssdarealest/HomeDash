import type { UserRole } from '@homedash/protocol';
import type { SessionPayload } from './auth/jwt';

export type HealthAction = 'read' | 'record-dose' | 'record-vitals' | 'manage-medication' | 'manage-allergy' | 'manage-shift';
export interface HealthResource { householdId: string; patientMemberId?: string }
const regularActions: readonly HealthAction[] = ['read', 'record-dose', 'record-vitals', 'manage-medication', 'manage-allergy', 'manage-shift'];
const healthActions: Record<UserRole, readonly HealthAction[]> = {
  // Preserve existing regular-role behavior. Finer member/self permissions remain
  // a separate gate; age/presentation must not silently become a new authority.
  admin: regularActions,
  senior: regularActions,
  teen_child: regularActions,
  caregiver_guest: ['read', 'record-dose', 'record-vitals'],
};

export class AccessDeniedError extends Error {
  constructor() { super('Forbidden: action or resource is outside the session scope'); }
}

export function canAccessHealth(session: SessionPayload, action: HealthAction, resource: HealthResource): boolean {
  if (session.householdId !== resource.householdId || !healthActions[session.role]?.includes(action)) return false;
  return session.role !== 'caregiver_guest' || !!session.patientMemberId && session.patientMemberId === resource.patientMemberId &&
    !!session.caregiverActions?.some(granted => granted === action);
}

export function assertHealthAccess(session: SessionPayload, action: HealthAction, resource: HealthResource): void {
  if (!canAccessHealth(session, action, resource)) throw new AccessDeniedError();
}

/** The current journal and invalidation channel have household-only scope. */
export function canAccessHouseholdChannel(role: string): boolean {
  return role === 'admin' || role === 'senior' || role === 'teen_child';
}
