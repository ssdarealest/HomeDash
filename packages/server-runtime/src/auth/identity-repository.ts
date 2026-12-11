import postgres from 'postgres';
import type { SessionPayload } from './jwt';
import { CaregiverHealthActionsSchema, type CaregiverHealthAction, type UserRole } from '@homedash/protocol';

type Db = postgres.Sql | postgres.TransactionSql;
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
function invitation(row: postgres.Row): CaregiverInvitation {
  return { id: row.id, householdId: row.household_id, patientMemberId: row.patient_member_id, caregiverName: row.caregiver_name,
    allowedActions: row.allowed_actions, expiresAt: row.expires_at, createdAt: row.created_at, consumedAt: row.consumed_at, revokedAt: row.revoked_at };
}

function credential(row: postgres.Row): StoredCredential {
  return { id: row.id, userId: row.user_id, publicKey: row.public_key, counter: Number(row.counter),
    transports: row.transports, deviceType: row.device_type, backedUp: row.backed_up };
}
function session(row: postgres.Row): AccountSession {
  return { id: row.id, userId: row.user_id, householdId: row.household_id, memberId: row.member_id,
    credentialId: row.credential_id, role: row.role, fullName: row.full_name, expiresAt: row.expires_at };
}

export class PostgresIdentityRepository {
  private readonly sql: postgres.Sql;
  private readonly ownsClient: boolean;
  constructor(clientOrUrl: string | postgres.Sql) {
    this.ownsClient = typeof clientOrUrl === 'string';
    this.sql = typeof clientOrUrl === 'string' ? postgres(clientOrUrl, { max: 10 }) : clientOrUrl;
  }
  async close(): Promise<void> { if (this.ownsClient) await this.sql.end(); }

  private async auditAccountSession(tx: Db, event: {
    householdId: string; actorUserId: string; sessionId: string; action: 'auth.session.created' | 'auth.session.refreshed' | 'auth.session.revoked';
    details?: Record<string, string>;
  }): Promise<void> {
    await tx`INSERT INTO audit_logs (household_id,actor_user_id,action,target_resource,target_id,details_json)
      VALUES (${event.householdId},${event.actorUserId},${event.action},'account_session',${event.sessionId},${tx.json(event.details ?? {})})`;
  }

