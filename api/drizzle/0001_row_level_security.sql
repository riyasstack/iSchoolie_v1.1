-- Row-level security: the database's own check of who may see and change which rows.
--
-- The API still checks permissions in code on every request. These policies are the second line:
-- if that code has a bug, the database refuses anyway. They apply to ischoolie_app, the role the
-- API connects as. FORCE makes them apply to the tables' owner too, so even a server started with
-- the wrong role sees nothing.
--
-- Every request runs in a transaction that sets, with SET LOCAL (set_config(..., true)):
--   app.workspace_id   the workspace (the one live network; demo moves to its own database)
--   app.user_id        the signed-in person (empty for visitors who aren't signed in)
-- and, only for the few lookups that happen before someone is known or connected:
--   app.auth_subject          the WorkOS user id the server has just verified (sign-in)
--   app.session_token_hash    hash of the session token sent by the app
--   app.session_code_hash     hash of the one-time sign-in code the app is exchanging
--   app.guardian_code_hash    hash of a guardian invitation code
-- Without these settings every table looks empty. See api/src/db/tx.ts. (An enrollment code is
-- used up through rls.use_enrollment_code() instead: the student never reads the record.)
--
-- The rules mirror the old app (web/src/server/institutions/access.ts and the services):
-- institution data is visible only inside the institution, by role permission, class assignment,
-- student record or guardian link; writes need a verified institution; guardians see only their
-- child, only the granted categories, and adults must have agreed.

-- ============================================================================ 1. helpers
CREATE SCHEMA rls;
--> statement-breakpoint
REVOKE ALL ON SCHEMA rls FROM PUBLIC;
GRANT USAGE ON SCHEMA rls TO ischoolie_app;
GRANT USAGE, CREATE ON SCHEMA rls TO ischoolie_rls;
GRANT USAGE ON SCHEMA public TO ischoolie_rls;

-- The request's settings. Plain SQL so the planner can inline them.
CREATE FUNCTION rls.setting(name text) RETURNS text LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(pg_catalog.current_setting(name, true), '') $$;
CREATE FUNCTION rls.workspace_id() RETURNS text LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(pg_catalog.current_setting('app.workspace_id', true), '') $$;
CREATE FUNCTION rls.user_id() RETURNS text LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(pg_catalog.current_setting('app.user_id', true), '') $$;
-- Timestamps are stored as UTC without a time zone, like the old app.
CREATE FUNCTION rls.now_utc() RETURNS timestamp LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT pg_catalog.timezone('UTC', pg_catalog.now()) $$;
GRANT EXECUTE ON FUNCTION rls.setting(text), rls.workspace_id(), rls.user_id(), rls.now_utc() TO ischoolie_app, ischoolie_rls, ischoolie_owner;

-- What the membership lookups read. ischoolie_rls bypasses row-level security, so a policy that
-- asks "is this person staff here?" doesn't depend on the policies of the membership tables.
GRANT SELECT ON public."InstitutionMembership", public."InstitutionRoleGrant", public."Institution",
  public."TeacherAssignment", public."ClassSection", public."StudentRecord", public."StudentEnrollment",
  public."GuardianLink", public."PlatformGrant", public."Participant"
  TO ischoolie_rls;
-- rls.use_enrollment_code() clears a used code, and nothing else.
GRANT UPDATE ("claimCodeHash", "claimCodeExpiresAt", "updatedAt") ON public."StudentRecord" TO ischoolie_rls;
--> statement-breakpoint

-- Everything from here to RESET ROLE belongs to ischoolie_rls (it can't log in; nobody uses it).
SET ROLE ischoolie_rls;
--> statement-breakpoint

-- Institution-wide permissions of each role template: web/src/lib/institutions.ts ROLE_TEMPLATES
-- (api/test/rls.test.ts checks they match). Teachers get none here: their access comes from
-- the classes they are assigned to.
CREATE FUNCTION rls.role_permissions(role text) RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
  SELECT CASE role
    WHEN 'OWNER' THEN ARRAY['institution.profile.update','institution.members.read','institution.members.invite','institution.members.approve','institution.members.revoke','institution.roles.manage','institution.structure.manage','institution.classes.read','institution.classes.create','institution.classes.update','institution.classes.assign_teacher','institution.students.read','institution.students.manage','institution.students.verify_enrollment','institution.guardians.review','institution.announcements.publish','institution.audit.read']
    WHEN 'PRINCIPAL' THEN ARRAY['institution.profile.update','institution.members.read','institution.members.invite','institution.members.approve','institution.members.revoke','institution.structure.manage','institution.classes.read','institution.classes.create','institution.classes.update','institution.classes.assign_teacher','institution.students.read','institution.students.manage','institution.students.verify_enrollment','institution.guardians.review','institution.announcements.publish','institution.audit.read']
    WHEN 'ACADEMIC_DIRECTOR' THEN ARRAY['institution.members.read','institution.structure.manage','institution.classes.read','institution.classes.create','institution.classes.update','institution.classes.assign_teacher','institution.students.read','institution.announcements.publish']
    WHEN 'DEPARTMENT_HEAD' THEN ARRAY['institution.members.read','institution.classes.read']
    WHEN 'REGISTRAR' THEN ARRAY['institution.members.read','institution.classes.read','institution.students.read','institution.students.manage','institution.students.verify_enrollment','institution.guardians.review']
    WHEN 'ADMISSIONS_OFFICER' THEN ARRAY['institution.classes.read','institution.students.read','institution.students.manage']
    WHEN 'WELFARE_OFFICER' THEN ARRAY['institution.students.read','institution.guardians.review']
    ELSE ARRAY[]::text[]
  END
$$;

-- REVIEWER or ADMIN for iSchoolie staff, NULL for everyone else.
CREATE FUNCTION rls.platform_role() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT g.role::text FROM public."PlatformGrant" g
  WHERE g."workspaceId" = rls.workspace_id() AND g."userId" = rls.user_id()
$$;

-- Institutions where I'm active, unexpired staff (access.ts staffAccess). With p_permissions: only
-- those where one of my roles carries one of them. With p_write: only verified institutions (a
-- suspended one is read-only, a revoked one closed).
CREATE FUNCTION rls.staff_institutions(p_permissions text[] DEFAULT NULL, p_write boolean DEFAULT false) RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT m."institutionId"), '{}')
  FROM public."InstitutionMembership" m
  JOIN public."Institution" i ON i.id = m."institutionId"
  WHERE m."workspaceId" = rls.workspace_id() AND m."userId" = rls.user_id()
    AND m.status = 'ACTIVE' AND (m."expiresAt" IS NULL OR m."expiresAt" > rls.now_utc())
    AND i.status <> 'REVOKED' AND (NOT p_write OR i.status = 'VERIFIED')
    AND (p_permissions IS NULL OR EXISTS (
      SELECT 1 FROM public."InstitutionRoleGrant" g
      WHERE g."membershipId" = m.id AND rls.role_permissions(g.role) && p_permissions))
$$;

