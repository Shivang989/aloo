#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_DIR"

COMPOSE_FILE="docker/docker-compose.aloo-26.yml"

if ! command -v docker >/dev/null 2>&1; then
  echo "[docker-smoke] ERROR: docker is not installed on this host (expected on standard Termux)." >&2
  exit 2
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[docker-smoke] ERROR: docker compose plugin is missing." >&2
  exit 2
fi
if ! docker info >/dev/null 2>&1; then
  echo "[docker-smoke] ERROR: Docker daemon is not running or unreachable." >&2
  exit 2
fi

if [[ ! -f .env.docker ]]; then
  echo "[docker-smoke] Creating .env.docker from .env.docker.example (local dev defaults only)."
  cp .env.docker.example .env.docker
fi

echo "[docker-smoke] Validating Compose YAML..."
docker compose --env-file .env.docker -f "$COMPOSE_FILE" --profile full-26 --profile parent --profile app config --quiet

echo "[docker-smoke] Starting full-26 topology..."
docker compose --env-file .env.docker -f "$COMPOSE_FILE" --profile full-26 up -d --wait

echo "[docker-smoke] Waiting for one-shot init containers (mongo-rs-init, cassandra-init)..."
docker compose --env-file .env.docker -f "$COMPOSE_FILE" ps

echo "[docker-smoke] Building TypeScript and running 26-system verification..."
npm run build
DOTENV_PATH=.env.docker node dist/scripts/verify-docker-26.js --provision --smoke-writes
