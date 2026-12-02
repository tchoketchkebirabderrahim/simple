# Deploy Simple Cook on Railway

Simple Cook is one Node service (no npm packages) with a built-in SQLite database. Accounts, recipes, chat, stories and food places
are stored in ONE file on a Railway **Volume**. No Supabase, no Postgres, no build step.

## 1. Push the project to GitHub
The repo root must be the folder that contains `package.json`, `server/` and `index.html`.

## 2. Create the service
Railway -> New Project -> Deploy from GitHub repo -> choose the repo. `railway.json` already sets the start command and health check.

## 3. Add the Volume (REQUIRED, otherwise every redeploy erases all accounts and posts)
Project canvas -> your service -> right-click / "+ New" -> **Volume** -> Mount path: `/data` -> Add.
(Railway then sets `RAILWAY_VOLUME_MOUNT_PATH=/data` by itself; the server uses it automatically.)

## 4. Variables (service -> Variables)
| Variable | Required | Value |
|---|---|---|
| `NODE_VERSION` | recommended | `22` (the server needs Node 22.13 or newer for the built-in database) |
| `NODE_ENV` | recommended | `production` |
| `DATA_DIR` | no | only if you mount the volume somewhere other than `/data`; otherwise leave empty |
| `RESEND_API_KEY` | optional | from resend.com; turns on "forgot password" emails |
| `MAIL_FROM` | optional | e.g. `Simple Cook <no-reply@yourdomain.com>` (a domain verified in Resend) |
| `PORT` | no | Railway sets it for you. Don't add it. |

No secret is needed for login: sessions are random tokens stored in the database.

## 5. Public address
Service -> Settings -> Networking -> **Generate Domain** (or add your own domain).

## 6. Check it
- `https://YOUR-DOMAIN/health` shows `{"ok":true,...,"persistentStorage":true}`. If it says `false`, the Volume is missing (step 3).
- Open the site, sign up, post a recipe, open it in a second browser with another account, send a message.

## Admin (reset a password, ban a user, see reports)
Railway service -> the "..." menu -> **Shell** (or `railway run npm run admin -- <command>`):
```
npm run admin -- users
npm run admin -- reset <username> <new-password>
npm run admin -- ban <username>      (and: unban)
npm run admin -- delete-post <post-id>
npm run admin -- reports
```

## Backups
Your whole site is `simplecook.db` (+ the `media/` folder) on the Volume. In Railway: Volume -> Backups (turn on a schedule).

## Run it on your computer
```
node -v        # must be 22.13 or newer
npm start      # http://localhost:3000 ; data goes to ./.data
```

## Limits of this version
- International recipes (data/world.js), the AI food scanner and the recipe-nutrition library are NOT included (their files were never in the repo).
- One server instance only (SQLite is a single file). That is plenty for thousands of users.
- Opening hours of food places are not collected; the map never says "open now".