-- Classes I currently teach (access.ts classAbilities). p_class_teacher_only: as class teacher.
CREATE FUNCTION rls.taught_classes(p_class_teacher_only boolean DEFAULT false, p_write boolean DEFAULT false) RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT a."classId"), '{}')
  FROM public."TeacherAssignment" a
  JOIN public."InstitutionMembership" m ON m.id = a."membershipId"
  JOIN public."ClassSection" c ON c.id = a."classId"
  JOIN public."Institution" i ON i.id = a."institutionId"
  WHERE a."workspaceId" = rls.workspace_id() AND m."userId" = rls.user_id()
    AND a."endedAt" IS NULL AND c.status <> 'ARCHIVED'
    AND m.status = 'ACTIVE' AND (m."expiresAt" IS NULL OR m."expiresAt" > rls.now_utc())
    AND i.status <> 'REVOKED' AND (NOT p_write OR i.status = 'VERIFIED')
    AND (NOT p_class_teacher_only OR a.kind = 'CLASS_TEACHER')
$$;

-- Students currently enrolled in the classes I teach.
CREATE FUNCTION rls.taught_students(p_class_teacher_only boolean DEFAULT false, p_write boolean DEFAULT false) RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT e."studentId"), '{}')
  FROM public."StudentEnrollment" e
  WHERE e."endedAt" IS NULL AND e."classId" = ANY (rls.taught_classes(p_class_teacher_only, p_write))
$$;

-- My own student records, whatever their status.
CREATE FUNCTION rls.own_student_records() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(s.id), '{}') FROM public."StudentRecord" s
  WHERE s."workspaceId" = rls.workspace_id() AND s."userId" = rls.user_id()
$$;

-- Institutions where I have a student record (not revoked).
CREATE FUNCTION rls.student_institutions() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT s."institutionId"), '{}')
  FROM public."StudentRecord" s JOIN public."Institution" i ON i.id = s."institutionId"
  WHERE s."workspaceId" = rls.workspace_id() AND s."userId" = rls.user_id() AND i.status <> 'REVOKED'
$$;

-- Where my student workspace is open: active record, verified institution (classroom.ts).
CREATE FUNCTION rls.active_student_institutions() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT s."institutionId"), '{}')
  FROM public."StudentRecord" s JOIN public."Institution" i ON i.id = s."institutionId"
  WHERE s."workspaceId" = rls.workspace_id() AND s."userId" = rls.user_id() AND s.status = 'ACTIVE' AND i.status = 'VERIFIED'
$$;

-- My current class in each of those.
CREATE FUNCTION rls.student_classes() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT e."classId"), '{}')
  FROM public."StudentRecord" s
  JOIN public."StudentEnrollment" e ON e."studentId" = s.id AND e."endedAt" IS NULL
  JOIN public."Institution" i ON i.id = s."institutionId"
  WHERE s."workspaceId" = rls.workspace_id() AND s."userId" = rls.user_id() AND s.status = 'ACTIVE' AND i.status = 'VERIFIED'
$$;

-- Students I may see as a guardian (classroom.ts myGuardianLink): an active link, an active student,
-- a verified institution, the category granted (p_scope, when given), and either a minor or an
-- adult who agreed as an adult. Unknown birth dates count as adult.
CREATE FUNCTION rls.guarded_students(p_scope text DEFAULT NULL) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT g."studentId"), '{}')
  FROM public."GuardianLink" g
  JOIN public."StudentRecord" s ON s.id = g."studentId"
  JOIN public."Institution" i ON i.id = g."institutionId"
  WHERE g."workspaceId" = rls.workspace_id() AND g."guardianId" = rls.user_id()
    AND g.status = 'ACTIVE' AND s.status = 'ACTIVE' AND i.status = 'VERIFIED'
    AND (p_scope IS NULL OR p_scope = ANY (g.scopes))
    AND (
      (s."birthDate" IS NOT NULL AND s."birthDate" + interval '18 years' > rls.now_utc())
      OR (g."studentConsentAt" IS NOT NULL AND (s."birthDate" IS NULL OR s."birthDate" + interval '18 years' <= g."studentConsentAt"))
    )
$$;

CREATE FUNCTION rls.guarded_classes(p_scope text DEFAULT NULL) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT e."classId"), '{}')
  FROM public."StudentEnrollment" e
  WHERE e."endedAt" IS NULL AND e."studentId" = ANY (rls.guarded_students(p_scope))
$$;

CREATE FUNCTION rls.guardian_institutions(p_scope text DEFAULT NULL) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT s."institutionId"), '{}')
  FROM public."StudentRecord" s WHERE s.id = ANY (rls.guarded_students(p_scope))
$$;

-- Any connection to an institution: staff, student or guardian.
CREATE FUNCTION rls.connected_institutions() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT rls.staff_institutions() || rls.student_institutions() || rls.guardian_institutions()
$$;

-- Staff memberships a student or guardian may see: the teachers of their class (classroom.ts classSummary).
CREATE FUNCTION rls.visible_teacher_memberships() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(DISTINCT a."membershipId"), '{}')
  FROM public."TeacherAssignment" a
  WHERE a."endedAt" IS NULL AND a."classId" = ANY (rls.student_classes() || rls.guarded_classes('CLASS'))
$$;

-- Conversations I'm in. p_active_only: not ones I left.
CREATE FUNCTION rls.my_conversations(p_active_only boolean DEFAULT true) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(array_agg(p."conversationId"), '{}') FROM public."Participant" p
  WHERE p."workspaceId" = rls.workspace_id() AND p."userId" = rls.user_id() AND (NOT p_active_only OR p."leftAt" IS NULL)
$$;

-- Who to notify, as user ids only. Someone outside an institution (an applicant, a student
-- claiming a seat, a guardian accepting a code) must still be able to alert its reviewers without
-- reading its staff list. Signed-in people only.
CREATE FUNCTION rls.staff_with_permission(p_institution text, p_permission text) RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT DISTINCT m."userId" FROM public."InstitutionMembership" m
  WHERE rls.user_id() IS NOT NULL AND m."workspaceId" = rls.workspace_id() AND m."institutionId" = p_institution
    AND m.status = 'ACTIVE' AND (m."expiresAt" IS NULL OR m."expiresAt" > rls.now_utc())
    AND EXISTS (SELECT 1 FROM public."InstitutionRoleGrant" g WHERE g."membershipId" = m.id AND p_permission = ANY (rls.role_permissions(g.role)))
$$;

CREATE FUNCTION rls.class_teachers(p_class text) RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT DISTINCT m."userId" FROM public."TeacherAssignment" a
  JOIN public."InstitutionMembership" m ON m.id = a."membershipId"
  WHERE rls.user_id() IS NOT NULL AND a."workspaceId" = rls.workspace_id() AND a."classId" = p_class
    AND a.kind = 'CLASS_TEACHER' AND a."endedAt" IS NULL
    AND m.status = 'ACTIVE' AND (m."expiresAt" IS NULL OR m."expiresAt" > rls.now_utc())
$$;

CREATE FUNCTION rls.platform_staff() RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT g."userId" FROM public."PlatformGrant" g
  WHERE rls.user_id() IS NOT NULL AND g."workspaceId" = rls.workspace_id()
