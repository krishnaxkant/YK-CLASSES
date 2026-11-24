# Unified portal routes

All sign-in and dashboard views belong to one Vite application deployed at `https://portal.ykclasses.in`.

- `https://portal.ykclasses.in/` — one shared login screen with Admin, Student, and Staff tabs. Switching tabs slides the form horizontally; the URL does not change.
- Admin: Email + Password.
- Student: Roll Number + DOB (DDMMYYYY).
- Staff: Email + Password.
- `https://portal.ykclasses.in/admin` — Admin dashboard after Admin authentication.
- `https://portal.ykclasses.in/student` — Student dashboard after Roll Number + DOB authentication.
- `https://portal.ykclasses.in/staff` — Staff dashboard after Staff authentication.

Only after successful authentication does the app update the path (without a full-page reload). The login screen blurs during the transition and the selected dashboard reveals from blur to clear. The three dashboards are rendered by the same React app on the same origin; no login page is embedded with an iframe and no separate portal login websites are used.

Deploy only `admin-portal` as the portal frontend. Use one shared `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and `VITE_BACKEND_URL`. Add `https://portal.ykclasses.in` to the backend's `CORS_ORIGINS`. `vercel.json` rewrites `/admin`, `/student`, and `/staff` direct visits/refreshes to the SPA entry point.
