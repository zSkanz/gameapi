#!/usr/bin/env bash
# PRODUCTION REFERENCE — health-gated rolling deploy via docker-rollout.
# Usage: ./ops/deploy.sh <immutable-image-tag>
# The explicit `-f docker-compose.yml` skips docker-compose.override.yml (dev-only), so
# the API runs with API_REPLICAS replicas and NO published host port (Caddy fronts it).
set -euo pipefail

TAG="${1:?usage: deploy.sh <image-tag>}"
export API_IMAGE_TAG="$TAG"

COMPOSE="docker compose -f docker-compose.yml --profile prod"

# the api service image is ${REGISTRY}/gameapi:${API_IMAGE_TAG}
$COMPOSE pull api

# run migrations once, directly against Postgres (never through PgBouncer: they use a session lock)
$COMPOSE run --rm --no-deps -e DATABASE_URL=postgres://gameapi@postgres:5432/gameapi api node dist/migrate.js

# health-gated rolling replace of the api replicas (requires the docker-rollout plugin)
docker rollout -f docker-compose.yml api

# refresh the long-running services
$COMPOSE up -d --no-deps caddy redis postgres pg-backup

# `up -d` does not pick up an edited Caddyfile (a read-only bind mount Caddy does not watch).
# Validate first so a typo fails the deploy loudly, then reload (retrying while Caddy restarts).
$COMPOSE exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
reloaded=0
for attempt in 1 2 3; do
  if $COMPOSE exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
    reloaded=1
    break
  fi
  echo "deploy: caddy reload attempt ${attempt} failed; retrying in 2s"
  sleep 2
done
[ "$reloaded" = 1 ] || { echo "deploy: caddy reload FAILED"; exit 1; }

docker image prune -f
echo "deploy: ${TAG} live"
