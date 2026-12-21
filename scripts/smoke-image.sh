#!/usr/bin/env bash
# Smoke-test a nostro container image. Usage: scripts/smoke-image.sh <image>
set -euo pipefail

IMAGE="${1:?usage: smoke-image.sh <image>}"
NAME="nostro-smoke-$$"
VOL="nostro-smoke-data-$$"
KEY="ci:$(openssl rand -hex 32)"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; docker volume rm -f "$VOL" >/dev/null 2>&1 || true' EXIT

echo "arch: $(docker image inspect "$IMAGE" --format '{{.Architecture}}')"

# 1. migrate (also proves native deps load on this architecture)
docker volume create "$VOL" >/dev/null
docker run --rm -v "$VOL:/data" "$IMAGE" migrate

# 2. serve (default CMD) with required API key config
docker run -d --name "$NAME" -v "$VOL:/data" -p "127.0.0.1::8080" \
  -e "NOSTRO_API_KEYS=$KEY" "$IMAGE"

PORT="$(docker port "$NAME" 8080/tcp | head -1 | sed 's/.*://')"
[ -n "$PORT" ] || { echo "no published port"; docker logs "$NAME"; exit 1; }

# 3. wait for healthy status (HEALTHCHECK) and /v1/health endpoint
for i in $(seq 1 45); do
  status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME" 2>/dev/null || true)"
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/v1/health" || true)"
  if [ "$status" = "healthy" ] && [ "$code" = "200" ]; then break; fi
  sleep 1
done
status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME" 2>/dev/null || true)"
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/v1/health" || true)"
[ "$status" = "healthy" ] && [ "$code" = "200" ] || { echo "health check failed (status=$status http=$code)"; docker logs "$NAME"; exit 1; }

# 4. an API call with a key
api_code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${KEY#*:}" "http://127.0.0.1:${PORT}/v1/movements" || true)"
[ "$api_code" = "200" ] || { echo "expected 200 with key, got $api_code"; docker logs "$NAME"; exit 1; }

# 5. 401 without a key on a protected route
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/v1/movements" || true)"
[ "$code" = "401" ] || { echo "expected 401, got $code"; docker logs "$NAME"; exit 1; }

# 6. runs as a user other than root
uid="$(docker exec "$NAME" id -u)"
[ "$uid" != "0" ] || { echo "container runs as root"; exit 1; }

# 7. clean stop
docker stop -t 10 "$NAME" >/dev/null
exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$NAME")"
[ "$exit_code" = "0" ] || { echo "unclean stop, exit code $exit_code"; docker logs "$NAME"; exit 1; }
docker logs "$NAME" | grep -q '^Stopped\.$'

echo "smoke OK"
