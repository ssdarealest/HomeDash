import postgres from 'postgres';
import type { SessionPayload } from './jwt';
import type { CaregiverHealthAction, UserRole } from '@homedash/protocol';

export interface StoredCredential {
  id: string; userId: string; publicKey: string; counter: number;
  transports: string[]; deviceType: string; backedUp: boolean;
}
export interface AccountSession {
  id: string; userId: string; householdId: string; memberId: string;
  credentialId: string; role: UserRole; fullName: string; expiresAt: Date;
}
export interface AccountSessionSummary {
  id: string; createdAt: Date; lastUsedAt: Date; expiresAt: Date; isCurrent: boolean;
  passkey: { deviceType: string; backedUp: boolean };
}
export interface AccountSessionsPage {
  sessions: AccountSessionSummary[]; nextCursor: string | null;
}
export interface AccountSessionAuditEvent {
  id: string; action: 'auth.session.created' | 'auth.session.refreshed' | 'auth.session.revoked';
  createdAt: Date; details: Record<string, string>;
}
export interface AccountSessionAuditPage {
  events: AccountSessionAuditEvent[]; nextCursor: string | null;
}
export interface BootstrapIdentity {
  userId: string; fullName: string; householdName?: string; householdId?: string;
}

export interface CaregiverInvitationInput {
  patientMemberId: string; caregiverName: string; ttlHours: number; allowedActions: CaregiverHealthAction[];
}
export interface CaregiverInvitation {
  id: string; householdId: string; patientMemberId: string; caregiverName: string; allowedActions: CaregiverHealthAction[];
  expiresAt: Date; createdAt: Date; consumedAt: Date | null; revokedAt: Date | null;
}
export interface CaregiverSession {
  id: string; invitationId: string; userId: string; memberId: string; householdId: string;
  patientMemberId: string; caregiverName: string; allowedActions: CaregiverHealthAction[]; expiresAt: Date;
}
type IdentityOperation =
  | 'can_bootstrap' | 'account' | 'find_credential' | 'credentials' | 'bootstrap' | 'register_credential'
  | 'login' | 'authorize' | 'refresh' | 'revoke_session' | 'list_account_sessions'
  | 'list_account_session_events' | 'revoke_account_session' | 'invite_caregiver'
  | 'list_caregiver_invitations' | 'consume_caregiver' | 'authorize_caregiver'
  | 'refresh_caregiver' | 'revoke_caregiver_session' | 'revoke_caregiver_invitation';

type JsonAccountSession = Omit<AccountSession, 'expiresAt'> & { expiresAt: string };
type JsonCaregiverSession = Omit<CaregiverSession, 'expiresAt'> & { expiresAt: string };
type JsonInvitation = Omit<CaregiverInvitation, 'expiresAt' | 'createdAt' | 'consumedAt' | 'revokedAt'> & {
  expiresAt: string; createdAt: string; consumedAt: string | null; revokedAt: string | null;
};

function accountSession(value: JsonAccountSession | null): AccountSession | null {
  return value && { ...value, expiresAt: new Date(value.expiresAt) };
}
function caregiverSession(value: JsonCaregiverSession | null): CaregiverSession | null {
  return value && { ...value, expiresAt: new Date(value.expiresAt) };
}
function invitation(value: JsonInvitation): CaregiverInvitation {
  return { ...value, expiresAt: new Date(value.expiresAt), createdAt: new Date(value.createdAt),
    consumedAt: value.consumedAt ? new Date(value.consumedAt) : null,
    revokedAt: value.revokedAt ? new Date(value.revokedAt) : null };
}

export class PostgresIdentityRepository {
  private readonly sql: postgres.Sql;
  private readonly ownsClient: boolean;

  constructor(clientOrUrl: string | postgres.Sql) {
    this.ownsClient = typeof clientOrUrl === 'string';
    this.sql = typeof clientOrUrl === 'string' ? postgres(clientOrUrl, { max: 10 }) : clientOrUrl;
  }
  async close(): Promise<void> {
    if (this.ownsClient) await this.sql.end();
  }

  private async call<T>(operation: IdentityOperation, input: object = {}): Promise<T> {
    // The identifier comes from the closed operation set. All inputs remain parameters.
    const [row] = await this.sql`SELECT ${this.sql('auth_api.' + operation)}(${this.sql.json(input as postgres.JSONValue)}) AS result`;
    return row.result as T;
  }

  canBootstrap(): Promise<boolean> { return this.call('can_bootstrap'); }
  account(userId: string, householdId: string): Promise<{ userId: string; fullName: string; memberId: string; role: UserRole } | null> {
    return this.call('account', { userId, householdId });
  }
  findCredential(id: string): Promise<StoredCredential | null> { return this.call('find_credential', { id }); }
  credentials(userId: string): Promise<StoredCredential[]> { return this.call('credentials', { userId }); }