$$;

-- A student claiming their seat with the code their institution gave them (students.ts
-- createClaim): uses the code up and returns which record it was for and the record's current
-- class, or nothing. The student never reads the record itself; staff confirm the claim before
-- it is linked to them. Codes are rate-limited by the API.
CREATE FUNCTION rls.use_enrollment_code(p_institution text, p_code_hash text) RETURNS TABLE ("studentId" text, "classId" text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  WITH used AS (
    UPDATE public."StudentRecord" s
       SET "claimCodeHash" = NULL, "claimCodeExpiresAt" = NULL, "updatedAt" = rls.now_utc()
     WHERE rls.user_id() IS NOT NULL AND s."workspaceId" = rls.workspace_id() AND s."institutionId" = p_institution
       AND s."claimCodeHash" = p_code_hash AND s."claimCodeExpiresAt" > rls.now_utc()
       AND s."userId" IS NULL AND s.status = 'ACTIVE'
       AND EXISTS (SELECT 1 FROM public."Institution" i WHERE i.id = p_institution AND i.status = 'VERIFIED' AND i."acceptsEnrollmentClaims")
    RETURNING s.id
  )
  SELECT u.id, (SELECT e."classId" FROM public."StudentEnrollment" e WHERE e."studentId" = u.id AND e."endedAt" IS NULL LIMIT 1)
  FROM used u
$$;

REVOKE ALL ON FUNCTION rls.role_permissions(text), rls.platform_role(), rls.staff_institutions(text[], boolean),
  rls.taught_classes(boolean, boolean), rls.taught_students(boolean, boolean), rls.own_student_records(),
  rls.student_institutions(), rls.active_student_institutions(), rls.student_classes(),
  rls.guarded_students(text), rls.guarded_classes(text), rls.guardian_institutions(text), rls.connected_institutions(),
  rls.visible_teacher_memberships(), rls.my_conversations(boolean),
  rls.staff_with_permission(text, text), rls.class_teachers(text), rls.platform_staff(), rls.use_enrollment_code(text, text)
  FROM PUBLIC;
-- The owner too: the guard triggers below call some of these when migrations or maintenance run.
GRANT EXECUTE ON FUNCTION rls.role_permissions(text), rls.platform_role(), rls.staff_institutions(text[], boolean),
  rls.taught_classes(boolean, boolean), rls.taught_students(boolean, boolean), rls.own_student_records(),
  rls.student_institutions(), rls.active_student_institutions(), rls.student_classes(),
  rls.guarded_students(text), rls.guarded_classes(text), rls.guardian_institutions(text), rls.connected_institutions(),
  rls.visible_teacher_memberships(), rls.my_conversations(boolean),
  rls.staff_with_permission(text, text), rls.class_teachers(text), rls.platform_staff(), rls.use_enrollment_code(text, text)
  TO ischoolie_app, ischoolie_owner;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint

-- ============================================================================ 2. switch it on
-- Every table in the app's schema: row-level security on, and forced for the owner too.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t.relname);
  END LOOP;
END $$;
--> statement-breakpoint

-- ============================================================================ 3. infrastructure
-- Rate-limit counters and the job queue hold no one's content and are shared by everyone's
-- requests. They move to Valkey (Phase 3) and pg-boss (Phase 5).
CREATE POLICY rate_limit_all ON public."RateLimit" FOR ALL TO ischoolie_app USING (true) WITH CHECK (true);
CREATE POLICY job_all ON public."Job" FOR ALL TO ischoolie_app USING (true) WITH CHECK (true);
-- File bytes: only this workspace's own keys (ws/<workspace>/...). Files leave the database in Phase 5.
CREATE POLICY stored_object_all ON public."StoredObject" FOR ALL TO ischoolie_app
  USING (starts_with(key, 'ws/' || (SELECT rls.workspace_id()) || '/'))
  WITH CHECK (starts_with(key, 'ws/' || (SELECT rls.workspace_id()) || '/'));
CREATE POLICY idempotency_all ON public."IdempotencyRecord" FOR ALL TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id())) WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY link_preview_all ON public."LinkPreview" FOR ALL TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id())) WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));
-- The workspace itself: readable, never changed by the app.
CREATE POLICY workspace_read ON public."DemoWorkspace" FOR SELECT TO ischoolie_app USING (id = (SELECT rls.workspace_id()));
-- DemoSession: no policy. Demo mode gets its own database (Phase 4); here the app sees none.
--> statement-breakpoint

-- ============================================================================ 4. sign-in
-- An identity is found by the WorkOS subject the server has just verified, or by its own user.
CREATE POLICY auth_identity_read ON public."AuthIdentity" FOR SELECT TO ischoolie_app
  USING (subject = (SELECT rls.setting('app.auth_subject')) OR "userId" = (SELECT rls.user_id()));
CREATE POLICY auth_identity_insert ON public."AuthIdentity" FOR INSERT TO ischoolie_app
  WITH CHECK (subject = (SELECT rls.setting('app.auth_subject')) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY auth_identity_update ON public."AuthIdentity" FOR UPDATE TO ischoolie_app
  USING (subject = (SELECT rls.setting('app.auth_subject')))
  WITH CHECK (subject = (SELECT rls.setting('app.auth_subject')));
-- App sessions: by the hash of the token or one-time code the app sent, or my own.
CREATE POLICY app_session_read ON public."AppSession" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "tokenHash" = (SELECT rls.setting('app.session_token_hash'))
    OR "codeHash" = (SELECT rls.setting('app.session_code_hash'))
    OR "userId" = (SELECT rls.user_id())));
CREATE POLICY app_session_insert ON public."AppSession" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY app_session_update ON public."AppSession" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "tokenHash" = (SELECT rls.setting('app.session_token_hash'))
    OR "codeHash" = (SELECT rls.setting('app.session_code_hash'))
    OR "userId" = (SELECT rls.user_id())))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY app_session_delete ON public."AppSession" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "tokenHash" = (SELECT rls.setting('app.session_token_hash')) OR "userId" = (SELECT rls.user_id())));
--> statement-breakpoint

-- ============================================================================ 5. people
-- Profiles are public inside the workspace; only you change yours (and only some columns, below).
CREATE POLICY user_read ON public."User" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
-- A new profile can't set the flags only iSchoolie sets (suspended, team badge, seed account).
CREATE POLICY user_insert ON public."User" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND id = (SELECT rls.user_id())
    AND NOT suspended AND NOT "demoTeamBadge" AND NOT "isSeedActor");
CREATE POLICY user_update ON public."User" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND id = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND id = (SELECT rls.user_id()));
-- Read by others too: whether someone wants a notification, or shows read receipts.
CREATE POLICY preferences_read ON public."Preferences" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY preferences_insert ON public."Preferences" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY preferences_update ON public."Preferences" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));

