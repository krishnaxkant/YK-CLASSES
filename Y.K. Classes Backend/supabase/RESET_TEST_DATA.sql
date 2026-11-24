-- =============================================================================
-- Y.K. CLASSES — COMPLETE SYSTEM REFRESH & TOTAL CLEANUP SCRIPT
-- =============================================================================
-- WHAT THIS CLEARS (ALL MOCK / TEST DATA):
--   ✓ All ACST Sessions, Registrations, Seating, Results & Scholarship Awards
--   ✓ All Building Layout Designer data (Floors, Rooms, Columns, Benches & Seats)
--   ✓ All Students, Guardian details, Enrollments, Fee Records & Payments
--   ✓ All Faculty / Teachers, Staff details, Meetings & Class Timetables
--   ✓ All Attendance records, Audits, Outbox Notifications & Reviews
--   ✓ Roll number counters (fresh sequence starting at 0001)
--   ✓ All Student & Teacher Auth accounts from auth.users & public.profiles
--
-- WHAT IS 100% PRESERVED & INTACT:
--   ✓ All Admin accounts & credentials (public.profiles WHERE role = 'admin')
--   ✓ All Courses (NEET, JEE, Foundation, etc.)
--   ✓ All Classes (Class 9, 10, 11, 12, Dropper, etc.)
--   ✓ All Batches (Batch definitions preserved, teacher assigned reset to unassigned)
--   ✓ All Fee Plans & Fee Installment Templates
--   ✓ All Admission & System Settings
--   ✓ All Scholarship Policies, Slabs & ACST Coupons
--   ✓ All Database Schema, Tables, RPC Functions, Triggers, Views & RLS Policies
-- =============================================================================

BEGIN;

-- Step 1: Disconnect any assigned teachers from batches so batches stay intact
UPDATE public.batches SET teacher_id = NULL;

-- Step 2: Safely truncate all transactional, outbox, academic, building & test tables
DO $$
DECLARE
    tbl text;
    tbls text[] := ARRAY[
        -- A. Outboxes & Notifications (Cleared first to eliminate FK restrict constraints)
        'public.class_assignment_notification_outbox',
        'public.attendance_notification_outbox',
        'public.fee_receipt_email_outbox',
        'public.faculty_meeting_notification_outbox',
        'public.student_notifications',
        'public.teacher_notifications',
        'private.acst_notification_outbox',

        -- B. Building Layout Designer (Seats, Benches, Columns, Locations/Rooms, Floors)
        'private.acst_exam_seats',
        'private.acst_exam_benches',
        'private.acst_exam_columns',
        'private.acst_exam_seat_assignment_history',
        'private.acst_exam_seat_assignments',
        'private.acst_exam_locations',
        'private.acst_exam_floors',

        -- C. ACST Test Suite
        'private.acst_result_access_challenges',
        'private.acst_results',
        'private.scholarship_awards',
        'private.acst_annual_history',
        'private.acst_exam_sessions',
        'private.acst_applicant_details',
        'private.acst_applications',
        'private.acst_payment_events',
        'private.acst_payment_orders',
        'private.admission_interests',
        'private.admin_admission_intents',

        -- D. Academics, Attendance, Timetables, Meetings & Reviews
        'public.attendance_record_audit',
        'public.attendance_records',
        'public.attendance_sessions',
        'public.timetable_entries',
        'public.faculty_meeting_attendees',
        'public.faculty_meetings',
        'public.student_lifecycle_events',
        'public.student_promotion_requests',
        'public.student_complaints',
        'public.reviews',

        -- E. Fees, Installments, Payments & Enrollments
        'public.fee_receipts',
        'public.fee_audit_events',
        'public.payments',
        'public.fee_installments',
        'public.enrollment_fee_summaries',
        'public.enrollments',
        'public.admission_applications',

        -- F. Student & Teacher Private Details & Logins
        'private.student_login_challenges',
        'private.student_login_lookup',
        'private.student_private_details',
        'private.teacher_private_details',
        'public.teacher_lifecycle_events',

        -- G. Careers & Audit Logs
        'public.career_resumes',
        'private.audit_logs',

        -- H. Roll Number Counters (Resets table so next sequence starts at 0001)
        'private.roll_number_counters'
    ];
BEGIN
    FOREACH tbl IN ARRAY tbls LOOP
        BEGIN
            EXECUTE 'TRUNCATE TABLE ' || tbl || ' CASCADE';
            RAISE NOTICE 'Truncated: %', tbl;
        EXCEPTION
            WHEN undefined_table THEN
                RAISE NOTICE 'Skipping (not present): %', tbl;
            WHEN OTHERS THEN
                RAISE NOTICE 'Notice on %: %', tbl, SQLERRM;
        END;
    END LOOP;
END $$;

-- Step 3: Remove all student and teacher records
DELETE FROM public.students;
DELETE FROM public.teachers;

-- Step 4: Delete Auth accounts for students and teachers (Preserves Admin accounts only)
DO $$
DECLARE
    v_deleted_count int := 0;
BEGIN
    DELETE FROM auth.users
    WHERE id IN (
        SELECT id FROM public.profiles WHERE role IN ('student', 'teacher')
    );
    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
    RAISE NOTICE 'Deleted % test student and teacher auth accounts.', v_deleted_count;

    -- Clean any orphan profile records
    DELETE FROM public.profiles WHERE role IN ('student', 'teacher');
END $$;

COMMIT;

-- Final Verification Summary Query
SELECT 
    'public.profiles (Admin accounts preserved)' AS category, 
    COUNT(*) AS count 
FROM public.profiles 
WHERE role = 'admin'
UNION ALL
SELECT 'public.classes (Preserved)', COUNT(*) FROM public.classes
UNION ALL
SELECT 'public.courses (Preserved)', COUNT(*) FROM public.courses
UNION ALL
SELECT 'public.batches (Preserved)', COUNT(*) FROM public.batches
UNION ALL
SELECT 'public.fee_plans (Preserved)', COUNT(*) FROM public.fee_plans
UNION ALL
SELECT 'public.students (Remaining)', COUNT(*) FROM public.students
UNION ALL
SELECT 'public.teachers (Remaining)', COUNT(*) FROM public.teachers
UNION ALL
SELECT 'private.acst_exam_floors (Remaining)', COUNT(*) FROM private.acst_exam_floors
UNION ALL
SELECT 'private.acst_exam_locations (Remaining)', COUNT(*) FROM private.acst_exam_locations
UNION ALL
SELECT 'private.acst_applications (Remaining)', COUNT(*) FROM private.acst_applications
UNION ALL
SELECT 'private.acst_results (Remaining)', COUNT(*) FROM private.acst_results
UNION ALL
SELECT 'public.payments (Remaining)', COUNT(*) FROM public.payments;
