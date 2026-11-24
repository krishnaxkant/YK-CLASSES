import 'dotenv/config';
import { getSupabaseAdmin } from './shared/supabaseAdmin.js';

const supabase = getSupabaseAdmin();

async function checkRpc(name, params = {}) {
  const { data, error } = await supabase.rpc(name, params);
  if (!error) return { status: 'OK', details: 'Executed successfully' };
  // If error is about missing function, it means it doesn't exist
  if (error.message.includes('Could not find the function') || error.message.includes('function') && error.message.includes('does not exist')) {
    return { status: 'MISSING', details: error.message };
  }
  // If error is about invalid input / missing params / permissions, the function exists!
  return { status: 'EXISTS', details: error.message };
}

async function checkTable(tableName, selectCol = '*') {
  const { data, error } = await supabase.from(tableName).select(selectCol).limit(1);
  if (!error) return { status: 'OK', details: 'Table and column exist' };
  if (error.message.includes('Could not find the table') || error.message.includes('relation') && error.message.includes('does not exist')) {
    return { status: 'MISSING', details: error.message };
  }
  if (error.message.includes('column') && error.message.includes('does not exist') || error.message.includes('Could not find the') && error.message.includes('column')) {
    return { status: 'MISSING_COLUMN', details: error.message };
  }
  return { status: 'EXISTS', details: error.message };
}

async function run() {
  const tests = [
    { migration: '202611050001_initial_schema.sql', check: () => checkTable('profiles') },
    { migration: '202611060001_acst_scholarship.sql', check: () => checkTable('acst_coupons') },
    { migration: '202611060002_acst_registration_rpc.sql', check: () => checkRpc('submit_acst_registration') },
    { migration: '202611060003_batch_calendar_and_acst_target.sql', check: () => checkTable('batches', 'calendar_data') },
    { migration: '202611070001_acst_coupon_pricing.sql', check: () => checkTable('acst_coupons', 'discount_paise') },
    { migration: '202611070002_acst_razorpay_checkout.sql', check: () => checkRpc('create_acst_razorpay_order') },
    { migration: '202611080002_acst_coupon_management_api.sql', check: () => checkRpc('admin_list_acst_coupons') },
    { migration: '202611110001_regular_weekend_fee_plans.sql', check: () => checkTable('fee_plans', 'batch_type') },
    { migration: '202611120001_acst_scholarship_slab_activation.sql', check: () => checkTable('scholarship_slabs') },
    { migration: '202611120003_public_acst_scholarship.sql', check: () => checkRpc('get_public_scholarship_slabs') },
    { migration: '202611140002_admin_fee_management_report.sql', check: () => checkRpc('admin_get_fee_management_report') },
    { migration: '202611140007_acst_registration_confirmation.sql', check: () => checkRpc('get_acst_registration_confirmation') },
    { migration: '202611150002_acst_result_publishing.sql', check: () => checkRpc('admin_list_acst_result_sessions') },
    { migration: '202611150004_admin_results_and_cash_collection.sql', check: () => checkRpc('admin_mark_installment_cash_paid') },
    { migration: '202611150005_fee_due_status_and_overdue_list.sql', check: () => checkRpc('admin_list_overdue_fee_installments') },
    { migration: '202611150007_student_portal_secure_login.sql', check: () => checkRpc('student_portal_request_otp') },
    { migration: '202611150008_admission_bundle_payment_type.sql', check: () => checkTable('admission_payments', 'payment_type') },
    { migration: '202611150009_admin_admission_transactions.sql', check: () => checkRpc('admin_list_admission_transactions') },
    { migration: '202611150010_admission_retry_fk_and_portal_entry_fix.sql', check: () => checkRpc('student_portal_get_dashboard') },
    { migration: '202611160001_acst_result_selected_batch_fee_options.sql', check: () => checkRpc('admin_get_acst_result_by_application_number') },
    { migration: '202611160002_admin_student_private_details_rpc.sql', check: () => checkRpc('admin_get_student_private_details') },
    { migration: '202611160003_admin_teacher_private_details_rpc.sql', check: () => checkRpc('admin_get_teacher_private_details') },
    { migration: '202611160004_student_dob_login.sql', check: () => checkRpc('student_portal_login_with_dob') },
    { migration: '202611160005_careers_resumes.sql', check: () => checkTable('career_applications') },
    { migration: '202611160006_student_dob_login_only.sql', check: () => checkRpc('student_portal_login_dob_only') },
    { migration: '202611170001_student_lifecycle_and_promotion_review.sql', check: () => checkTable('student_promotions') },
    { migration: '202611170003_career_resumes_actions.sql', check: () => checkRpc('admin_update_career_application_status') },
    { migration: '202611180002_admin_student_promotion_and_fees.sql', check: () => checkRpc('admin_promote_student') },
    { migration: '202611190001_fee_receipts_bulk_cash_and_email.sql', check: () => checkRpc('admin_bulk_record_cash_payments') },
    { migration: '202611200001_teacher_management_and_staff_portal.sql', check: () => checkTable('teachers') },
    { migration: '202611210001_timetable_teacher_class_assignments.sql', check: () => checkTable('timetables') },
    { migration: '202611220001_attendance_and_student_notifications.sql', check: () => checkTable('student_attendance') },
    { migration: '202611230001_student_reviews_and_complaints.sql', check: () => checkTable('student_reviews') },
    { migration: '202611240001_faculty_meetings_and_fee_audit.sql', check: () => checkTable('faculty_meetings') },
    { migration: '202611250001_master_enhancements.sql', check: () => checkRpc('admin_get_master_enhancements') },
    { migration: '202611250002_fix_dob_login_for_fees_only.sql', check: () => checkRpc('student_portal_login_dob_fees_only') },
    { migration: '202611270001_attendance_correction_audit.sql', check: () => checkTable('attendance_correction_audits') },
    { migration: '202611280001_career_resumes_subject.sql', check: () => checkTable('career_applications', 'subject') },
    { migration: '202611290001_fix_acst_result_publish_seat_assignment_fk.sql', check: () => checkRpc('admin_unlock_acst_session_results') },
  ];

  console.log('Testing migrations in database...\n');
  for (const t of tests) {
    try {
      const res = await t.check();
      const mark = (res.status === 'OK' || res.status === 'EXISTS') ? '✅ RUN' : '❌ NOT RUN';
      console.log(`${mark} | ${t.migration.padEnd(65)} | ${res.status} (${res.details?.slice(0, 50)})`);
    } catch (e) {
      console.log(`❌ NOT RUN | ${t.migration.padEnd(65)} | ERROR: ${e.message?.slice(0, 50)}`);
    }
  }
}

run().catch(console.error);
