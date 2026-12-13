-- Refuse inconsistent legacy data without rewriting or discarding medical history.
DO $legacy_vitals$
BEGIN
  IF EXISTS (SELECT 1 FROM public.vitals_logs v JOIN public.household_members m ON m.id=v.member_id
      WHERE v.household_id <> m.household_id) OR EXISTS (
      SELECT 1 FROM public.vitals_logs WHERE NOT (value_primary BETWEEN -9999.99 AND 9999.99)
        OR (value_secondary IS NOT NULL AND NOT (value_secondary BETWEEN -9999.99 AND 9999.99))) THEN
    RAISE EXCEPTION 'Vitals migration found invalid legacy member scope or numeric values. Correct the rows before retrying migration 0008.';
  END IF;
END
$legacy_vitals$;
--> statement-breakpoint
ALTER TABLE "vitals_logs" DROP CONSTRAINT "vitals_logs_member_id_household_members_id_fk";
--> statement-breakpoint
ALTER TABLE "vitals_logs" ADD CONSTRAINT "vitals_member_household_scope" FOREIGN KEY ("member_id","household_id") REFERENCES "public"."household_members"("id","household_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vitals_logs" ADD CONSTRAINT "vitals_primary_finite" CHECK ("vitals_logs"."value_primary" BETWEEN -9999.99 AND 9999.99);--> statement-breakpoint
ALTER TABLE "vitals_logs" ADD CONSTRAINT "vitals_secondary_finite" CHECK ("vitals_logs"."value_secondary" IS NULL OR "vitals_logs"."value_secondary" BETWEEN -9999.99 AND 9999.99);
--> statement-breakpoint
-- Preserve ordinary-member and authentication-executor rules. Guest visibility
-- is limited to the current non-guest patient; it never grants member writes.
DO $scoped_vitals$
DECLARE v_original text; v_check text; v_guest text; v_context text; v_action text;
BEGIN
  SELECT pg_catalog.pg_get_expr(polqual,polrelid),pg_catalog.pg_get_expr(polwithcheck,polrelid)
    INTO v_original,v_check FROM pg_catalog.pg_policy
    WHERE polrelid='public.household_members'::regclass AND polname='runtime_context_guard';
  IF v_original IS NULL OR v_check IS NULL THEN RAISE EXCEPTION 'Missing household member context policy'; END IF;
  v_context := $context$(current_setting('app.current_user_role',true)='caregiver_guest'
    AND NULLIF(current_setting('app.current_household_id',true),'')::uuid IS NOT NULL
    AND NULLIF(current_setting('app.current_user_id',true),'')::uuid IS NOT NULL
    AND NULLIF(current_setting('app.current_member_id',true),'')::uuid IS NOT NULL
    AND NULLIF(current_setting('app.session_expires_at',true),'')::timestamptz > clock_timestamp())$context$;
  v_guest := v_context || $patient$ AND household_id=NULLIF(current_setting('app.current_household_id',true),'')::uuid
    AND id=NULLIF(current_setting('app.current_patient_member_id',true),'')::uuid
    AND COALESCE(NULLIF(current_setting('app.current_caregiver_actions',true),''),'[]')::jsonb @> '["read"]'::jsonb
    AND role <> 'caregiver_guest' AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until > clock_timestamp())$patient$;
  DROP POLICY runtime_context_guard ON public.household_members;
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_select ON public.household_members AS RESTRICTIVE FOR SELECT USING ((%s) OR (%s))',v_original,v_guest);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_insert ON public.household_members AS RESTRICTIVE FOR INSERT WITH CHECK (%s)',v_check);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_update ON public.household_members AS RESTRICTIVE FOR UPDATE USING (%s) WITH CHECK (%s)',v_original,v_check);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_delete ON public.household_members AS RESTRICTIVE FOR DELETE USING (%s)',v_original);

  SELECT pg_catalog.pg_get_expr(polqual,polrelid),pg_catalog.pg_get_expr(polwithcheck,polrelid)
    INTO v_original,v_check FROM pg_catalog.pg_policy
    WHERE polrelid='public.vitals_logs'::regclass AND polname='runtime_context_guard';
  IF v_original IS NULL OR v_check IS NULL THEN RAISE EXCEPTION 'Missing vitals context policy'; END IF;
  v_guest := v_context || $patient$ AND household_id=NULLIF(current_setting('app.current_household_id',true),'')::uuid
    AND member_id=NULLIF(current_setting('app.current_patient_member_id',true),'')::uuid
    AND EXISTS (SELECT 1 FROM public.household_members m WHERE m.id=vitals_logs.member_id
      AND m.household_id=vitals_logs.household_id AND m.role <> 'caregiver_guest' AND m.revoked_at IS NULL
      AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp()))$patient$;
  v_action := $action$COALESCE(NULLIF(current_setting('app.current_caregiver_actions',true),''),'[]')::jsonb$action$;
  DROP POLICY runtime_context_guard ON public.vitals_logs;
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_select ON public.vitals_logs AS RESTRICTIVE FOR SELECT USING ((%s) OR ((%s) AND %s @> ''["read"]''::jsonb))',v_original,v_guest,v_action);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_insert ON public.vitals_logs AS RESTRICTIVE FOR INSERT WITH CHECK ((%s) OR ((%s) AND %s @> ''["read","record-vitals"]''::jsonb))',v_check,v_guest,v_action);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_update ON public.vitals_logs AS RESTRICTIVE FOR UPDATE USING (%s) WITH CHECK (%s)',v_original,v_check);
  EXECUTE pg_catalog.format('CREATE POLICY runtime_context_delete ON public.vitals_logs AS RESTRICTIVE FOR DELETE USING (%s)',v_original);