CREATE POLICY follow_read ON public."Follow" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
-- Following someone, or accepting their request (they become your follower).
CREATE POLICY follow_insert ON public."Follow" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND ("followerId" = (SELECT rls.user_id()) OR "followeeId" = (SELECT rls.user_id())));
CREATE POLICY follow_delete ON public."Follow" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("followerId" = (SELECT rls.user_id()) OR "followeeId" = (SELECT rls.user_id())));
CREATE POLICY follow_request_read ON public."FollowRequest" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("requesterId" = (SELECT rls.user_id()) OR "targetId" = (SELECT rls.user_id())));
CREATE POLICY follow_request_insert ON public."FollowRequest" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "requesterId" = (SELECT rls.user_id()));
CREATE POLICY follow_request_update ON public."FollowRequest" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("requesterId" = (SELECT rls.user_id()) OR "targetId" = (SELECT rls.user_id())))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND ("requesterId" = (SELECT rls.user_id()) OR "targetId" = (SELECT rls.user_id())));
CREATE POLICY follow_request_delete ON public."FollowRequest" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("requesterId" = (SELECT rls.user_id()) OR "targetId" = (SELECT rls.user_id())));
-- Blocks hide content both ways, so you can see blocks that involve you; nobody else's.
CREATE POLICY block_read ON public."Block" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("blockerId" = (SELECT rls.user_id()) OR "blockedId" = (SELECT rls.user_id())));
CREATE POLICY block_insert ON public."Block" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "blockerId" = (SELECT rls.user_id()));
CREATE POLICY block_delete ON public."Block" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "blockerId" = (SELECT rls.user_id()));
--> statement-breakpoint

-- Private to their owner: mutes, muted words, saved and recent searches, drafts, scheduled posts,
-- conversation mutes, list pins, bookmarks, upload sessions.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('Mute', 'muterId', 'mute'), ('MutedWord', 'userId', 'muted_word'), ('SavedSearch', 'userId', 'saved_search'),
      ('RecentSearch', 'userId', 'recent_search'), ('Draft', 'userId', 'draft'), ('ScheduledPost', 'userId', 'scheduled_post'),
      ('ConversationMute', 'userId', 'conversation_mute'), ('ListPin', 'userId', 'list_pin'), ('Bookmark', 'userId', 'bookmark'),
      ('MediaUpload', 'ownerId', 'media_upload')
    ) AS v(tbl, col, nm) LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO ischoolie_app
         USING ("workspaceId" = (SELECT rls.workspace_id()) AND %I = (SELECT rls.user_id()))
         WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND %I = (SELECT rls.user_id()))',
      r.nm || '_own', r.tbl, r.col, r.col);
  END LOOP;
END $$;
--> statement-breakpoint

-- ============================================================================ 6. posts
CREATE POLICY post_read ON public."Post" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY post_insert ON public."Post" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "authorId" = (SELECT rls.user_id()));
CREATE POLICY post_update ON public."Post" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "authorId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "authorId" = (SELECT rls.user_id()));
CREATE POLICY post_delete ON public."Post" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "authorId" = (SELECT rls.user_id()));
-- Parts of a post (mentions, media, polls) are added only by its author.
CREATE POLICY mention_read ON public."Mention" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY mention_write ON public."Mention" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Post" p WHERE p.id = "postId" AND p."authorId" = (SELECT rls.user_id())));
CREATE POLICY post_media_read ON public."PostMedia" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY post_media_write ON public."PostMedia" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id())
    AND EXISTS (SELECT 1 FROM public."Post" p WHERE p.id = "postId" AND p."authorId" = (SELECT rls.user_id()))
    AND EXISTS (SELECT 1 FROM public."MediaAsset" m WHERE m.id = "mediaId" AND m."ownerId" = (SELECT rls.user_id())));
CREATE POLICY poll_read ON public."Poll" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY poll_write ON public."Poll" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Post" p WHERE p.id = "postId" AND p."authorId" = (SELECT rls.user_id())));
CREATE POLICY poll_option_read ON public."PollOption" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY poll_option_write ON public."PollOption" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (
    SELECT 1 FROM public."Poll" po JOIN public."Post" p ON p.id = po."postId" WHERE po.id = "pollId" AND p."authorId" = (SELECT rls.user_id())));
-- Counts need everyone's votes, likes and reposts; you add or remove only your own.
CREATE POLICY poll_vote_read ON public."PollVote" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY poll_vote_insert ON public."PollVote" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY poll_vote_delete ON public."PollVote" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY like_read ON public."Like" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY like_insert ON public."Like" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY like_delete ON public."Like" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY repost_read ON public."Repost" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY repost_insert ON public."Repost" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY repost_delete ON public."Repost" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY hidden_reply_read ON public."HiddenReply" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY hidden_reply_insert ON public."HiddenReply" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "hiddenById" = (SELECT rls.user_id()));
CREATE POLICY hidden_reply_delete ON public."HiddenReply" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "hiddenById" = (SELECT rls.user_id()));
-- Post activity: what you did, or what happened to your posts.
CREATE POLICY post_event_read ON public."PostEvent" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("actorId" = (SELECT rls.user_id())
    OR EXISTS (SELECT 1 FROM public."Post" p WHERE p.id = "postId" AND p."authorId" = (SELECT rls.user_id()))));
CREATE POLICY post_event_insert ON public."PostEvent" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "actorId" = (SELECT rls.user_id()));
--> statement-breakpoint

-- ============================================================================ 7. lists, topics, moments
CREATE POLICY list_read ON public."List" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (NOT "isPrivate" OR "ownerId" = (SELECT rls.user_id())));
CREATE POLICY list_insert ON public."List" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
CREATE POLICY list_update ON public."List" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
CREATE POLICY list_delete ON public."List" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
-- Members and followers of a list are visible when the list is (a private list hides them too).
CREATE POLICY list_member_read ON public."ListMember" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."List" l WHERE l.id = "listId"));
CREATE POLICY list_member_insert ON public."ListMember" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."List" l WHERE l.id = "listId" AND l."ownerId" = (SELECT rls.user_id())));
CREATE POLICY list_member_delete ON public."ListMember" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."List" l WHERE l.id = "listId" AND l."ownerId" = (SELECT rls.user_id())));
CREATE POLICY list_subscription_read ON public."ListSubscription" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."List" l WHERE l.id = "listId"));
CREATE POLICY list_subscription_insert ON public."ListSubscription" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()) AND EXISTS (SELECT 1 FROM public."List" l WHERE l.id = "listId"));
CREATE POLICY list_subscription_delete ON public."ListSubscription" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("userId" = (SELECT rls.user_id())
    OR EXISTS (SELECT 1 FROM public."List" l WHERE l.id = "listId" AND l."ownerId" = (SELECT rls.user_id()))));
