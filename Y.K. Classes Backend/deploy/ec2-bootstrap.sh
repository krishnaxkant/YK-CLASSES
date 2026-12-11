#!/usr/bin/env bash
set -euo pipefail

# One-time Ubuntu 24.04 EC2 bootstrap for Y.K. Classes Backend + Redis + Nginx + PM2
# Usage: sudo bash deploy/ec2-bootstrap.sh

if [ "${EUID}" -ne 0 ]; then
  echo "Please run as root: sudo bash deploy/ec2-bootstrap.sh"
  exit 1
fi

TARGET_USER="${SUDO_USER:-ubuntu}"

echo "=== 1/6 Ensuring 2 GB swap file (prevents OOM on t3.micro 1 GB RAM) ==="
if ! swapon --show | grep -q '/swapfile'; then
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  if ! grep -q '/swapfile' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
  echo "Swap enabled."
else
  echo "Swap already active."
fi

echo "=== 2/6 Installing base packages (Nginx, Redis, Certbot, Git, UFW) ==="
apt-get update -y
apt-get install -y curl git ca-certificates gnupg nginx redis-server certbot python3-certbot-nginx ufw

echo "=== 3/6 Installing Node.js 22 LTS + PM2 ==="
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d 'v')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
npm install -g pm2
node -v
npm -v
pm2 -v

echo "=== 4/6 Hardening local Redis (loopback-only, 128 MB LRU cap) ==="
REDIS_CONF="/etc/redis/redis.conf"
if [ -f "${REDIS_CONF}" ]; then
  sed -i 's/^supervised .*/supervised systemd/' "${REDIS_CONF}"
  sed -i 's/^#* *bind .*/bind 127.0.0.1 -::1/' "${REDIS_CONF}"
  sed -i 's/^#* *protected-mode .*/protected-mode yes/' "${REDIS_CONF}"

  if grep -q '^maxmemory ' "${REDIS_CONF}"; then
    sed -i 's/^maxmemory .*/maxmemory 128mb/' "${REDIS_CONF}"
  else
    echo 'maxmemory 128mb' >> "${REDIS_CONF}"
  fi

  if grep -q '^maxmemory-policy ' "${REDIS_CONF}"; then
    sed -i 's/^maxmemory-policy .*/maxmemory-policy allkeys-lru/' "${REDIS_CONF}"
  else
    echo 'maxmemory-policy allkeys-lru' >> "${REDIS_CONF}"
  fi
fi

systemctl enable redis-server
systemctl restart redis-server
redis-cli ping

echo "=== 5/6 Configuring UFW firewall (SSH, HTTP, HTTPS only) ==="
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw --force enable
ufw status

echo "=== 6/6 Enabling Nginx and PM2 auto-start on boot ==="
systemctl enable nginx
systemctl start nginx
env PATH="$PATH:/usr/bin" pm2 startup systemd -u "${TARGET_USER}" --hp "/home/${TARGET_USER}" || true

echo ""
echo "Bootstrap complete!"
echo "Next steps:"
echo "  1. Create Y.K. Classes Backend/.env with your secrets and REDIS_URL=redis://127.0.0.1:6379"
echo "  2. Run: bash deploy/ec2-deploy.sh"
echo "  3. Copy deploy/nginx-api.conf to /etc/nginx/sites-available/yk-classes-api and run certbot."