END
$scoped_vitals$;
--> statement-breakpoint
-- A trigger-only executor keeps caregivers outside the household journal.
DO $cdc_role$
DECLARE v_role record;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(2147483645);
  BEGIN
    CREATE ROLE homedash_vitals_cdc NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  SELECT * INTO v_role FROM pg_catalog.pg_roles WHERE rolname='homedash_vitals_cdc';
  IF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreatedb OR v_role.rolcreaterole
      OR v_role.rolreplication OR v_role.rolbypassrls OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=v_role.oid OR roleid=v_role.oid)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relowner=v_role.oid AND relkind IN ('r','p','v','m','S','f'))
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datdba=v_role.oid)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspowner=v_role.oid)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting WHERE setrole=v_role.oid) THEN
    RAISE EXCEPTION 'Unsafe reserved database role homedash_vitals_cdc';
  END IF;
END
$cdc_role$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO homedash_vitals_cdc;
--> statement-breakpoint
GRANT INSERT ON TABLE public.sync_changes TO homedash_vitals_cdc;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE public.sync_changes_id_seq TO homedash_vitals_cdc;
--> statement-breakpoint
DO $cdc_policy$
DECLARE v_using text; v_check text;
BEGIN
  SELECT pg_catalog.pg_get_expr(polqual,polrelid),pg_catalog.pg_get_expr(polwithcheck,polrelid)
    INTO v_using,v_check FROM pg_catalog.pg_policy WHERE polrelid='public.sync_changes'::regclass AND polname='runtime_context_guard';
  IF v_using IS NULL OR v_check IS NULL THEN RAISE EXCEPTION 'Missing journal context policy'; END IF;
  EXECUTE pg_catalog.format('ALTER POLICY runtime_context_guard ON public.sync_changes USING ((%s) OR current_user=''homedash_vitals_cdc'') WITH CHECK ((%s) OR current_user=''homedash_vitals_cdc'')',v_using,v_check);
END
$cdc_policy$;
--> statement-breakpoint
CREATE POLICY vitals_cdc_insert ON public.sync_changes FOR INSERT TO homedash_vitals_cdc
  WITH CHECK (entity_table='vitals_logs' AND operation IN ('INSERT','UPDATE','DELETE'));
--> statement-breakpoint
CREATE FUNCTION public.fn_record_vitals_sync_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $vitals_cdc$
DECLARE v_household uuid; v_id uuid; v_operation varchar(10); v_payload jsonb;
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR TG_TABLE_NAME <> 'vitals_logs' OR TG_LEVEL <> 'ROW'
      OR TG_WHEN <> 'AFTER' OR TG_OP NOT IN ('INSERT','UPDATE','DELETE') THEN
    RAISE EXCEPTION 'Vitals journal trigger is bound to an unexpected relation or operation';
  END IF;
  IF TG_OP='DELETE' THEN
    v_household := OLD.household_id; v_id := OLD.id; v_operation := 'DELETE'; v_payload := NULL;
  ELSE
    v_household := NEW.household_id; v_id := NEW.id; v_operation := TG_OP; v_payload := pg_catalog.to_jsonb(NEW);
    IF TG_OP='UPDATE' AND NEW.deleted_at IS NOT NULL AND (OLD.deleted_at IS NULL OR OLD.deleted_at <> NEW.deleted_at) THEN
      v_operation := 'DELETE'; v_payload := NULL;
    END IF;
  END IF;
  INSERT INTO public.sync_changes(household_id,entity_table,entity_id,hlc_timestamp,operation,record_payload)
    VALUES(v_household,'vitals_logs',v_id,
      pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '_00000000_postgres',
      v_operation,v_payload);
  RETURN NULL;
END
$vitals_cdc$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fn_record_vitals_sync_change() FROM PUBLIC,homedash_runtime,homedash_authenticator,homedash_auth_executor;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO homedash_vitals_cdc;
--> statement-breakpoint
ALTER FUNCTION public.fn_record_vitals_sync_change() OWNER TO homedash_vitals_cdc;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM homedash_vitals_cdc;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_sync_vitals_logs AFTER INSERT OR UPDATE OR DELETE ON public.vitals_logs
  FOR EACH ROW EXECUTE FUNCTION public.fn_record_vitals_sync_change();
