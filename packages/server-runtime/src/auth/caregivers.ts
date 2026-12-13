import { createHash, randomBytes } from 'node:crypto';
import type { CaregiverInvitationInput, CaregiverSession, IdentityRepository } from './identity-repository';
import { signSessionJwt, verifySessionJwt, type SessionPayload } from './jwt';

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const secret = () => randomBytes(32).toString('hex');

export class CaregiverService {
  constructor(private readonly repository: IdentityRepository, private readonly jwtSecret: string) {}
  async invite(session: SessionPayload, input: CaregiverInvitationInput) {
    const token = secret();
    const invitation = await this.repository.inviteCaregiver(session, digest(token), input);
    return invitation ? { ...invitation, token } : null;
  }
  async consume(token: string) {
    const refreshToken = secret();
    const grant = await this.repository.consumeCaregiver(digest(token), digest(refreshToken));
    return grant ? this.issue(grant, refreshToken) : null;
  }
  async refresh(token: string) {
    const refreshToken = secret();
    const grant = await this.repository.refreshCaregiver(digest(token), digest(refreshToken));
    return grant ? this.issue(grant, refreshToken) : null;
  }
  private async issue(grant: CaregiverSession, refreshToken: string) {
    const remaining = Math.floor((grant.expiresAt.getTime() - Date.now()) / 1000);
    if (remaining <= 0) return null;
    const sessionToken = await signSessionJwt({ userId: grant.userId, memberId: grant.memberId, householdId: grant.householdId,
      role: 'caregiver_guest', isTemporaryCaregiver: true, patientMemberId: grant.patientMemberId,
      grantId: grant.id, caregiverActions: grant.allowedActions,
    }, this.jwtSecret, Math.min(remaining, 900), Math.floor(grant.expiresAt.getTime() / 1000));
    const claims = await verifySessionJwt(sessionToken, this.jwtSecret);
    if (!claims || grant.expiresAt.getTime() <= Date.now()) return null;
    return { sessionToken, refreshToken, expiresAt: new Date(claims.exp! * 1000).toISOString(), refreshExpiresAt: grant.expiresAt.toISOString(),
      userId: grant.userId, memberId: grant.memberId, householdId: grant.householdId, role: 'caregiver_guest',
      patientMemberId: grant.patientMemberId, caregiverName: grant.caregiverName, allowedActions: grant.allowedActions };
  }
}
