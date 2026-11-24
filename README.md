# Y.K. Classes — Monorepo

Full-stack platform for **Y.K. Classes (Palwal, Haryana)** — IIT-JEE, NEET, Board Exams & Foundation Coaching Institute.

## Repository Structure

| Directory | Description | Live URL | Deployment Root Directory |
| :--- | :--- | :--- | :--- |
| `Y.K. Classes Website/` | Public institute website (React + Vite), ACST/YKSAT showcase, courses, toppers & enquiry form | `https://ykclasses.in` | `Y.K. Classes Website` (Vercel) |
| `Y.K. Classes Portal/` | Unified Admin, Student & Staff Portal (`admin-portal` serves `/admin`, `/student`, `/staff`) | `https://portal.ykclasses.in` | `Y.K. Classes Portal/admin-portal` (Vercel) |
| `Y.K. Classes Backend/` | Node.js + Express API, Supabase migrations, Razorpay payments, attendance, fees & automated Email/SMS/WhatsApp workers | Backend API | `Y.K. Classes Backend` (Render / Railway) |

## Local Development

### 1. Backend
```bash
cd "Y.K. Classes Backend"
npm install
npm start
```

### 2. Unified Portal
```bash
cd "Y.K. Classes Portal/admin-portal"
npm install
npm run dev
```

### 3. Website
```bash
cd "Y.K. Classes Website"
npm install
npm run dev
```

## Security Note
All `.env`, `.env.local`, `node_modules/`, `dist/`, `.vercel/`, and local scratch files are excluded via `.gitignore`. Configure environment variables directly in your deployment provider dashboards (Vercel / Render / Supabase).
