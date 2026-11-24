# Y.K. Classes — Unified Portal Deployment

## Required behaviour

Deploy exactly one portal frontend at `https://portal.ykclasses.in`.

- `https://portal.ykclasses.in/` — one shared login screen.
- Admin / Student / Staff are tabs on that same screen. Changing a tab does not change the URL and does not load an iframe or another website.
- Admin tab shows Email + Password.
- Student tab shows Roll Number + DOB (DDMMYYYY).
- Staff tab shows Email + Password.
- The form slides horizontally when the selected tab changes.
- After successful authentication, the same single-page app reveals the dashboard with a blur-to-clear animation and updates the path without a full-page reload:
  - `/admin`
  - `/student`
  - `/staff`

The resulting dashboard addresses are `https://portal.ykclasses.in/admin`, `https://portal.ykclasses.in/student`, and `https://portal.ykclasses.in/staff`. They are paths on one host, not separate subdomains or separate frontend deployments.

## Deploy

1. Use the `Y.K. Classes Portal/admin-portal` directory as the only Vercel frontend project root for `portal.ykclasses.in`.
2. Build command: `npm run build`.
3. Output directory: `dist`.
4. Keep `vercel.json`; it rewrites direct dashboard-route visits and refreshes to the SPA entry point.
5. Set the frontend environment variables in the Vercel project:
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_PUBLISHABLE_KEY` (or the currently supported anon-key variable)
   - `VITE_BACKEND_URL`
6. Attach `portal.ykclasses.in` to this one Vercel project.
7. In the backend environment, include `https://portal.ykclasses.in` in `CORS_ORIGINS` (alongside any origins still needed for local development or the public website).

Do not deploy `student-portal` or `staff-portal` as separate login websites for this unified flow. Their authenticated dashboard components are bundled under `admin-portal/src/role-portals/` and run in the same app/origin.

## Important

- Preserve the existing `.env` files. The ZIP does not include local secrets.
- No SQL migration is needed for this UI/navigation change. The Student DOB login API and RPC must already be deployed; the user has separately applied the DOB-login migration set.
- This change does not alter student, staff, fee, attendance, or admission records.
