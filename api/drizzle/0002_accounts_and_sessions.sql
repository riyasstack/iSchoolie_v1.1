CREATE TABLE "AccountConsent" (
	"id" text PRIMARY KEY NOT NULL,
	"workspaceId" text NOT NULL,
	"childId" text NOT NULL,
	"guardianId" text NOT NULL,
	"granted" boolean NOT NULL,
	"relationship" text DEFAULT '' NOT NULL,
	"version" text NOT NULL,
	"createdAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL,
	CONSTRAINT "AccountConsent_not_self" CHECK ("childId" <> "guardianId")
);
--> statement-breakpoint
ALTER TABLE "AccountConsent" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "AccountPrivate" (
	"userId" text PRIMARY KEY NOT NULL,
	"workspaceId" text NOT NULL,
	"birthDate" date NOT NULL,
	"createdAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updatedAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "AccountPrivate" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ApiSession" (
	"id" text PRIMARY KEY NOT NULL,
	"workspaceId" text NOT NULL,
	"kind" text NOT NULL,
	"subject" text NOT NULL,
	"workosSessionId" text,
	"email" text DEFAULT '' NOT NULL,
	"emailVerified" boolean DEFAULT false NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"userId" text,
	"tokenHash" text,
	"codeHash" text,
	"challenge" text,
	"codeExpiresAt" timestamp(3),
	"createdAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"lastSeenAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"lastCheckedAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"expiresAt" timestamp(3) NOT NULL,
	CONSTRAINT "ApiSession_kind_check" CHECK (kind IN ('web', 'app')),
	CONSTRAINT "ApiSession_code_check" CHECK ((("codeHash" IS NULL) = ("challenge" IS NULL)) AND (("codeHash" IS NULL) = ("codeExpiresAt" IS NULL)))
);
--> statement-breakpoint
ALTER TABLE "ApiSession" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "GuardianConsentRequest" (
	"id" text PRIMARY KEY NOT NULL,
	"workspaceId" text NOT NULL,
	"childId" text NOT NULL,
	"codeHash" text NOT NULL,
	"expiresAt" timestamp(3) NOT NULL,
	"usedAt" timestamp(3),
	"createdAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "GuardianConsentRequest" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "AccountConsent" ADD CONSTRAINT "AccountConsent_workspaceId_childId_fkey" FOREIGN KEY ("workspaceId","childId") REFERENCES "public"."User"("workspaceId","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "AccountConsent" ADD CONSTRAINT "AccountConsent_workspaceId_guardianId_fkey" FOREIGN KEY ("workspaceId","guardianId") REFERENCES "public"."User"("workspaceId","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "AccountPrivate" ADD CONSTRAINT "AccountPrivate_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "public"."DemoWorkspace"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "AccountPrivate" ADD CONSTRAINT "AccountPrivate_workspaceId_userId_fkey" FOREIGN KEY ("workspaceId","userId") REFERENCES "public"."User"("workspaceId","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "ApiSession" ADD CONSTRAINT "ApiSession_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "public"."DemoWorkspace"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "ApiSession" ADD CONSTRAINT "ApiSession_workspaceId_userId_fkey" FOREIGN KEY ("workspaceId","userId") REFERENCES "public"."User"("workspaceId","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "GuardianConsentRequest" ADD CONSTRAINT "GuardianConsentRequest_workspaceId_childId_fkey" FOREIGN KEY ("workspaceId","childId") REFERENCES "public"."User"("workspaceId","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "AccountConsent_workspaceId_childId_createdAt_idx" ON "AccountConsent" USING btree ("workspaceId" text_ops,"childId" text_ops,"createdAt" timestamp_ops);--> statement-breakpoint
CREATE INDEX "AccountConsent_workspaceId_guardianId_idx" ON "AccountConsent" USING btree ("workspaceId" text_ops,"guardianId" text_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "ApiSession_tokenHash_key" ON "ApiSession" USING btree ("tokenHash" text_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "ApiSession_codeHash_key" ON "ApiSession" USING btree ("codeHash" text_ops);--> statement-breakpoint
CREATE INDEX "ApiSession_workspaceId_userId_idx" ON "ApiSession" USING btree ("workspaceId" text_ops,"userId" text_ops);--> statement-breakpoint
CREATE INDEX "ApiSession_subject_idx" ON "ApiSession" USING btree ("subject" text_ops);--> statement-breakpoint
CREATE INDEX "ApiSession_expiresAt_idx" ON "ApiSession" USING btree ("expiresAt" timestamp_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "GuardianConsentRequest_codeHash_key" ON "GuardianConsentRequest" USING btree ("codeHash" text_ops);--> statement-breakpoint
CREATE INDEX "GuardianConsentRequest_workspaceId_childId_idx" ON "GuardianConsentRequest" USING btree ("workspaceId" text_ops,"childId" text_ops);