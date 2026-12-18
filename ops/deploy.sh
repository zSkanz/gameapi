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

docker image prune -f
echo "deploy: ${TAG} live"
