# Y.K. Classes Backend — AWS EC2 (Mumbai) + Redis Migration Guide

Move the backend off Render (eliminating cold starts and sleeping background workers) onto an always-on **AWS EC2 Ubuntu 24.04** server in **Mumbai (`ap-south-1`)** with local **Redis**, **PM2**, **Nginx**, and free **HTTPS (Let's Encrypt)**.

---

## Step 1: Launch EC2 Instance (Mumbai `ap-south-1`)

1. Open **AWS Console → EC2 → Region: Asia Pacific (Mumbai) `ap-south-1`**.
2. Click **Launch Instance**:
   - **Name:** `yk-classes-backend`
   - **OS / AMI:** **Ubuntu Server 24.04 LTS (64-bit x86)**
   - **Instance Type:** `t3.micro` (Free Tier eligible, 1 GB RAM — our bootstrap script adds 2 GB swap) or `t3.small` (2 GB RAM)
   - **Key Pair:** Create/download `.pem` key (e.g. `yk-classes-ec2.pem`)
   - **Security Group (Inbound Rules):**
     - `SSH (22)` → Your IP (or Anywhere while setting up)
     - `HTTP (80)` → Anywhere (`0.0.0.0/0`, `::/0`)
     - `HTTPS (443)` → Anywhere (`0.0.0.0/0`, `::/0`)
     - **Do NOT open ports `5001` or `6379`** — Express and Redis stay strictly on `127.0.0.1`!
   - **Storage:** `16 GB gp3` (or `20 GB gp3`, within 30 GB Free Tier)
3. **Allocate an Elastic IP** (EC2 → Elastic IPs → Allocate → Associate with `yk-classes-backend`) so the public IP never changes on reboot.
4. *(Recommended)* Set an **AWS Billing Alarm** (Billing → Budgets → Zero-spend / $10 monthly budget alert).

---

## Step 2: Point DNS (`api.ykclasses.in`)

In your domain DNS provider (where `ykclasses.in` is managed), add an **A Record**:
- **Type:** `A`
- **Host / Name:** `api`
- **Value:** `<YOUR_EC2_ELASTIC_IP>`
- **TTL:** Auto / 300s

---

## Step 3: Connect via SSH & Run Bootstrap Script

```bash
ssh -i yk-classes-ec2.pem ubuntu@<YOUR_EC2_ELASTIC_IP>

# Clone the monorepo
git clone https://github.com/krishnaxkant/YK-CLASSES.git
cd "YK-CLASSES/Y.K. Classes Backend"

# Run one-time setup (Swap + Node 22 + PM2 + Redis + Nginx + Certbot + UFW)
sudo bash deploy/ec2-bootstrap.sh
```

Verify Redis is running locally:
```bash
redis-cli ping
# Expected output: PONG
```

---

## Step 4: Configure `.env` & Start Backend

Create `.env` inside `~/YK-CLASSES/Y.K. Classes Backend/.env` (copy your existing secrets from Render Dashboard → Environment):

```bash
cp .env.example .env
nano .env
```

Make sure these key values are set in `.env`:
```env
PORT=5001
REDIS_URL=redis://127.0.0.1:6379
CORS_ORIGINS=https://ykclasses.in,https://www.ykclasses.in,https://portal.ykclasses.in
PORTAL_URL=https://portal.ykclasses.in
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
RAZORPAY_KEY_ID=...
RAZORPAY_KEY_SECRET=...
GMAIL_USER=...
GMAIL_APP_PASSWORD=...
# Optional Twilio SMS / WhatsApp vars if configured on Render
```

Now deploy & start via PM2:
```bash
bash deploy/ec2-deploy.sh
```

Check `/api/health` output — you should see `"redis":{"enabled":true,"connected":true}`!  
You can also verify Redis cache hits immediately:
```bash
curl -i http://127.0.0.1:5001/api/public/reviews | grep -i x-cache
# 1st request: X-Cache: MISS
# 2nd request: X-Cache: HIT
```

---

## Step 5: Configure Nginx + Free HTTPS SSL

```bash
sudo cp deploy/nginx-api.conf /etc/nginx/sites-available/yk-classes-api
sudo ln -sf /etc/nginx/sites-available/yk-classes-api /etc/nginx/sites-enabled/yk-classes-api
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

# Issue free Let's Encrypt SSL certificate (once api.ykclasses.in DNS resolves)
sudo certbot --nginx -d api.ykclasses.in
```

Test HTTPS from your browser or terminal:
```bash
curl https://api.ykclasses.in/api/health
curl https://api.ykclasses.in/api/test-supabase
```

---

## Step 6: Cut Over from Render to AWS EC2 (Zero Downtime)

1. **Vercel — Website (`yk-classes-website`):**
   - Settings → Environment Variables → update `VITE_BACKEND_URL` to `https://api.ykclasses.in` → Redeploy.
2. **Vercel — Unified Portal (`portal.ykclasses.in`):**
   - Settings → Environment Variables → update `VITE_BACKEND_URL` to `https://api.ykclasses.in` → Redeploy.
3. **Razorpay Dashboard (if webhook configured):**
   - Settings → Webhooks → update endpoint URL to `https://api.ykclasses.in/api/acst/razorpay-webhook`.
4. Test Website (`https://ykclasses.in/reviews`, `/fees`, `/yksat`) and Portal (`https://portal.ykclasses.in`) to confirm all API calls hit `api.ykclasses.in`.
5. **Turn off Render:** Go to Render Dashboard → your backend service → **Settings → Suspend Service** (keep it suspended for a couple of days as backup, then Delete).

---

## Future Backend Updates

Whenever you push backend changes to GitHub `main`:
```bash
ssh -i yk-classes-ec2.pem ubuntu@<YOUR_EC2_ELASTIC_IP>
cd "YK-CLASSES/Y.K. Classes Backend"
bash deploy/ec2-deploy.sh
```

Useful monitoring commands on EC2:
```bash
pm2 status
pm2 logs yk-classes-backend --lines 100
redis-cli info stats | grep keyspace
```
