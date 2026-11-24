import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  CreditCard,
  DollarSign,
  GraduationCap,
  Layers,
  Lock,
  Phone,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  User,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  X
} from "lucide-react";
import "./StudentsManagement.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const CLASS_LABELS = {
  "08": "Class 8th Foundation",
  "09": "Class 9th Foundation",
  "10": "Class 10th Foundation + Boards",
  "11": "Class 11th",
  "12": "Class 12th",
  DR: "Dropper"
};

const CLASS_FILTER_NAMES = {
  "08": "Class 8th Foundation",
  "09": "Class 9th Foundation",
  "10": "Class 10th Foundation",
  "11_jee": "Class 11th JEE",
  "11_neet": "Class 11th NEET",
  "12_jee": "Class 12th JEE",
  "12_neet": "Class 12th NEET",
  dr_jee: "Dropper JEE",
  dr_neet: "Dropper NEET",
};

function getStudentStream(student) {
  const latest = student?.enrollments?.[0];
  const name = String(latest?.course?.course_name || "").toLowerCase();
  const category = String(latest?.course?.category || "").toLowerCase();
  const code = String(latest?.course?.class_code || student?.class_code || "").toUpperCase();

  const isNeet = name.includes("neet") || category.includes("neet");

  if (code === "11") {
    return isNeet ? "11_neet" : "11_jee";
  }
  if (code === "12") {
    return isNeet ? "12_neet" : "12_jee";
  }
  if (code === "DR" || code === "DROPPER") {
    return isNeet ? "dr_neet" : "dr_jee";
  }
  return code || "08";
}

const NEXT_CLASS = { "08": "09", "09": "10", "10": "11", "11": "12", "12": "DR", DR: "DR" };
const money = (paise) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(Number(paise || 0) / 100);

async function request(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Request failed.");
  return result;
}

