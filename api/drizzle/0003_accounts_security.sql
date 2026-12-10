-- Row-level security for the Phase 3 account tables (0002), and the live workspace.
-- Same model as 0001: the API runs every request as one person (api/src/db/tx.ts).
-- New lookup setting: app.consent_code_hash, the hash of a consent code a guardian typed.

ALTER TABLE public."ApiSession" FORCE ROW LEVEL SECURITY;
ALTER TABLE public."AccountPrivate" FORCE ROW LEVEL SECURITY;
ALTER TABLE public."GuardianConsentRequest" FORCE ROW LEVEL SECURITY;
ALTER TABLE public."AccountConsent" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- ============================================================================ the live workspace
GRANT SELECT, INSERT ON public."DemoWorkspace" TO ischoolie_rls;
GRANT SELECT ON public."AccountConsent" TO ischoolie_rls;
--> statement-breakpoint
SET ROLE ischoolie_rls;
--> statement-breakpoint
-- The one live network (the old app's liveWorkspace()): the oldest LIVE workspace.
CREATE FUNCTION rls.live_workspace_id() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT w.id FROM public."DemoWorkspace" w WHERE w.kind = 'LIVE' ORDER BY w."createdAt", w.id LIMIT 1
$$;
-- Setup only (pnpm --filter @ischoolie/api db:bootstrap, as the owner role): creates the live
-- workspace when there is none, and returns its id. A database restored from the old app
-- already has one, so this changes nothing there.
CREATE FUNCTION rls.ensure_live_workspace() RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE found text;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ischoolie-live-workspace'));
  SELECT w.id INTO found FROM public."DemoWorkspace" w WHERE w.kind = 'LIVE' ORDER BY w."createdAt", w.id LIMIT 1;
  IF found IS NULL THEN
    INSERT INTO public."DemoWorkspace" (id, kind, "seedVersion", "expiresAt")
    VALUES (pg_catalog.gen_random_uuid()::text, 'LIVE', 0, NULL) RETURNING id INTO found;
  END IF;
  RETURN found;
END $$;
-- Whether you (the guardian) gave this child consent. AccountConsent's own policy can't read
-- AccountConsent (PostgreSQL would recurse), so it asks this instead.
CREATE FUNCTION rls.i_consented_for(p_child text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public."AccountConsent" c
                  WHERE c."workspaceId" = rls.workspace_id() AND c."childId" = p_child
                    AND c."guardianId" = rls.user_id() AND c.granted)
$$;
REVOKE ALL ON FUNCTION rls.live_workspace_id(), rls.ensure_live_workspace(), rls.i_consented_for(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rls.i_consented_for(text) TO ischoolie_app;
GRANT EXECUTE ON FUNCTION rls.live_workspace_id() TO ischoolie_app, ischoolie_owner;
GRANT EXECUTE ON FUNCTION rls.ensure_live_workspace() TO ischoolie_owner;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint

-- ============================================================================ sessions
-- A session is found by the hash of the token (or one-time app code) presented, by the WorkOS
-- account the server has just verified, or as your own. Nobody reads anyone else's.
CREATE POLICY api_session_read ON public."ApiSession" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "tokenHash" = (SELECT rls.setting('app.session_token_hash'))
    OR "codeHash" = (SELECT rls.setting('app.session_code_hash'))
    OR subject = (SELECT rls.setting('app.auth_subject'))
    OR "userId" = (SELECT rls.user_id())));
-- Created only at sign-in, for the account WorkOS has just verified.
CREATE POLICY api_session_insert ON public."ApiSession" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND subject = (SELECT rls.setting('app.auth_subject'))
    AND ("userId" IS NULL OR "userId" = (SELECT rls.user_id())));
-- Touched, swapped from code to token, linked at onboarding: a trigger keeps it on its account.
CREATE POLICY api_session_update ON public."ApiSession" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "tokenHash" = (SELECT rls.setting('app.session_token_hash'))
    OR "codeHash" = (SELECT rls.setting('app.session_code_hash'))
    OR "userId" = (SELECT rls.user_id())))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));
