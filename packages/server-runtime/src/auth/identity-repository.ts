import postgres from 'postgres';
import type { SessionPayload } from './jwt';
import type { UserRole } from '@homedash/protocol';

type Db = postgres.Sql | postgres.TransactionSql;
export interface StoredCredential {
  id: string; userId: string; publicKey: string; counter: number;
  transports: string[]; deviceType: string; backedUp: boolean;
}
export interface AccountSession {
  id: string; userId: string; householdId: string; memberId: string;
  credentialId: string; role: UserRole; fullName: string; expiresAt: Date;
}
export interface BootstrapIdentity {
  userId: string; fullName: string; householdName?: string; householdId?: string;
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
  private async insertSession(tx: Db, userId: string, memberId: string, householdId: string, credentialId: string, refreshHash: string, expiresAt: Date): Promise<AccountSession> {
    const [row] = await tx`INSERT INTO auth_sessions (user_id, member_id, household_id, credential_id, refresh_hash, expires_at)
      VALUES (${userId}, ${memberId}, ${householdId}, ${credentialId}, ${refreshHash}, ${expiresAt}) RETURNING id`;
    const result = await this.lookupSession(tx, row.id);
    if (!result) throw new Error('New account session could not be authorized.');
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
      return this.insertSession(tx, identity.userId, member.id, householdId!, key.id, refreshHash, expiresAt);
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
      return this.insertSession(tx, key.user_id, members[0].id, members[0].household_id, credentialId, refreshHash, expiresAt);
    });
  }
  private async lookupSession(tx: Db, id: string | null = null, refreshHash: string | null = null, lock = false): Promise<AccountSession | null> {
    const rows = await tx`SELECT s.*, m.role, u.full_name FROM auth_sessions s
      JOIN household_members m ON m.id = s.member_id AND m.user_id = s.user_id AND m.household_id = s.household_id
      JOIN auth_credentials c ON c.id = s.credential_id AND c.user_id = s.user_id
      JOIN users u ON u.id = s.user_id
      WHERE (s.id = ${id} OR s.refresh_hash = ${refreshHash})
      AND s.revoked_at IS NULL AND s.expires_at > now() AND c.revoked_at IS NULL
      AND m.revoked_at IS NULL AND m.role != 'caregiver_guest' AND (m.valid_until IS NULL OR m.valid_until > now())
      ${lock ? tx`FOR UPDATE OF s` : tx``}`;
    return rows[0] ? session(rows[0]) : null;
  }
  async authorize(payload: SessionPayload): Promise<boolean> {
    if (!payload.accountSessionId) return false;
    const result = await this.lookupSession(this.sql, payload.accountSessionId);
    return !!result && result.userId === payload.userId && result.householdId === payload.householdId && result.role === payload.role;
  }
  async refresh(oldHash: string, newHash: string): Promise<AccountSession | null> {
    return this.sql.begin(async tx => {
      const result = await this.lookupSession(tx, null, oldHash, true);
      if (!result) return null;
      await tx`UPDATE auth_sessions SET refresh_hash = ${newHash}, last_used_at = now() WHERE id = ${result.id}`;
      return result;
    });
  }
  async revokeSession(id: string, userId: string, householdId: string): Promise<boolean> {
    const rows = await this.sql`UPDATE auth_sessions SET revoked_at = now()
      WHERE id = ${id} AND user_id = ${userId} AND household_id = ${householdId} AND revoked_at IS NULL RETURNING id`;
    return rows.length === 1;
  }
}

export type IdentityRepository = Pick<PostgresIdentityRepository,
  'canBootstrap' | 'account' | 'findCredential' | 'credentials' | 'bootstrap' | 'registerCredential' | 'login' | 'authorize' | 'refresh' | 'revokeSession'>;