-- Topics are set up by iSchoolie, not by the app.
CREATE POLICY topic_read ON public."Topic" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY topic_follow_read ON public."TopicFollow" FOR SELECT TO ischoolie_app USING ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY topic_follow_insert ON public."TopicFollow" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
CREATE POLICY topic_follow_delete ON public."TopicFollow" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()));
-- Moments: published ones for everyone, drafts for their owner.
CREATE POLICY moment_read ON public."Moment" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("publishedAt" IS NOT NULL OR "ownerId" = (SELECT rls.user_id())));
CREATE POLICY moment_insert ON public."Moment" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
CREATE POLICY moment_update ON public."Moment" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
CREATE POLICY moment_delete ON public."Moment" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
CREATE POLICY moment_item_read ON public."MomentItem" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Moment" m WHERE m.id = "momentId"));
CREATE POLICY moment_item_write ON public."MomentItem" FOR ALL TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Moment" m WHERE m.id = "momentId" AND m."ownerId" = (SELECT rls.user_id())))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Moment" m WHERE m.id = "momentId" AND m."ownerId" = (SELECT rls.user_id())));
--> statement-breakpoint

-- ============================================================================ 8. media
-- Your own uploads; anyone's finished public media; message media only for people in that
-- conversation. (The API still checks post visibility for every file it serves.)
CREATE POLICY media_read ON public."MediaAsset" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "ownerId" = (SELECT rls.user_id())
    OR (scope <> 'MESSAGE' AND status = 'READY')
    OR EXISTS (SELECT 1 FROM public."MessageAttachment" a WHERE a."mediaId" = "MediaAsset".id)));
CREATE POLICY media_insert ON public."MediaAsset" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
CREATE POLICY media_update ON public."MediaAsset" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
CREATE POLICY media_delete ON public."MediaAsset" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "ownerId" = (SELECT rls.user_id()));
--> statement-breakpoint

-- ============================================================================ 9. messages
-- Only people in a conversation see it, its members and its messages.
CREATE POLICY conversation_read ON public."Conversation" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    id = ANY ((SELECT rls.my_conversations(false))::text[]) OR "createdById" = (SELECT rls.user_id())));
CREATE POLICY conversation_insert ON public."Conversation" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "createdById" = (SELECT rls.user_id()));
CREATE POLICY conversation_update ON public."Conversation" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND id = ANY ((SELECT rls.my_conversations(true))::text[]))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY participant_read ON public."Participant" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "conversationId" = ANY ((SELECT rls.my_conversations(false))::text[]));
-- Adding people: to a conversation you just started, or one you're in.
CREATE POLICY participant_insert ON public."Participant" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "conversationId" = ANY ((SELECT rls.my_conversations(true))::text[])
    OR EXISTS (SELECT 1 FROM public."Conversation" c WHERE c.id = "conversationId" AND c."createdById" = (SELECT rls.user_id()))));
-- Your own row (read position, mute, leave, come back), or others' while you're in (group admin).
CREATE POLICY participant_update ON public."Participant" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    ("userId" = (SELECT rls.user_id()) AND "conversationId" = ANY ((SELECT rls.my_conversations(false))::text[]))
    OR "conversationId" = ANY ((SELECT rls.my_conversations(true))::text[])))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));
CREATE POLICY message_read ON public."Message" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "conversationId" = ANY ((SELECT rls.my_conversations(true))::text[]));
CREATE POLICY message_insert ON public."Message" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "senderId" = (SELECT rls.user_id())
    AND "conversationId" = ANY ((SELECT rls.my_conversations(true))::text[]));
CREATE POLICY message_attachment_read ON public."MessageAttachment" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Message" m WHERE m.id = "messageId"));
CREATE POLICY message_attachment_insert ON public."MessageAttachment" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Message" m WHERE m.id = "messageId" AND m."senderId" = (SELECT rls.user_id())));
CREATE POLICY message_hidden_own ON public."MessageHidden" FOR ALL TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()) AND EXISTS (SELECT 1 FROM public."Message" m WHERE m.id = "messageId"));
CREATE POLICY message_reaction_read ON public."MessageReaction" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND EXISTS (SELECT 1 FROM public."Message" m WHERE m.id = "messageId"));
CREATE POLICY message_reaction_write ON public."MessageReaction" FOR ALL TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id()) AND EXISTS (SELECT 1 FROM public."Message" m WHERE m.id = "messageId"));
--> statement-breakpoint

-- ============================================================================ 10. notifications and reports
-- Yours to read and mark read; created by whoever's action caused them.
CREATE POLICY notification_own ON public."Notification" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "recipientId" = (SELECT rls.user_id()));
CREATE POLICY notification_update ON public."Notification" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "recipientId" = (SELECT rls.user_id()))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "recipientId" = (SELECT rls.user_id()));
CREATE POLICY notification_delete ON public."Notification" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "recipientId" = (SELECT rls.user_id()));
CREATE POLICY notification_insert ON public."Notification" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "actorId" = (SELECT rls.user_id()));
-- Reports: filed by you, readable by you (a reviewers' queue comes in Phase 8).
CREATE POLICY report_read ON public."Report" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "reporterId" = (SELECT rls.user_id()));
CREATE POLICY report_insert ON public."Report" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "reporterId" = (SELECT rls.user_id()));
--> statement-breakpoint

-- ============================================================================ 11. iSchoolie verification
CREATE POLICY platform_grant_read ON public."PlatformGrant" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("userId" = (SELECT rls.user_id()) OR (SELECT rls.platform_role()) IS NOT NULL));
-- Applicants see and edit their own applications but can never approve, reject or review them.
CREATE POLICY application_read ON public."InstitutionApplication" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("applicantId" = (SELECT rls.user_id()) OR (SELECT rls.platform_role()) IS NOT NULL));
CREATE POLICY application_insert ON public."InstitutionApplication" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "applicantId" = (SELECT rls.user_id()) AND status = 'DRAFT');
CREATE POLICY application_update ON public."InstitutionApplication" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND ("applicantId" = (SELECT rls.user_id()) OR (SELECT rls.platform_role()) IS NOT NULL))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    (SELECT rls.platform_role()) IS NOT NULL
    OR ("applicantId" = (SELECT rls.user_id()) AND status IN ('DRAFT', 'MORE_INFO', 'SUBMITTED', 'WITHDRAWN'))));
-- Review history: reviewers see all of it; applicants never see internal notes.
CREATE POLICY verification_event_read ON public."VerificationEvent" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    (SELECT rls.platform_role()) IS NOT NULL
    OR (NOT internal AND EXISTS (SELECT 1 FROM public."InstitutionApplication" a WHERE a.id = "applicationId" AND a."applicantId" = (SELECT rls.user_id())))));
CREATE POLICY verification_event_insert ON public."VerificationEvent" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "actorId" = (SELECT rls.user_id()) AND (
    (SELECT rls.platform_role()) IS NOT NULL
    OR (NOT internal AND EXISTS (SELECT 1 FROM public."InstitutionApplication" a WHERE a.id = "applicationId" AND a."applicantId" = (SELECT rls.user_id())))));
--> statement-breakpoint

-- ============================================================================ 12. institutions
-- Verified institutions are public. Suspended ones stay visible to their own people, revoked ones
-- only to iSchoolie staff.
CREATE POLICY institution_read ON public."Institution" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    status = 'VERIFIED'
    OR id = ANY ((SELECT rls.connected_institutions())::text[])
    OR (SELECT rls.platform_role()) IS NOT NULL
    OR EXISTS (SELECT 1 FROM public."InstitutionApplication" a WHERE a."institutionId" = "Institution".id AND a."applicantId" = (SELECT rls.user_id()))));