-- Signing out: the session presented, or all of your own.
CREATE POLICY api_session_delete ON public."ApiSession" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "tokenHash" = (SELECT rls.setting('app.session_token_hash'))
    OR "userId" = (SELECT rls.user_id())));

CREATE FUNCTION rls.guard_api_session_update() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.subject IS DISTINCT FROM OLD.subject OR NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" OR NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'A session can''t move to another account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Linked to a profile once, at onboarding, and only to the person onboarding.
  IF NEW."userId" IS DISTINCT FROM OLD."userId" AND NOT (OLD."userId" IS NULL AND NEW."userId" = rls.user_id()) THEN
    RAISE EXCEPTION 'A session can''t move to another account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ApiSession_guard" BEFORE UPDATE ON public."ApiSession" FOR EACH ROW EXECUTE FUNCTION rls.guard_api_session_update();
--> statement-breakpoint

-- ============================================================================ date of birth
CREATE POLICY account_private_own ON public."AccountPrivate" FOR ALL TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
--> statement-breakpoint

-- ============================================================================ guardian consent
-- Consent codes: the child's own, or the one code a guardian typed.
CREATE POLICY consent_request_read ON public."GuardianConsentRequest" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "childId" = (SELECT rls.user_id()) OR "codeHash" = (SELECT rls.setting('app.consent_code_hash'))));
CREATE POLICY consent_request_insert ON public."GuardianConsentRequest" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "childId" = (SELECT rls.user_id()) AND "usedAt" IS NULL);
-- Used once, by the guardian holding it, while it's valid.
CREATE POLICY consent_request_use ON public."GuardianConsentRequest" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "codeHash" = (SELECT rls.setting('app.consent_code_hash'))
    AND "usedAt" IS NULL AND "expiresAt" > rls.now_utc())
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "codeHash" = (SELECT rls.setting('app.consent_code_hash')));
CREATE POLICY consent_request_delete ON public."GuardianConsentRequest" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "childId" = (SELECT rls.user_id()));

-- Consent history: the child and their guardians see it. Only an adult (by their own date of
-- birth) gives consent, with a valid code from the child; only a guardian who consented
-- withdraws it. Nobody consents for themselves.
CREATE POLICY account_consent_read ON public."AccountConsent" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "childId" = (SELECT rls.user_id()) OR "guardianId" = (SELECT rls.user_id())));
CREATE POLICY account_consent_insert ON public."AccountConsent" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "guardianId" = (SELECT rls.user_id())
    AND "childId" <> (SELECT rls.user_id())
    AND EXISTS (SELECT 1 FROM public."AccountPrivate" p
                 WHERE p."userId" = (SELECT rls.user_id()) AND p."birthDate" + interval '18 years' <= rls.now_utc())
    AND (
      (granted AND EXISTS (SELECT 1 FROM public."GuardianConsentRequest" r
                            WHERE r."childId" = "AccountConsent"."childId" AND r."codeHash" = (SELECT rls.setting('app.consent_code_hash'))
                              AND r."usedAt" IS NULL AND r."expiresAt" > rls.now_utc()))
      OR (NOT granted AND rls.i_consented_for("childId"))));

CREATE TRIGGER "AccountConsent_append_only" BEFORE UPDATE ON public."AccountConsent" FOR EACH ROW EXECUTE FUNCTION public."reject_update"();
CREATE TRIGGER "AccountConsent_no_delete" BEFORE DELETE ON public."AccountConsent" FOR EACH ROW EXECUTE FUNCTION public."reject_update"();
CREATE TRIGGER "AccountConsent_no_truncate" BEFORE TRUNCATE ON public."AccountConsent" FOR EACH STATEMENT EXECUTE FUNCTION public."reject_update"();
REVOKE UPDATE, DELETE, TRUNCATE ON public."AccountConsent" FROM ischoolie_app;
