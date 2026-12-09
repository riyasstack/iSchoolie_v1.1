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
