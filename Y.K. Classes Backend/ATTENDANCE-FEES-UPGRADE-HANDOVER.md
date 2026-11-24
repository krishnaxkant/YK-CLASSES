# Y.K. Classes – Attendance & Student Fees Upgrade Handover

## Changes in this update

### Teacher attendance
- Added class roster summary counts (total, present, absent, not marked).
- Added a bulk “Mark all present” action while retaining per-student Present/Absent controls.
- Added selected-state accessibility (`aria-pressed`) and student avatar initials.
- The attendance modal distinguishes first submission from an already-submitted session and offers “Save Changes” for corrections.
- Success feedback now explicitly says “Attendance Successfully Submitted!” or “Attendance Updated Successfully!” only after the backend RPC succeeds.
- Existing server-side timetable/teacher ownership checks and the `teacher_save_attendance` RPC are retained.

### Attendance audit history
- Added `attendance_record_audit`, with immutable submission/correction events.
- A trigger records the original submission and each status change, including previous/new status, actor and timestamp.
- Existing attendance rows are backfilled as original submission events without changing source attendance.
- Added admin-only API endpoints to list sessions and inspect a session's audit events.
- Added an Admin Portal “Attendance Audit” screen.

### Student fees
- Polished fee cards and installment rows toward the supplied dark charcoal Student Portal reference.
- Added total fees, total paid and total remaining values derived from the existing fee summary and installment/payment data.
- Added explicit overdue classification when an installment has a positive balance and its due date is before the current India-local date.
- Existing fee calculations, payment order creation, payment verification and gateway actions were not replaced.

## Database migration

Run this new migration after all migrations already present in the project:

`supabase/migrations/202611270001_attendance_correction_audit.sql`

It is non-destructive and does not reset or delete existing attendance. It creates an audit table, trigger, indexes, grants and a historical submission backfill.

## Verification performed

- Node syntax check passed for `Y.K. Classes Backend/server.js`.
- TypeScript JSX parser syntax checks passed for:
  - Admin Portal `src/App.jsx`
  - Admin Portal `src/AttendanceAudit.jsx`
  - `src/role-portals/StaffPortalApp.jsx`
  - `src/role-portals/StudentPortalApp.jsx`

## Verification not performed

A production Vite build could not be run in this environment: package installation (`npm ci`) did not complete before the execution timeout, and the project dependencies were not available locally. No claim is made that the production build passed.

Live Supabase migration execution, teacher/admin authorization against a real project, payment provider callbacks, and email/SMS/WhatsApp delivery require the user's configured Supabase and provider credentials and were not exercised here.

## Commands after extraction

Install dependencies and build each frontend separately:

```bash
cd "Y.K. Classes Website"
npm ci
npm run build

cd "../Y.K. Classes Portal/admin-portal"
npm ci
npm run build

cd "../staff-portal"
npm ci
npm run build

cd "../student-portal"
npm ci
npm run build
```

Backend:

```bash
cd "../../Y.K. Classes Backend"
npm ci
npm start
```

Keep real `.env` files and provider credentials out of the ZIP. Use the supplied `.env.example` files as templates.
