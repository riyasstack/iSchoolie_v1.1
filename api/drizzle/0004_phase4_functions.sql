-- Phase 4: database functions the ported routes need, for things row-level security alone can't
-- express without opening a wider door. Each one does exactly one thing for the person asking.

GRANT SELECT, DELETE ON public."Notification" TO ischoolie_rls;
--> statement-breakpoint
SET ROLE ischoolie_rls;
--> statement-breakpoint
-- Takes back a notification your own action caused (unlike, un-repost, unfollow): the row belongs
-- to its recipient, so you can't read or delete it directly. Only rows whose actor is you.
CREATE FUNCTION rls.retract_notification(p_dedupe_key text) RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  DELETE FROM public."Notification" n
   WHERE n."workspaceId" = rls.workspace_id() AND n."dedupeKey" = p_dedupe_key AND n."actorId" = rls.user_id()
$$;
REVOKE ALL ON FUNCTION rls.retract_notification(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rls.retract_notification(text) TO ischoolie_app;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint

-- ============================================================================ follows
-- Turning post alerts on or off for someone you follow: only your own follows, only that column.
CREATE POLICY follow_update ON public."Follow" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "followerId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "followerId" = (SELECT rls.user_id()));
REVOKE UPDATE ON public."Follow" FROM ischoolie_app;
GRANT UPDATE ("notify") ON public."Follow" TO ischoolie_app;
--> statement-breakpoint
-- Someone becomes your follower only by following you, or by you accepting their request. (0001
-- let you add anyone as your follower.)
DROP POLICY follow_insert ON public."Follow";
CREATE POLICY follow_insert ON public."Follow" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "followerId" = (SELECT rls.user_id())
    OR ("followeeId" = (SELECT rls.user_id()) AND EXISTS (
      SELECT 1 FROM public."FollowRequest" r
       WHERE r."workspaceId" = "Follow"."workspaceId" AND r."requesterId" = "Follow"."followerId" AND r."targetId" = (SELECT rls.user_id())))));
--> statement-breakpoint

-- ============================================================================ duplicate institutions
GRANT SELECT ON public."Institution" TO ischoolie_rls;
--> statement-breakpoint
SET ROLE ischoolie_rls;
--> statement-breakpoint
-- An applicant's "is this institution already on iSchoolie?" check also has to find suspended
-- institutions, which applicants can't otherwise see. Only these public fields, at most five,
-- and only for an exact name, legal name or website match.
CREATE FUNCTION rls.similar_institutions(p_names text[], p_site text) RETURNS TABLE (slug text, name text, city text, website text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT i.slug, i.name, i.city, i.website FROM public."Institution" i
   WHERE i."workspaceId" = rls.workspace_id() AND i.status <> 'REVOKED'
     AND (i."nameLower" = ANY (SELECT pg_catalog.lower(x) FROM pg_catalog.unnest(p_names) x)
          OR pg_catalog.lower(i."legalName") = ANY (SELECT pg_catalog.lower(x) FROM pg_catalog.unnest(p_names) x)
          OR (p_site <> '' AND pg_catalog.strpos(pg_catalog.lower(i.website), pg_catalog.lower(p_site)) > 0))
   LIMIT 5
$$;
REVOKE ALL ON FUNCTION rls.similar_institutions(text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rls.similar_institutions(text[], text) TO ischoolie_app;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint

-- ============================================================================ demo workspaces
-- History stays append-only for every role, with one exception: a session that signed in as
-- ischoolie_demo_seed deletes expired demo workspaces (fictional data) in the demo database, the
-- only database that role can connect to. In the real database nobody can delete history.
-- (session_user, not current_user: a cascaded delete runs as the table's owner.)
CREATE OR REPLACE FUNCTION public."reject_update"() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' AND session_user = 'ischoolie_demo_seed' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
