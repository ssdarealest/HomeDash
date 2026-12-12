-- Provision capabilities without silently weakening pre-existing cluster roles.
DO $roles$
DECLARE v_name text; v_role record;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(2147483645);
    FOREACH v_name IN ARRAY ARRAY['homedash_runtime','homedash_authenticator','homedash_auth_executor'] LOOP
        BEGIN
            EXECUTE pg_catalog.format('CREATE ROLE %I NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',v_name);
        EXCEPTION WHEN duplicate_object OR unique_violation THEN
            -- Roles are cluster-wide; another database may concurrently create them.
            NULL;
        END;
        SELECT r.* INTO v_role FROM pg_catalog.pg_roles r WHERE r.rolname = v_name;
        IF NOT FOUND OR v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreatedb
           OR v_role.rolcreaterole OR v_role.rolreplication OR v_role.rolbypassrls THEN
            RAISE EXCEPTION 'Unsafe attributes on reserved database role %',v_name;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = v_role.oid)
           OR (v_name = 'homedash_auth_executor' AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid = v_role.oid)) THEN
            RAISE EXCEPTION 'Unsafe membership on reserved database role %',v_name;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner = v_role.oid
            AND c.relkind IN ('r','p','v','m','S','f')) THEN
            RAISE EXCEPTION 'Reserved database role % must not own relations',v_name;
        END IF;
    END LOOP;
END;
$roles$;
--> statement-breakpoint
CREATE SCHEMA auth_api;
--> statement-breakpoint
CREATE SCHEMA auth_private;
--> statement-breakpoint
REVOKE ALL ON SCHEMA auth_api,auth_private FROM PUBLIC,homedash_runtime,homedash_authenticator,homedash_auth_executor;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM PUBLIC,homedash_runtime,homedash_authenticator,homedash_auth_executor;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO homedash_runtime,homedash_auth_executor;
--> statement-breakpoint
GRANT USAGE ON SCHEMA auth_api TO homedash_authenticator,homedash_auth_executor;
--> statement-breakpoint
GRANT USAGE ON SCHEMA auth_private TO homedash_auth_executor;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC,homedash_runtime,homedash_authenticator,homedash_auth_executor;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE
    public.households,public.household_modules,public.household_members,
    public.finance_accounts,public.finance_transactions,public.utility_bills,
    public.medications,public.medication_logs,public.caregiver_shifts,public.vitals_logs,public.medical_allergies,
    public.household_vault_keys,public.vault_items,public.vault_escrow_shares,public.break_glass_requests,
    public.asset_renewals,public.home_wiki_cards,public.grocery_items,public.meal_plans,public.chores TO homedash_runtime;
--> statement-breakpoint
GRANT SELECT,INSERT ON TABLE public.sync_changes TO homedash_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE public.audit_logs TO homedash_runtime;
--> statement-breakpoint
GRANT SELECT,INSERT ON TABLE public.users,public.household_modules,public.audit_logs TO homedash_auth_executor;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON TABLE public.auth_credentials,public.auth_sessions,
    public.caregiver_invitations,public.caregiver_sessions,public.household_members,public.households TO homedash_auth_executor;
--> statement-breakpoint
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $policies$
DECLARE v_table text; v_policy record;
BEGIN
    FOREACH v_table IN ARRAY ARRAY['users','households','household_modules','household_members',
        'auth_credentials','auth_sessions','caregiver_invitations','caregiver_sessions','audit_logs'] LOOP
        EXECUTE pg_catalog.format('CREATE POLICY auth_executor_access ON public.%I TO homedash_auth_executor USING (true) WITH CHECK (true)',v_table);
    END LOOP;
    -- Preserve every existing runtime-context check for all other roles.
    -- The NOLOGIN executor has no members and receives this exception only here.
    FOR v_policy IN
        SELECT c.relname,pg_catalog.pg_get_expr(p.polqual,p.polrelid) AS using_expression,
            pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid) AS check_expression
        FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND p.polname = 'runtime_context_guard'
          AND c.relname IN ('households','household_modules','household_members','audit_logs')
    LOOP
        EXECUTE pg_catalog.format('ALTER POLICY runtime_context_guard ON public.%I USING ((%s) OR current_user = %L) WITH CHECK ((%s) OR current_user = %L)',
            v_policy.relname,v_policy.using_expression,'homedash_auth_executor',
            v_policy.check_expression,'homedash_auth_executor');
    END LOOP;
END;
$policies$;
--> statement-breakpoint

