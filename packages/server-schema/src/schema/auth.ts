import { bigint, boolean, check, foreignKey, index, jsonb, pgTable, text, timestamp, unique, uuid, varchar } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { householdMembers, users } from './households';

export const authCredentials = pgTable('auth_credentials', {
  id: varchar('id', { length: 1024 }).primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  publicKey: text('public_key').notNull(),
  counter: bigint('counter', { mode: 'number' }).notNull().default(0),
  transports: jsonb('transports').$type<string[]>().notNull().default([]),
  deviceType: varchar('device_type', { length: 32 }).notNull(),
  backedUp: boolean('backed_up').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, table => [
  unique('auth_credential_user').on(table.id, table.userId),
  index('auth_credentials_user_idx').on(table.userId),
  check('auth_credential_counter_range', sql`${table.counter} BETWEEN 0 AND 4294967295`),
]).enableRLS();

export const authSessions = pgTable('auth_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  householdId: uuid('household_id').notNull(),
  memberId: uuid('member_id').notNull(),
  credentialId: varchar('credential_id', { length: 1024 }).notNull(),
  refreshHash: varchar('refresh_hash', { length: 64 }).notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, table => [
  foreignKey({ name: 'auth_session_credential_user_fk', columns: [table.credentialId, table.userId], foreignColumns: [authCredentials.id, authCredentials.userId] }).onDelete('cascade'),
  foreignKey({ name: 'auth_session_member_scope_fk', columns: [table.memberId, table.userId, table.householdId], foreignColumns: [householdMembers.id, householdMembers.userId, householdMembers.householdId] }).onDelete('cascade'),
  index('auth_sessions_user_household_idx').on(table.userId, table.householdId),
  index('auth_sessions_credential_idx').on(table.credentialId),
]).enableRLS();
// Auth tables are accessed by the trusted authentication repository, not generic
// household CRUD. Runtime-role policies/functions remain a separate RLS gate.
