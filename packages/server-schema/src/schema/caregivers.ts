import { check, foreignKey, index, jsonb, pgTable, timestamp, unique, uuid, varchar } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { CaregiverHealthAction } from '@homedash/protocol';
import { householdMembers } from './households';

export const caregiverInvitations = pgTable('caregiver_invitations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  householdId: uuid('household_id').notNull(),
  patientMemberId: uuid('patient_member_id').notNull(),
  inviterMemberId: uuid('inviter_member_id').notNull(),
  caregiverName: varchar('caregiver_name', { length: 100 }).notNull(),
  allowedActions: jsonb('allowed_actions').$type<CaregiverHealthAction[]>().notNull().default(['read']),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  unique('caregiver_invitation_household_scope').on(table.id, table.householdId),
  foreignKey({ name: 'caregiver_invitation_patient_scope_fk', columns: [table.patientMemberId, table.householdId], foreignColumns: [householdMembers.id, householdMembers.householdId] }).onDelete('cascade'),
  foreignKey({ name: 'caregiver_invitation_inviter_scope_fk', columns: [table.inviterMemberId, table.householdId], foreignColumns: [householdMembers.id, householdMembers.householdId] }).onDelete('cascade'),
  index('caregiver_invitations_household_idx').on(table.householdId),
  check('caregiver_invitation_token_digest', sql`${table.tokenHash} ~ '^[a-f0-9]{64}$'`),
  check('caregiver_invitation_actions', sql`jsonb_typeof(${table.allowedActions}) = 'array' AND jsonb_array_length(${table.allowedActions}) BETWEEN 1 AND 3 AND ${table.allowedActions} @> '["read"]'::jsonb AND ${table.allowedActions} <@ '["read","record-dose","record-vitals"]'::jsonb`),
]).enableRLS();

export const caregiverSessions = pgTable('caregiver_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  invitationId: uuid('invitation_id').notNull().unique(),
  userId: uuid('user_id').notNull(),
  memberId: uuid('member_id').notNull(),
  householdId: uuid('household_id').notNull(),
  refreshHash: varchar('refresh_hash', { length: 64 }).notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  foreignKey({ name: 'caregiver_session_invitation_scope_fk', columns: [table.invitationId, table.householdId], foreignColumns: [caregiverInvitations.id, caregiverInvitations.householdId] }).onDelete('cascade'),
  foreignKey({ name: 'caregiver_session_member_scope_fk', columns: [table.memberId, table.userId, table.householdId], foreignColumns: [householdMembers.id, householdMembers.userId, householdMembers.householdId] }).onDelete('cascade'),
  index('caregiver_sessions_member_idx').on(table.memberId),
  check('caregiver_session_refresh_digest', sql`${table.refreshHash} ~ '^[a-f0-9]{64}$'`),
]).enableRLS();
// Trusted authentication repository only. No tenant CRUD policies grant access;
// least-privilege auth functions/roles remain an explicit deployment gate.
