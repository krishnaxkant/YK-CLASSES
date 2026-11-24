# Y.K. Classes Unified Portal

This is the **only frontend deployment** for `portal.ykclasses.in`. Admin, Student and Staff sign-in stay on one page and switch forms with a horizontal animation. After a successful sign-in, the dashboard opens inside the same SPA at `/admin`, `/student` or `/staff`; no portal login is embedded in another portal.

## Local setup

1. Copy `.env.example` to `.env` and set the shared Supabase URL, publishable key and backend URL.
2. Run `npm install`.
3. Run `npm run dev`.
4. Open `http://localhost:5174`.

The Admin app also hosts the Student and Staff dashboard components under `src/role-portals/`. Do not deploy the old `student-portal` or `staff-portal` directories as separate websites.

## Production deployment

Deploy this `admin-portal` directory as one Vercel project and attach `portal.ykclasses.in`. Set the same three environment variables from `.env.example`. `vercel.json` rewrites `/admin`, `/student` and `/staff` refreshes to the SPA entry point.

## Routes

- `/` — one shared Admin / Student / Staff login page
- `/admin` — Admin dashboard
- `/student` — Student dashboard
- `/staff` — Staff dashboard

The form switch does not change the URL. The route changes only after a role has successfully authenticated. Dashboard APIs retain their existing server-side role checks.
