# Y.K. Classes Student Portal

A separate React/Vite application. It does not share routes or UI with the public website or Admin Portal.

## Setup

1. Copy `.env.example` to `.env`.
2. Set `VITE_BACKEND_URL`, `VITE_SUPABASE_URL`, and `VITE_SUPABASE_ANON_KEY`.
3. Run `npm install` and `npm run dev`.
4. Add the Student Portal origin to the backend `CORS_ORIGINS` list before deployment.

## Sign-in security

Students enter their roll number and date of birth. The backend verifies those details against private student records, sends a one-time code to the registered student email, and then exchanges the verified challenge for a Supabase Auth magic-link session. DOB is not used as a permanent password. The Admin Portal admission finalization flow creates the matching Auth user, student row, private details, and `student_login_lookup` entry only after cash confirmation or verified Razorpay capture.

## Fee payments

The portal displays the student's fee snapshot, due dates, installment balances and recorded online/cash tuition payments. Online installment payments are created on the backend and marked paid only after Razorpay signature verification and an independent captured-payment check. Razorpay remains test-mode-only in the existing backend.
