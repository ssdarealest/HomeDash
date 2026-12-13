-- Refuse inconsistent legacy scope without rewriting or discarding medical history.
DO $legacy_allergies$
BEGIN
  IF EXISTS (SELECT 1 FROM public.medical_allergies a JOIN public.household_members m ON m.id=a.member_id
      WHERE a.household_id <> m.household_id) THEN
    RAISE EXCEPTION 'Allergy migration found invalid legacy member scope. Correct the rows before retrying migration 0009.';
  END IF;
END
$legacy_allergies$;
--> statement-breakpoint
ALTER TABLE "medical_allergies" DROP CONSTRAINT "medical_allergies_member_id_household_members_id_fk";
--> statement-breakpoint
ALTER TABLE "medical_allergies" ADD CONSTRAINT "allergy_member_household_scope" FOREIGN KEY ("member_id","household_id") REFERENCES "public"."household_members"("id","household_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Preserve ordinary-member writes and their invoker CDC. Caregiver access is
-- read-only and uses the patient visibility already established by migration 0008.
DO $scoped_allergies$
DECLARE v_original text; v_check text; v_guest text;
BEGIN
  SELECT pg_catalog.pg_get_expr(polqual,polrelid),pg_catalog.pg_get_expr(polwithcheck,polrelid)
    INTO v_original,v_check FROM pg_catalog.pg_policy
    WHERE polrelid='public.medical_allergies'::regclass AND polname='runtime_context_guard';
  IF v_original IS NULL OR v_check IS NULL THEN RAISE EXCEPTION 'Missing allergy context policy'; END IF;
  v_guest := $patient$(current_setting('app.current_user_role',true)='caregiver_guest'
    AND NULLIF(current_setting('app.current_household_id',true),'')::uuid IS NOT NULL
    AND NULLIF(current_setting('app.current_user_id',true),'')::uuid IS NOT NULL
    AND NULLIF(current_setting('app.current_member_id',true),'')::uuid IS NOT NULL
    AND NULLIF(current_setting('app.session_expires_at',true),'')::timestamptz > clock_timestamp()
    AND household_id=NULLIF(current_setting('app.current_household_id',true),'')::uuid
    AND member_id=NULLIF(current_setting('app.current_patient_member_id',true),'')::uuid
    AND deleted_at IS NULL
    AND COALESCE(NULLIF(current_setting('app.current_caregiver_actions',true),''),'[]')::jsonb @> '["read"]'::jsonb
    AND EXISTS (SELECT 1 FROM public.household_members m WHERE m.id=medical_allergies.member_id
      AND m.household_id=medical_allergies.household_id AND m.role <> 'caregiver_guest' AND m.revoked_at IS NULL
      AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())))$patient$;
  DROP POLICY runtime_context_guard ON public.medical_allergies;
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_select ON public.medical_allergies AS RESTRICTIVE FOR SELECT USING ((%s) OR (%s))',v_original,v_guest);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_insert ON public.medical_allergies AS RESTRICTIVE FOR INSERT WITH CHECK (%s)',v_check);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_update ON public.medical_allergies AS RESTRICTIVE FOR UPDATE USING (%s) WITH CHECK (%s)',v_original,v_check);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_delete ON public.medical_allergies AS RESTRICTIVE FOR DELETE USING (%s)',v_original);
END
$scoped_allergies$;