CREATE POLICY institution_insert ON public."Institution" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (SELECT rls.platform_role()) IS NOT NULL);
-- Staff with profile.update change the public profile (a trigger keeps identity and status
-- for iSchoolie staff); iSchoolie staff suspend, reinstate and revoke.
CREATE POLICY institution_update ON public."Institution" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    id = ANY ((SELECT rls.staff_institutions(ARRAY['institution.profile.update'], true))::text[])
    OR (SELECT rls.platform_role()) IS NOT NULL))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));

-- Staff memberships: yours; everyone's in an institution where you're staff; the teachers of your
-- class (students, guardians with the class category); all of them for iSchoolie staff.
CREATE POLICY membership_read ON public."InstitutionMembership" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "userId" = (SELECT rls.user_id())
    OR "institutionId" = ANY ((SELECT rls.staff_institutions())::text[])
    OR id = ANY ((SELECT rls.visible_teacher_memberships())::text[])
    OR (SELECT rls.platform_role()) IS NOT NULL));
-- Asking to join (as a request only), inviting (members.invite), or creating the owner at approval.
CREATE POLICY membership_insert ON public."InstitutionMembership" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    ("userId" = (SELECT rls.user_id()) AND status = 'REQUESTED')
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.members.invite'], true))::text[])
    OR (SELECT rls.platform_role()) IS NOT NULL));
-- Your own (accept, decline, cancel, leave, ask again: a trigger stops self-approval), or staff
-- who invite, approve, revoke or manage roles, or iSchoolie staff.
CREATE POLICY membership_update ON public."InstitutionMembership" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "userId" = (SELECT rls.user_id())
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.members.invite', 'institution.members.approve', 'institution.members.revoke', 'institution.roles.manage'], true))::text[])
    OR (SELECT rls.platform_role()) IS NOT NULL))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()));

-- Role grants: visible to the institution's staff and to the member themselves. Roles with
-- institution-wide permissions only by roles.manage (owners); roles without any (teachers,
-- librarian…) also by those who invite or approve members. And at approval, by iSchoolie staff.
CREATE POLICY role_grant_read ON public."InstitutionRoleGrant" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions())::text[])
    OR EXISTS (SELECT 1 FROM public."InstitutionMembership" m WHERE m.id = "membershipId" AND m."userId" = (SELECT rls.user_id()))
    OR (SELECT rls.platform_role()) IS NOT NULL));
CREATE POLICY role_grant_insert ON public."InstitutionRoleGrant" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.roles.manage'], true))::text[])
    OR ("institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.members.invite', 'institution.members.approve'], true))::text[])
        AND cardinality(rls.role_permissions(role)) = 0)
    OR (SELECT rls.platform_role()) IS NOT NULL));
CREATE POLICY role_grant_delete ON public."InstitutionRoleGrant" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.roles.manage'], true))::text[])
    OR ("institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.members.invite', 'institution.members.approve'], true))::text[])
        AND cardinality(rls.role_permissions(role)) = 0)
    OR (SELECT rls.platform_role()) IS NOT NULL));
--> statement-breakpoint

-- Academic structure: readable by anyone connected to the institution; changed by structure.manage.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES ('AcademicTerm', 'term'), ('Department', 'department'), ('AcademicProgram', 'program'), ('Subject', 'subject')) AS v(tbl, nm) LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO ischoolie_app
         USING ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.connected_institutions())::text[]))',
      r.nm || '_read', r.tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO ischoolie_app
         USING ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY[''institution.structure.manage''], true))::text[]))
         WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY[''institution.structure.manage''], true))::text[]))',
      r.nm || '_manage', r.tbl);
  END LOOP;
END $$;
--> statement-breakpoint
-- Years also show up beside the open classes a student can claim a seat in (below).
CREATE POLICY year_read ON public."AcademicYear" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.connected_institutions())::text[])
    OR EXISTS (SELECT 1 FROM public."ClassSection" c WHERE c."yearId" = "AcademicYear".id)));
CREATE POLICY year_manage ON public."AcademicYear" FOR ALL TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.structure.manage'], true))::text[]))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.structure.manage'], true))::text[]));

-- Classes: all of an institution's for its staff; your own class as a student or guardian; and the
-- active classes of a verified institution that accepts enrollment requests (to claim a seat).
CREATE POLICY class_read ON public."ClassSection" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions())::text[])
    OR id = ANY ((SELECT rls.student_classes())::text[])
    OR id = ANY ((SELECT rls.guarded_classes())::text[])
    OR (status = 'ACTIVE' AND EXISTS (SELECT 1 FROM public."Institution" i
          WHERE i.id = "ClassSection"."institutionId" AND i.status = 'VERIFIED' AND i."acceptsEnrollmentClaims"))));
CREATE POLICY class_insert ON public."ClassSection" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.classes.create'], true))::text[]));
CREATE POLICY class_update ON public."ClassSection" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.classes.update'], true))::text[]))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.classes.update'], true))::text[]));

-- Teacher assignments: staff, plus students and guardians (class category) of that class.
CREATE POLICY assignment_read ON public."TeacherAssignment" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions())::text[])
    OR "classId" = ANY ((SELECT rls.student_classes())::text[])
    OR "classId" = ANY ((SELECT rls.guarded_classes('CLASS'))::text[])));
CREATE POLICY assignment_insert ON public."TeacherAssignment" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.classes.assign_teacher'], true))::text[]));
CREATE POLICY assignment_update ON public."TeacherAssignment" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.classes.assign_teacher'], true))::text[]))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.classes.assign_teacher'], true))::text[]));
--> statement-breakpoint

-- ============================================================================ 13. students
-- A student record is visible to: the student; staff with a student permission; the teachers of
-- the student's current class; the student's guardians (rules above); someone holding a valid
-- guardian invitation for it (to accept it). Enrollment codes: rls.use_enrollment_code().
CREATE POLICY student_read ON public."StudentRecord" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "userId" = (SELECT rls.user_id())
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.read', 'institution.students.manage', 'institution.students.verify_enrollment', 'institution.guardians.review']))::text[])
    OR id = ANY ((SELECT rls.taught_students())::text[])
    OR id = ANY ((SELECT rls.guarded_students())::text[])
    OR EXISTS (SELECT 1 FROM public."GuardianLink" g WHERE g."studentId" = "StudentRecord".id
                 AND g."codeHash" = (SELECT rls.setting('app.guardian_code_hash')) AND g.status = 'INVITED')));
CREATE POLICY student_insert ON public."StudentRecord" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.manage'], true))::text[]));
-- Changed by staff who manage students or verify enrollment, or by the class teacher (codes,
-- confirming a claim).
CREATE POLICY student_update ON public."StudentRecord" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.manage', 'institution.students.verify_enrollment'], true))::text[])
    OR id = ANY ((SELECT rls.taught_students(true, true))::text[])))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.manage', 'institution.students.verify_enrollment'], true))::text[])
    OR id = ANY ((SELECT rls.taught_students(true, true))::text[])));

