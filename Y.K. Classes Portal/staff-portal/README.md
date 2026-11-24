# Y.K. Classes Staff Portal

This is a separate Vite + React application. It is not embedded in the public website or Student Portal.

## Local setup

1. Copy `.env.example` to `.env`.
2. Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_BACKEND_URL` using the same Supabase project and backend used by the Admin Portal.
3. Never put the Supabase service-role key or Razorpay secret in this app.
4. Run `npm install`.
5. Run `npm run dev`.

Faculty sign in with the email and initial password created by Admin → Faculty Management. The backend checks that both the profile role and teacher record are active. Deactivated faculty cannot load the Staff Portal dashboard.

The current dashboard is the secure login/profile foundation. Today's class assignments, attendance, meetings and notifications are added in later phases.
