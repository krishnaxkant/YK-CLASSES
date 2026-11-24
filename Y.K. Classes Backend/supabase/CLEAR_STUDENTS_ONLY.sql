-- =============================================================================
-- Y.K. CLASSES — CLEAR ALL STUDENT RECORDS ONLY (SAFE & ERROR-FREE)
-- =============================================================================
-- WHAT THIS CLEARS:
--   ✓ All Students, Roll Numbers, Logins & Private Details
--   ✓ All Student Enrollments, Fee Summaries, Installments, Receipts & Payments
--   ✓ All Admission Applications & Admission Intents
--   ✓ All Student Attendance Records, Audits & Notifications
--   ✓ All Student Complaints, Reviews & Lifecycle Events
--   ✓ Resets Roll Number Counters to start fresh at 0001
--   ✓ Deletes Student Auth accounts from auth.users & profiles
--
-- WHAT IS 100% PRESERVED & UNTOUCHED:
--   ✓ All Admin accounts & credentials
--   ✓ All Teachers / Faculty records, details & logins
--   ✓ All Courses, Classes, Batches & Fee Plan definitions
--   ✓ All Building Layout Designer data (Floors, Rooms, Columns, Seats)
--   ✓ All ACST / YKSAT Master configurations
-- =============================================================================

BEGIN;

DO $$
DECLARE
    tbl text;
    tbls text[] := ARRAY[
        -- A. Notifications & Outboxes for students
        'public.class_assignment_notification_outbox',
        'public.attendance_notification_outbox',
        'public.fee_receipt_email_outbox',
        'public.student_notifications',

        -- B. Attendance & Audits
        'public.attendance_record_audit',
        'public.attendance_records',
        'public.attendance_sessions',

        -- C. Student Events, Complaints & Reviews
        'public.student_lifecycle_events',
        'public.student_promotion_requests',
        'public.student_complaints',
        'public.reviews',

        -- D. Fees, Payments, Receipts & Installments
        'public.fee_receipts',
        'public.fee_audit_events',
        'public.payments',
        'public.fee_installments',
        'public.enrollment_fee_summaries',

        -- E. Admission Intents, Enrollments & Applications
        'private.admin_admission_intents',
        'public.enrollments',
        'public.admission_applications',

        -- F. Student Private Details & Logins (Safe check)
        'private.student_login_challenges',
        'private.student_login_lookup',
        'private.student_private_details',

        -- G. Students Table & Roll Number Counters
        'public.students',
        'private.roll_number_counters'
    ];
BEGIN
    FOREACH tbl IN ARRAY tbls LOOP
        BEGIN
            EXECUTE 'TRUNCATE TABLE ' || tbl || ' CASCADE';
            RAISE NOTICE 'Cleaned: %', tbl;
        EXCEPTION
            WHEN undefined_table THEN
                RAISE NOTICE 'Skipping non-existent table: %', tbl;
            WHEN OTHERS THEN
                RAISE NOTICE 'Notice on %: %', tbl, SQLERRM;
        END;
    END LOOP;
END $$;

-- Delete Student Auth accounts from auth.users (leaves admin & teacher auth 100% intact)
DO $$
DECLARE
    v_count int := 0;
BEGIN
    DELETE FROM auth.users
    WHERE id IN (
        SELECT id FROM public.profiles WHERE role = 'student'
    );
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RAISE NOTICE 'Deleted % student auth accounts.', v_count;

    -- Clean student profiles (admin & teacher profiles stay 100% intact)
    DELETE FROM public.profiles WHERE role = 'student';
END $$;

COMMIT;

-- Final Verification Summary:
SELECT 'Students Remaining' AS item, COUNT(*) AS count FROM public.students
UNION ALL
SELECT 'Enrollments Remaining', COUNT(*) FROM public.enrollments
UNION ALL
SELECT 'Admission Apps Remaining', COUNT(*) FROM public.admission_applications
UNION ALL
SELECT 'Student Profiles Remaining', COUNT(*) FROM public.profiles WHERE role = 'student'
UNION ALL
SELECT 'Admin Profiles Preserved', COUNT(*) FROM public.profiles WHERE role = 'admin'
UNION ALL
SELECT 'Teacher Profiles Preserved', COUNT(*) FROM public.profiles WHERE role = 'teacher';
