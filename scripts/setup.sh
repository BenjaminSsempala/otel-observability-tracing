#!/usr/bin/env bash
# Bring the Project 7 stack up from scratch and print the links.
# Usage: ./scripts/setup.sh
set -euo pipefail

cd "$(dirname "$0")/.."

# Grafana admin password: create a random one on first run (gitignored)
if [ ! -s secrets/grafana_admin_password ]; then
  mkdir -p secrets
  openssl rand -base64 24 | tr -d '\n' > secrets/grafana_admin_password
  chmod 644 secrets/grafana_admin_password
  echo "Created secrets/grafana_admin_password"
fi

# Build the two services and start all containers
docker compose up -d --build

# Wait until every service with a health check reports healthy
echo "Waiting for health checks..."
for _ in $(seq 1 60); do
  if ! docker compose ps --format '{{.Status}}' | grep -qE 'starting|unhealthy'; then break; fi
  sleep 2
done
docker compose ps --format 'table {{.Service}}\t{{.Status}}'

# Send one request so the dashboard and Jaeger have something to show
curl -s -o /dev/null http://localhost:3000/add/2/3 || true

cat <<EOF

Project 7 is up.
  Grafana     http://localhost:3001/d/project7-red   (admin / see secrets/grafana_admin_password)
  Jaeger      http://localhost:16686
  Prometheus  http://localhost:9090/alerts
  App         http://localhost:3000/add/2/3

  Live traffic:  ./scripts/load-test.sh 3 &
  Tear down:     docker compose down -v
EOF