  async canBootstrap(): Promise<boolean> {
    const [row] = await this.sql`SELECT NOT EXISTS (SELECT 1 FROM auth_credentials) AS allowed`;
    return row.allowed;
  }
  async account(userId: string, householdId: string) {
    const [row] = await this.sql`SELECT u.id, u.full_name, m.id AS member_id, m.role
      FROM users u JOIN household_members m ON m.user_id = u.id
      WHERE u.id = ${userId} AND m.household_id = ${householdId}
      AND m.revoked_at IS NULL AND (m.valid_until IS NULL OR m.valid_until > now())`;
    return row ? { userId: row.id as string, fullName: row.full_name as string, memberId: row.member_id as string, role: row.role as UserRole } : null;
  }
  async findCredential(id: string): Promise<StoredCredential | null> {
    const [row] = await this.sql`SELECT * FROM auth_credentials WHERE id = ${id} AND revoked_at IS NULL`;
    return row ? credential(row) : null;
  }
  async credentials(userId: string): Promise<StoredCredential[]> {
    return (await this.sql`SELECT * FROM auth_credentials WHERE user_id = ${userId} AND revoked_at IS NULL`).map(credential);
  }
  private async insertCredential(tx: Db, value: StoredCredential): Promise<void> {
    await tx`INSERT INTO auth_credentials (id, user_id, public_key, counter, transports, device_type, backed_up)
      VALUES (${value.id}, ${value.userId}, ${value.publicKey}, ${value.counter}, ${tx.json(value.transports)}, ${value.deviceType}, ${value.backedUp})`;
  }
  private async insertSession(tx: Db, userId: string, memberId: string, householdId: string, credentialId: string, refreshHash: string, expiresAt: Date, method: 'bootstrap' | 'passkey'): Promise<AccountSession> {
    const [row] = await tx`INSERT INTO auth_sessions (user_id, member_id, household_id, credential_id, refresh_hash, expires_at)
      VALUES (${userId}, ${memberId}, ${householdId}, ${credentialId}, ${refreshHash}, ${expiresAt}) RETURNING id`;
    const result = await this.lookupSession(tx, row.id);
    if (!result) throw new Error('New account session could not be authorized.');
    await this.auditAccountSession(tx, { householdId, actorUserId: userId, sessionId: result.id,
      action: 'auth.session.created', details: { method } });
    return result;
  }
  async bootstrap(identity: BootstrapIdentity, key: StoredCredential, refreshHash: string, expiresAt: Date): Promise<AccountSession | null> {
    return this.sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(2147483646)`;
      const [state] = await tx`SELECT EXISTS (SELECT 1 FROM auth_credentials) AS initialized,
        EXISTS (SELECT 1 FROM households) AS populated`;
      if (state.initialized || (state.populated && !identity.householdId)) return null;
      let householdId = identity.householdId;
      if (householdId) {
        const [existing] = await tx`SELECT id FROM households WHERE id = ${householdId} FOR UPDATE`;
        if (!existing) return null;
      } else {
        const [created] = await tx`INSERT INTO households (name) VALUES (${identity.householdName!}) RETURNING id`;
        householdId = created.id;
        await tx`INSERT INTO household_modules (household_id) VALUES (${householdId!})`;
      }
      await tx`INSERT INTO users (id, full_name) VALUES (${identity.userId}, ${identity.fullName})`;
      const [member] = await tx`INSERT INTO household_members (household_id, user_id, role)
        VALUES (${householdId!}, ${identity.userId}, 'admin') RETURNING id`;
      await this.insertCredential(tx, key);
      return this.insertSession(tx, identity.userId, member.id, householdId!, key.id, refreshHash, expiresAt, 'bootstrap');
    });
  }
  async registerCredential(payload: SessionPayload, key: StoredCredential): Promise<boolean> {
    if (!payload.accountSessionId) return false;
    return this.sql.begin(async tx => {
      const current = await this.lookupSession(tx, payload.accountSessionId!, null, true);
      if (!current || current.userId !== payload.userId || current.householdId !== payload.householdId ||
          current.role !== payload.role || key.userId !== payload.userId) return false;
      await this.insertCredential(tx, key);
      return true;
    });
  }
  async login(credentialId: string, expectedCounter: number, newCounter: number, householdId: string | undefined, refreshHash: string, expiresAt: Date): Promise<AccountSession | null> {
    return this.sql.begin(async tx => {
      const [key] = await tx`SELECT * FROM auth_credentials WHERE id = ${credentialId} AND revoked_at IS NULL FOR UPDATE`;
      if (!key || Number(key.counter) !== expectedCounter) return null;
      const members = await tx`SELECT id, household_id FROM household_members WHERE user_id = ${key.user_id}
        AND revoked_at IS NULL AND role != 'caregiver_guest' AND (valid_until IS NULL OR valid_until > now())
        AND (${householdId ?? null}::uuid IS NULL OR household_id = ${householdId ?? null})`;
      if (members.length !== 1) return null;
      await tx`UPDATE auth_credentials SET counter = ${newCounter} WHERE id = ${credentialId}`;
      return this.insertSession(tx, key.user_id, members[0].id, members[0].household_id, credentialId, refreshHash, expiresAt, 'passkey');
    });
  }
  private async lookupSession(tx: Db, id: string | null = null, refreshHash: string | null = null, lock = false): Promise<AccountSession | null> {
    const rows = await tx`SELECT s.*, m.role, u.full_name FROM auth_sessions s
      JOIN household_members m ON m.id = s.member_id AND m.user_id = s.user_id AND m.household_id = s.household_id
      JOIN auth_credentials c ON c.id = s.credential_id AND c.user_id = s.user_id
      JOIN users u ON u.id = s.user_id
      WHERE (s.id = ${id} OR s.refresh_hash = ${refreshHash})
      AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND c.revoked_at IS NULL
      AND m.revoked_at IS NULL AND m.role != 'caregiver_guest' AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())
      ${lock ? tx`FOR UPDATE OF s` : tx``}`;
    return rows[0] ? session(rows[0]) : null;
  }
  async authorize(payload: SessionPayload): Promise<boolean> {
    if (payload.role === 'caregiver_guest') return this.authorizeCaregiver(payload);
    if (!payload.accountSessionId) return false;
    const result = await this.lookupSession(this.sql, payload.accountSessionId);
    return !!result && result.userId === payload.userId && result.householdId === payload.householdId && result.role === payload.role && (!payload.memberId || result.memberId === payload.memberId);
  }
  async refresh(oldHash: string, newHash: string): Promise<AccountSession | null> {
    return this.sql.begin(async tx => {
      const result = await this.lookupSession(tx, null, oldHash, true);
      if (!result) return null;
      await tx`UPDATE auth_sessions SET refresh_hash = ${newHash}, last_used_at = now() WHERE id = ${result.id}`;
      await this.auditAccountSession(tx, { householdId: result.householdId, actorUserId: result.userId,
        sessionId: result.id, action: 'auth.session.refreshed' });
      return result;
    });
  }
  async revokeSession(id: string, userId: string, householdId: string): Promise<boolean> {
    return this.sql.begin(async tx => {
      const rows = await tx`UPDATE auth_sessions SET revoked_at = clock_timestamp()
        WHERE id = ${id} AND user_id = ${userId} AND household_id = ${householdId} AND revoked_at IS NULL RETURNING id`;
      if (rows.length !== 1) return false;
      await this.auditAccountSession(tx, { householdId, actorUserId: userId, sessionId: id,
        action: 'auth.session.revoked', details: { reason: 'logout' } });
      return true;
    });
  }
  private async currentAccount(tx: Db, payload: SessionPayload): Promise<AccountSession | null> {
    if (payload.role === 'caregiver_guest' || !payload.accountSessionId || !payload.exp || payload.exp * 1000 <= Date.now()) return null;
    const actor = await this.lookupSession(tx, payload.accountSessionId);
    return actor && actor.userId === payload.userId && actor.householdId === payload.householdId && actor.role === payload.role &&
      (!payload.memberId || actor.memberId === payload.memberId) && actor.expiresAt.getTime() > Date.now() ? actor : null;
  }
  async listAccountSessions(payload: SessionPayload, options: { limit: number; cursor?: string }): Promise<AccountSessionsPage | 'unauthorized' | 'invalid-cursor'> {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new RangeError('Invalid session page limit.');
    return this.sql.begin(async tx => {
      const actor = await this.currentAccount(tx, payload);
      if (!actor) return 'unauthorized';
      if (options.cursor) {
        const [cursor] = await tx`SELECT id FROM auth_sessions WHERE id = ${options.cursor}
          AND user_id = ${actor.userId} AND household_id = ${actor.householdId}`;
        if (!cursor) return 'invalid-cursor';
      }
      const rows = await tx`SELECT s.id, s.created_at, s.last_used_at,
          LEAST(s.expires_at, COALESCE(m.valid_until, 'infinity'::timestamptz)) AS effective_expires_at,
          c.device_type, c.backed_up
        FROM auth_sessions s
        JOIN household_members m ON m.id = s.member_id AND m.user_id = s.user_id AND m.household_id = s.household_id
        JOIN auth_credentials c ON c.id = s.credential_id AND c.user_id = s.user_id
        WHERE s.user_id = ${actor.userId} AND s.household_id = ${actor.householdId}
          AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND c.revoked_at IS NULL
          AND m.revoked_at IS NULL AND m.role != 'caregiver_guest' AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())
          AND (${options.cursor ?? null}::uuid IS NULL OR (s.created_at,s.id) <
            (SELECT p.created_at,p.id FROM auth_sessions p WHERE p.id = ${options.cursor ?? null}
              AND p.user_id = ${actor.userId} AND p.household_id = ${actor.householdId}))
        ORDER BY s.created_at DESC,s.id DESC LIMIT ${options.limit + 1}`;
      const sessions = rows.slice(0, options.limit).map(row => ({ id: row.id as string, createdAt: row.created_at as Date,
        lastUsedAt: row.last_used_at as Date, expiresAt: row.effective_expires_at as Date, isCurrent: row.id === actor.id,
        passkey: { deviceType: row.device_type as string, backedUp: row.backed_up as boolean } }));
      return { sessions, nextCursor: rows.length > options.limit ? sessions[sessions.length - 1].id : null };
    });
  }
  async listAccountSessionEvents(payload: SessionPayload, sessionId: string, options: { limit: number; cursor?: string }): Promise<AccountSessionAuditPage | 'unauthorized' | 'not-found' | 'invalid-cursor'> {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new RangeError('Invalid audit page limit.');
    return this.sql.begin(async tx => {
      const actor = await this.currentAccount(tx, payload);
      if (!actor) return 'unauthorized';
      const [owned] = await tx`SELECT id FROM auth_sessions WHERE id = ${sessionId}
        AND user_id = ${actor.userId} AND household_id = ${actor.householdId}`;
      if (!owned) return 'not-found';
      if (options.cursor) {
        const [cursor] = await tx`SELECT id FROM audit_logs WHERE id = ${options.cursor} AND target_id = ${sessionId}
          AND target_resource = 'account_session' AND household_id = ${actor.householdId} AND actor_user_id = ${actor.userId}
          AND action IN ('auth.session.created','auth.session.refreshed','auth.session.revoked')`;
        if (!cursor) return 'invalid-cursor';
      }
      const rows = await tx`SELECT id, action, created_at, details_json FROM audit_logs
        WHERE target_resource = 'account_session' AND target_id = ${sessionId}
          AND household_id = ${actor.householdId} AND actor_user_id = ${actor.userId}
          AND action IN ('auth.session.created','auth.session.refreshed','auth.session.revoked')
          AND (${options.cursor ?? null}::uuid IS NULL OR (created_at,id) <
            (SELECT created_at,id FROM audit_logs WHERE id = ${options.cursor ?? null} AND target_id = ${sessionId}
              AND target_resource = 'account_session' AND household_id = ${actor.householdId} AND actor_user_id = ${actor.userId}))
        ORDER BY created_at DESC,id DESC LIMIT ${options.limit + 1}`;
      const events = rows.slice(0, options.limit).map(row => {
        const details = row.details_json as Record<string, unknown>;
        let safeDetails: Record<string, string> = {};
        if (row.action === 'auth.session.created' && (details?.method === 'bootstrap' || details?.method === 'passkey')) {
          safeDetails = { method: details.method };
        } else if (row.action === 'auth.session.revoked' && (details?.reason === 'logout' || details?.reason === 'self_service')) {
          safeDetails = { reason: details.reason };
        }
        return { id: row.id as string, action: row.action as AccountSessionAuditEvent['action'],
          createdAt: row.created_at as Date, details: safeDetails };
      });
      return { events, nextCursor: rows.length > options.limit ? events[events.length - 1].id : null };
    });
  }
  async revokeAccountSession(payload: SessionPayload, id: string): Promise<'revoked' | 'not-found' | 'unauthorized'> {
    if (!payload.accountSessionId || payload.role === 'caregiver_guest') return 'unauthorized';
    return this.sql.begin(async tx => {
      // Every selected-session revoker locks actor and target in the same order.
      // Recheck authority after waiting: the other session may have revoked us.
      await tx`SELECT id FROM auth_sessions WHERE user_id = ${payload.userId} AND household_id = ${payload.householdId}
        AND id IN (${payload.accountSessionId!},${id}) ORDER BY id FOR UPDATE`;
      const actor = await this.currentAccount(tx, payload);
      if (!actor) return 'unauthorized';
      const rows = await tx`UPDATE auth_sessions SET revoked_at = clock_timestamp()
        WHERE id = ${id} AND user_id = ${actor.userId} AND household_id = ${actor.householdId} AND revoked_at IS NULL RETURNING id`;
      if (rows.length === 1) {
        await this.auditAccountSession(tx, { householdId: actor.householdId, actorUserId: actor.userId,
          sessionId: id, action: 'auth.session.revoked', details: { reason: 'self_service' } });
        return 'revoked';
      }
      const [existing] = await tx`SELECT id FROM auth_sessions WHERE id = ${id} AND user_id = ${actor.userId} AND household_id = ${actor.householdId}`;
      return existing ? 'revoked' : 'not-found';
    });
  }
  private async currentAdmin(tx: Db, payload: SessionPayload): Promise<AccountSession | null> {
    if (payload.role !== 'admin' || !payload.accountSessionId) return null;
    const actor = await this.lookupSession(tx, payload.accountSessionId, null, true);
    return actor && actor.userId === payload.userId && actor.householdId === payload.householdId && actor.role === 'admin' ? actor : null;
  }
  async inviteCaregiver(payload: SessionPayload, tokenHash: string, input: CaregiverInvitationInput): Promise<CaregiverInvitation | null> {
    if (!CaregiverHealthActionsSchema.safeParse(input.allowedActions).success || !Number.isInteger(input.ttlHours) || input.ttlHours < 1 || input.ttlHours > 72) return null;
    return this.sql.begin(async tx => {
      const actor = await this.currentAdmin(tx, payload);
      if (!actor) return null;
      const [scope] = await tx`SELECT LEAST(clock_timestamp() + ${input.ttlHours}::integer * interval '1 hour',
          COALESCE(p.valid_until, 'infinity'::timestamptz), COALESCE(a.valid_until, 'infinity'::timestamptz)) AS expires_at
        FROM household_members p JOIN household_members a ON a.id = ${actor.memberId} AND a.household_id = p.household_id
        WHERE p.id = ${input.patientMemberId} AND p.household_id = ${actor.householdId}
        AND p.role != 'caregiver_guest' AND p.revoked_at IS NULL AND (p.valid_until IS NULL OR p.valid_until > clock_timestamp())
        AND a.role = 'admin' AND a.revoked_at IS NULL AND (a.valid_until IS NULL OR a.valid_until > clock_timestamp())
        FOR SHARE OF p, a`;
      if (!scope) return null;
      const [row] = await tx`INSERT INTO caregiver_invitations (token_hash,household_id,patient_member_id,inviter_member_id,caregiver_name,allowed_actions,expires_at)
        VALUES (${tokenHash},${actor.householdId},${input.patientMemberId},${actor.memberId},${input.caregiverName},${tx.json(input.allowedActions)},${scope.expires_at}) RETURNING *`;
      return invitation(row);
    });
  }
  async listCaregiverInvitations(payload: SessionPayload): Promise<CaregiverInvitation[] | null> {
    return this.sql.begin(async tx => {
      const actor = await this.currentAdmin(tx, payload);
      if (!actor) return null;
      return (await tx`SELECT * FROM caregiver_invitations WHERE household_id = ${actor.householdId} ORDER BY created_at DESC, id DESC LIMIT 100`).map(invitation);
    });
  }
  async consumeCaregiver(tokenHash: string, refreshHash: string): Promise<CaregiverSession | null> {
    return this.sql.begin(async tx => {
      const [row] = await tx`SELECT i.*, LEAST(i.expires_at, COALESCE(p.valid_until, 'infinity'::timestamptz), COALESCE(a.valid_until, 'infinity'::timestamptz)) AS effective_expires_at
        FROM caregiver_invitations i
        JOIN household_members p ON p.id = i.patient_member_id AND p.household_id = i.household_id
        JOIN household_members a ON a.id = i.inviter_member_id AND a.household_id = i.household_id
        WHERE i.token_hash = ${tokenHash} AND i.consumed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
        AND p.revoked_at IS NULL AND p.role != 'caregiver_guest' AND (p.valid_until IS NULL OR p.valid_until > clock_timestamp())
        AND a.revoked_at IS NULL AND a.role = 'admin' AND (a.valid_until IS NULL OR a.valid_until > clock_timestamp())
        FOR UPDATE OF i`;
      if (!row || !CaregiverHealthActionsSchema.safeParse(row.allowed_actions).success) return null;
      const [person] = await tx`INSERT INTO users (full_name) VALUES (${row.caregiver_name}) RETURNING id`;
      const [member] = await tx`INSERT INTO household_members (household_id,user_id,role,valid_until)
        VALUES (${row.household_id},${person.id},'caregiver_guest',${row.effective_expires_at}) RETURNING id`;
      const [grant] = await tx`INSERT INTO caregiver_sessions (invitation_id,user_id,member_id,household_id,refresh_hash,expires_at)
        VALUES (${row.id},${person.id},${member.id},${row.household_id},${refreshHash},${row.effective_expires_at}) RETURNING id`;
      await tx`UPDATE caregiver_invitations SET consumed_at = clock_timestamp() WHERE id = ${row.id}`;
      return this.lookupCaregiverSession(tx, grant.id);
    });
  }
  private async lookupCaregiverSession(tx: Db, id: string | null = null, refreshHash: string | null = null, lock = false): Promise<CaregiverSession | null> {
    const [row] = await tx`SELECT g.*, i.patient_member_id, i.caregiver_name, i.allowed_actions,
        LEAST(g.expires_at, i.expires_at, COALESCE(p.valid_until, 'infinity'::timestamptz),
          COALESCE(a.valid_until, 'infinity'::timestamptz), COALESCE(m.valid_until, 'infinity'::timestamptz)) AS effective_expires_at
      FROM caregiver_sessions g
      JOIN caregiver_invitations i ON i.id = g.invitation_id AND i.household_id = g.household_id
      JOIN household_members p ON p.id = i.patient_member_id AND p.household_id = g.household_id
      JOIN household_members a ON a.id = i.inviter_member_id AND a.household_id = g.household_id
      JOIN household_members m ON m.id = g.member_id AND m.user_id = g.user_id AND m.household_id = g.household_id
      WHERE (g.id = ${id} OR g.refresh_hash = ${refreshHash})
      AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      AND i.revoked_at IS NULL AND i.consumed_at IS NOT NULL AND i.expires_at > clock_timestamp()
      AND p.revoked_at IS NULL AND p.role != 'caregiver_guest' AND (p.valid_until IS NULL OR p.valid_until > clock_timestamp())
      AND a.revoked_at IS NULL AND a.role = 'admin' AND (a.valid_until IS NULL OR a.valid_until > clock_timestamp())
      AND m.revoked_at IS NULL AND m.role = 'caregiver_guest' AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())
      ${lock ? tx`FOR UPDATE OF g` : tx``}`;
    if (!row || !CaregiverHealthActionsSchema.safeParse(row.allowed_actions).success) return null;
    return { id: row.id, invitationId: row.invitation_id, userId: row.user_id, memberId: row.member_id,
      householdId: row.household_id, patientMemberId: row.patient_member_id, caregiverName: row.caregiver_name,
      allowedActions: row.allowed_actions, expiresAt: row.effective_expires_at };
  }
  async authorizeCaregiver(payload: SessionPayload): Promise<boolean> {
    if (payload.role !== 'caregiver_guest' || !payload.grantId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.grantId)) return false;
    const result = await this.lookupCaregiverSession(this.sql, payload.grantId);
    return !!result && result.userId === payload.userId && result.memberId === payload.memberId && result.householdId === payload.householdId &&
      result.patientMemberId === payload.patientMemberId && !!payload.caregiverActions && result.allowedActions.length === payload.caregiverActions.length &&
      result.allowedActions.every(action => payload.caregiverActions!.includes(action));
  }
  async refreshCaregiver(oldHash: string, newHash: string): Promise<CaregiverSession | null> {
    return this.sql.begin(async tx => {
      const result = await this.lookupCaregiverSession(tx, null, oldHash, true);
      if (!result) return null;
      const rows = await tx`UPDATE caregiver_sessions SET refresh_hash = ${newHash}, last_used_at = clock_timestamp()
        WHERE id = ${result.id} AND refresh_hash = ${oldHash} RETURNING id`;
      return rows.length === 1 ? result : null;
    });
  }
  async revokeCaregiverSession(payload: SessionPayload): Promise<boolean> {
    if (payload.role !== 'caregiver_guest' || !payload.grantId || !payload.memberId) return false;
    return this.sql.begin(async tx => {
      const rows = await tx`UPDATE caregiver_sessions SET revoked_at = COALESCE(revoked_at,clock_timestamp())
        WHERE id = ${payload.grantId!} AND user_id = ${payload.userId} AND household_id = ${payload.householdId} AND member_id = ${payload.memberId!} RETURNING member_id`;
      if (!rows[0]) return false;
      await tx`UPDATE household_members SET revoked_at = COALESCE(revoked_at,clock_timestamp()) WHERE id = ${rows[0].member_id}`;
      return true;
    });
  }
  async revokeCaregiverInvitation(payload: SessionPayload, id: string): Promise<boolean> {
    return this.sql.begin(async tx => {
      const actor = await this.currentAdmin(tx, payload);
      if (!actor) return false;
      const rows = await tx`UPDATE caregiver_invitations SET revoked_at = COALESCE(revoked_at,clock_timestamp())
        WHERE id = ${id} AND household_id = ${actor.householdId} RETURNING id`;
      if (!rows[0]) return false;
      const grants = await tx`UPDATE caregiver_sessions SET revoked_at = COALESCE(revoked_at,clock_timestamp()) WHERE invitation_id = ${id} RETURNING member_id`;
      for (const grant of grants) await tx`UPDATE household_members SET revoked_at = COALESCE(revoked_at,clock_timestamp()) WHERE id = ${grant.member_id}`;
      return true;
    });
  }
}

export type IdentityRepository = Pick<PostgresIdentityRepository,
  'canBootstrap' | 'account' | 'findCredential' | 'credentials' | 'bootstrap' | 'registerCredential' | 'login' | 'authorize' | 'refresh' | 'revokeSession' | 'listAccountSessions' | 'listAccountSessionEvents' | 'revokeAccountSession' | 'inviteCaregiver' | 'listCaregiverInvitations' | 'consumeCaregiver' | 'authorizeCaregiver' | 'refreshCaregiver' | 'revokeCaregiverSession' | 'revokeCaregiverInvitation'>;
