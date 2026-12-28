# NaviGauge API

Accounts (Google sign-in) and group rides for the NaviGauge app. The app talks to it at
`https://navigauge.chysev.cloud` (set in `src/config.ts` of the app).

- Node.js 24, Fastify, WebSocket for the live part
- PostgreSQL through Prisma 7 (with the `pg` driver adapter)
- Two containers: `db` (PostgreSQL 18) and `api` (this server)
- On the mailcow server it is served by mailcow's nginx: see "On the mailcow server" below

Live positions and readings (speed, fuel, km/L) are kept in the server's memory only, and only
passed to riders of the same ride. The database stores accounts, rides, ride members and the
quick messages riders send.

## 1. Google sign-in setup (once)

In [Google Cloud Console](https://console.cloud.google.com/):

1. Create a project (or pick one), then open **APIs & Services > OAuth consent screen**. Choose
   **External**, fill in the app name (NaviGauge) and your support email. Scopes: the default
   `openid`, `email` and `profile` are enough. While the app is in **Testing**, only the test
   users you add can sign in; **Publish** it to let anyone sign in.
2. **APIs & Services > Credentials > Create credentials > OAuth client ID**, type
   **Web application**, name "NaviGauge server". No redirect URIs are needed. Copy its
   **Client ID**: this is `GOOGLE_CLIENT_IDS` below.
3. Create one more OAuth client ID, type **Android**:
   - Package name: `com.maxie.panel`
   - SHA-1: the fingerprint of the app's signing key. Find it on
     [expo.dev](https://expo.dev) > project **panel** > **Credentials** > **Android** >
     `com.maxie.panel` > the keystore's **SHA-1 Fingerprint** (or run
     `npx eas-cli credentials -p android`).
   You do not need to copy this client's ID anywhere. Google only needs it to exist.

The app reads the Web client ID from this server (`GET /config`), so you do not need to
rebuild the app after creating it. If sign-in shows "not set up for this app build", the
package name or SHA-1 in step 3 does not match the installed app.

## 2. Deploy with Docker

On the server (Docker with the Compose plugin installed):

```bash
# copy this api/ folder to the server, then in it:
cp .env.example .env
nano .env            # fill in POSTGRES_PASSWORD, JWT_SECRET, GOOGLE_CLIENT_IDS
docker compose up -d --build
docker compose ps    # both services should become "healthy"
curl http://127.0.0.1:3100/health   # {"ok":true}
```

Generate the secrets with `openssl rand -hex 24` (database password) and
`openssl rand -base64 48` (JWT secret).

Database migrations run automatically every time the `api` container starts.

The API port is published on `127.0.0.1` only (`API_PORT`, default 3100). The database is not
published at all; only the `api` container can reach it.

### On the mailcow server (navigauge.chysev.cloud)

The server already runs mailcow-dockerized at `/opt/mailcow-dockerized`, and its nginx owns
ports 80 and 443. The API joins mailcow's Docker network (`docker-compose.mailcow.yml`), and a
site file in mailcow's nginx (`deploy/mailcow/navigauge.conf`) forwards the hostname to it,
the same way `staging.pycl.ph` is served.

1. Cloudflare, zone `chysev.cloud`: add an **A** record `navigauge` pointing to the server's IP,
   **Proxied** (orange cloud). Under **SSL/TLS > Overview**, the mode must be **Full**
   (Flexible loops on redirects; Full (strict) rejects mailcow's certificate for this name).
   WebSockets pass through Cloudflare by default.
2. Copy this `api/` folder (without `node_modules`, `dist`, `.env`) to `~/apps/navigauge-api`.
3. As root, in that folder:

   ```bash
   GOOGLE_CLIENT_IDS=<web client id> sh deploy/mailcow/deploy.sh
   ```

   The first run writes `.env` with a new database password and JWT secret, builds and starts
   both containers, waits for `/health`, installs the nginx site, runs `nginx -t` in mailcow's
   nginx and reloads it. If the test fails, the site file is removed again so mailcow keeps
   working. Later updates: copy the new code and run `sh deploy/mailcow/deploy.sh` again.
4. Check: `https://navigauge.chysev.cloud/health` answers `{"ok":true}`, and
   `https://navigauge.chysev.cloud/config` shows the Web client ID.

The API is capped at 0.5 CPU and 256 MB, the database at 0.5 CPU and 384 MB, because the
server is shared with mailcow and the pycl stack. Host port 3000 belongs to pycl, so the API
uses 3100 on 127.0.0.1.

### HTTPS and WebSocket (other hosts)

Point the DNS record `navigauge.chysev.cloud` at the server, then let your reverse proxy serve
HTTPS and forward to `127.0.0.1:3100`. The proxy must pass WebSocket upgrades for `/ws`.

Caddy (gets the certificate by itself and passes WebSockets as is):

```
navigauge.chysev.cloud {
    reverse_proxy 127.0.0.1:3100
}
```

nginx:

```nginx
server {
    listen 443 ssl;
    server_name navigauge.chysev.cloud;
    # ssl_certificate / ssl_certificate_key from certbot

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }
}
```

If the proxy runs in Docker too, put it on the same network as the `api` service and forward to
`api:3000` instead.

### Update, logs, backup

```bash
docker compose up -d --build          # after copying new code
docker compose logs -f api            # server log
docker compose exec db pg_dump -U navigauge navigauge > backup.sql
```

## Local development

```bash
npm install
# a PostgreSQL to use: `npx prisma dev` starts a local one and prints its URL
echo 'DATABASE_URL="postgres://..."' > .env
echo 'JWT_SECRET="any-local-secret-of-at-least-32-characters"' >> .env
echo 'DEV_LOGIN="1"' >> .env      # POST /auth/dev: sign in by name, no Google (local only)
npx prisma migrate dev
npm run dev                       # http://localhost:3000
npm test                          # end-to-end check (needs DEV_LOGIN=1)
```

To point the app at it, start Expo with `EXPO_PUBLIC_API_URL=http://<your PC's IP>:3000`.
Development builds of the app show a test sign-in by name when the server has `DEV_LOGIN=1`.
`DEV_LOGIN` is ignored when `NODE_ENV=production`.

## API

All JSON. Signed-in calls send `Authorization: Bearer <token>`.

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/health` | Liveness check |
| GET | `/config` | `{ googleWebClientId }` for the app |
| POST | `/auth/google` | `{ idToken }` from Google sign-in; returns `{ token, user }` |
| GET | `/me` | The signed-in account |
| DELETE | `/me` | Delete the account and its data |
| GET | `/rides/current` | The active ride you are in, or `null` |
| POST | `/rides` | `{ name, destination? }`: start a ride (you lead it) |
| POST | `/rides/join` | `{ code }`: join a ride |
| PATCH | `/rides/:id` | Leader changes `name` or `destination` |
| POST | `/rides/:id/leave` | Leave (the next rider becomes leader; the last one out ends it) |
| POST | `/rides/:id/end` | Leader ends the ride for everyone |

Rides end by themselves 24 hours after they start.

WebSocket `/ws`: send `{ "type": "auth", "token": "..." }` first. Then send
`{ "type": "telemetry", "t": { ... } }` about every 3 seconds and
`{ "type": "signal", "kind": "stop_now" }` for quick messages
(`stop_now`, `stop_soon`, `slow_down`, `speed_up`, `need_fuel`, `regroup`, `hazard`, `ok`).
The server sends `snapshot`, `telemetry`, `presence`, `signal`, `ride` and `ended` messages.
The shapes are in `src/protocol.ts` and `src/live.ts`.