export default function StudentsManagement({ accessToken, showNotice }) {
  const [students, setStudents] = useState([]);
  const [requests, setRequests] = useState([]);
  const [catalog, setCatalog] = useState({ courses: [], batches: [], feePlans: [], academicYears: [] });
  const [completionRequest, setCompletionRequest] = useState(null);
  const [directPromotionStudent, setDirectPromotionStudent] = useState(null);
  const [courseId, setCourseId] = useState("");
  const [batchId, setBatchId] = useState("");
  const [feePlanId, setFeePlanId] = useState("");
  const [scholarshipPercentage, setScholarshipPercentage] = useState("0");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [query, setQuery] = useState("");
  const [admittedTab, setAdmittedTab] = useState("all"); // "all" | "new" | "already"
  const [filter, setFilter] = useState("active");
  const [selectedClassFilter, setSelectedClassFilter] = useState("");

  // Withdrawal and Refund Modal States
  const [withdrawalStudent, setWithdrawalStudent] = useState(null);
  const [withdrawalReason, setWithdrawalReason] = useState("");
  const [withdrawalRefundRupees, setWithdrawalRefundRupees] = useState("0");
  const [withdrawalPortalMode, setWithdrawalPortalMode] = useState("fees_only"); // "fees_only" | "closed"
  const [withdrawing, setWithdrawing] = useState(false);
  const [forceSplitView, setForceSplitView] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [studentData, requestData, catalogData] = await Promise.all([
        request("/api/admin/students", accessToken),
        request("/api/admin/student-promotion-requests", accessToken),
        request("/api/admin/admissions/catalog", accessToken),
      ]);
      setStudents(studentData.students || []);
      setRequests(requestData.requests || []);
      setCatalog({
        courses: catalogData.courses || [],
        batches: catalogData.batches || [],
        feePlans: catalogData.feePlans || [],
        academicYears: catalogData.academicYears || [],
      });
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setLoading(false);
    }
  }, [accessToken, showNotice]);

  useEffect(() => { refresh(); }, [refresh]);

  // Current Academic Year
  const currentAcademicYear = useMemo(() => {
    return catalog.academicYears.find((y) => y.is_current) || catalog.academicYears[0] || null;
  }, [catalog.academicYears]);

  // 1-Month Auto-Merge Logic: Split view is active within 30 days of session commencement
  const isInitialAdmissionWindow = useMemo(() => {
    if (!currentAcademicYear?.starts_on) return true;
    const start = new Date(currentAcademicYear.starts_on);
    if (isNaN(start.getTime())) return true;
    const now = new Date();
    const diffDays = (now - start) / (1000 * 60 * 60 * 24);
    // Active initial window: up to 30 days after session commencement
    return diffDays >= -60 && diffDays <= 30;
  }, [currentAcademicYear]);

  const showSplitCohort = isInitialAdmissionWindow || forceSplitView;

  // Active students count
  const activeStudents = useMemo(() => {
    return students.filter((x) => !x.withdrawn_at && x.is_active !== false && (x.portal_access_mode || "active") === "active");
  }, [students]);

  const activeStudentsCount = activeStudents.length;
  const withdrawnStudentsCount = useMemo(() => {
    return students.filter((x) => Boolean(x.withdrawn_at) || x.is_active === false || x.portal_access_mode === "fees_only" || x.portal_access_mode === "closed").length;
  }, [students]);

  // Class and stream-wise breakdown counts (Separating 11th JEE/NEET, 12th JEE/NEET, Dropper JEE/NEET)
  const classBreakdown = useMemo(() => {
    const counts = {
      "08": 0,
      "09": 0,
      "10": 0,
      "11_jee": 0,
      "11_neet": 0,
      "12_jee": 0,
      "12_neet": 0,
      dr_jee: 0,
      dr_neet: 0,
    };
    for (const student of activeStudents) {
      const stream = getStudentStream(student);
      if (counts[stream] !== undefined) {
        counts[stream]++;
      } else {
        counts[stream] = (counts[stream] || 0) + 1;
      }
    }
    return counts;
  }, [activeStudents]);

  // Categorize ACTIVE enrolled students into New Admissions vs Already Admitted
  const { newAdmissions, alreadyAdmitted } = useMemo(() => {
    const newAdm = [];
    const already = [];

    for (const student of activeStudents) {
      const latestEnrollment = student.enrollments?.[0];
      const isPromotion = latestEnrollment?.enrollment_source === "promotion" || (student.enrollments || []).length > 1;
      const isCurrentYear = latestEnrollment?.academic_year_id === currentAcademicYear?.id;

      if (!isPromotion && isCurrentYear) {
        newAdm.push(student);
      } else {
        already.push(student);
      }
    }

    return { newAdmissions: newAdm, alreadyAdmitted: already };
  }, [activeStudents, currentAcademicYear]);

  // Per-class cohort tabs state (allows switching All / New / Already admitted per class section)
  const [classCohortTabs, setClassCohortTabs] = useState({});
  const getClassCohortTab = (streamKey) => classCohortTabs[streamKey] || "all";
  const setClassCohortTab = (streamKey, tab) => setClassCohortTabs((prev) => ({ ...prev, [streamKey]: tab }));

  const STREAM_ORDER = useMemo(
    () => ["08", "09", "10", "11_jee", "11_neet", "12_jee", "12_neet", "dr_jee", "dr_neet"],
    []
  );

  // Determine which class cohort cards to render
  const visibleStreams = useMemo(() => {
    if (selectedClassFilter) {
      return [selectedClassFilter];
    }
    const streamsWithStudents = STREAM_ORDER.filter((streamKey) => (classBreakdown[streamKey] || 0) > 0);
    return streamsWithStudents.length > 0 ? streamsWithStudents : ["08", "09"];
  }, [selectedClassFilter, classBreakdown, STREAM_ORDER]);

  // Withdrawn / Inactive students list
  const withdrawnStudentsList = useMemo(() => {
    return students.filter((x) => Boolean(x.withdrawn_at) || x.is_active === false || x.portal_access_mode === "fees_only" || x.portal_access_mode === "closed");
  }, [students]);

  // Promotion handling
  const activePromotionStudent = directPromotionStudent || completionRequest;
  const targetClassCode = activePromotionStudent?.to_class_code || NEXT_CLASS[activePromotionStudent?.class_code] || "09";
  const promotionCourses = catalog.courses.filter((item) => item.class_code === targetClassCode && item.is_active);
  const promotionBatches = catalog.batches.filter((item) => item.course_id === courseId && item.is_active);
  const chosenBatch = promotionBatches.find((item) => item.id === batchId);
  const promotionFeePlans = catalog.feePlans.filter((item) => item.course_id === courseId && (!chosenBatch || (item.academic_year_id === chosenBatch.academic_year_id && item.batch_type === chosenBatch.batch_type)) && item.is_active);
  const chosenFeePlan = promotionFeePlans.find((item) => item.id === feePlanId);

  useEffect(() => {
    if (!activePromotionStudent) return;
    if (!promotionCourses.some((item) => item.id === courseId)) setCourseId(promotionCourses[0]?.id || "");
  }, [activePromotionStudent, catalog.courses, courseId]);

  useEffect(() => {
    if (!activePromotionStudent) return;
    if (!promotionBatches.some((item) => item.id === batchId)) setBatchId(promotionBatches[0]?.id || "");
  }, [activePromotionStudent, courseId, catalog.batches, batchId]);

  useEffect(() => {
    if (!activePromotionStudent) return;
    if (!promotionFeePlans.some((item) => item.id === feePlanId)) setFeePlanId(promotionFeePlans[0]?.id || "");
  }, [activePromotionStudent, courseId, batchId, catalog.feePlans, feePlanId]);

  function openDirectPromotion(student) {
    setDirectPromotionStudent(student);
    setCompletionRequest(null);
    setCourseId("");
    setBatchId("");
    setFeePlanId("");
    setScholarshipPercentage("0");
  }

  function openPromotionCompletion(item) {
    setCompletionRequest(item);
    setDirectPromotionStudent(null);
    setCourseId("");
    setBatchId("");
    setFeePlanId("");
    setScholarshipPercentage("0");
  }

  async function completePromotion() {
    if (!batchId || !feePlanId) {
      showNotice("Select an active course batch and matching fee plan.", "error");
      return;
    }
    const scholarship = Number(scholarshipPercentage);
    if (!Number.isFinite(scholarship) || scholarship < 0 || scholarship > 100) {
      showNotice("Scholarship must be between 0 and 100 percent.", "error");
      return;
    }

    const studentRecord = directPromotionStudent || completionRequest?.student;
    const studentName = directPromotionStudent?.profile?.full_name || completionRequest?.profile?.full_name || studentRecord?.roll_number || "this student";
    const registrationFee = Number(chosenFeePlan?.registration_fee_paise || 0);
    const tuitionFee = Number(chosenFeePlan?.tuition_fee_paise || 0);

    if (
      !window.confirm(`Confirm class promotion for ${studentName}?

New Class: ${CLASS_LABELS[targetClassCode] || targetClassCode}
New Registration Fee: ${money(registrationFee)}
Tuition Before Scholarship: ${money(tuitionFee)}
Scholarship Applied: ${scholarship}%

Notice: Historical enrollment and payment history remain fully preserved. A new enrollment and fee schedule will be attached to the student.`)
    ) {
      return;
    }

    const targetStudentId = directPromotionStudent?.user_id || completionRequest?.student_id;
    setBusyId(targetStudentId);

    try {
      if (completionRequest?.id) {
        const result = await request(`/api/admin/student-promotion-requests/${completionRequest.id}/complete`, accessToken, {
          method: "POST",
          body: { batchId, feePlanId, scholarshipPercentage: scholarship }
        });
        showNotice(result.message, "success");
      } else {
        // Direct promotion: Create request and complete
        const reqRes = await request(`/api/admin/students/${targetStudentId}/promotion-requests`, accessToken, {
          method: "POST",
          body: { targetClassCode }
        });
        const newReqId = reqRes.request?.id;
        await request(`/api/admin/student-promotion-requests/${newReqId}`, accessToken, {
          method: "PATCH",
          body: { decision: "approved", note: "Direct promotion approved by admin" }
        });
        const result = await request(`/api/admin/student-promotion-requests/${newReqId}/complete`, accessToken, {
          method: "POST",
          body: { batchId, feePlanId, scholarshipPercentage: scholarship }
        });
        showNotice(`Success! ${studentName} promoted to ${CLASS_LABELS[targetClassCode]}.`, "success");
      }

      setCompletionRequest(null);
      setDirectPromotionStudent(null);
      await refresh();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setBusyId("");
    }
  }

  // Open Withdrawal Voucher Modal
  function openWithdrawalModal(student) {
    setWithdrawalStudent(student);
    setWithdrawalReason("Parent requested admission withdrawal");
    setWithdrawalRefundRupees("0");
    setWithdrawalPortalMode(Number(student?.outstandingPaise || 0) > 0 ? "fees_only" : "closed");
  }

  // Submit Official Student Withdrawal & Process Refund Settlement
  async function handleConfirmWithdrawal(e) {
    if (e) e.preventDefault();
    if (!withdrawalStudent) return;
    if (!withdrawalReason.trim()) {
      showNotice("Please provide an official withdrawal reason.", "error");
      return;
    }
    const refundRupees = Math.max(0, Number(withdrawalRefundRupees || 0));

    setWithdrawing(true);
    setBusyId(withdrawalStudent.user_id);
    try {
      const result = await request(`/api/admin/students/${withdrawalStudent.user_id}/withdraw`, accessToken, {
        method: "POST",
        body: {
          reason: withdrawalReason.trim(),
          refundAmount: refundRupees,
          portalAccessMode: withdrawalPortalMode,
        },
      });
      showNotice(
        result.message ||
          `${withdrawalStudent.profile?.full_name || "Student"} withdrawn successfully.${
            refundRupees > 0 ? ` Refund of ₹${refundRupees.toLocaleString("en-IN")} recorded.` : ""
          }`,
        "success"
      );
      setWithdrawalStudent(null);
      await refresh();
    } catch (error) {
      showNotice(error.message || "Failed to process withdrawal.", "error");
    } finally {
      setWithdrawing(false);
      setBusyId("");
    }
  }

  return (
    <section className="students-management">
      {/* SECTION HEADER */}
      <div className="students-heading">
        <div>
          <span className="students-kicker">ACADEMIC ADMINISTRATION</span>
          <h2>Student Management</h2>
          <p>
            Track total admitted students, class-wise strength, manage withdrawals and promote students to next classes with ACST scholarships.
          </p>
        </div>
        <button className="students-refresh" type="button" onClick={refresh} disabled={loading}>
          <RefreshCw size={16} className={loading ? "students-spin" : ""} /> Refresh Data
        </button>
      </div>

      {/* TOP SUMMARY STATS */}
      <div className="students-summary-grid">
        <article className="stat-card total-admitted">
          <span>Total Admitted Students</span>
          <strong>{activeStudentsCount}</strong>
          <small>Active enrolled seats</small>
        </article>
        {showSplitCohort ? (
          <>
            <article className="stat-card">
              <span>New Admissions</span>
              <strong>{newAdmissions.length}</strong>
              <small>Enrolled this session</small>
            </article>
            <article className="stat-card">
              <span>Already Admitted</span>
              <strong>{alreadyAdmitted.length}</strong>
              <small>Continuing / Promoted</small>
            </article>
          </>
        ) : (
          <>
            <article className="stat-card">
              <span>Active Enrolled</span>
              <strong>{activeStudentsCount}</strong>
              <small>Auto-merged cohort</small>
            </article>
            <article className="stat-card">
              <span>Academic Session</span>
              <strong style={{ fontSize: "20px" }}>{currentAcademicYear?.label || "Active"}</strong>
              <small>Commenced {currentAcademicYear?.starts_on ? new Date(currentAcademicYear.starts_on).toLocaleDateString("en-IN") : "In Progress"}</small>
            </article>
          </>
        )}
        <article className="stat-card">
          <span>Withdrawn Students</span>
          <strong>{withdrawnStudentsCount}</strong>
          <small>Portal closed / fees only</small>
        </article>
      </div>

      {/* CLASS & STREAM-WISE STRENGTH BREAKDOWN (SEPARATED JEE & NEET) */}
      <div className="students-class-breakdown-panel">
        <div className="breakdown-title">
          <div className="breakdown-title-left">
            <GraduationCap size={16} />
            <strong>Class &amp; Stream-wise Strength Breakdown</strong>
          </div>
          {selectedClassFilter && (
            <button
              type="button"
              className="clear-class-filter-btn"
              onClick={() => setSelectedClassFilter("")}
            >
              Clear Filter · Showing {CLASS_FILTER_NAMES[selectedClassFilter] || selectedClassFilter}
            </button>
          )}
        </div>
        <div className="class-pills-row">
          <div
            className={`class-pill ${selectedClassFilter === "08" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "08" ? "" : "08"))}
            title="Filter Class 8th Foundation"
          >
            <span>Class 8th Foundation</span>
            <strong>{classBreakdown["08"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "09" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "09" ? "" : "09"))}
            title="Filter Class 9th Foundation"
          >
            <span>Class 9th Foundation</span>
            <strong>{classBreakdown["09"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "10" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "10" ? "" : "10"))}
            title="Filter Class 10th Foundation + Boards"
          >
            <span>Class 10th Foundation</span>
            <strong>{classBreakdown["10"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "11_jee" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "11_jee" ? "" : "11_jee"))}
            title="Filter Class 11th JEE"
          >
            <span>Class 11th JEE</span>
            <strong>{classBreakdown["11_jee"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "11_neet" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "11_neet" ? "" : "11_neet"))}
            title="Filter Class 11th NEET"
          >
            <span>Class 11th NEET</span>
            <strong>{classBreakdown["11_neet"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "12_jee" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "12_jee" ? "" : "12_jee"))}
            title="Filter Class 12th JEE"
          >
            <span>Class 12th JEE</span>
            <strong>{classBreakdown["12_jee"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "12_neet" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "12_neet" ? "" : "12_neet"))}
            title="Filter Class 12th NEET"
          >
            <span>Class 12th NEET</span>
            <strong>{classBreakdown["12_neet"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "dr_jee" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "dr_jee" ? "" : "dr_jee"))}
            title="Filter Dropper JEE"
          >
            <span>Dropper JEE</span>
            <strong>{classBreakdown["dr_jee"] || 0}</strong>
          </div>
          <div
            className={`class-pill ${selectedClassFilter === "dr_neet" ? "active" : ""}`}
            onClick={() => setSelectedClassFilter((c) => (c === "dr_neet" ? "" : "dr_neet"))}
            title="Filter Dropper NEET"
          >
            <span>Dropper NEET</span>
            <strong>{classBreakdown["dr_neet"] || 0}</strong>
          </div>
        </div>
      </div>

      {/* GLOBAL DIRECTORY CONTROLS (SEARCH & STATUS FILTER) */}
      <div className="students-global-controls">
        <div className="students-search-wrapper">
          <Search size={16} className="search-icon" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search across all classes by student name, roll number, phone..."
            className="students-search-input"
          />
          {query && (
            <button
              type="button"
              className="search-clear-btn"
              onClick={() => setQuery("")}
              title="Clear search"
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div className="students-controls-right">
          <div className="students-filter-box">
            <select value={filter} onChange={(e) => setFilter(e.target.value)} className="students-filter-select">
              <option value="active">Active students only</option>
              <option value="all">All statuses (including Withdrawn)</option>
              <option value="fees_only">Fees only (withdrawn)</option>
              <option value="closed">Closed login</option>
            </select>
          </div>

          {!isInitialAdmissionWindow && (
            <button
              type="button"
              className="toggle-split-btn"
              onClick={() => setForceSplitView(!forceSplitView)}
              title="Toggle between Auto-Merged view and New vs Already Admitted split"
            >
              {forceSplitView ? "⚡ Switch to Auto-Merged View" : "📂 Inspect Split Cohorts"}
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="students-empty">Loading student records...</div>
      ) : (
        <div className="class-cohorts-container">
          {/* RENDER INDEPENDENT CLASS SECTIONS (8th, 9th, etc. NEVER MIXED) */}
          {visibleStreams.map((streamKey) => {
            const streamActive = activeStudents.filter((s) => getStudentStream(s) === streamKey);
            const streamNew = streamActive.filter((s) => newAdmissions.some((na) => na.user_id === s.user_id));
            const streamAlready = streamActive.filter((s) => alreadyAdmitted.some((aa) => aa.user_id === s.user_id));

            // Per-class sub-tab selection
            const currentTab = getClassCohortTab(streamKey);

            // Determine students to display in this class section
            let classBaseList = streamActive;
            if (showSplitCohort) {
              if (currentTab === "new") classBaseList = streamNew;
              else if (currentTab === "already") classBaseList = streamAlready;
            }

            // Apply search query filter
            const queryTrimmed = query.trim().toLowerCase();
            const classDisplayedStudents = classBaseList.filter((student) => {
              if (!queryTrimmed) return true;
              const name = student.profile?.full_name || "";
              const contact = student.contact || {};
              const text = `${name} ${student.roll_number} ${contact.student_email || ""} ${contact.student_phone || ""}`.toLowerCase();
              return text.includes(queryTrimmed);
            });

            const className = CLASS_FILTER_NAMES[streamKey] || CLASS_LABELS[streamKey] || `Class ${streamKey}`;

            return (
              <section key={streamKey} className="class-cohort-card">
                {/* CLASS SECTION HEADER & COHORT TABS */}
                <div className="class-cohort-head">
                  <div className="class-cohort-title-wrap">
                    <div className="class-cohort-avatar">
                      <GraduationCap size={18} />
                    </div>
                    <div>
                      <h3>{className}</h3>
                      <span className="class-cohort-sub">
                        {streamActive.length} Active Enrolled Student{streamActive.length === 1 ? "" : "s"}
                      </span>
                    </div>
                  </div>

                  <div className="class-cohort-tabs">
                    {showSplitCohort ? (
                      <>
                        <button
                          type="button"
                          className={`class-subtab-btn ${currentTab === "all" ? "active" : ""}`}
                          onClick={() => setClassCohortTab(streamKey, "all")}
                        >
                          All Admitted ({streamActive.length})
                        </button>
                        <button
                          type="button"
                          className={`class-subtab-btn ${currentTab === "new" ? "active" : ""}`}
                          onClick={() => setClassCohortTab(streamKey, "new")}
                        >
                          New Admissions ({streamNew.length})
                        </button>
                        <button
                          type="button"
                          className={`class-subtab-btn ${currentTab === "already" ? "active" : ""}`}
                          onClick={() => setClassCohortTab(streamKey, "already")}
                        >
                          Already Admitted ({streamAlready.length})
                        </button>
                      </>
                    ) : (
                      <div className="merged-cohort-badge-group">
                        <span className="merged-cohort-title">
                          <Layers size={13} /> Unified Cohort ({streamActive.length} Enrolled)
                        </span>
                        <span className="merged-cohort-subtext">
                          Auto-merged after 30-day session enrollment window
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* CLASS STUDENTS TABLE */}
                {classDisplayedStudents.length === 0 ? (
                  <div className="class-cohort-empty">
                    {query.trim()
                      ? `No students found matching "${query}" in ${className}.`
                      : currentTab === "new"
                      ? `No new admissions in ${className} yet.`
                      : currentTab === "already"
                      ? `No continuing / already admitted students in ${className}.`
                      : `No active students currently enrolled in ${className}.`}
                  </div>
                ) : (
                  <div className="students-table-wrap">
                    <table className="students-table">
                      <thead>
                        <tr>
                          <th>Student</th>
                          <th>Course &amp; Stream</th>
                          <th>Batch Schedule</th>
                          <th>Pending Dues</th>
                          <th>Portal Status</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {classDisplayedStudents.map((student) => {
                          const latest = student.enrollments?.[0];
                          const mode = student.portal_access_mode || "active";

                          // Check if student has already been promoted in the current session
                          const isPromotedInCurrentSession =
                            (student.enrollments || []).some(
                              (e) => e.academic_year_id === currentAcademicYear?.id && e.enrollment_source === "promotion"
                            ) ||
                            requests.some(
                              (r) => r.student_id === student.user_id && r.status === "completed" && r.to_class_code === student.class_code
                            );

                          // Move to Next Class eligibility:
                          // Only visible when new session begins, class is not terminal (Dropper), not already promoted, and active
                          const canMoveToNextClass =
                            Boolean(currentAcademicYear) &&
                            student.class_code !== "DR" &&
                            !isPromotedInCurrentSession &&
                            mode === "active";

                          const initials = (student.profile?.full_name || "ST")
                            .split(" ")
                            .filter(Boolean)
                            .map((p) => p[0])
                            .slice(0, 2)
                            .join("")
                            .toUpperCase();

                          return (
                            <tr key={student.user_id}>
                              <td>
                                <div className="student-info-cell">
                                  <div className="student-avatar-chip">{initials}</div>
                                  <div className="student-name-stack">
                                    <strong>{student.profile?.full_name || "Student"}</strong>
                                    <small className="mono-roll">{student.roll_number}</small>
                                    <small className="student-contact-text">
                                      <Phone size={11} /> {student.contact?.student_phone || "Phone unavailable"}
                                    </small>
                                  </div>
                                </div>
                              </td>
                              <td>
                                <div className="student-class-stack">
                                  <span className="class-badge-pill">{CLASS_LABELS[student.class_code] || student.class_code}</span>
                                  <small>{latest?.course?.course_name || "Course not assigned"}</small>
                                </div>
                              </td>
                              <td>
                                <div className="student-batch-stack">
                                  <strong>{latest?.batch?.batch_name || "Unassigned"}</strong>
                                  <small>{latest?.batch?.batch_type ? `${latest.batch.batch_type} batch` : ""}</small>
                                </div>
                              </td>
                              <td>
                                <strong className={Number(student.outstandingPaise || 0) > 0 ? "students-due text-danger" : "students-due text-success"}>
                                  {money(student.outstandingPaise)}
                                </strong>
                              </td>
                              <td>
                                <span className={`students-status status-${mode}`}>
                                  {mode === "fees_only" ? "Fees Only (Locked)" : mode === "closed" ? "Closed" : "Active"}
                                </span>
                                {student.withdrawn_at && (
                                  <small className="withdrawn-tag">
                                    Withdrawn {new Date(student.withdrawn_at).toLocaleDateString("en-IN")}
                                  </small>
                                )}
                              </td>
                              <td>
                                <div className="students-actions">
                                  {canMoveToNextClass && (
                                    <button
                                      type="button"
                                      className="students-promote-btn"
                                      disabled={busyId === student.user_id}
                                      onClick={() => openDirectPromotion(student)}
                                      title="Move student to next academic class"
                                    >
                                      🚀 Move to Next Class
                                    </button>
                                  )}
                                  {isPromotedInCurrentSession && (
                                    <span className="students-promoted-chip" title="Already moved to next class in current session">
                                      <CheckCircle2 size={12} /> Promoted ({CLASS_LABELS[student.class_code] || student.class_code})
                                    </span>
                                  )}
                                  {(mode === "active" || mode === "fees_only") && (
                                    <button
                                      type="button"
                                      className="students-danger"
                                      disabled={busyId === student.user_id}
                                      onClick={() => openWithdrawalModal(student)}
                                      title="Withdraw student and issue refund"
                                    >
                                      Withdraw
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            );
          })}

          {/* DEDICATED WITHDRAWN STUDENTS ARCHIVE (RENDERED SEPARATELY WHEN REQUESTED) */}
          {filter !== "active" && withdrawnStudentsList.length > 0 && (
            <section className="class-cohort-card withdrawn-archive-card">
              <div className="class-cohort-head withdrawn-head">
                <div className="class-cohort-title-wrap">
                  <div className="class-cohort-avatar withdrawn-avatar">
                    <UserMinus size={18} />
                  </div>
                  <div>
                    <h3>Withdrawn Students Archive</h3>
                    <span className="class-cohort-sub">
                      {withdrawnStudentsList.length} Student Account{withdrawnStudentsList.length === 1 ? "" : "s"} Withdrawn / Closed
                    </span>
                  </div>
                </div>
              </div>

              <div className="students-table-wrap">
                <table className="students-table">
                  <thead>
                    <tr>
                      <th>Student</th>
                      <th>Class / Course</th>
                      <th>Batch Schedule</th>
                      <th>Pending Dues</th>
                      <th>Portal Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {withdrawnStudentsList
                      .filter((student) => {
                        if (!query.trim()) return true;
                        const name = student.profile?.full_name || "";
                        const contact = student.contact || {};
                        const text = `${name} ${student.roll_number} ${contact.student_email || ""} ${contact.student_phone || ""}`.toLowerCase();
                        return text.includes(query.trim().toLowerCase());
                      })
                      .map((student) => {
                        const latest = student.enrollments?.[0];
                        const mode = student.portal_access_mode || "closed";
                        const initials = (student.profile?.full_name || "ST")
                          .split(" ")
                          .filter(Boolean)
                          .map((p) => p[0])
                          .slice(0, 2)
                          .join("")
                          .toUpperCase();

                        return (
                          <tr key={student.user_id}>
                            <td>
                              <div className="student-info-cell">
                                <div className="student-avatar-chip" style={{ background: "#475569" }}>{initials}</div>
                                <div className="student-name-stack">
                                  <strong>{student.profile?.full_name || "Student"}</strong>
                                  <small className="mono-roll">{student.roll_number}</small>
                                  <small className="student-contact-text">
                                    <Phone size={11} /> {student.contact?.student_phone || "Phone unavailable"}
                                  </small>
                                </div>
                              </div>
                            </td>
                            <td>
                              <div className="student-class-stack">
                                <span className="class-badge-pill" style={{ background: "#f1f5f9", color: "#475569", borderColor: "#cbd5e1" }}>
                                  {CLASS_LABELS[student.class_code] || student.class_code}
                                </span>
                                <small>{latest?.course?.course_name || "Course not assigned"}</small>
                              </div>
                            </td>
                            <td>
                              <div className="student-batch-stack">
                                <strong>{latest?.batch?.batch_name || "Unassigned"}</strong>
                                <small>{latest?.batch?.batch_type ? `${latest.batch.batch_type} batch` : ""}</small>
                              </div>
                            </td>
                            <td>
                              <strong className={Number(student.outstandingPaise || 0) > 0 ? "students-due text-danger" : "students-due text-success"}>
                                {money(student.outstandingPaise)}
                              </strong>
                            </td>
                            <td>
                              <span className={`students-status status-${mode}`}>
                                {mode === "fees_only" ? "Fees Only (Locked)" : "Closed"}
                              </span>
                              {student.withdrawn_at && (
                                <small className="withdrawn-tag">
                                  Withdrawn {new Date(student.withdrawn_at).toLocaleDateString("en-IN")}
                                </small>
                              )}
                            </td>
                            <td>
                              {mode === "fees_only" ? (
                                <button
                                  type="button"
                                  className="students-danger"
                                  style={{ padding: "4px 10px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "4px" }}
                                  disabled={busyId === student.user_id}
                                  onClick={() => openWithdrawalModal(student)}
                                  title="Permanently close portal and clear pending dues to ₹0"
                                >
                                  <Lock size={12} /> Close Portal
                                </button>
                              ) : (
                                <span style={{ fontSize: "12px", color: "#64748b", fontStyle: "italic" }}>
                                  Permanently Closed
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {/* WITHDRAWAL & REFUND SETTLEMENT MODAL */}
      {withdrawalStudent && (
        <div className="withdrawal-modal-backdrop" role="dialog" aria-modal="true">
          <div className="withdrawal-modal">
            <div className="withdrawal-modal-head">
              <div className="withdrawal-head-title">
                <div className="withdrawal-badge">
                  <UserMinus size={14} /> ADMISSION WITHDRAWAL &amp; REFUND VOUCHER
                </div>
                <h3>Process Student Withdrawal</h3>
                <p>
                  Official withdrawal for{" "}
                  <strong>{withdrawalStudent.profile?.full_name || "Student"}</strong> (Roll:{" "}
                  {withdrawalStudent.roll_number || "—"})
                </p>
              </div>
              <button
                type="button"
                className="withdrawal-close-btn"
                disabled={withdrawing}
                onClick={() => setWithdrawalStudent(null)}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleConfirmWithdrawal} className="withdrawal-modal-body">
              {/* Student Metadata Card */}
              <div className="withdrawal-meta-card">
                <div className="meta-col">
                  <span>CURRENT CLASS</span>
                  <strong>{CLASS_LABELS[withdrawalStudent.class_code] || withdrawalStudent.class_code}</strong>
                </div>
                <div className="meta-col">
                  <span>OUTSTANDING BALANCE</span>
                  <strong className={Number(withdrawalStudent.outstandingPaise || 0) > 0 ? "text-danger" : "text-success"}>
                    {money(withdrawalStudent.outstandingPaise || 0)}
                  </strong>
                </div>
                <div className="meta-col">
                  <span>PORTAL STATUS AFTER WITHDRAWAL</span>
                  <strong>
                    {withdrawalPortalMode === "closed" ? "Permanently Closed (Dues Waived to ₹0)" : "Fees Only (Restricted Login)"}
                  </strong>
                </div>
              </div>

              {/* Outstanding Dues Notice */}
              {withdrawalPortalMode === "closed" ? (
                <div className="withdrawal-alert info">
                  <CheckCircle2 size={18} />
                  <div>
                    <strong>Permanent Closure (Zero Dues):</strong> Student portal access will be permanently revoked immediately. All pending dues will be cleared to <strong>₹0</strong>, and <strong>no pending fee reminder message</strong> will be sent to the student or parent.
                  </div>
                </div>
              ) : (
                <div className="withdrawal-alert warning">
                  <AlertTriangle size={18} />
                  <div>
                    <strong>Fees Only Access:</strong> Student can log in strictly to pay pending dues of <strong>{money(withdrawalStudent.outstandingPaise)}</strong> via UPI / Cards. All other portal sections (Attendance, Timetable, ACST) will be disabled. Portal access permanently closes once pending fees reach ₹0.
                  </div>
                </div>
              )}

              {/* Reason Input */}
              <div className="withdrawal-input-group">
                <label htmlFor="withdrawal-reason">Official Withdrawal Reason *</label>
                <textarea
                  id="withdrawal-reason"
                  rows={2}
                  value={withdrawalReason}
                  onChange={(e) => setWithdrawalReason(e.target.value)}
                  placeholder="e.g. Relocating to another city, medical reason, personal choice"
                  required
                  disabled={withdrawing}
                />
              </div>

              {/* Portal Access Mode Selection */}
              <div className="withdrawal-input-group">
                <label>Choose Portal Access Mode After Withdrawal *</label>
                <div className="portal-mode-select-grid">
                  <div
                    className={`portal-mode-tile ${withdrawalPortalMode === "fees_only" ? "active" : ""}`}
                    onClick={() => setWithdrawalPortalMode("fees_only")}
                  >
                    <div className="mode-tile-radio">
                      <input
                        type="radio"
                        name="portalMode"
                        checked={withdrawalPortalMode === "fees_only"}
                        onChange={() => setWithdrawalPortalMode("fees_only")}
                      />
                    </div>
                    <div className="mode-tile-body">
                      <div className="mode-tile-title">
                        <CreditCard size={15} style={{ color: "#f59e0b" }} />
                        <strong>Only Fee Payment Access (Fees Only)</strong>
                      </div>
                      <p>
                        Student can log in ONLY to pay remaining dues ({money(withdrawalStudent.outstandingPaise || 0)}). All other portal sections are disabled. Portal permanently closes once balance is ₹0.
                      </p>
                    </div>
                  </div>

                  <div
                    className={`portal-mode-tile ${withdrawalPortalMode === "closed" ? "active" : ""}`}
                    onClick={() => setWithdrawalPortalMode("closed")}
                  >
                    <div className="mode-tile-radio">
                      <input
                        type="radio"
                        name="portalMode"
                        checked={withdrawalPortalMode === "closed"}
                        onChange={() => setWithdrawalPortalMode("closed")}
                      />
                    </div>
                    <div className="mode-tile-body">
                      <div className="mode-tile-title">
                        <Lock size={15} style={{ color: "#dc2626" }} />
                        <strong>Permanently Close Portal (Zero / Waive Dues)</strong>
                      </div>
                      <p>
                        Student portal access is permanently closed immediately. Student's pending fee will show as <strong>₹0</strong>, and <strong>no pending fee messages</strong> will be sent.
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              {/* Refund Amount Input */}
              <div className="withdrawal-input-group">
                <div className="refund-label-row">
                  <label htmlFor="withdrawal-refund">Total Refund Amount to Issue (₹) *</label>
                  <small className="refund-help">Deducted from Fee Management (Reg + Tuition) collections</small>
                </div>
                <div className="withdrawal-amount-wrapper">
                  <span className="currency-prefix">₹</span>
                  <input
                    id="withdrawal-refund"
                    type="number"
                    min="0"
                    step="1"
                    value={withdrawalRefundRupees}
                    onChange={(e) => setWithdrawalRefundRupees(e.target.value)}
                    placeholder="0"
                    disabled={withdrawing}
                    required
                  />
                </div>
                <div className="refund-quick-chips">
                  <button
                    type="button"
                    className={`refund-chip ${withdrawalRefundRupees === "0" ? "active" : ""}`}
                    onClick={() => setWithdrawalRefundRupees("0")}
                  >
                    ₹0 (No Refund)
                  </button>
                  {Number(withdrawalStudent?.outstandingPaise || 0) > 0 && (
                    <button
                      type="button"
                      className={`refund-chip ${withdrawalRefundRupees === String(Math.round(Number(withdrawalStudent.outstandingPaise) / 100)) ? "active" : ""}`}
                      onClick={() => setWithdrawalRefundRupees(String(Math.round(Number(withdrawalStudent.outstandingPaise) / 100)))}
                    >
                      Pending Dues: ₹{Math.round(Number(withdrawalStudent.outstandingPaise) / 100).toLocaleString("en-IN")}
                    </button>
                  )}
                </div>
              </div>

              {/* Live Refund Settlement Ledger Preview */}
              <div className="withdrawal-refund-preview">
                {Number(withdrawalRefundRupees || 0) > 0 ? (
                  <div className="refund-preview-content has-refund">
                    <RotateCcw size={18} className="text-warning" />
                    <div>
                      <strong>₹{Number(withdrawalRefundRupees).toLocaleString("en-IN")} Refund Approved:</strong>
                      <p>
                        This amount will be immediately deducted from Fee Management's net collections calculation, permanently logged in the Total Refunded ledger, and an official fee refund notification will be dispatched to the parent portal.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="refund-preview-content no-refund">
                    <RotateCcw size={18} className="text-muted" />
                    <div>
                      <strong>₹0 Refund (No Refund Policy):</strong>
                      <p>
                        A notification will be sent to the parent portal stating that admission withdrawal is completed and no refund will be initiated.
                      </p>
                    </div>
                  </div>
                )}
              </div>

              {/* Modal Actions */}
              <div className="withdrawal-modal-actions">
                <button
                  type="button"
                  className="withdrawal-btn-cancel"
                  disabled={withdrawing}
                  onClick={() => setWithdrawalStudent(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="withdrawal-btn-confirm"
                  disabled={withdrawing || !withdrawalReason.trim()}
                >
                  {withdrawing ? (
                    <>
                      <RefreshCw size={15} className="students-spin" /> Processing Withdrawal…
                    </>
                  ) : (
                    <>
                      <UserMinus size={15} /> Confirm Withdrawal &amp; Process Settlement
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PROMOTION MODAL */}
      {activePromotionStudent ? (
        <div className="promotion-modal-backdrop" role="presentation">
          <section className="promotion-modal" role="dialog" aria-modal="true" aria-labelledby="promotion-modal-title">
            <div className="promotion-modal-head">
              <div>
                <span className="students-kicker">SESSION PROGRESSION & PROMOTION</span>
                <h3 id="promotion-modal-title">Promote Student to Next Class</h3>
                <p>
                  {activePromotionStudent.profile?.full_name || activePromotionStudent.student?.roll_number} ·{" "}
                  <strong>{CLASS_LABELS[activePromotionStudent.class_code || activePromotionStudent.from_class_code]}</strong>{" "}
                  → <strong className="text-success">{CLASS_LABELS[targetClassCode]}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setCompletionRequest(null);
                  setDirectPromotionStudent(null);
                }}
                aria-label="Close"
              >
                ×
              </button>
            </div>

            <label>
              New Course for {CLASS_LABELS[targetClassCode]}
              <select
                value={courseId}
                onChange={(event) => {
                  setCourseId(event.target.value);
                  setBatchId("");
                  setFeePlanId("");
                }}
              >
                <option value="">Select course</option>
                {promotionCourses.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.course_name}
                  </option>
                ))}
              </select>
            </label>

            <label>
              New Batch Schedule
              <select
                value={batchId}
                onChange={(event) => {
                  setBatchId(event.target.value);
                  setFeePlanId("");
                }}
              >
                <option value="">Select batch</option>
                {promotionBatches.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.batch_name} · {item.batch_type} ·{" "}
                    {catalog.academicYears.find((year) => year.id === item.academic_year_id)?.label || "Session"}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Fee Plan & Installment Structure
              <select value={feePlanId} onChange={(event) => setFeePlanId(event.target.value)}>
                <option value="">Select fee plan</option>
                {promotionFeePlans.map((item) => (
                  <option key={item.id} value={item.id}>
                    {money(item.tuition_fee_paise)} tuition · {money(item.registration_fee_paise)} registration
                  </option>
                ))}
              </select>
            </label>

            <label>
              ACST Scholarship Discount (%)
              <input
                type="number"
                min="0"
                max="100"
                step="0.01"
                value={scholarshipPercentage}
                onChange={(event) => setScholarshipPercentage(event.target.value)}
                placeholder="Enter scholarship % (e.g. 25)"
              />
            </label>

            {chosenFeePlan ? (
              <div className="promotion-fee-preview">
                <span>
                  New Registration Fee: <strong>{money(chosenFeePlan.registration_fee_paise)}</strong>
                </span>
                <span>
                  Base Tuition: <strong>{money(chosenFeePlan.tuition_fee_paise)}</strong>
                </span>
                <span>
                  Scholarship Discount:{" "}
                  <strong>− {money(Math.round((Number(chosenFeePlan.tuition_fee_paise) * Number(scholarshipPercentage || 0)) / 100))}</strong>
                </span>
                <span className="net-payable-highlight">
                  Net Tuition Payable:{" "}
                  <strong>
                    {money(Number(chosenFeePlan.tuition_fee_paise) - Math.round((Number(chosenFeePlan.tuition_fee_paise) * Number(scholarshipPercentage || 0)) / 100))}
                  </strong>
                </span>
              </div>
            ) : null}

            <p className="promotion-modal-note">
              ℹ️ Historical fee records and payments are completely preserved. Upon confirmation, the student will see:{" "}
              <strong>"Congrats! Promoted to {CLASS_LABELS[targetClassCode]}"</strong> on their portal, and access will unlock once the new registration fee and 1st tuition installment are paid.
            </p>

            <div className="promotion-modal-actions">
              <button
                type="button"
                onClick={() => {
                  setCompletionRequest(null);
                  setDirectPromotionStudent(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="confirm-promote-btn"
                disabled={!courseId || !batchId || !feePlanId || busyId === activePromotionStudent.user_id}
                onClick={completePromotion}
              >
                {busyId === activePromotionStudent.user_id ? "Promoting..." : "Confirm Promotion & Create Fee Schedule"}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  );
}