# Moving the server from Vercel to Render

**What runs where afterwards**

| Part | Where | Address |
|---|---|---|
| Website and app for people (Expo, `mobile/`) | EAS Hosting + app stores | https://ischoolie.expo.app |
| Server: API, sign-in, database access (`web/`) | Render | `https://ischoolie-server.onrender.com` (yours may differ) |
| Database | Neon (your own account) | — |
| Accounts and passwords | WorkOS | — |

The server's setup lives in [`render.yaml`](../render.yaml). Every push to `main` deploys it.
Database migrations run before each new version goes live.

Keep Vercel running until step 6. The phone app and the old website use it until then.

## 1. Move the database out of Vercel (do this first)

The Neon database was created through Vercel, so it belongs to Vercel's Neon integration.
**Deleting the Vercel project or the integration could delete the database.**

1. Open the database in Neon: Vercel → **Storage** → the database → **Open in Neon**.
2. Move the project into a Neon organization you own. Neon calls this *transferring* a project.
   If you can't find the option, ask Neon support to transfer it out of the Vercel-managed
   organization.
3. Note the project's **region** (Settings). If it isn't in Asia, change `region:` in
   `render.yaml` to the nearest Render region (`oregon`, `ohio`, `virginia`, `frankfurt` or
   `singapore`), or ask Claude to.
4. Copy two connection strings from **Connect**:
   - **pooled** (host contains `-pooler`): this is `DATABASE_URL`
   - **direct** (pooling switched off): this is `DIRECT_URL`

## 2. Create the server on Render

1. Sign up at render.com with GitHub and allow access to the `iSchoolie_v1.1` repository.
2. **New → Blueprint**, pick the repository. Render reads `render.yaml` and shows two services:
   `ischoolie-server` and `ischoolie-daily-jobs` (Starter plan, paid monthly).
3. Fill in the values it asks for:

| Setting | Value |
|---|---|
| `DATABASE_URL` | Neon pooled connection string |
| `DIRECT_URL` | Neon direct connection string |
| `WORKOS_CLIENT_ID` | same as in Vercel (Settings → Environment Variables) |
| `WORKOS_API_KEY` | same as in Vercel |
| `NEXT_PUBLIC_WORKOS_REDIRECT_URI` | `https://ischoolie-server.onrender.com/auth/callback` |

   If Render gives the service a different address, use that address here (and in the next
   steps), then **Manual Deploy → Clear build cache & deploy**.
4. Wait for the deploy to finish. If it fails, copy the end of the deploy log for Claude.

Everyone is signed out once, because the sign-in cookie password is new.

## 3. Tell WorkOS about the new address

WorkOS dashboard → the environment you use (Production) → Redirects:

- Redirect URI: `https://ischoolie-server.onrender.com/auth/callback`
- Sign-in endpoint: `https://ischoolie-server.onrender.com/signin`
- Sign-out redirect: `https://ischoolie-server.onrender.com`

## 4. Point the Expo website and app at the new server

Give Claude the server's address. It changes `EXPO_PUBLIC_API_URL` in `mobile/.env.production`
and `mobile/eas.json` and publishes the Expo website again (`npm --prefix mobile run
deploy:web`). Phones need a new build (`npx eas-cli build`).

## 5. Check

- https://ischoolie-server.onrender.com/api/health answers.
- On https://ischoolie.expo.app: log in, see the feed, post a photo.
- In Render, open `ischoolie-daily-jobs` → **Trigger Run**: it should succeed.

## 6. Turn Vercel off

Only after steps 1 and 5:

1. Check once more in the Neon console that the project is in **your** organization.
2. Vercel → project `ischoolie_v2.1` → Settings → **Delete Project**.

Then ask Claude to remove the Vercel files from the repository (`vercel.json`, `web/vercel.json`,
`web/scripts/vercel-migrate.sh`, `docs/DEPLOY_VERCEL.md`).
