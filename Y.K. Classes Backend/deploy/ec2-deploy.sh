#!/usr/bin/env bash
set -euo pipefail

# Pull latest main, install production dependencies, restart PM2, and verify health.
# Usage (from Y.K. Classes Backend folder): bash deploy/ec2-deploy.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_DIR="$(cd "${BACKEND_DIR}/.." && pwd)"

echo "=== 1/4 Pulling latest code from origin/main ==="
git -C "${REPO_DIR}" pull --ff-only origin main

cd "${BACKEND_DIR}"

if [ ! -f ".env" ]; then
  echo "ERROR: ${BACKEND_DIR}/.env is missing!"
  echo "Copy .env.example to .env and fill in Supabase, Razorpay, Gmail, CORS_ORIGINS, and REDIS_URL first."
  exit 1
fi

echo "=== 2/4 Installing production dependencies ==="
npm ci --omit=dev

echo "=== 3/4 Starting / restarting PM2 service ==="
if pm2 describe yk-classes-backend >/dev/null 2>&1; then
  pm2 restart ecosystem.config.cjs --env production --update-env
else
  pm2 start ecosystem.config.cjs --env production
fi
pm2 save

echo "=== 4/4 Running health check ==="
sleep 3
curl -fsS http://127.0.0.1:5001/api/health
echo ""
echo "Deployment complete!"
