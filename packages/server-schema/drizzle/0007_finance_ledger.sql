CREATE TABLE "finance_commands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"command_key" varchar(160) NOT NULL,
	"request_hash" varchar(64) NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finance_command_household_key" UNIQUE("household_id","command_key")
);
--> statement-breakpoint
ALTER TABLE "finance_commands" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "finance_accounts" ADD COLUMN "opening_balance_cents" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD COLUMN "target_account_id" uuid;
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD COLUMN "idempotency_key" varchar(160);
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD COLUMN "request_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "chores" ADD COLUMN "rewarded_at" timestamp with time zone;
--> statement-breakpoint
-- Preserve each stored balance as the opening value before historical net movements.
UPDATE public.finance_accounts AS a
SET opening_balance_cents = a.balance_cents - COALESCE((
    SELECT SUM(CASE
        WHEN t.transaction_type = 'income' THEN t.amount_cents::numeric
        WHEN t.transaction_type = 'expense' THEN -t.amount_cents::numeric
        ELSE 0::numeric
    END)
    FROM public.finance_transactions AS t
    WHERE t.account_id = a.id AND t.household_id = a.household_id
), 0::numeric)::bigint;
--> statement-breakpoint
-- Legacy verified chores may already have issued the one-time award.
UPDATE public.chores SET rewarded_at = updated_at
WHERE is_completed AND verified_by_admin AND rewarded_at IS NULL;
--> statement-breakpoint
DO $legacy_scope$
BEGIN
  IF EXISTS (
      SELECT 1 FROM public.finance_accounts a JOIN public.household_members m ON m.id = a.owner_member_id
      WHERE a.household_id <> m.household_id
  ) OR EXISTS (
      SELECT 1 FROM public.finance_transactions t JOIN public.finance_accounts a ON a.id = t.account_id
      WHERE t.household_id <> a.household_id
  ) OR EXISTS (
      SELECT 1 FROM public.finance_transactions t JOIN public.household_members m ON m.id = t.created_by_member_id
      WHERE t.household_id <> m.household_id
  ) OR EXISTS (
      SELECT 1 FROM public.chores c JOIN public.household_members m ON m.id = c.assigned_member_id
      WHERE c.household_id <> m.household_id
  ) OR EXISTS (
      SELECT 1 FROM public.grocery_items g JOIN public.household_members m ON m.id = g.checked_by_member_id
      WHERE g.household_id <> m.household_id
  ) THEN
    RAISE EXCEPTION 'Finance ledger migration found a cross-household account or member reference. Correct the legacy rows before retrying migration 0007.';
  END IF;
END
$legacy_scope$;
--> statement-breakpoint
-- The unique key must exist before PostgreSQL accepts household-scoped foreign keys.
ALTER TABLE "finance_accounts" ADD CONSTRAINT "finance_account_household_scope" UNIQUE("id","household_id");
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transaction_command" UNIQUE("household_id","idempotency_key");
--> statement-breakpoint
ALTER TABLE "finance_commands" ADD CONSTRAINT "finance_commands_household_id_households_id_fk"
  FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "finance_accounts" ADD CONSTRAINT "finance_account_owner_scope"
  FOREIGN KEY ("owner_member_id","household_id") REFERENCES "public"."household_members"("id","household_id");
--> statement-breakpoint
ALTER TABLE "finance_transactions" DROP CONSTRAINT "finance_transactions_account_id_finance_accounts_id_fk";
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transaction_account_scope"
  FOREIGN KEY ("account_id","household_id") REFERENCES "public"."finance_accounts"("id","household_id");
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transaction_target_scope"
  FOREIGN KEY ("target_account_id","household_id") REFERENCES "public"."finance_accounts"("id","household_id");
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transaction_creator_scope"
  FOREIGN KEY ("created_by_member_id","household_id") REFERENCES "public"."household_members"("id","household_id");
--> statement-breakpoint
ALTER TABLE "chores" ADD CONSTRAINT "chore_assigned_member_scope"
  FOREIGN KEY ("assigned_member_id","household_id") REFERENCES "public"."household_members"("id","household_id");
--> statement-breakpoint
ALTER TABLE "grocery_items" ADD CONSTRAINT "grocery_checked_member_scope"
  FOREIGN KEY ("checked_by_member_id","household_id") REFERENCES "public"."household_members"("id","household_id");
--> statement-breakpoint
-- Preserve invalid historical rows while constraining every new ledger insert.
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transaction_positive_safe_amount"
  CHECK (amount_cents BETWEEN 1 AND 9007199254740991) NOT VALID;
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transaction_transfer_target"
  CHECK ((transaction_type = 'transfer' AND target_account_id IS NOT NULL AND target_account_id <> account_id)
      OR (transaction_type <> 'transfer' AND target_account_id IS NULL)) NOT VALID;
--> statement-breakpoint
ALTER TABLE "finance_transactions" ADD CONSTRAINT "finance_transaction_idempotency_pair"
  CHECK ((idempotency_key IS NULL) = (request_hash IS NULL)) NOT VALID;
--> statement-breakpoint
REVOKE ALL ON TABLE public.finance_commands FROM PUBLIC,homedash_runtime,homedash_authenticator,homedash_auth_executor;
--> statement-breakpoint
GRANT SELECT,INSERT ON TABLE public.finance_commands TO homedash_runtime;
--> statement-breakpoint
REVOKE UPDATE,DELETE ON TABLE public.finance_transactions FROM homedash_runtime;
--> statement-breakpoint
CREATE POLICY finance_commands_scope ON public.finance_commands TO homedash_runtime
  USING (household_id = NULLIF(current_setting('app.current_household_id',true),'')::uuid
      AND current_setting('app.current_user_role',true) IN ('admin','senior','teen_child')
      AND NULLIF(current_setting('app.current_user_id',true),'')::uuid IS NOT NULL
      AND NULLIF(current_setting('app.current_member_id',true),'')::uuid IS NOT NULL
      AND NULLIF(current_setting('app.session_expires_at',true),'')::timestamptz > clock_timestamp())
  WITH CHECK (household_id = NULLIF(current_setting('app.current_household_id',true),'')::uuid
      AND current_setting('app.current_user_role',true) IN ('admin','senior','teen_child')
      AND NULLIF(current_setting('app.current_user_id',true),'')::uuid IS NOT NULL
      AND NULLIF(current_setting('app.current_member_id',true),'')::uuid IS NOT NULL
      AND NULLIF(current_setting('app.session_expires_at',true),'')::timestamptz > clock_timestamp());
