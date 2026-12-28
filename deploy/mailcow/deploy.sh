#!/bin/sh
# Deploys or updates the NaviGauge API on the mailcow server. Run it from the api folder:
#
#   GOOGLE_CLIENT_IDS=<web client id> sh deploy/mailcow/deploy.sh   # first time
#   sh deploy/mailcow/deploy.sh                                     # updates
#
# As a user in the docker group it builds and starts the containers. As root it also installs
# the nginx site into mailcow and reloads mailcow's nginx (only if the config test passes).
set -eu
cd "$(dirname "$0")/../.."
MAILCOW_DIR=${MAILCOW_DIR:-/opt/mailcow-dockerized}
SITE="$MAILCOW_DIR/data/conf/nginx/navigauge.conf"

if [ ! -f .env ]; then
  : "${GOOGLE_CLIENT_IDS:?Set GOOGLE_CLIENT_IDS to the Google Web client ID for the first deploy}"
  umask 077
  cat > .env <<EOT
POSTGRES_PASSWORD=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')
GOOGLE_CLIENT_IDS=$GOOGLE_CLIENT_IDS
API_PORT=${API_PORT:-3100}
COMPOSE_FILE=docker-compose.yml:docker-compose.mailcow.yml
EOT
  echo "Wrote .env with new database password and JWT secret."
fi

docker compose up -d --build

port=$(sed -n 's/^API_PORT=//p' .env)
port=${port:-3100}
echo "Waiting for the API on 127.0.0.1:$port ..."
ok=
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 2
done
if [ -z "$ok" ]; then
  echo "The API did not become healthy. Logs:" >&2
  docker compose logs --tail 50 api >&2
  exit 1
fi
echo "API is up: $(curl -fsS "http://127.0.0.1:$port/config")"

if [ "$(id -u)" != 0 ]; then
  echo "Not root: skipped the nginx site. As root, run this script again, or copy"
  echo "deploy/mailcow/navigauge.conf to $SITE and reload mailcow's nginx after 'nginx -t'."
  exit 0
fi

had_site=
[ -f "$SITE" ] && cp "$SITE" "$SITE.bak" && had_site=1
install -m 644 deploy/mailcow/navigauge.conf "$SITE"
cd "$MAILCOW_DIR"
if docker compose exec -T nginx-mailcow nginx -t; then
  docker compose exec -T nginx-mailcow nginx -s reload
  rm -f "$SITE.bak"
  echo "mailcow nginx reloaded with navigauge.chysev.cloud."
else
  # Never leave a file behind that would stop mailcow's nginx (and webmail) at its next start.
  if [ -n "$had_site" ]; then mv "$SITE.bak" "$SITE"; else rm -f "$SITE"; fi
  echo "nginx config test failed; the site file was not kept." >&2
  exit 1
fi
