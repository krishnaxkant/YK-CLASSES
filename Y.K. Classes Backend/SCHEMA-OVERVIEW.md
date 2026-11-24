# Y.K. Classes — Phase 1 database design

## Decisions captured

- Admission becomes automatic only after the backend verifies a captured registration payment.
- Roll number format: `YK{YY}-{CLASS}-{SEQUENCE}`, e.g. `YK26-11-0043`.
- One active course/batch enrollment per student.
- Staff accounts are teachers. Admin remains a separate privileged role for institute management.
- Student login will accept roll number + password through a server-side login endpoint. DOB is not used as a permanent password.

## Main data areas

- `profiles`: Supabase Auth identity + application role (`admin`, `teacher`, `student`).
- `students`, `teachers`: role-specific profile data. DOB, email and guardian contacts are in `private.student_private_details`.
- `classes`, `courses`, `academic_years`, `fee_plans`, `fee_plan_installment_templates`: course catalogue and institute-configured fee plan data.
- `admission_applications`: online admission form submissions and their payment/enrollment state.
- `enrollments`, `batches`: one active program/batch per student.
- `fee_installments`, `payments`: installment schedule and verified payment history. Amounts are stored in paise to avoid decimal rounding.
- `attendance_sessions`, `attendance_records`, `timetable_entries`: staff-managed academic operations.
- `reviews`: student-submitted reviews; only approved reviews are publicly readable.
- `private.roll_number_counters`: concurrency-safe roll number sequence, callable by service role only.
- `private.student_login_lookup`: server-only mapping from roll number to Supabase Auth email for future roll-number login.

## Important security rules

- All exposed public tables have RLS enabled.
- Browser client uses only the Supabase publishable key.
- Service/secret key is server-only and bypasses RLS. Never add it to a `VITE_` variable or React source.
- Admission and private student detail rows are created/read by trusted server code only.
- New Auth users receive the `student` role by a database trigger; user-supplied metadata cannot make someone an admin.
- Create the first admin manually and protect the admin account with a strong password + MFA where practical.
- `private` schema must not be added to Supabase's exposed API schemas.

## Not enabled yet

The migration does not create live fee amounts, student accounts, teacher accounts, batches, or actual admissions. Those are institute-specific and must be entered/created after verifying the official information. Payment webhook/order handling and automatic student account creation are Phase 2 integration work.


## 2026-11-15 additive updates

- Student Portal login uses the server-side roll-number + DDMMYYYY DOB RPC. The legacy email OTP challenge table and RPCs are retired by migration `202611160006_student_dob_login_only.sql`.
- `public.payments` now supports `gateway = 'cash'` for admin-recorded cash receipts, with `collected_by` and `receipt_note` audit fields. Existing Razorpay rows remain unchanged.
- New service-only RPCs: `admin_get_acst_result_by_application_number`, `admin_get_acst_admission_preview`, `admin_mark_installment_cash_paid`, `api_create_student_login_challenge`, `api_verify_student_login_challenge`, and `api_complete_student_installment_payment`.
- Public ACST result RPC execution is revoked. Admin result APIs use the server's service-role client and verify the active admin identity.

- `private.admin_admission_intents` stores admin-only, short-lived admission preparation data before cash confirmation or Razorpay capture. It is not exposed to browser clients.
- `public.payments.purpose = 'admission_bundle'` records one first-admission checkout with `registration_component_paise` and `installment_component_paise`; the same row references the admission application and first fee installment.
- `public.enrollment_fee_summaries.discount_source` distinguishes immutable `acst_award`, admin-approved `admin_manual`, and `none`; manual discounts retain `manual_scholarship_granted_by`.