-- Private helpers are callable only by the authentication function owner.
CREATE FUNCTION auth_private.account_session(
    p_id uuid DEFAULT NULL, p_refresh_hash text DEFAULT NULL, p_lock boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_result jsonb;
BEGIN
    IF p_lock THEN
        -- Lock first, then evaluate live authority in a new statement after any wait.
        PERFORM s.id FROM public.auth_sessions s
        WHERE s.id = p_id OR s.refresh_hash = p_refresh_hash ORDER BY s.id FOR UPDATE;
    END IF;
    SELECT jsonb_build_object('id',s.id,'userId',s.user_id,'householdId',s.household_id,
        'memberId',s.member_id,'credentialId',s.credential_id,'role',m.role,
        'fullName',u.full_name,'expiresAt',s.expires_at)
    INTO v_result
    FROM public.auth_sessions s
    JOIN public.household_members m ON m.id = s.member_id AND m.user_id = s.user_id AND m.household_id = s.household_id
    JOIN public.auth_credentials c ON c.id = s.credential_id AND c.user_id = s.user_id
    JOIN public.users u ON u.id = s.user_id
    WHERE (s.id = p_id OR s.refresh_hash = p_refresh_hash)
      AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND c.revoked_at IS NULL
      AND m.revoked_at IS NULL AND m.role != 'caregiver_guest'
      AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp());
    RETURN v_result;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_private.current_account(p_payload jsonb, p_lock boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor jsonb; v_exp numeric;
BEGIN
    IF p_payload->>'role' IS NULL OR p_payload->>'role' NOT IN ('admin','senior','teen_child')
       OR COALESCE(p_payload->>'accountSessionId','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR jsonb_typeof(p_payload->'exp') IS DISTINCT FROM 'number' THEN RETURN NULL; END IF;
    v_exp := (p_payload->>'exp')::numeric;
    IF v_exp != trunc(v_exp) THEN RETURN NULL; END IF;
    v_actor := auth_private.account_session((p_payload->>'accountSessionId')::uuid,NULL,p_lock);
    IF v_actor IS NULL OR v_actor->>'userId' IS DISTINCT FROM p_payload->>'userId'
       OR v_actor->>'householdId' IS DISTINCT FROM p_payload->>'householdId'
       OR v_actor->>'role' IS DISTINCT FROM p_payload->>'role'
       OR (NULLIF(p_payload->>'memberId','') IS NOT NULL AND v_actor->>'memberId' IS DISTINCT FROM p_payload->>'memberId')
       OR v_exp <= extract(epoch FROM clock_timestamp()) THEN RETURN NULL; END IF;
    RETURN v_actor;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_private.current_admin(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF p_payload->>'role' IS DISTINCT FROM 'admin' THEN RETURN NULL; END IF;
    RETURN auth_private.current_account(p_payload,true);
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_private.audit_account_session(
    p_household_id uuid, p_actor_id uuid, p_session_id uuid, p_action text, p_details jsonb DEFAULT '{}'
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    INSERT INTO public.audit_logs(household_id,actor_user_id,action,target_resource,target_id,details_json)
    VALUES (p_household_id,p_actor_id,p_action,'account_session',p_session_id,p_details);
$$;
--> statement-breakpoint
CREATE FUNCTION auth_private.insert_credential(p_key jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    INSERT INTO public.auth_credentials(id,user_id,public_key,counter,transports,device_type,backed_up)
    VALUES (p_key->>'id',(p_key->>'userId')::uuid,p_key->>'publicKey',(p_key->>'counter')::bigint,
        p_key->'transports',p_key->>'deviceType',(p_key->>'backedUp')::boolean);
$$;
--> statement-breakpoint
CREATE FUNCTION auth_private.insert_account_session(
    p_user_id uuid, p_member_id uuid, p_household_id uuid, p_credential_id text,
    p_refresh_hash text, p_expires_at timestamptz, p_method text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid; v_result jsonb;
BEGIN
    INSERT INTO public.auth_sessions(user_id,member_id,household_id,credential_id,refresh_hash,expires_at)
    VALUES (p_user_id,p_member_id,p_household_id,p_credential_id,p_refresh_hash,p_expires_at) RETURNING id INTO v_id;
    v_result := auth_private.account_session(v_id);
    IF v_result IS NULL THEN RAISE EXCEPTION 'New account session could not be authorized.'; END IF;
    PERFORM auth_private.audit_account_session(p_household_id,p_user_id,v_id,'auth.session.created',jsonb_build_object('method',p_method));
    RETURN v_result;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.can_bootstrap(p_input jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT to_jsonb(NOT EXISTS (SELECT 1 FROM public.auth_credentials));
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.account(p_input jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object('userId',u.id,'fullName',u.full_name,'memberId',m.id,'role',m.role)
    FROM public.users u JOIN public.household_members m ON m.user_id = u.id
    WHERE u.id = (p_input->>'userId')::uuid AND m.household_id = (p_input->>'householdId')::uuid
      AND m.revoked_at IS NULL AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp());
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.find_credential(p_input jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object('id',c.id,'userId',c.user_id,'publicKey',c.public_key,'counter',c.counter,
        'transports',c.transports,'deviceType',c.device_type,'backedUp',c.backed_up)
    FROM public.auth_credentials c WHERE c.id = p_input->>'id' AND c.revoked_at IS NULL;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.credentials(p_input jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id',c.id,'userId',c.user_id,'publicKey',c.public_key,'counter',c.counter,
        'transports',c.transports,'deviceType',c.device_type,'backedUp',c.backed_up)),'[]'::jsonb)
    FROM public.auth_credentials c WHERE c.user_id = (p_input->>'userId')::uuid AND c.revoked_at IS NULL;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.bootstrap(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_identity jsonb := p_input->'identity';
    v_household_id uuid := (v_identity->>'householdId')::uuid;
    v_member_id uuid;
BEGIN
    PERFORM pg_advisory_xact_lock(2147483646);
    IF EXISTS (SELECT 1 FROM public.auth_credentials)
       OR (v_household_id IS NULL AND EXISTS (SELECT 1 FROM public.households)) THEN RETURN NULL; END IF;
    IF v_household_id IS NOT NULL THEN
        PERFORM h.id FROM public.households h WHERE h.id = v_household_id FOR UPDATE;
        IF NOT FOUND THEN RETURN NULL; END IF;
    ELSE
        INSERT INTO public.households(name) VALUES (v_identity->>'householdName') RETURNING id INTO v_household_id;
        INSERT INTO public.household_modules(household_id) VALUES (v_household_id);
    END IF;
    INSERT INTO public.users(id,full_name) VALUES ((v_identity->>'userId')::uuid,v_identity->>'fullName');
    INSERT INTO public.household_members(household_id,user_id,role)
    VALUES (v_household_id,(v_identity->>'userId')::uuid,'admin') RETURNING id INTO v_member_id;
    PERFORM auth_private.insert_credential(p_input->'key');
    RETURN auth_private.insert_account_session((v_identity->>'userId')::uuid,v_member_id,v_household_id,
        p_input#>>'{key,id}',p_input->>'refreshHash',(p_input->>'expiresAt')::timestamptz,'bootstrap');
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.register_credential(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_payload jsonb := p_input->'payload'; v_actor jsonb;
BEGIN
    v_actor := auth_private.current_account(v_payload,true);
    IF v_actor IS NULL OR p_input#>>'{key,userId}' IS DISTINCT FROM v_actor->>'userId' THEN RETURN 'false'::jsonb; END IF;
    PERFORM auth_private.insert_credential(p_input->'key');
    RETURN 'true'::jsonb;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.login(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_key public.auth_credentials%ROWTYPE; v_member public.household_members%ROWTYPE; v_members integer;
BEGIN
    SELECT c.* INTO v_key FROM public.auth_credentials c WHERE c.id = p_input->>'credentialId' AND c.revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND OR v_key.counter IS DISTINCT FROM (p_input->>'expectedCounter')::bigint THEN RETURN NULL; END IF;
    -- Membership locks prevent a concurrent scope change while the session is created.
    PERFORM m.id FROM public.household_members m WHERE m.user_id = v_key.user_id
      AND m.revoked_at IS NULL AND m.role != 'caregiver_guest'
      AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())
      AND ((p_input->>'householdId')::uuid IS NULL OR m.household_id = (p_input->>'householdId')::uuid)
      ORDER BY m.id FOR SHARE;
    SELECT count(*) INTO v_members FROM public.household_members m WHERE m.user_id = v_key.user_id
      AND m.revoked_at IS NULL AND m.role != 'caregiver_guest'
      AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())
      AND ((p_input->>'householdId')::uuid IS NULL OR m.household_id = (p_input->>'householdId')::uuid);
    IF v_members != 1 THEN RETURN NULL; END IF;
    SELECT m.* INTO v_member FROM public.household_members m WHERE m.user_id = v_key.user_id
      AND m.revoked_at IS NULL AND m.role != 'caregiver_guest'
      AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())
      AND ((p_input->>'householdId')::uuid IS NULL OR m.household_id = (p_input->>'householdId')::uuid);
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE public.auth_credentials SET counter = (p_input->>'newCounter')::bigint WHERE id = v_key.id;
    RETURN auth_private.insert_account_session(v_key.user_id,v_member.id,v_member.household_id,v_key.id,
        p_input->>'refreshHash',(p_input->>'expiresAt')::timestamptz,'passkey');
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.authorize(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RETURN to_jsonb(auth_private.current_account(p_input->'payload') IS NOT NULL);
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.refresh(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_actor jsonb;
BEGIN
    v_actor := auth_private.account_session(NULL,p_input->>'oldHash',true);
    IF v_actor IS NULL THEN RETURN NULL; END IF;
    UPDATE public.auth_sessions SET refresh_hash = p_input->>'newHash',last_used_at = clock_timestamp()
    WHERE id = (v_actor->>'id')::uuid AND refresh_hash = p_input->>'oldHash';
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM auth_private.audit_account_session((v_actor->>'householdId')::uuid,(v_actor->>'userId')::uuid,
        (v_actor->>'id')::uuid,'auth.session.refreshed');
    RETURN v_actor;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.revoke_session(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid := (p_input->>'id')::uuid;
BEGIN
    UPDATE public.auth_sessions SET revoked_at = clock_timestamp()
    WHERE id = v_id AND user_id = (p_input->>'userId')::uuid
      AND household_id = (p_input->>'householdId')::uuid AND revoked_at IS NULL;
    IF NOT FOUND THEN RETURN 'false'::jsonb; END IF;
    PERFORM auth_private.audit_account_session((p_input->>'householdId')::uuid,(p_input->>'userId')::uuid,
        v_id,'auth.session.revoked',jsonb_build_object('reason','logout'));
    RETURN 'true'::jsonb;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.list_account_sessions(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_actor jsonb; v_result jsonb; v_limit integer := (p_input#>>'{options,limit}')::integer;
    v_cursor uuid := (p_input#>>'{options,cursor}')::uuid;
BEGIN
    IF v_limit IS NULL OR v_limit < 1 OR v_limit > 100 THEN RAISE EXCEPTION 'Invalid session page limit.'; END IF;
    v_actor := auth_private.current_account(p_input->'payload');
    IF v_actor IS NULL THEN RETURN to_jsonb('unauthorized'::text); END IF;
    IF v_cursor IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id = v_cursor
        AND s.user_id = (v_actor->>'userId')::uuid AND s.household_id = (v_actor->>'householdId')::uuid)
        THEN RETURN to_jsonb('invalid-cursor'::text); END IF;
    WITH selected AS (
        SELECT s.id,s.created_at,s.last_used_at,
            LEAST(s.expires_at,COALESCE(m.valid_until,'infinity'::timestamptz)) AS expires_at,c.device_type,c.backed_up
        FROM public.auth_sessions s
        JOIN public.household_members m ON m.id = s.member_id AND m.user_id = s.user_id AND m.household_id = s.household_id
        JOIN public.auth_credentials c ON c.id = s.credential_id AND c.user_id = s.user_id
        WHERE s.user_id = (v_actor->>'userId')::uuid AND s.household_id = (v_actor->>'householdId')::uuid
          AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND c.revoked_at IS NULL
          AND m.revoked_at IS NULL AND m.role != 'caregiver_guest' AND (m.valid_until IS NULL OR m.valid_until > clock_timestamp())
          AND (v_cursor IS NULL OR (s.created_at,s.id) < (SELECT p.created_at,p.id FROM public.auth_sessions p
              WHERE p.id = v_cursor AND p.user_id = (v_actor->>'userId')::uuid AND p.household_id = (v_actor->>'householdId')::uuid))
        ORDER BY s.created_at DESC,s.id DESC LIMIT v_limit + 1
    ), page AS (SELECT * FROM selected ORDER BY created_at DESC,id DESC LIMIT v_limit)
    SELECT jsonb_build_object('sessions',COALESCE(jsonb_agg(jsonb_build_object('id',id,'createdAt',created_at,
        'lastUsedAt',last_used_at,'expiresAt',expires_at,'isCurrent',id = (v_actor->>'id')::uuid,
        'passkey',jsonb_build_object('deviceType',device_type,'backedUp',backed_up)) ORDER BY created_at DESC,id DESC),'[]'::jsonb),
        'nextCursor',CASE WHEN (SELECT count(*) FROM selected) > v_limit THEN (SELECT id FROM page ORDER BY created_at,id LIMIT 1) ELSE NULL END)
    INTO v_result FROM page;
    RETURN v_result;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.list_account_session_events(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_actor jsonb; v_result jsonb; v_limit integer := (p_input#>>'{options,limit}')::integer;
    v_session_id uuid := (p_input->>'sessionId')::uuid; v_cursor uuid := (p_input#>>'{options,cursor}')::uuid;
BEGIN
    IF v_limit IS NULL OR v_limit < 1 OR v_limit > 100 THEN RAISE EXCEPTION 'Invalid audit page limit.'; END IF;
    v_actor := auth_private.current_account(p_input->'payload');
    IF v_actor IS NULL THEN RETURN to_jsonb('unauthorized'::text); END IF;
    IF NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id = v_session_id
        AND s.user_id = (v_actor->>'userId')::uuid AND s.household_id = (v_actor->>'householdId')::uuid)
        THEN RETURN to_jsonb('not-found'::text); END IF;
    IF v_cursor IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.audit_logs a WHERE a.id = v_cursor
        AND a.target_id = v_session_id AND a.target_resource = 'account_session'
        AND a.household_id = (v_actor->>'householdId')::uuid AND a.actor_user_id = (v_actor->>'userId')::uuid
        AND a.action IN ('auth.session.created','auth.session.refreshed','auth.session.revoked'))
        THEN RETURN to_jsonb('invalid-cursor'::text); END IF;
    WITH selected AS (
        SELECT a.id,a.action,a.created_at,a.details_json FROM public.audit_logs a
        WHERE a.target_id = v_session_id AND a.target_resource = 'account_session'
          AND a.household_id = (v_actor->>'householdId')::uuid AND a.actor_user_id = (v_actor->>'userId')::uuid
          AND a.action IN ('auth.session.created','auth.session.refreshed','auth.session.revoked')
          AND (v_cursor IS NULL OR (a.created_at,a.id) < (SELECT p.created_at,p.id FROM public.audit_logs p
              WHERE p.id = v_cursor AND p.target_id = v_session_id AND p.target_resource = 'account_session'
                AND p.household_id = (v_actor->>'householdId')::uuid AND p.actor_user_id = (v_actor->>'userId')::uuid))
        ORDER BY a.created_at DESC,a.id DESC LIMIT v_limit + 1
    ), page AS (SELECT * FROM selected ORDER BY created_at DESC,id DESC LIMIT v_limit)
    SELECT jsonb_build_object('events',COALESCE(jsonb_agg(jsonb_build_object('id',id,'action',action,'createdAt',created_at,
        'details',CASE WHEN action = 'auth.session.created' AND details_json->>'method' IN ('bootstrap','passkey')
            THEN jsonb_build_object('method',details_json->>'method')
            WHEN action = 'auth.session.revoked' AND details_json->>'reason' IN ('logout','self_service')
            THEN jsonb_build_object('reason',details_json->>'reason') ELSE '{}'::jsonb END) ORDER BY created_at DESC,id DESC),'[]'::jsonb),
        'nextCursor',CASE WHEN (SELECT count(*) FROM selected) > v_limit THEN (SELECT id FROM page ORDER BY created_at,id LIMIT 1) ELSE NULL END)
    INTO v_result FROM page;
    RETURN v_result;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_api.revoke_account_session(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_payload jsonb := p_input->'payload'; v_actor jsonb; v_id uuid := (p_input->>'id')::uuid;
BEGIN
    IF NULLIF(v_payload->>'accountSessionId','') IS NULL OR v_payload->>'role' = 'caregiver_guest'
        THEN RETURN to_jsonb('unauthorized'::text); END IF;
    -- Opposing revokers acquire the actor and target session locks in one order.
    PERFORM s.id FROM public.auth_sessions s
    WHERE s.user_id = (v_payload->>'userId')::uuid AND s.household_id = (v_payload->>'householdId')::uuid
      AND s.id IN ((v_payload->>'accountSessionId')::uuid,v_id) ORDER BY s.id FOR UPDATE;
    v_actor := auth_private.current_account(v_payload);
    IF v_actor IS NULL THEN RETURN to_jsonb('unauthorized'::text); END IF;
    UPDATE public.auth_sessions SET revoked_at = clock_timestamp()
    WHERE id = v_id AND user_id = (v_actor->>'userId')::uuid
      AND household_id = (v_actor->>'householdId')::uuid AND revoked_at IS NULL;
    IF FOUND THEN
        PERFORM auth_private.audit_account_session((v_actor->>'householdId')::uuid,(v_actor->>'userId')::uuid,
            v_id,'auth.session.revoked',jsonb_build_object('reason','self_service'));
        RETURN to_jsonb('revoked'::text);
    END IF;
    IF EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id = v_id
        AND s.user_id = (v_actor->>'userId')::uuid AND s.household_id = (v_actor->>'householdId')::uuid)
        THEN RETURN to_jsonb('revoked'::text); END IF;
    RETURN to_jsonb('not-found'::text);
END;
$$;

--> statement-breakpoint
-- Caregiver operations are exposed only through the auth_api entry points.
-- Migration 0005 owns/grants these functions after installing both API sources.

CREATE OR REPLACE FUNCTION auth_private.valid_caregiver_actions(p_actions jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF pg_catalog.jsonb_typeof(p_actions) IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  IF pg_catalog.jsonb_array_length(p_actions) NOT BETWEEN 1 AND 3
      OR NOT (p_actions @> '["read"]'::jsonb) THEN
    RETURN false;
  END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_array_elements(p_actions) AS action(value)
    WHERE pg_catalog.jsonb_typeof(action.value) <> 'string'
       OR action.value NOT IN ('"read"'::jsonb, '"record-dose"'::jsonb, '"record-vitals"'::jsonb)
  ) AND (SELECT pg_catalog.count(DISTINCT action.value)
    FROM pg_catalog.jsonb_array_elements(p_actions) AS action(value)) = pg_catalog.jsonb_array_length(p_actions);
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_private.caregiver_session(
  p_id uuid DEFAULT NULL, p_refresh_hash text DEFAULT NULL, p_lock boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_invitation_id uuid;
  v_invitation record;
  v_grant record;
  v_session record;
BEGIN
  -- Every caller supplies exactly one identity; two unrelated matches are invalid.
  IF (p_id IS NULL) = (p_refresh_hash IS NULL) THEN
    RETURN NULL;
  END IF;
  IF p_lock THEN
    SELECT g.invitation_id INTO v_invitation_id FROM public.caregiver_sessions AS g
    WHERE g.id = p_id OR g.refresh_hash = p_refresh_hash;
    IF NOT FOUND THEN RETURN NULL; END IF;

    -- Invitation revocation also locks invitation before grant. Holding this share
    -- lock makes the scope used for rotation stable and avoids reversed locks.
    SELECT i.id, i.patient_member_id, i.inviter_member_id INTO v_invitation
    FROM public.caregiver_invitations AS i WHERE i.id = v_invitation_id FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT g.id, g.member_id INTO v_grant FROM public.caregiver_sessions AS g
    WHERE g.invitation_id = v_invitation_id AND (g.id = p_id OR g.refresh_hash = p_refresh_hash)
    FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM m.id FROM public.household_members AS m
    WHERE m.id IN (v_invitation.patient_member_id, v_invitation.inviter_member_id, v_grant.member_id)
    ORDER BY m.id FOR SHARE;
  END IF;

  SELECT g.id, g.invitation_id, g.user_id, g.member_id, g.household_id,
      i.patient_member_id, i.caregiver_name, i.allowed_actions,
      LEAST(g.expires_at, i.expires_at, COALESCE(p.valid_until, 'infinity'::timestamptz),
        COALESCE(a.valid_until, 'infinity'::timestamptz), COALESCE(m.valid_until, 'infinity'::timestamptz)) AS expires_at
    INTO v_session
  FROM public.caregiver_sessions AS g
  JOIN public.caregiver_invitations AS i ON i.id = g.invitation_id AND i.household_id = g.household_id
  JOIN public.household_members AS p ON p.id = i.patient_member_id AND p.household_id = g.household_id
  JOIN public.household_members AS a ON a.id = i.inviter_member_id AND a.household_id = g.household_id
  JOIN public.household_members AS m ON m.id = g.member_id AND m.user_id = g.user_id AND m.household_id = g.household_id
  WHERE (g.id = p_id OR g.refresh_hash = p_refresh_hash)
    AND g.revoked_at IS NULL AND g.expires_at > pg_catalog.clock_timestamp()
    AND i.revoked_at IS NULL AND i.consumed_at IS NOT NULL AND i.expires_at > pg_catalog.clock_timestamp()
    AND p.revoked_at IS NULL AND p.role <> 'caregiver_guest'
    AND (p.valid_until IS NULL OR p.valid_until > pg_catalog.clock_timestamp())
    AND a.revoked_at IS NULL AND a.role = 'admin'
    AND (a.valid_until IS NULL OR a.valid_until > pg_catalog.clock_timestamp())
    AND m.revoked_at IS NULL AND m.role = 'caregiver_guest'
    AND (m.valid_until IS NULL OR m.valid_until > pg_catalog.clock_timestamp());
  IF NOT FOUND OR NOT auth_private.valid_caregiver_actions(v_session.allowed_actions) THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'id', v_session.id, 'invitationId', v_session.invitation_id,
    'userId', v_session.user_id, 'memberId', v_session.member_id,
    'householdId', v_session.household_id, 'patientMemberId', v_session.patient_member_id,
    'caregiverName', v_session.caregiver_name, 'allowedActions', v_session.allowed_actions,
    'expiresAt', v_session.expires_at);
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_api.invite_caregiver(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_actor jsonb;
  v_ttl numeric;
  v_patient_id uuid;
  v_expires_at timestamptz;
  v_invitation public.caregiver_invitations%ROWTYPE;
BEGIN
  IF NOT auth_private.valid_caregiver_actions(p_input #> '{input,allowedActions}')
      OR pg_catalog.jsonb_typeof(p_input #> '{input,ttlHours}') IS DISTINCT FROM 'number'
      OR pg_catalog.jsonb_typeof(p_input #> '{input,caregiverName}') IS DISTINCT FROM 'string'
      OR COALESCE(p_input->>'tokenHash', '') !~ '^[a-f0-9]{64}$'
      OR COALESCE(p_input #>> '{input,patientMemberId}', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR pg_catalog.char_length(p_input #>> '{input,caregiverName}') NOT BETWEEN 1 AND 100
      OR pg_catalog.char_length(pg_catalog.btrim(p_input #>> '{input,caregiverName}')) = 0 THEN
    RETURN NULL;
  END IF;
  v_ttl := (p_input #>> '{input,ttlHours}')::numeric;
  IF v_ttl NOT BETWEEN 1 AND 72 OR v_ttl <> pg_catalog.trunc(v_ttl) THEN RETURN NULL; END IF;
  v_patient_id := (p_input #>> '{input,patientMemberId}')::uuid;
  v_actor := auth_private.current_admin(p_input->'payload');
  IF v_actor IS NULL THEN RETURN NULL; END IF;

  SELECT LEAST(pg_catalog.clock_timestamp() + v_ttl::integer * interval '1 hour',
      COALESCE(p.valid_until, 'infinity'::timestamptz), COALESCE(a.valid_until, 'infinity'::timestamptz))
    INTO v_expires_at
  FROM public.household_members AS p
  JOIN public.household_members AS a ON a.id = (v_actor->>'memberId')::uuid AND a.household_id = p.household_id
  WHERE p.id = v_patient_id AND p.household_id = (v_actor->>'householdId')::uuid
    AND p.role <> 'caregiver_guest' AND p.revoked_at IS NULL
    AND (p.valid_until IS NULL OR p.valid_until > pg_catalog.clock_timestamp())
    AND a.role = 'admin' AND a.revoked_at IS NULL
    AND (a.valid_until IS NULL OR a.valid_until > pg_catalog.clock_timestamp())
  FOR SHARE OF p, a;
  IF NOT FOUND OR v_expires_at <= pg_catalog.clock_timestamp() THEN RETURN NULL; END IF;
  -- The patient lock may have waited past the access/session deadline.
  v_actor := auth_private.current_admin(p_input->'payload');
  IF v_actor IS NULL THEN RETURN NULL; END IF;

  INSERT INTO public.caregiver_invitations
    (token_hash, household_id, patient_member_id, inviter_member_id, caregiver_name, allowed_actions, expires_at)
  VALUES (p_input->>'tokenHash', (v_actor->>'householdId')::uuid, v_patient_id,
    (v_actor->>'memberId')::uuid, p_input #>> '{input,caregiverName}', p_input #> '{input,allowedActions}', v_expires_at)
  RETURNING * INTO v_invitation;
  RETURN pg_catalog.jsonb_build_object(
    'id', v_invitation.id, 'householdId', v_invitation.household_id,
    'patientMemberId', v_invitation.patient_member_id, 'caregiverName', v_invitation.caregiver_name,
    'allowedActions', v_invitation.allowed_actions, 'expiresAt', v_invitation.expires_at,
    'createdAt', v_invitation.created_at, 'consumedAt', v_invitation.consumed_at, 'revokedAt', v_invitation.revoked_at);
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_api.list_caregiver_invitations(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_actor jsonb;
  v_result jsonb;
BEGIN
  v_actor := auth_private.current_admin(p_input->'payload');
  IF v_actor IS NULL THEN RETURN NULL; END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', i.id, 'householdId', i.household_id, 'patientMemberId', i.patient_member_id,
      'caregiverName', i.caregiver_name, 'allowedActions', i.allowed_actions,
      'expiresAt', i.expires_at, 'createdAt', i.created_at, 'consumedAt', i.consumed_at, 'revokedAt', i.revoked_at)
      ORDER BY i.created_at DESC, i.id DESC), '[]'::jsonb) INTO v_result
  FROM (SELECT ci.id, ci.household_id, ci.patient_member_id, ci.caregiver_name, ci.allowed_actions,
      ci.expires_at, ci.created_at, ci.consumed_at, ci.revoked_at
    FROM public.caregiver_invitations AS ci
    WHERE ci.household_id = (v_actor->>'householdId')::uuid
    ORDER BY ci.created_at DESC, ci.id DESC LIMIT 100) AS i;
  RETURN v_result;
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_api.consume_caregiver(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_invitation public.caregiver_invitations%ROWTYPE;
  v_expires_at timestamptz;
  v_user_id uuid;
  v_member_id uuid;
  v_grant_id uuid;
BEGIN
  IF COALESCE(p_input->>'tokenHash', '') !~ '^[a-f0-9]{64}$'
      OR COALESCE(p_input->>'refreshHash', '') !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
  SELECT i.* INTO v_invitation FROM public.caregiver_invitations AS i
  WHERE i.token_hash = p_input->>'tokenHash' FOR UPDATE;
  IF NOT FOUND OR v_invitation.consumed_at IS NOT NULL OR v_invitation.revoked_at IS NOT NULL
      OR v_invitation.expires_at <= pg_catalog.clock_timestamp()
      OR NOT auth_private.valid_caregiver_actions(v_invitation.allowed_actions) THEN RETURN NULL; END IF;

  SELECT LEAST(v_invitation.expires_at, COALESCE(p.valid_until, 'infinity'::timestamptz),
      COALESCE(a.valid_until, 'infinity'::timestamptz)) INTO v_expires_at
  FROM public.household_members AS p
  JOIN public.household_members AS a ON a.id = v_invitation.inviter_member_id AND a.household_id = p.household_id
  WHERE p.id = v_invitation.patient_member_id AND p.household_id = v_invitation.household_id
    AND p.revoked_at IS NULL AND p.role <> 'caregiver_guest'
    AND (p.valid_until IS NULL OR p.valid_until > pg_catalog.clock_timestamp())
    AND a.revoked_at IS NULL AND a.role = 'admin'
    AND (a.valid_until IS NULL OR a.valid_until > pg_catalog.clock_timestamp())
  FOR SHARE OF p, a;
  IF NOT FOUND OR v_expires_at <= pg_catalog.clock_timestamp() THEN RETURN NULL; END IF;

  INSERT INTO public.users (full_name) VALUES (v_invitation.caregiver_name) RETURNING id INTO v_user_id;
  INSERT INTO public.household_members (household_id, user_id, role, valid_until)
  VALUES (v_invitation.household_id, v_user_id, 'caregiver_guest', v_expires_at) RETURNING id INTO v_member_id;
  INSERT INTO public.caregiver_sessions (invitation_id, user_id, member_id, household_id, refresh_hash, expires_at)
  VALUES (v_invitation.id, v_user_id, v_member_id, v_invitation.household_id,
    p_input->>'refreshHash', v_expires_at) RETURNING id INTO v_grant_id;
  UPDATE public.caregiver_invitations SET consumed_at = pg_catalog.clock_timestamp() WHERE id = v_invitation.id;
  RETURN auth_private.caregiver_session(v_grant_id);
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_api.authorize_caregiver(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_payload jsonb := p_input->'payload';
  v_session jsonb;
  v_exp numeric;
BEGIN
  IF v_payload->>'role' IS DISTINCT FROM 'caregiver_guest'
      OR COALESCE(v_payload->>'grantId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR pg_catalog.jsonb_typeof(v_payload->'exp') IS DISTINCT FROM 'number'
      OR NOT auth_private.valid_caregiver_actions(v_payload->'caregiverActions') THEN RETURN 'false'::jsonb; END IF;
  v_exp := (v_payload->>'exp')::numeric;
  IF v_exp <> pg_catalog.trunc(v_exp) OR v_exp <= EXTRACT(epoch FROM pg_catalog.clock_timestamp()) THEN RETURN 'false'::jsonb; END IF;
  v_session := auth_private.caregiver_session((v_payload->>'grantId')::uuid);
  RETURN pg_catalog.to_jsonb(COALESCE(v_session IS NOT NULL
    AND v_session->>'userId' = v_payload->>'userId'
    AND v_session->>'memberId' = v_payload->>'memberId'
    AND v_session->>'householdId' = v_payload->>'householdId'
    AND v_session->>'patientMemberId' = v_payload->>'patientMemberId'
    AND (v_session->'allowedActions') @> (v_payload->'caregiverActions')
    AND (v_session->'allowedActions') <@ (v_payload->'caregiverActions'), false));
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_api.refresh_caregiver(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_session jsonb;
BEGIN
  IF COALESCE(p_input->>'oldHash', '') !~ '^[a-f0-9]{64}$'
      OR COALESCE(p_input->>'newHash', '') !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
  v_session := auth_private.caregiver_session(NULL, p_input->>'oldHash', true);
  IF v_session IS NULL THEN RETURN NULL; END IF;
  UPDATE public.caregiver_sessions SET refresh_hash = p_input->>'newHash', last_used_at = pg_catalog.clock_timestamp()
  WHERE id = (v_session->>'id')::uuid AND refresh_hash = p_input->>'oldHash';
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN v_session;
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_api.revoke_caregiver_session(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_payload jsonb := p_input->'payload';
  v_member_id uuid;
  v_exp numeric;
BEGIN
  IF v_payload->>'role' IS DISTINCT FROM 'caregiver_guest'
      OR COALESCE(v_payload->>'grantId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR pg_catalog.jsonb_typeof(v_payload->'exp') IS DISTINCT FROM 'number' THEN RETURN 'false'::jsonb; END IF;
  v_exp := (v_payload->>'exp')::numeric;
  IF v_exp <> pg_catalog.trunc(v_exp) OR v_exp <= EXTRACT(epoch FROM pg_catalog.clock_timestamp()) THEN RETURN 'false'::jsonb; END IF;
  SELECT g.member_id INTO v_member_id FROM public.caregiver_sessions AS g
  WHERE g.id = (v_payload->>'grantId')::uuid AND g.user_id::text = v_payload->>'userId'
    AND g.household_id::text = v_payload->>'householdId' AND g.member_id::text = v_payload->>'memberId'
  FOR UPDATE;
  IF NOT FOUND THEN RETURN 'false'::jsonb; END IF;
  PERFORM m.id FROM public.household_members AS m
  WHERE m.id = v_member_id AND m.user_id::text = v_payload->>'userId'
    AND m.household_id::text = v_payload->>'householdId' AND m.role = 'caregiver_guest' FOR UPDATE;
  IF NOT FOUND OR v_exp <= EXTRACT(epoch FROM pg_catalog.clock_timestamp()) THEN RETURN 'false'::jsonb; END IF;
  UPDATE public.caregiver_sessions SET revoked_at = COALESCE(revoked_at, pg_catalog.clock_timestamp())
  WHERE id = (v_payload->>'grantId')::uuid;
  UPDATE public.household_members SET revoked_at = COALESCE(revoked_at, pg_catalog.clock_timestamp())
  WHERE id = v_member_id AND user_id::text = v_payload->>'userId'
    AND household_id::text = v_payload->>'householdId' AND role = 'caregiver_guest';
  RETURN 'true'::jsonb;
END;
$function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION auth_api.revoke_caregiver_invitation(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_actor jsonb;
  v_id uuid;
  v_grant record;
BEGIN
  IF COALESCE(p_input->>'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN 'false'::jsonb; END IF;
  v_id := (p_input->>'id')::uuid;
  v_actor := auth_private.current_admin(p_input->'payload');
  IF v_actor IS NULL THEN RETURN 'false'::jsonb; END IF;
  PERFORM i.id FROM public.caregiver_invitations AS i
  WHERE i.id = v_id AND i.household_id = (v_actor->>'householdId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RETURN 'false'::jsonb; END IF;
  -- Finish every potentially blocking lock before rechecking actor authority.
  PERFORM g.id FROM public.caregiver_sessions AS g
  WHERE g.invitation_id = v_id AND g.household_id = (v_actor->>'householdId')::uuid
  ORDER BY g.id FOR UPDATE;
  PERFORM m.id FROM public.household_members AS m
  JOIN public.caregiver_sessions AS g ON g.member_id = m.id AND g.user_id = m.user_id AND g.household_id = m.household_id
  WHERE g.invitation_id = v_id AND g.household_id = (v_actor->>'householdId')::uuid
  ORDER BY m.id FOR UPDATE OF m;
  v_actor := auth_private.current_admin(p_input->'payload');
  IF v_actor IS NULL THEN RETURN 'false'::jsonb; END IF;
  UPDATE public.caregiver_invitations SET revoked_at = COALESCE(revoked_at, pg_catalog.clock_timestamp())
  WHERE id = v_id AND household_id = (v_actor->>'householdId')::uuid;
  IF NOT FOUND THEN RETURN 'false'::jsonb; END IF;
  FOR v_grant IN
    UPDATE public.caregiver_sessions SET revoked_at = COALESCE(revoked_at, pg_catalog.clock_timestamp())
    WHERE invitation_id = v_id AND household_id = (v_actor->>'householdId')::uuid RETURNING member_id
  LOOP
    UPDATE public.household_members SET revoked_at = COALESCE(revoked_at, pg_catalog.clock_timestamp())
    WHERE id = v_grant.member_id AND household_id = (v_actor->>'householdId')::uuid;
  END LOOP;
  RETURN 'true'::jsonb;
END;
$function$;
--> statement-breakpoint


-- Function ownership never conveys table ownership or a bypass of row security.
GRANT CREATE ON SCHEMA auth_api,auth_private TO homedash_auth_executor;
--> statement-breakpoint
DO $functions$
DECLARE v_function record;
BEGIN
    FOR v_function IN
        SELECT n.nspname,p.proname,pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('auth_api','auth_private')
    LOOP
        EXECUTE pg_catalog.format('ALTER FUNCTION %I.%I(%s) OWNER TO homedash_auth_executor',
            v_function.nspname,v_function.proname,v_function.arguments);
    END LOOP;
END;
$functions$;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA auth_api,auth_private FROM homedash_auth_executor;
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA auth_api,auth_private FROM PUBLIC,homedash_runtime,homedash_authenticator;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
    auth_api.can_bootstrap(jsonb),auth_api.account(jsonb),auth_api.find_credential(jsonb),auth_api.credentials(jsonb),
    auth_api.bootstrap(jsonb),auth_api.register_credential(jsonb),auth_api.login(jsonb),auth_api.authorize(jsonb),
    auth_api.refresh(jsonb),auth_api.revoke_session(jsonb),auth_api.list_account_sessions(jsonb),
    auth_api.list_account_session_events(jsonb),auth_api.revoke_account_session(jsonb),
    auth_api.invite_caregiver(jsonb),auth_api.list_caregiver_invitations(jsonb),auth_api.consume_caregiver(jsonb),
    auth_api.authorize_caregiver(jsonb),auth_api.refresh_caregiver(jsonb),auth_api.revoke_caregiver_session(jsonb),
    auth_api.revoke_caregiver_invitation(jsonb) TO homedash_authenticator;