  async bootstrap(identity: BootstrapIdentity, key: StoredCredential, refreshHash: string, expiresAt: Date): Promise<AccountSession | null> {
    return accountSession(await this.call('bootstrap', { identity, key, refreshHash, expiresAt }));
  }
  registerCredential(payload: SessionPayload, key: StoredCredential): Promise<boolean> {
    return this.call('register_credential', { payload, key });
  }
  async login(credentialId: string, expectedCounter: number, newCounter: number, householdId: string | undefined,
    refreshHash: string, expiresAt: Date): Promise<AccountSession | null> {
    return accountSession(await this.call('login', { credentialId, expectedCounter, newCounter, householdId, refreshHash, expiresAt }));
  }
  authorize(payload: SessionPayload): Promise<boolean> {
    return payload.role === 'caregiver_guest' ? this.authorizeCaregiver(payload) : this.call('authorize', { payload });
  }
  async refresh(oldHash: string, newHash: string): Promise<AccountSession | null> {
    return accountSession(await this.call('refresh', { oldHash, newHash }));
  }
  revokeSession(id: string, userId: string, householdId: string): Promise<boolean> {
    return this.call('revoke_session', { id, userId, householdId });
  }
  async listAccountSessions(payload: SessionPayload, options: { limit: number; cursor?: string }): Promise<AccountSessionsPage | 'unauthorized' | 'invalid-cursor'> {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new RangeError('Invalid session page limit.');
    type JsonPage = { sessions: (Omit<AccountSessionSummary, 'createdAt' | 'lastUsedAt' | 'expiresAt'> & {
      createdAt: string; lastUsedAt: string; expiresAt: string;
    })[]; nextCursor: string | null };
    const result = await this.call<JsonPage | 'unauthorized' | 'invalid-cursor'>('list_account_sessions', { payload, options });
    if (typeof result === 'string') return result;
    return { ...result, sessions: result.sessions.map(value => ({ ...value, createdAt: new Date(value.createdAt),
      lastUsedAt: new Date(value.lastUsedAt), expiresAt: new Date(value.expiresAt) })) };
  }
  async listAccountSessionEvents(payload: SessionPayload, sessionId: string, options: { limit: number; cursor?: string }): Promise<AccountSessionAuditPage | 'unauthorized' | 'not-found' | 'invalid-cursor'> {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new RangeError('Invalid audit page limit.');
    type JsonPage = { events: (Omit<AccountSessionAuditEvent, 'createdAt'> & { createdAt: string })[]; nextCursor: string | null };
    const result = await this.call<JsonPage | 'unauthorized' | 'not-found' | 'invalid-cursor'>('list_account_session_events', { payload, sessionId, options });
    if (typeof result === 'string') return result;
    return { ...result, events: result.events.map(value => ({ ...value, createdAt: new Date(value.createdAt) })) };
  }
  revokeAccountSession(payload: SessionPayload, id: string): Promise<'revoked' | 'not-found' | 'unauthorized'> {
    return this.call('revoke_account_session', { payload, id });
  }
  async inviteCaregiver(payload: SessionPayload, tokenHash: string, input: CaregiverInvitationInput): Promise<CaregiverInvitation | null> {
    const result = await this.call<JsonInvitation | null>('invite_caregiver', { payload, tokenHash, input });
    return result && invitation(result);
  }
  async listCaregiverInvitations(payload: SessionPayload): Promise<CaregiverInvitation[] | null> {
    const result = await this.call<JsonInvitation[] | null>('list_caregiver_invitations', { payload });
    return result && result.map(invitation);
  }
  async consumeCaregiver(tokenHash: string, refreshHash: string): Promise<CaregiverSession | null> {
    return caregiverSession(await this.call('consume_caregiver', { tokenHash, refreshHash }));
  }
  authorizeCaregiver(payload: SessionPayload): Promise<boolean> { return this.call('authorize_caregiver', { payload }); }
  async refreshCaregiver(oldHash: string, newHash: string): Promise<CaregiverSession | null> {
    return caregiverSession(await this.call('refresh_caregiver', { oldHash, newHash }));
  }
  revokeCaregiverSession(payload: SessionPayload): Promise<boolean> { return this.call('revoke_caregiver_session', { payload }); }
  revokeCaregiverInvitation(payload: SessionPayload, id: string): Promise<boolean> {
    return this.call('revoke_caregiver_invitation', { payload, id });
  }
}

export type IdentityRepository = Pick<PostgresIdentityRepository,
  'canBootstrap' | 'account' | 'findCredential' | 'credentials' | 'bootstrap' | 'registerCredential' | 'login' | 'authorize' | 'refresh' | 'revokeSession' | 'listAccountSessions' | 'listAccountSessionEvents' | 'revokeAccountSession' | 'inviteCaregiver' | 'listCaregiverInvitations' | 'consumeCaregiver' | 'authorizeCaregiver' | 'refreshCaregiver' | 'revokeCaregiverSession' | 'revokeCaregiverInvitation'>;
