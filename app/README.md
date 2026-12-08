# iSchoolie app

The Expo app for Android, iPhone and web. It uses the website's API and shares its text rules, formatting and types (`../web/src/shared`).

## Try it on your phone (demo data)

1. On your computer, run the database and the website: `npm run db:start` and `npm run dev` in the `web` folder.
2. Run `npm --prefix mobile start` and scan the code with the Expo Go app. The phone must be on the same Wi-Fi.

`npm --prefix mobile run web` opens it in a browser instead.

## The web version (EAS Hosting)

The web version is live at **https://ischoolie.expo.app**. It is a separate site from the website and gets its data from it, like the phone app: it signs in through the website and keeps a session token in the browser.

To publish a new version: `npm --prefix mobile run deploy:web` (needs `npx eas-cli login` once). It uses `EXPO_PUBLIC_API_URL` from `mobile/.env.production`.

The website only answers addresses listed in its `APP_WEB_ORIGINS` setting (Vercel environment variables), so a new web address must be added there first.

On this computer, Windows redirects EAS CLI's settings folder to another drive and the CLI fails with `EXDEV`. Run it with `APPDATA` pointed at a folder on D: (PowerShell: `$env:APPDATA = 'D:\tmp\eas-appdata'`).

## Updating phones without a new build (EAS Update)

Most changes (screens, text, styles, app logic) reach installed apps without a new build or store review:

- Test phones (preview builds): `npm --prefix mobile run update:preview -- --message "What changed"`
- Everyone (store builds): `npm --prefix mobile run update:production -- --message "What changed"`

The app downloads the update in the background and uses it the next time it is opened.

Each build only takes updates made for the same native code (`runtimeVersion` policy `fingerprint` in `app.json`). After a change to native code (a new Expo package, permissions, the app icon, `app.json` plugins), make a new build with `npx eas-cli build`; updates then go to that build. The web version is published separately with `deploy:web`.

Builds made before EAS Update was set up (8 December 2026) can't receive updates: install a new build once.

## Real accounts

People sign in on the website, which hands the app a one-time code (`web/src/server/auth/app-session.ts`). No WorkOS keys or settings are needed in the app. This needs an installed build, not Expo Go, and the live site's address:

1. Deploy the website and run its database migration.
2. Set `EXPO_PUBLIC_API_URL` to the site's address, for example `https://ischoolie.example`.
3. Build with `npx eas-cli build` (needs an Expo account). `com.ischoolie.app` in `app.json` is the permanent store ID: change it before the first release if you want another.

## Built so far

Sign-in, feed, posts with photos, replies, cheers, shares, saves, polls, profiles, following, reporting and blocking. Videos open on the website. Messages, notifications, search, and the student, guardian and institution workspaces are still website-only.