CREATE POLICY enrollment_read ON public."StudentEnrollment" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "studentId" = ANY ((SELECT rls.own_student_records())::text[])
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.read', 'institution.students.manage', 'institution.students.verify_enrollment', 'institution.guardians.review']))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes())::text[])
    OR "studentId" = ANY ((SELECT rls.guarded_students())::text[])));
CREATE POLICY enrollment_write ON public."StudentEnrollment" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.manage', 'institution.students.verify_enrollment'], true))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes(true, true))::text[])));
CREATE POLICY enrollment_update ON public."StudentEnrollment" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.manage', 'institution.students.verify_enrollment'], true))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes(true, true))::text[])))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.manage', 'institution.students.verify_enrollment'], true))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes(true, true))::text[])));

-- Enrollment claims: the student's own, and the people who review them (verify_enrollment, or
-- the class teacher of the class asked for). A student can't approve their own claim.
CREATE POLICY claim_read ON public."EnrollmentClaim" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "userId" = (SELECT rls.user_id())
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.verify_enrollment']))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes(true))::text[])));
CREATE POLICY claim_insert ON public."EnrollmentClaim" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id())
    AND status <> 'APPROVED' AND "reviewedById" IS NULL);
CREATE POLICY claim_update ON public."EnrollmentClaim" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "userId" = (SELECT rls.user_id())
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.verify_enrollment'], true))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes(true, true))::text[])))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.students.verify_enrollment'], true))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes(true, true))::text[])
    OR ("userId" = (SELECT rls.user_id()) AND status IN ('PENDING', 'CANCELED'))));
--> statement-breakpoint

-- ============================================================================ 14. guardians
-- A guardian link is visible to: the guardian; the student; whoever asked for it; staff with
-- guardians.review; someone holding its valid invitation code (to accept it).
CREATE POLICY guardian_link_read ON public."GuardianLink" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "guardianId" = (SELECT rls.user_id())
    OR "studentId" = ANY ((SELECT rls.own_student_records())::text[])
    OR "requestedById" = (SELECT rls.user_id())
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.guardians.review']))::text[])
    OR ("codeHash" = (SELECT rls.setting('app.guardian_code_hash')) AND status = 'INVITED' AND "codeExpiresAt" > rls.now_utc())));
-- Asked for by the student (for their own active record) or invited by a reviewer.
CREATE POLICY guardian_link_insert ON public."GuardianLink" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "requestedById" = (SELECT rls.user_id()) AND (
    (status = 'REQUESTED' AND "studentId" = ANY ((SELECT rls.own_student_records())::text[]))
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.guardians.review'], true))::text[])));
-- Reviewers decide and revoke. The guardian accepts with a code or withdraws; the student gives
-- or withdraws consent. Only a reviewer makes a link active (trigger below).
CREATE POLICY guardian_link_update ON public."GuardianLink" FOR UPDATE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "guardianId" = (SELECT rls.user_id())
    OR "studentId" = ANY ((SELECT rls.own_student_records())::text[])
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.guardians.review'], true))::text[])
    OR ("codeHash" = (SELECT rls.setting('app.guardian_code_hash')) AND status = 'INVITED' AND "codeExpiresAt" > rls.now_utc())))
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.guardians.review'], true))::text[])
    OR ("guardianId" = (SELECT rls.user_id()) AND status IN ('PENDING_REVIEW', 'REVOKED'))
    OR "studentId" = ANY ((SELECT rls.own_student_records())::text[])));

-- Consent history: the people of that link and its reviewers; written by the person consenting.
CREATE POLICY consent_read ON public."ConsentEvent" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "userId" = (SELECT rls.user_id())
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.guardians.review']))::text[])
    OR EXISTS (SELECT 1 FROM public."GuardianLink" g WHERE g.id = "guardianLinkId")));
CREATE POLICY consent_insert ON public."ConsentEvent" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "userId" = (SELECT rls.user_id())
    AND EXISTS (SELECT 1 FROM public."GuardianLink" g WHERE g.id = "guardianLinkId"));
--> statement-breakpoint

-- ============================================================================ 15. communication
-- Announcements by audience: PUBLIC (with the institution), STAFF, MEMBERS (staff, students,
-- guardians with the announcements category), CLASS (that class's teachers, students, guardians).
CREATE POLICY announcement_read ON public."InstitutionAnnouncement" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions())::text[])
    OR (audience = 'PUBLIC' AND EXISTS (SELECT 1 FROM public."Institution" i WHERE i.id = "InstitutionAnnouncement"."institutionId"))
    OR (audience = 'MEMBERS' AND ("institutionId" = ANY ((SELECT rls.active_student_institutions())::text[])
                                 OR "institutionId" = ANY ((SELECT rls.guardian_institutions('ANNOUNCEMENTS'))::text[])))
    OR (audience = 'CLASS' AND ("classId" = ANY ((SELECT rls.student_classes())::text[])
                               OR "classId" = ANY ((SELECT rls.guarded_classes('ANNOUNCEMENTS'))::text[])))));
CREATE POLICY announcement_insert ON public."InstitutionAnnouncement" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "authorId" = (SELECT rls.user_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.announcements.publish'], true))::text[])
    OR (audience = 'CLASS' AND "classId" = ANY ((SELECT rls.taught_classes(false, true))::text[]))));
CREATE POLICY announcement_delete ON public."InstitutionAnnouncement" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.announcements.publish'], true))::text[])
    OR ("authorId" = (SELECT rls.user_id()) AND "institutionId" = ANY ((SELECT rls.staff_institutions(NULL, true))::text[]))));

-- Class resources: staff with classes.read, the class's teachers, students, guardians (resources category).
CREATE POLICY resource_read ON public."ClassResource" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.classes.read']))::text[])
    OR "classId" = ANY ((SELECT rls.taught_classes())::text[])
    OR "classId" = ANY ((SELECT rls.student_classes())::text[])
    OR "classId" = ANY ((SELECT rls.guarded_classes('RESOURCES'))::text[])));
CREATE POLICY resource_insert ON public."ClassResource" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "addedById" = (SELECT rls.user_id()) AND (
    "classId" = ANY ((SELECT rls.taught_classes(false, true))::text[])
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.announcements.publish'], true))::text[])));
CREATE POLICY resource_delete ON public."ClassResource" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "classId" = ANY ((SELECT rls.taught_classes(true, true))::text[])
    OR "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.announcements.publish'], true))::text[])
    OR ("addedById" = (SELECT rls.user_id()) AND "classId" = ANY ((SELECT rls.taught_classes(false, true))::text[]))));

