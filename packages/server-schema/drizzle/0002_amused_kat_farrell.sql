ALTER TABLE "household_members" ADD CONSTRAINT "household_member_household_scope" UNIQUE("id","household_id");--> statement-breakpoint
CREATE TABLE "caregiver_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"household_id" uuid NOT NULL,
	"patient_member_id" uuid NOT NULL,
	"inviter_member_id" uuid NOT NULL,
	"caregiver_name" varchar(100) NOT NULL,
	"allowed_actions" jsonb DEFAULT '["read"]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caregiver_invitations_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "caregiver_invitation_household_scope" UNIQUE("id","household_id"),
	CONSTRAINT "caregiver_invitation_token_digest" CHECK ("caregiver_invitations"."token_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "caregiver_invitation_actions" CHECK (jsonb_typeof("caregiver_invitations"."allowed_actions") = 'array' AND jsonb_array_length("caregiver_invitations"."allowed_actions") BETWEEN 1 AND 3 AND "caregiver_invitations"."allowed_actions" @> '["read"]'::jsonb AND "caregiver_invitations"."allowed_actions" <@ '["read","record-dose","record-vitals"]'::jsonb)
);
--> statement-breakpoint
ALTER TABLE "caregiver_invitations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "caregiver_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invitation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"refresh_hash" varchar(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caregiver_sessions_invitation_id_unique" UNIQUE("invitation_id"),
	CONSTRAINT "caregiver_sessions_refresh_hash_unique" UNIQUE("refresh_hash"),
	CONSTRAINT "caregiver_session_refresh_digest" CHECK ("caregiver_sessions"."refresh_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "caregiver_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "caregiver_invitations" ADD CONSTRAINT "caregiver_invitation_patient_scope_fk" FOREIGN KEY ("patient_member_id","household_id") REFERENCES "public"."household_members"("id","household_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "caregiver_invitations" ADD CONSTRAINT "caregiver_invitation_inviter_scope_fk" FOREIGN KEY ("inviter_member_id","household_id") REFERENCES "public"."household_members"("id","household_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "caregiver_sessions" ADD CONSTRAINT "caregiver_session_invitation_scope_fk" FOREIGN KEY ("invitation_id","household_id") REFERENCES "public"."caregiver_invitations"("id","household_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "caregiver_sessions" ADD CONSTRAINT "caregiver_session_member_scope_fk" FOREIGN KEY ("member_id","user_id","household_id") REFERENCES "public"."household_members"("id","user_id","household_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "caregiver_invitations_household_idx" ON "caregiver_invitations" USING btree ("household_id");--> statement-breakpoint
CREATE INDEX "caregiver_sessions_member_idx" ON "caregiver_sessions" USING btree ("member_id");