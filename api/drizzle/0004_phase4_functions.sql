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