-- Private files (verification evidence, guardian documents, class resources), as servePrivateFile:
-- evidence for the applicant and reviewers; guardian documents for that guardian and guardian
-- reviewers; resource files for whoever may read the resource.
CREATE POLICY private_file_read ON public."PrivateFile" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    ("applicationId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."InstitutionApplication" a WHERE a.id = "applicationId"))
    OR ("guardianLinkId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."GuardianLink" g WHERE g.id = "guardianLinkId"
          AND (g."guardianId" = (SELECT rls.user_id()) OR g."institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.guardians.review']))::text[]))))
    OR ("resourceId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."ClassResource" r WHERE r.id = "resourceId"))));
CREATE POLICY private_file_insert ON public."PrivateFile" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "uploadedById" = (SELECT rls.user_id()) AND (
    ("applicationId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."InstitutionApplication" a WHERE a.id = "applicationId" AND a."applicantId" = (SELECT rls.user_id())))
    OR ("guardianLinkId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."GuardianLink" g WHERE g.id = "guardianLinkId" AND g."guardianId" = (SELECT rls.user_id())))
    OR ("resourceId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."ClassResource" r WHERE r.id = "resourceId" AND (
          r."classId" = ANY ((SELECT rls.taught_classes(false, true))::text[])
          OR r."institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.announcements.publish'], true))::text[]))))));
CREATE POLICY private_file_delete ON public."PrivateFile" FOR DELETE TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    ("applicationId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."InstitutionApplication" a WHERE a.id = "applicationId" AND a."applicantId" = (SELECT rls.user_id())))
    OR ("resourceId" IS NOT NULL AND EXISTS (SELECT 1 FROM public."ClassResource" r WHERE r.id = "resourceId" AND (
          r."classId" = ANY ((SELECT rls.taught_classes(true, true))::text[])
          OR r."institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.announcements.publish'], true))::text[]))))));

-- Activity log: staff with audit.read; platform-level events (no institution) for iSchoolie staff.
-- Written by the person acting.
CREATE POLICY audit_read ON public."AuditEvent" FOR SELECT TO ischoolie_app
  USING ("workspaceId" = (SELECT rls.workspace_id()) AND (
    "institutionId" = ANY ((SELECT rls.staff_institutions(ARRAY['institution.audit.read']))::text[])
    OR ("institutionId" IS NULL AND (SELECT rls.platform_role()) IS NOT NULL)));
CREATE POLICY audit_insert ON public."AuditEvent" FOR INSERT TO ischoolie_app
  WITH CHECK ("workspaceId" = (SELECT rls.workspace_id()) AND "actorId" = (SELECT rls.user_id()));
--> statement-breakpoint

-- ============================================================================ 16. append-only history
-- Audit, consent and verification history: the baseline already rejects UPDATE. Now DELETE and
-- TRUNCATE too, for every role, and the app role loses the privileges as well. (Deleting an
-- institution, guardian link or workspace that has history is therefore refused.)
CREATE TRIGGER "AuditEvent_no_delete" BEFORE DELETE ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."reject_update"();
CREATE TRIGGER "ConsentEvent_no_delete" BEFORE DELETE ON public."ConsentEvent" FOR EACH ROW EXECUTE FUNCTION public."reject_update"();
CREATE TRIGGER "VerificationEvent_no_delete" BEFORE DELETE ON public."VerificationEvent" FOR EACH ROW EXECUTE FUNCTION public."reject_update"();
CREATE TRIGGER "AuditEvent_no_truncate" BEFORE TRUNCATE ON public."AuditEvent" FOR EACH STATEMENT EXECUTE FUNCTION public."reject_update"();
CREATE TRIGGER "ConsentEvent_no_truncate" BEFORE TRUNCATE ON public."ConsentEvent" FOR EACH STATEMENT EXECUTE FUNCTION public."reject_update"();
CREATE TRIGGER "VerificationEvent_no_truncate" BEFORE TRUNCATE ON public."VerificationEvent" FOR EACH STATEMENT EXECUTE FUNCTION public."reject_update"();
REVOKE UPDATE, DELETE, TRUNCATE ON public."AuditEvent", public."ConsentEvent", public."VerificationEvent" FROM ischoolie_app;
--> statement-breakpoint

-- ============================================================================ 17. guards
-- Profiles: you change your own profile, never the flags iSchoolie sets (suspended, team badge,
-- seed account): the app role may update only these columns. (New profiles: see user_insert.)
REVOKE UPDATE ON public."User" FROM ischoolie_app;
GRANT UPDATE ("handle", "handleLower", "displayName", "bio", "location", "website",
  "avatarMediaId", "bannerMediaId", "isProtected", "dmPolicy", "pinnedPostId") ON public."User" TO ischoolie_app;

-- Institutions: staff change the public profile; identity, status and verification only by iSchoolie staff.
CREATE FUNCTION rls.guard_institution_update() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  profile text[] := ARRAY['description', 'website', 'publicEmail', 'publicPhone', 'programsOffered', 'logoMediaId',
                          'coverMediaId', 'acceptsStaffRequests', 'acceptsEnrollmentClaims', 'officialUserId', 'updatedAt'];
BEGIN
  IF rls.platform_role() IS NULL AND (pg_catalog.to_jsonb(NEW) - profile) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - profile) THEN
    RAISE EXCEPTION 'Only iSchoolie staff can change an institution''s identity or status' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Institution_guard" BEFORE UPDATE ON public."Institution" FOR EACH ROW EXECUTE FUNCTION rls.guard_institution_update();

-- Memberships: nobody approves their own, extends their own, or moves one to someone else.
CREATE FUNCTION rls.guard_membership_update() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW."institutionId" IS DISTINCT FROM OLD."institutionId" OR NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" THEN
    RAISE EXCEPTION 'A membership can''t move to another person or institution' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."userId" = rls.user_id() THEN
    IF NEW.status = 'ACTIVE' AND OLD.status NOT IN ('ACTIVE', 'INVITED') THEN
      RAISE EXCEPTION 'Nobody can approve their own membership' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status = 'ACTIVE' AND NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
      RAISE EXCEPTION 'Nobody can change when their own membership ends' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "InstitutionMembership_guard" BEFORE UPDATE ON public."InstitutionMembership" FOR EACH ROW EXECUTE FUNCTION rls.guard_membership_update();

-- Guardian links: only a reviewer at the institution makes a link active, changes what it covers
-- or who the guardian is (a guardian accepting an invitation can only put themselves in).
CREATE FUNCTION rls.guard_guardian_link_update() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW."studentId" IS DISTINCT FROM OLD."studentId" OR NEW."institutionId" IS DISTINCT FROM OLD."institutionId" OR NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" THEN
    RAISE EXCEPTION 'A guardian link can''t move to another student or institution' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (NEW."institutionId" = ANY (rls.staff_institutions(ARRAY['institution.guardians.review'], true))) THEN
    IF NEW.status = 'ACTIVE' AND OLD.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'Only the institution can make a guardian link active' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.scopes IS DISTINCT FROM OLD.scopes THEN
      RAISE EXCEPTION 'Only the institution can change what a guardian sees' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."guardianId" IS DISTINCT FROM OLD."guardianId" AND NOT (OLD."guardianId" IS NULL AND NEW."guardianId" = rls.user_id()) THEN
      RAISE EXCEPTION 'Only the institution can change who the guardian is' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "GuardianLink_guard" BEFORE UPDATE ON public."GuardianLink" FOR EACH ROW EXECUTE FUNCTION rls.guard_guardian_link_update();
