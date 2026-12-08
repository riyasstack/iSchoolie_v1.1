-- Sign-ins from the Expo web app (a browser) get a shorter lifetime than phone sign-ins.
ALTER TABLE "AppSession" ADD COLUMN "web" BOOLEAN NOT NULL DEFAULT false;
