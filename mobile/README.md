# iSchoolie app

The Expo app for Android, iPhone and web. It uses the website's API and shares its text rules, formatting and types (`../web/src/shared`).

## Try it on your phone (demo data)

1. On your computer, run the database and the website: `npm run db:start` and `npm run dev` in the `web` folder.
2. Run `npm --prefix mobile start` and scan the code with the Expo Go app. The phone must be on the same Wi-Fi.

`npm --prefix mobile run web` opens it in a browser instead.

## Real accounts

People sign in on the website, which hands the app a one-time code (`web/src/server/auth/app-session.ts`). No WorkOS keys or settings are needed in the app. This needs an installed build, not Expo Go, and the live site's address:

1. Deploy the website and run its database migration.
2. Set `EXPO_PUBLIC_API_URL` to the site's address, for example `https://ischoolie.example`.
3. Build with `npx eas-cli build` (needs an Expo account). `com.ischoolie.app` in `app.json` is the permanent store ID: change it before the first release if you want another.

## Built so far

Sign-in, feed, posts with photos, replies, cheers, shares, saves, polls, profiles, following, reporting and blocking. Videos open on the website. Messages, notifications, search, and the student, guardian and institution workspaces are still website-only.
