# Y.K. Classes — Phase 1 Foundation Patch

This patch adds the initial Supabase database schema and safe client helpers. It does not replace existing website pages or change the working enquiry form.

## Files in this patch

- `supabase/migrations/202611050001_initial_schema.sql` — core schema, seed class/course catalogue, role trigger, roll-number allocator, and RLS policies.
- `src/lib/supabaseClient.js` — browser-safe Supabase client (publishable key only).
- `shared/supabaseAdmin.js` — server-only Supabase admin client (secret/service-role key only).
- `.env.supabase.example` — Supabase environment-variable names.
- `SCHEMA-OVERVIEW.md` — table map and security decisions.

## Step 1 — Create a Supabase project

1. Open https://supabase.com/ and create a new project for Y.K. Classes.
2. Keep the database password in a password manager. Do not send it in chat.
3. Open Project Settings → API (or the project's Connect panel) and copy the Project URL and publishable key.
4. Keep the secret/service-role key server-side only.

## Step 2 — Apply the migration

1. Open the Supabase project → SQL Editor → New query.
2. Open `supabase/migrations/202611050001_initial_schema.sql` from this patch.
3. Copy the complete SQL into the editor and run it once.
4. Confirm the tables appear in Table Editor.

Do not run the migration repeatedly in a partially-created project. If it reports an error, stop and share the complete error; do not run random fragments or drop tables.

## Step 3 — Copy only the new helper files

Merge the patch contents into the existing `yk-classes` project, preserving the folder paths:

- `src/lib/supabaseClient.js`
- `shared/supabaseAdmin.js`
- `supabase/migrations/202611050001_initial_schema.sql`
- `SCHEMA-OVERVIEW.md`

Do not replace `Home.jsx`, `App.jsx`, `App.css`, `server.js`, `package.json`, `package-lock.json`, `.env`, or the Razorpay/enquiry routes with files from this patch. This is an additive Phase 1 patch.

## Step 4 — Install the Supabase client library

From the existing project root:

```bash
npm install @supabase/supabase-js
```

This updates both `package.json` and `package-lock.json` correctly.

## Step 5 — Add Supabase variables to the EXISTING `.env`

Keep all current Gmail/enquiry/payment variables. Append these values to the same `.env` file:

```env
VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY
SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_SECRET_KEY=YOUR_SECRET_OR_LEGACY_SERVICE_ROLE_KEY
```

Use the exact values from your Supabase project. Never put `SUPABASE_SECRET_KEY` or a legacy `service_role` key in a variable beginning with `VITE_`. Never commit `.env` to GitHub.

## Step 6 — Restart and verify existing website

```bash
npm run lint
npm run build
npm run dev
```

The helper files are not imported into current screens yet, so existing public pages and the enquiry form should behave as before. This phase prepares the database foundation; dashboard login and data-writing APIs are implemented in subsequent phases.

## First admin account

Do not allow public sign-up to choose a role. After the schema is installed, create the institute owner's Auth user through the Supabase Dashboard. The trigger creates a profile with the safe default role `student`. Then, from the Supabase SQL Editor, promote only that known user:

```sql
update public.profiles
set role = 'admin'
where id = 'PASTE_THE_AUTH_USER_UUID_HERE';
```

Check the UUID carefully before running this statement. Never expose the service/secret key in the browser.

## Current phase boundary

The schema is now prepared, but Phase 1 is not a finished live portal. We still need the actual Supabase project URL/keys configured, migration executed and checks passed. Phase 2 will implement server-side admission/payment confirmation and account creation; Phase 3 will implement role-based login and dashboards.

## ACST lifecycle, annual history and results (2026-11-15)

Apply the two new migrations in this exact order after the existing migrations:

1. `supabase/migrations/202611150001_acst_completion_annual_archives.sql`
2. `supabase/migrations/202611150002_acst_result_publishing.sql`

These are additive changes. Completed seating assignments are copied into a private history table, while their original rows remain as audit references for existing notification records and result publishing. The Admin Portal hides completed sessions from active Exam & Sitting Management and displays them in a completed-session history table. A backend worker checks for expired published sessions and ACST annual rollover snapshots every 15 minutes. The first day of the ACST year is 1 April; the period runs through 31 March.

Set `PUBLIC_SITE_URL` in the backend environment to the public website origin (for example, `https://your-production-domain.example`) before publishing any ACST result. This value is used to create result URLs in student/guardian notifications. Keep the existing `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, Gmail SMTP and other environment variables unchanged.

The seating PDF is generated in the Admin Portal and automatically downloaded in the browser after the seating publication API returns success. Browser download settings may still ask where to save the file.

The result publishing API queues email, SMS and WhatsApp outbox rows with per-channel contact deduplication. The existing email dispatcher sends `result_published` emails. This project ZIP does not contain SMS or WhatsApp provider credentials/dispatchers, so those outbox rows remain queued until a provider integration is configured; do not treat those two channels as delivered yet.

The public result lookup checks the application number and date of birth together before disclosing a result or a wrong-phase message. It only returns a result after it has been published for the session selected by the student.
