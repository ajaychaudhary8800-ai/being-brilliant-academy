#!/usr/bin/env bash
set -euo pipefail
# Exact-source synthetic business-record upgrade -> rollback -> re-forward rehearsal.
# Only disposable CI Postgres, isolated network and synthetic data.
# Container overlay writes are ephemeral and removed by cleanup; no host mounts.
# Keep Docker default CAP_CHOWN: root entrypoint must chown /data/storage
# before dropping privileges to the unprivileged application user.
# No deploy, secret retrieval, provider call, image publication or registry push.
if [[ "${GITHUB_ACTIONS:-}" != "true" || -z "${GITHUB_RUN_ID:-}" ]]; then
  echo "V5_PRIOR_SCHEMA_BOOT=CI_ONLY"
  exit 2
fi
for target in schoolos-candidate-api:ci schoolos-previous-api-docs-reviewed:ci; do
  docker image inspect "$target" >/dev/null
done

key="v5-exact-rollback-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT:-1}"
net="${key}-isolated-net"
db="${key}-pg"
api="${key}-api"
network_created=0
db_created=0
api_created=0
cleanup() {
  if (( api_created )); then docker rm -f "$api" >/dev/null 2>&1 || true; fi
  if (( db_created )); then docker rm -f "$db" >/dev/null 2>&1 || true; fi
  if (( network_created )); then docker network rm "$net" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

docker network create --internal "$net" >/dev/null
network_created=1
docker run -d --rm --pull=missing --name "$db" --network "$net" \
  --network-alias pg --memory 1400m --pids-limit 512 \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,size=1024m \
  -e POSTGRES_DB=schoolos_synthetic \
  -e POSTGRES_USER=schoolos_synthetic \
  -e POSTGRES_PASSWORD=synthetic_ci_credential_only \
  postgres:16-alpine >/dev/null
db_created=1
pg_ready=0
for _ in $(seq 1 60); do
  if docker exec "$db" pg_isready -U schoolos_synthetic -d schoolos_synthetic >/dev/null 2>&1; then
    pg_ready=1
    break
  fi
  sleep 2
done
if [[ "$pg_ready" != 1 ]]; then
  echo "V5_PRIOR_SYNTHETIC_DB=FAIL"
  exit 2
fi
echo "V5_PRIOR_SYNTHETIC_DB=PASS"

start_api() {
  local source="$1"
  docker run -d --rm --pull=never --name "$api" --network "$net" \
    --network-alias api --memory 2300m --pids-limit 1024 \
    --security-opt no-new-privileges \
    --tmpfs /data/storage:rw,nosuid,nodev,size=128m \
    --tmpfs /tmp:rw,nosuid,nodev,size=128m \
    -e NODE_ENV=test -e PORT=4000 \
    -e DATABASE_URL=postgresql://schoolos_synthetic:synthetic_ci_credential_only@pg:5432/schoolos_synthetic?schema=public \
    -e JWT_ACCESS_SECRET=synthetic-ci-only-access-token-secret-32-chars \
    -e JWT_REFRESH_SECRET=synthetic-ci-only-refresh-token-secret-32-chars \
    -e WEB_URL=http://web:3000 -e STORAGE_DRIVER=local \
    -e LOCAL_STORAGE_PATH=/data/storage \
    -e REDIS_REQUIRED=false -e LOG_LEVEL=silent -e RAZORPAY_MODE=test \
    "$source" >/dev/null
  api_created=1
  local ready=0
  for _ in $(seq 1 105); do
    if docker exec "$api" node -e 'fetch("http://127.0.0.1:4000/health/ready",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))' >/dev/null 2>&1; then
      ready=1
      break
    fi
    if ! docker inspect "$api" --format '{{.State.Running}}' 2>/dev/null | grep -qx true; then
      break
    fi
    sleep 2
  done
  if [[ "$ready" != 1 ]]; then
    echo "V5_PRIOR_API_BOOT=CHECK_REQUIRED"
    exit 2
  fi
}
stop_api() {
  docker rm -f "$api" >/dev/null
  api_created=0
}

probe_password="$(openssl rand -hex 24)"
probe() {
  local stage="$1"
  docker exec -i -e PROBE_MODE="$stage" -e PROBE_PASSWORD="$probe_password" \
    "$api" node --input-type=module < "$(dirname "$0")/schoolos-v5-ci-rollback-business-probe.mjs"
}
migration_applied() {
  docker exec "$db" psql -U schoolos_synthetic -d schoolos_synthetic -At \
    -c "SELECT count(*) FROM public._prisma_migrations WHERE migration_name='20261203000100_schoolos_paid_capacity_trigger_parity' AND finished_at IS NOT NULL AND rolled_back_at IS NULL"
}
start_api schoolos-previous-api-docs-reviewed:ci
[[ "$(migration_applied)" == 0 ]]
probe seed
stop_api

start_api schoolos-candidate-api:ci
[[ "$(migration_applied)" == 1 ]]
probe upgrade
stop_api

start_api schoolos-previous-api-docs-reviewed:ci
[[ "$(migration_applied)" == 1 ]]
probe rollback
stop_api

start_api schoolos-candidate-api:ci
[[ "$(migration_applied)" == 1 ]]
probe reforward
unset probe_password
echo "V5_EXACT_ROLLBACK_SYNTHETIC_UPGRADE_ROLLBACK_REFORWARD=PASS"
echo "V5_EXACT_ROLLBACK_REAL_CUSTOMER_RESTORE=NOT_TESTED"
echo "V5_EXACT_ROLLBACK_PRIVATE_SIGNED_ARTIFACTS=NOT_CREATED"
echo "DEPLOYMENT_AUTHORIZATION=HOLD"
