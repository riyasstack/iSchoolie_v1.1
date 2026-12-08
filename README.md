# iSchoolie

Two projects live here, side by side:

| Folder | What it is |
|---|---|
| **`web/`** | The website, and the server that stores everything |
| **`mobile/`** | The phone app (Expo). It gets its data from the website, and also runs as a web app at https://ischoolie.expo.app |
| `docs/` | Guides and screenshots |

## I want to change…

| What | Where to look |
|---|---|
| A page's address (like `/home`) | `web/src/app/(app)/home/` |
| How a website screen looks | `web/src/features/`, one folder per topic: `posts`, `messages`, `profiles`… |
| Buttons, pop-ups and the top bar | `web/src/components/` |
| Colors and fonts | `web/src/app/globals.css` |
| What happens when someone posts, follows or sends a message | `web/src/server/services/` |
| Schools, classes, students and guardians | `web/src/server/institutions/` (rules) and `web/src/features/institutions/` (screens) |
| Login | `web/src/server/auth/` |
| Database tables | `web/prisma/schema.prisma` |
| A phone app screen | `mobile/src/app/` |
| Text rules and dates used by both website and app | `web/src/shared/` |

## How the website is organized

```
web/
  src/
    app/          Pages. Each folder is a web address
    features/     Screens, grouped by topic
    components/   Building blocks used on many screens
    server/       Runs on the server: login, database, rules
      api/          Receives requests from the website and the app
      auth/         Login
      database/     Database connection
      services/     Posts, messages, profiles, search…
      institutions/ Schools, classes, students, guardians
    shared/       Used by both the website and the phone app
    lib/          Small helpers for the website
  prisma/         Database tables and their history
  public/         Logos
  tests/          Automatic checks
  scripts/        Tools for setup and maintenance
```

## How the phone app is organized

```
mobile/
  src/
    app/          Screens
    components/   Building blocks, like the post card
    lib/          Login, colors, talking to the website
```

## Start the website

First time only: follow **Setup** in [web/README.md](web/README.md). Then:

```powershell
cd web
npm run dev:all
```

Open http://localhost:3000.

## Start the phone app

Start the website first, then open a second terminal:

```powershell
cd mobile
npm start
```

Scan the code with the Expo Go app.

## More

[Website details](web/README.md) · [Phone app details](mobile/README.md) · [How it works inside](docs/ARCHITECTURE.md) · [Publishing the website](docs/DEPLOY_VERCEL.md)
