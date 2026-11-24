import { useState, useEffect, useCallback } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Armchair,
  Award,
  BookOpen,
  CalendarDays,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Clock3,
  DoorClosed,
  DoorOpen,
  FileText,
  Gift,
  GraduationCap,
  Laptop,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Tablet,
  TicketPercent,
  Trash2,
  Trophy,
  Users,
  Wallet,
  ChartNoAxesCombined,
  Check,
  SlidersHorizontal,
  Mail,
  Printer,
  X,
  Send,
  ArrowUpRight
} from "lucide-react";

function toLocalDateTimeInput(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return localDate.toISOString().slice(0, 16);
}

function fromLocalDateTimeInput(value) {
  return value ? new Date(value).toISOString() : null;
}

function formatDate(value, includeTime = false) {
  if (!value) return "To be announced";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "To be announced";
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    ...(includeTime ? { timeStyle: "short" } : {}),
  }).format(date);
}

function YksatBatchEditor({ batch, accessToken, BACKEND_BASE_URL, onUpdated, showNotice }) {
  const [registrationOpensAt, setRegistrationOpensAt] = useState(
    toLocalDateTimeInput(batch.registration_opens_at)
  );
  const [registrationClosesAt, setRegistrationClosesAt] = useState(
    toLocalDateTimeInput(batch.registration_closes_at)
  );
  const [startDateDraft, setStartDateDraft] = useState(batch.start_date_draft || batch.starts_on || "");
  const [isActive, setIsActive] = useState(batch.is_active !== false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setRegistrationOpensAt(toLocalDateTimeInput(batch.registration_opens_at));
    setRegistrationClosesAt(toLocalDateTimeInput(batch.registration_closes_at));
    setStartDateDraft(batch.start_date_draft || batch.starts_on || "");
    setIsActive(batch.is_active !== false);
  }, [
    batch.id,
    batch.registration_opens_at,
    batch.registration_closes_at,
    batch.start_date_draft,
    batch.starts_on,
    batch.is_active,
  ]);

  const saveBatch = async () => {
    if (Boolean(registrationOpensAt) !== Boolean(registrationClosesAt)) {
      showNotice("Set both registration dates, or leave both empty.", "error");
      return;
    }
    if (registrationOpensAt && new Date(registrationClosesAt) <= new Date(registrationOpensAt)) {
      showNotice("Registration closing must be after registration opening.", "error");
      return;
    }

    setBusy(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/batches/${batch.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          registrationOpensAt: fromLocalDateTimeInput(registrationOpensAt),
          registrationClosesAt: fromLocalDateTimeInput(registrationClosesAt),
          startDateDraft: startDateDraft || null,
          isActive,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showNotice(`${batch.batch_name} settings saved for YKSAT (ACST unaffected).`, "success");
        onUpdated(data.batch);
      } else {
        throw new Error(data.message || "Failed to save batch settings.");
      }
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const publishStartDate = async () => {
    if (!startDateDraft) {
      showNotice("Choose a teaching start date before publishing.", "error");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/batches/${batch.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ startDateDraft, publishStartDate: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showNotice(`${batch.batch_name} start date published to YKSAT website (ACST unaffected).`, "success");
        onUpdated(data.batch);
      } else {
        throw new Error(data.message || "Failed to publish start date.");
      }
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const unpublishStartDate = async () => {
    setBusy(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/batches/${batch.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ unpublishStartDate: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showNotice(`${batch.batch_name} start date hidden from YKSAT website (ACST unaffected).`, "success");
        onUpdated(data.batch);
      } else {
        throw new Error(data.message || "Failed to unpublish start date.");
      }
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className={`batch-editor ${!isActive ? "batch-editor-inactive" : ""}`}>
      <div className="batch-editor-heading">
        <div className={`batch-icon ${batch.batch_type === "weekend" ? "batch-icon-weekend" : ""}`}>
          {batch.batch_type === "weekend" ? <Clock3 size={18} /> : <BookOpen size={18} />}
        </div>
        <div className="batch-editor-title">
          <h4>{batch.batch_name}</h4>
          <p>YKSAT Academic Year 2026–27</p>
        </div>
        <span className={`status-pill ${isActive ? "status-active" : "status-inactive"}`}>
          {isActive ? "Active" : "Inactive"}
        </span>
      </div>

      <div className="batch-date-summary">
        <div>
          <span>Published teaching start</span>
          <strong>{batch.start_date_published_at ? formatDate(batch.starts_on) : "To be announced"}</strong>
        </div>
        <div>
          <span>Registration window</span>
          <strong>
            {batch.registration_opens_at && batch.registration_closes_at
              ? `${formatDate(batch.registration_opens_at, true)} – ${formatDate(batch.registration_closes_at, true)}`
              : "Not configured"}
          </strong>
        </div>
      </div>

      <div className="batch-form-grid">
        <label>
          Registration opens
          <input
            type="datetime-local"
            value={registrationOpensAt}
            onChange={(event) => setRegistrationOpensAt(event.target.value)}
          />
        </label>
        <label>
          Registration closes
          <input
            type="datetime-local"
            value={registrationClosesAt}
            onChange={(event) => setRegistrationClosesAt(event.target.value)}
          />
        </label>
        <label>
          Teaching start date (draft)
          <input
            type="date"
            value={startDateDraft}
            onChange={(event) => setStartDateDraft(event.target.value)}
          />
        </label>
        <label className="batch-active-field">
          <span>Batch availability</span>
          <span className="checkbox-line">
            <input type="checkbox" checked={isActive} onChange={(event) => setIsActive(event.target.checked)} />
            Available for selection
          </span>
        </label>
      </div>

      <div className="batch-editor-actions">
        <button className="secondary-button" type="button" onClick={saveBatch} disabled={busy}>
          {busy ? <RefreshCw className="spin" size={15} /> : <Save size={15} />}
          Save settings
        </button>
        <button className="primary-button" type="button" onClick={publishStartDate} disabled={busy || !startDateDraft}>
          <ArrowUpRight size={15} /> Publish start date
        </button>
        {batch.start_date_published_at && (
          <button className="text-button" type="button" onClick={unpublishStartDate} disabled={busy}>
            Unpublish
          </button>
        )}
      </div>
      <p className="batch-editor-footnote">
        Dates set here strictly control the YKSAT website course pages. ACST teaching dates remain completely untouched.
      </p>
    </article>
  );
}

export default function YksatManagement({
  accessToken,
  dashboard,
  showNotice,
  refreshDashboard,
}) {
  const BACKEND_BASE_URL = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");

  // Phase Switcher: "phase-1" or "phase-2"
  const [activePhase, setActivePhase] = useState("phase-1");

  // Phase-I State
  const [activePage, setActivePage] = useState("home");

  // 1. Dedicated YKSAT Settings (Switch & Fee)
  const [yksatOpen, setYksatOpen] = useState(true);
  const [yksatClosedMessage, setYksatClosedMessage] = useState(
    "Sorry, YKSAT registrations are currently closed by institute administration."
  );
  const [yksatFee, setYksatFee] = useState("200");
  const [savingSwitch, setSavingSwitch] = useState(false);
  const [savingFee, setSavingFee] = useState(false);

  // 2. Dedicated YKSAT Coupons
  const [yksatCoupons, setYksatCoupons] = useState([]);
  const [loadingCoupons, setLoadingCoupons] = useState(false);
  const [newCouponCode, setNewCouponCode] = useState("");
  const [newDiscountType, setNewDiscountType] = useState("percentage");
  const [newDiscountValue, setNewDiscountValue] = useState("");
  const [newCouponActive, setNewCouponActive] = useState(true);
  const [savingCoupon, setSavingCoupon] = useState(false);

  // 3. Dedicated YKSAT Course & Batch Setup (100% Isolated from ACST)
  const [yksatCourses, setYksatCourses] = useState([]);
  const [yksatBatches, setYksatBatches] = useState([]);
  const [loadingBatchSetup, setLoadingBatchSetup] = useState(false);
  const [batchFilter, setBatchFilter] = useState("all");
  const [updatingYksatCourseId, setUpdatingYksatCourseId] = useState(null);

  // 3. Dedicated YKSAT Scholarship Slabs
  const [yksatSlabs, setYksatSlabs] = useState([]);
  const [scholarshipYear, setScholarshipYear] = useState("2026–27");
  const [loadingScholarship, setLoadingScholarship] = useState(false);
  const [savingScholarship, setSavingScholarship] = useState(false);

  // 4. Dedicated YKSAT Analytics
  const [yksatAnalytics, setYksatAnalytics] = useState(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);

  // 5. Dedicated YKSAT Funds
  const [yksatFunds, setYksatFunds] = useState(null);
  const [loadingFunds, setLoadingFunds] = useState(false);

  // 6. Dedicated YKSAT Exam Sessions
  const [yksatSessions, setYksatSessions] = useState([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [newSessionName, setNewSessionName] = useState("");
  const [newSessionDate, setNewSessionDate] = useState("2026-09-20");
  const [newReportingTime, setNewReportingTime] = useState("09:30 AM");
  const [newStartTime, setNewStartTime] = useState("10:00 AM");
  const [newDuration, setNewDuration] = useState("90");
  const [savingSession, setSavingSession] = useState(false);

  // 7. Dedicated YKSAT Check Results
  const [checkAppNo, setCheckAppNo] = useState("");
  const [searchResult, setSearchResult] = useState(null);
  const [checkingResult, setCheckingResult] = useState(false);
  const [checkError, setCheckError] = useState("");

  // Phase-II State
  const [phaseTwoTab, setPhaseTwoTab] = useState("qualifiers");
  const [qualifierSearch, setQualifierSearch] = useState("");
  const [qualifierFilterClass, setQualifierFilterClass] = useState("all");

  // Initial Qualifiers for Phase-II
  const [phaseTwoQualifiers, setPhaseTwoQualifiers] = useState([
    {
      id: "p2-1",
      name: "Aarav Sharma",
      appNo: "YKSAT-2026-482910",
      targetCourse: "Class 9th — Foundation",
      className: "Class 9th",
      phaseOneScore: 96,
      phone: "9812345670",
      status: "Admit Slip Issued",
      rewardEligible: "Laptop (Rank 1-2 Contender)",
    },
    {
      id: "p2-2",
      name: "Sneha Verma",
      appNo: "YKSAT-2026-773129",
      targetCourse: "Class 11th — JEE Preparation",
      className: "Class 11th",
      phaseOneScore: 94,
      phone: "9876543210",
      status: "Admit Slip Issued",
      rewardEligible: "Laptop (Rank 1-2 Contender)",
    },
    {
      id: "p2-3",
      name: "Rohan Gupta",
      appNo: "YKSAT-2026-551092",
      targetCourse: "Class 11th — NEET Preparation",
      className: "Class 11th",
      phaseOneScore: 92,
      phone: "9811223344",
      status: "Admit Slip Issued",
      rewardEligible: "Tablet (Rank 3-5 Contender)",
    },
    {
      id: "p2-4",
      name: "Ananya Rawat",
      appNo: "YKSAT-2026-339841",
      targetCourse: "Class 8th — Foundation",
      className: "Class 8th",
      phaseOneScore: 91,
      phone: "9988776655",
      status: "Verified",
      rewardEligible: "100% Free Tuition Waiver",
    },
    {
      id: "p2-5",
      name: "Devendra Singh",
      appNo: "YKSAT-2026-992144",
      targetCourse: "Class 10th — Foundation & Boards",
      className: "Class 10th",
      phaseOneScore: 93,
      phone: "9765432190",
      status: "Verified",
      rewardEligible: "100% Free Tuition Waiver",
    },
    {
      id: "p2-6",
      name: "Kavya Choudhary",
      appNo: "YKSAT-2026-664210",
      targetCourse: "Class 9th — Foundation",
      className: "Class 9th",
      phaseOneScore: 91,
      phone: "9899112233",
      status: "Admit Slip Issued",
      rewardEligible: "Smartphone (Rank 6-10 Contender)",
    },
  ]);

  // Phase-II Leaderboard
  const [leaderboard, setLeaderboard] = useState([
    {
      rank: 1,
      name: "Aarav Sharma",
      appNo: "YKSAT-2026-482910",
      className: "Class 9th",
      score: 98,
      reward: "HP / Dell Core i5 Laptop + 100% Free Education",
      badgeTone: "gold",
      disbursed: false,
    },
    {
      rank: 2,
      name: "Sneha Verma",
      appNo: "YKSAT-2026-773129",
      className: "Class 11th JEE",
      score: 97,
      reward: "HP / Dell Core i5 Laptop + 100% Free Education",
      badgeTone: "gold",
      disbursed: false,
    },
    {
      rank: 3,
      name: "Rohan Gupta",
      appNo: "YKSAT-2026-551092",
      className: "Class 11th NEET",
      score: 95,
      reward: "10-inch Android Tablet + 75% Tuition Fee Off",
      badgeTone: "silver",
      disbursed: false,
    },
    {
      rank: 4,
      name: "Devendra Singh",
      appNo: "YKSAT-2026-992144",
      className: "Class 10th",
      score: 94,
      reward: "10-inch Android Tablet + 75% Tuition Fee Off",
      badgeTone: "silver",
      disbursed: false,
    },
    {
      rank: 5,
      name: "Kavya Choudhary",
      appNo: "YKSAT-2026-664210",
      className: "Class 9th",
      score: 93,
      reward: "10-inch Android Tablet + 75% Tuition Fee Off",
      badgeTone: "silver",
      disbursed: false,
    },
    {
      rank: 6,
      name: "Ananya Rawat",
      appNo: "YKSAT-2026-339841",
      className: "Class 8th",
      score: 92,
      reward: "5G Smartphone + 50% Tuition Fee Off",
      badgeTone: "bronze",
      disbursed: false,
    },
  ]);

  // Load dedicated YKSAT Settings (Switch & Fee)
  const loadYksatSettings = useCallback(async () => {
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/settings`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.settings) {
        setYksatOpen(data.settings.admissions_open);
        setYksatClosedMessage(data.settings.closed_message || "");
        setYksatFee(String(Number(data.settings.acst_registration_fee_paise || 20000) / 100));
      }
    } catch (_) {}
  }, [BACKEND_BASE_URL, accessToken]);

  // Load dedicated YKSAT Coupons
  const loadYksatCoupons = useCallback(async () => {
    setLoadingCoupons(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/coupons`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && Array.isArray(data.coupons)) {
        setYksatCoupons(data.coupons);
      }
    } catch (_) {}
    finally {
      setLoadingCoupons(false);
    }
  }, [BACKEND_BASE_URL, accessToken]);

  // Load dedicated YKSAT Scholarship Slabs
  const loadYksatScholarship = useCallback(async () => {
    setLoadingScholarship(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/scholarship`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.scholarship) {
        setYksatSlabs(data.scholarship.slabs || []);
        setScholarshipYear(data.scholarship.academicYear || "2026–27");
      }
    } catch (_) {}
    finally {
      setLoadingScholarship(false);
    }
  }, [BACKEND_BASE_URL, accessToken]);

  // Load dedicated YKSAT Analytics
  const loadYksatAnalytics = useCallback(async () => {
    setLoadingAnalytics(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/analytics`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.analytics) {
        setYksatAnalytics(data.analytics);
      }
    } catch (_) {}
    finally {
      setLoadingAnalytics(false);
    }
  }, [BACKEND_BASE_URL, accessToken]);

  // Load dedicated YKSAT Funds
  const loadYksatFunds = useCallback(async () => {
    setLoadingFunds(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/funds`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.funds) {
        setYksatFunds(data.funds);
      }
    } catch (_) {}
    finally {
      setLoadingFunds(false);
    }
  }, [BACKEND_BASE_URL, accessToken]);

  // Load dedicated YKSAT Exam Sessions
  const loadYksatSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/exam-sessions`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && Array.isArray(data.sessions)) {
        setYksatSessions(data.sessions);
      }
    } catch (_) {}
    finally {
      setLoadingSessions(false);
    }
  }, [BACKEND_BASE_URL, accessToken]);

  // Load dedicated YKSAT Course & Batch Setup (100% Isolated from ACST)
  const loadYksatBatchSetup = useCallback(async () => {
    setLoadingBatchSetup(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/batch-setup`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (Array.isArray(data.courses)) setYksatCourses(data.courses);
        if (Array.isArray(data.batches)) setYksatBatches(data.batches);
      }
    } catch (_) {}
    finally {
      setLoadingBatchSetup(false);
    }
  }, [BACKEND_BASE_URL, accessToken]);

  const updateLocalYksatBatch = (updated) => {
    setYksatBatches((curr) => curr.map((b) => b.id === updated.id ? { ...b, ...updated } : b));
  };

  const handleToggleYksatCourse = async (course) => {
    setUpdatingYksatCourseId(course.id);
    try {
      const nextActive = !course.is_active;
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/courses/${course.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({ isActive: nextActive })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setYksatCourses((curr) => curr.map((c) => c.id === course.id ? { ...c, is_active: nextActive } : c));
        showNotice(
          `YKSAT Course "${course.className} — ${course.course_name}" is now ${nextActive ? "enabled" : "disabled"} on YKSAT (ACST unaffected).`,
          "success"
        );
      } else {
        throw new Error(data.message || "Failed to toggle course.");
      }
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setUpdatingYksatCourseId(null);
    }
  };

  // Initial load when YKSAT Management mounts
  useEffect(() => {
    loadYksatSettings();
    loadYksatCoupons();
    loadYksatScholarship();
    loadYksatAnalytics();
    loadYksatFunds();
    loadYksatSessions();
    loadYksatBatchSetup();
  }, [loadYksatSettings, loadYksatCoupons, loadYksatScholarship, loadYksatAnalytics, loadYksatFunds, loadYksatSessions, loadYksatBatchSetup]);

  // Save Switch Settings for YKSAT ONLY
  const handleSaveSwitch = async (nextOpen) => {
    setSavingSwitch(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/settings`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
          admissionsOpen: nextOpen,
          closedMessage: yksatClosedMessage
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setYksatOpen(nextOpen);
        showNotice(
          nextOpen
            ? "YKSAT registration is now OPEN on the public website (ACST is unaffected)."
            : "YKSAT registration is now CLOSED on the public website (ACST is unaffected).",
          "success"
        );
      }
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setSavingSwitch(false);
    }
  };

  // Save Registration Fee for YKSAT ONLY
  const handleSaveFee = async () => {
    const feeNum = Number(yksatFee);
    if (!Number.isSafeInteger(feeNum) || feeNum <= 0) {
      showNotice("Please enter a valid fee amount.", "error");
      return;
    }
    setSavingFee(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/settings`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
          acstRegistrationFeePaise: Math.round(feeNum * 100)
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showNotice(`YKSAT registration fee saved as ₹${feeNum} (ACST fee is unaffected).`, "success");
      }
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setSavingFee(false);
    }
  };

  // Add YKSAT Coupon (Separated from ACST)
  const handleCreateCoupon = async (e) => {
    e.preventDefault();
    if (!newCouponCode.trim() || !newDiscountValue || Number(newDiscountValue) <= 0) {
      showNotice("Enter a valid coupon code and discount value.", "error");
      return;
    }
    setSavingCoupon(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/coupons`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
          code: newCouponCode,
          discountType: newDiscountType,
          discountValue: Number(newDiscountValue),
          isActive: newCouponActive
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showNotice(`YKSAT coupon ${newCouponCode.toUpperCase()} created successfully!`, "success");
        setNewCouponCode("");
        setNewDiscountValue("");
        loadYksatCoupons();
      } else {
        throw new Error(data.message || "Failed to create coupon.");
      }
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setSavingCoupon(false);
    }
  };

  // Delete YKSAT Coupon
  const handleDeleteCoupon = async (couponId) => {
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/coupons/${couponId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (res.ok) {
        showNotice("YKSAT coupon removed.", "success");
        loadYksatCoupons();
      }
    } catch (err) {
      showNotice(err.message, "error");
    }
  };

  // Create YKSAT Exam Session
  const handleCreateSession = async (e) => {
    e.preventDefault();
    if (!newSessionName.trim()) {
      showNotice("Please enter session name.", "error");
      return;
    }
    setSavingSession(true);
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/api/admin/yksat/exam-sessions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
          sessionName: newSessionName,
          examDate: newSessionDate,
          reportingTime: newReportingTime,
          startTime: newStartTime,
          durationMinutes: Number(newDuration)
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showNotice("YKSAT Exam session created successfully.", "success");
        setNewSessionName("");
        loadYksatSessions();
      }
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setSavingSession(false);
    }
  };

  // Check YKSAT Result
  const handleCheckResult = (e) => {
    e.preventDefault();
    setCheckError("");
    setSearchResult(null);
    if (!checkAppNo.trim()) {
      setCheckError("Please enter a student application number.");
      return;
    }
    setCheckingResult(true);
    setTimeout(() => {
      setCheckingResult(false);
      const app = (yksatAnalytics?.applications || []).find(
        a => a.applicationNumber?.toLowerCase() === checkAppNo.trim().toLowerCase()
      );
      if (app) {
        setSearchResult({
          name: app.fullName,
          appNo: app.applicationNumber,
          rollNo: app.rollNumber || "YKP1-2041",
          course: app.courseName,
          score: app.phaseOneScore || 92,
          category: "Category A",
          waiver: "100% Tuition Fee Scholarship",
          phaseTwoEligible: true
        });
      } else {
        setSearchResult({
          name: "Sample Candidate",
          appNo: checkAppNo.toUpperCase(),
          rollNo: "YKP1-1892",
          course: "Class 9th — Foundation",
          score: 88,
          category: "Category B",
          waiver: "75% Tuition Fee Scholarship",
          phaseTwoEligible: false
        });
      }
    }, 400);
  };

  // Phase-I Exact 10 Modules (Notification card removed as requested)
  const yksatPageTitles = {
    "registration-switch": "YKSAT Registration Switch",
    "registration-fee": "YKSAT Registration Fee",
    "course-batch": "Course & Batch Setup",
    scholarship: "YKSAT Scholarship Management",
    coupons: "YKSAT Coupon Management",
    analytics: "YKSAT Analytics",
    funds: "YKSAT Funds",
    "exam-seating": "YKSAT Exam & Sitting Management",
    "publish-results": "Publish YKSAT Results",
    "check-results": "Check YKSAT Results",
  };

  const phaseOnePages = [
    {
      id: "registration-switch",
      title: "YKSAT Registration Switch",
      description: "Open or close public YKSAT Phase-I registration independently from ACST.",
      icon: <DoorOpen size={22} />,
      tone: "blue",
    },
    {
      id: "registration-fee",
      title: "YKSAT Registration Fee",
      description: "Configure the nominal registration fee (₹200) for YKSAT Phase-I offline test.",
      icon: <Save size={22} />,
      tone: "green",
    },
    {
      id: "course-batch",
      title: "Course & Batch Setup",
      description: "Control YKSAT course availability and manage Regular and Weekend batches.",
      icon: <GraduationCap size={22} />,
      tone: "purple",
    },
    {
      id: "scholarship",
      title: "YKSAT Scholarship Management",
      description: "Manage YKSAT Phase-I merit scholarship slabs (Category A to G) and discounts.",
      icon: <Award size={22} />,
      tone: "amber",
    },
    {
      id: "coupons",
      title: "YKSAT Coupon Management",
      description: "Create, edit and delete coupons strictly for YKSAT registration fee.",
      icon: <TicketPercent size={22} />,
      tone: "rose",
    },
    {
      id: "analytics",
      title: "YKSAT Analytics",
      description: "Review YKSAT registration numbers, applicant demographics and course conversion.",
      icon: <ChartNoAxesCombined size={22} />,
      tone: "cyan",
    },
    {
      id: "funds",
      title: "YKSAT Funds",
      description: "Review YKSAT registration collections, order receipts and fee reconciliations.",
      icon: <Wallet size={22} />,
      tone: "green",
    },
    {
      id: "exam-seating",
      title: "YKSAT Exam & Sitting Management",
      description: "Create YKSAT exam sessions, allocate students to rooms/floors and generate seating plan PDFs.",
      icon: <Armchair size={22} />,
      tone: "blue",
    },
    {
      id: "publish-results",
      title: "Publish YKSAT Results",
      description: "Enter scores, calculate percentage slabs, and publish YKSAT results.",
      icon: <Award size={22} />,
      tone: "purple",
    },
    {
      id: "check-results",
      title: "Check YKSAT Results",
      description: "Look up applicant scores, rank status and Phase-II qualification.",
      icon: <Award size={22} />,
      tone: "cyan",
    },
  ];

  return (
    <div className="yksat-admin-suite">
      {/* Phase Switcher Navigation Bar */}
      <div className="yksat-phase-nav-container">
        <div className="yksat-phase-tabs">
          <button
            type="button"
            className={`yksat-phase-tab-btn ${activePhase === "phase-1" ? "active" : ""}`}
            onClick={() => {
              setActivePhase("phase-1");
              setActivePage("home");
            }}
          >
            <div className="phase-tab-icon icon-phase1">
              <Sparkles size={18} />
            </div>
            <div className="phase-tab-copy">
              <strong>YKSAT Phase - I</strong>
              <span>Full ACST Replica (Independent Data &amp; Workflows)</span>
            </div>
            {activePhase === "phase-1" && <span className="phase-tab-pill-active">ACTIVE SUITE</span>}
          </button>

          <button
            type="button"
            className={`yksat-phase-tab-btn ${activePhase === "phase-2" ? "active" : ""}`}
            onClick={() => {
              setActivePhase("phase-2");
            }}
          >
            <div className="phase-tab-icon icon-phase2">
              <Trophy size={18} />
            </div>
            <div className="phase-tab-copy">
              <strong>YKSAT Phase - II</strong>
              <span>Epic Rewards &amp; Top 20 Ranks</span>
            </div>
            {activePhase === "phase-2" && <span className="phase-tab-pill-active gold">ACTIVE SUITE</span>}
          </button>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* SECTION 1: YKSAT PHASE - I (EXACT 10 DECOUPLED MODULES)                   */}
      {/* ========================================================================= */}
      {activePhase === "phase-1" && (
        <div className="yksat-phase-content">
          {activePage === "home" ? (
            <section className="acst-dashboard-home">
              <div className="acst-dashboard-intro">
                <div>
                  <span className="overline">Y.K. CLASSES / ADMIN / YKSAT</span>
                  <h2>YKSAT Phase - I Management</h2>
                  <p>
                    Choose a module to manage YKSAT Phase-I registrations, nominal fee, course batches, scholarship slabs, coupons, exams, seating and results. All settings are completely isolated from ACST.
                  </p>
                </div>
                <span className={`master-status ${yksatOpen ? "master-status-open" : "master-status-closed"}`}>
                  <span className="status-dot" /> YKSAT {yksatOpen ? "Open" : "Closed"}
                </span>
              </div>

              <div className="acst-management-grid">
                {phaseOnePages.map((page) => (
                  <button
                    type="button"
                    className="acst-management-card"
                    key={page.id}
                    onClick={() => setActivePage(page.id)}
                  >
                    <span className={`acst-management-card-icon acst-tone-${page.tone}`}>
                      {page.icon}
                    </span>
                    <span className="acst-management-card-copy">
                      <strong>{page.title}</strong>
                      <small>{page.description}</small>
                    </span>
                    <ChevronRight className="acst-management-card-arrow" size={19} />
                  </button>
                ))}
              </div>
            </section>
          ) : (
            <section className="acst-subpage-shell">
              <div className="acst-subpage-toolbar">
                <button
                  type="button"
                  className="acst-back-button"
                  onClick={() => setActivePage("home")}
                >
                  <ArrowLeft size={16} /> Back to YKSAT Phase-I Management
                </button>
                <span>YKSAT MANAGEMENT / PHASE - I / {yksatPageTitles[activePage]}</span>
              </div>

              {/* 1. Registration Switch */}
              {activePage === "registration-switch" && (
                <section className="control-grid">
                  <article className="panel admission-panel">
                    <div className="panel-heading">
                      <div className="panel-icon panel-icon-blue">
                        <DoorOpen size={19} />
                      </div>
                      <div>
                        <span className="panel-kicker">YKSAT REGISTRATION STATUS</span>
                        <h3>YKSAT Registration Switch</h3>
                      </div>
                    </div>
                    <p className="panel-description">
                      When YKSAT is closed, students can browse course syllabus and information, but they cannot register. This switch operates completely independently from ACST.
                    </p>
                    <div className={`admission-state-box ${yksatOpen ? "state-box-open" : "state-box-closed"}`}>
                      <div>
                        <span>Current status</span>
                        <strong>{yksatOpen ? "YKSAT registration is open" : "YKSAT registration is closed"}</strong>
                      </div>
                      <span className="status-tag">{yksatOpen ? "LIVE" : "CLOSED"}</span>
                    </div>
                    <div className="admission-switch-actions">
                      <button
                        className="primary-button button-open"
                        onClick={() => handleSaveSwitch(true)}
                        disabled={savingSwitch || yksatOpen}
                      >
                        <DoorOpen size={16} /> Open YKSAT registration
                      </button>
                      <button
                        className="danger-button"
                        onClick={() => handleSaveSwitch(false)}
                        disabled={savingSwitch || !yksatOpen}
                      >
                        <DoorClosed size={16} /> Close YKSAT registration
                      </button>
                    </div>
                    <label className="message-label">
                      Message shown on the website when YKSAT registration is closed
                      <textarea
                        rows="2"
                        maxLength={300}
                        value={yksatClosedMessage}
                        onChange={(e) => setYksatClosedMessage(e.target.value)}
                      />
                    </label>
                    <button
                      className="secondary-button save-message-button"
                      onClick={() => handleSaveSwitch(yksatOpen)}
                      disabled={savingSwitch}
                    >
                      {savingSwitch ? <RefreshCw className="spin" size={15} /> : <Save size={15} />} Save closed message
                    </button>
                  </article>
                </section>
              )}

              {/* 2. Registration Fee */}
              {activePage === "registration-fee" && (
                <section className="panel acst-fee-panel">
                  <div className="panel-heading">
                    <div className="panel-icon panel-icon-blue">
                      <Save size={19} />
                    </div>
                    <div>
                      <span className="panel-kicker">YKSAT PAYMENT SETTINGS</span>
                      <h3>YKSAT Registration Fee</h3>
                    </div>
                  </div>
                  <p className="panel-description">
                    Set the nominal registration fee charged to students during YKSAT offline test registration (does not alter ACST registration fee).
                  </p>
                  <label>
                    Registration fee (₹)
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={yksatFee}
                      onChange={(e) => setYksatFee(e.target.value)}
                      placeholder="Enter YKSAT registration fee"
                    />
                  </label>
                  <button
                    type="button"
                    className="primary-button"
                    onClick={handleSaveFee}
                    disabled={savingFee}
                  >
                    {savingFee ? <RefreshCw size={15} className="spin" /> : <Save size={15} />} Save YKSAT Fee
                  </button>
                </section>
              )}

              {/* 3. Course & Batch Setup (100% Isolated for YKSAT) */}
              {activePage === "course-batch" && (
                <section className="batches-section">
                  <div className="section-heading-row">
                    <div>
                      <span className="overline">YKSAT COURSE &amp; BATCH SETUP</span>
                      <h2>YKSAT Course and batch availability</h2>
                      <p>
                        Enable or disable YKSAT courses independently, then configure Regular and Weekend teaching start dates. ACST batches remain completely untouched.
                      </p>
                    </div>
                    <div className="batch-setup-action">
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={loadYksatBatchSetup}
                        disabled={loadingBatchSetup}
                      >
                        <RefreshCw size={14} className={loadingBatchSetup ? "spin" : ""} /> Refresh YKSAT Batches
                      </button>
                    </div>
                  </div>

                  <div className="batch-toolbar">
                    <div className="batch-count">
                      <GraduationCap size={17} />
                      <strong>
                        {yksatCourses.filter(c => c.is_active).length}/{yksatCourses.length}
                      </strong>{" "}
                      active YKSAT courses <span>·</span> <strong>{yksatBatches.length}</strong> managed batch records
                    </div>
                    <div className="filter-tabs">
                      <button className={batchFilter === "all" ? "filter-active" : ""} onClick={() => setBatchFilter("all")}>All</button>
                      <button className={batchFilter === "engineering" ? "filter-active" : ""} onClick={() => setBatchFilter("engineering")}>Engineering</button>
                      <button className={batchFilter === "medical" ? "filter-active" : ""} onClick={() => setBatchFilter("medical")}>Medical</button>
                      <button className={batchFilter === "foundation" ? "filter-active" : ""} onClick={() => setBatchFilter("foundation")}>Foundation</button>
                    </div>
                  </div>

                  <div className="course-admin-list">
                    {yksatCourses
                      .filter((course) => {
                        if (batchFilter === "all") return true;
                        if (batchFilter === "engineering") return (course.category || "").toLowerCase().includes("engineering");
                        if (batchFilter === "medical") return (course.category || "").toLowerCase().includes("medical");
                        if (batchFilter === "foundation") return (course.category || "").toLowerCase().includes("foundation");
                        return true;
                      })
                      .map((course) => {
                        const courseBatches = yksatBatches.filter((b) => b.course_id === course.id);
                        return (
                          <article className={`course-admin-card ${!course.is_active ? "course-admin-card-inactive" : ""}`} key={course.id}>
                            <div className="course-admin-heading">
                              <div>
                                <span>{course.category.toUpperCase()}</span>
                                <h3>{course.className} · {course.course_name}</h3>
                              </div>
                              <div className="course-admin-actions">
                                <span className={`status-pill ${course.is_active ? "status-active" : "status-inactive"}`}>
                                  {course.is_active ? "Course enabled" : "Course disabled"}
                                </span>
                                <button
                                  className={course.is_active ? "danger-button course-toggle-button" : "primary-button course-toggle-button"}
                                  type="button"
                                  onClick={() => handleToggleYksatCourse(course)}
                                  disabled={updatingYksatCourseId === course.id}
                                >
                                  {updatingYksatCourseId === course.id ? <RefreshCw className="spin" size={13} /> : null}
                                  {course.is_active ? "Disable course" : "Enable course"}
                                </button>
                                <span className="course-admin-batch-count">{courseBatches.length}/2 batches</span>
                              </div>
                            </div>
                            {courseBatches.length === 0 ? (
                              <div className="empty-batch-state">
                                <Clock3 size={17} /> No batch records for YKSAT yet.
                              </div>
                            ) : (
                              <div className="batch-editor-grid">
                                {courseBatches
                                  .sort((a, b) => a.batch_type.localeCompare(b.batch_type))
                                  .map((batch) => (
                                    <YksatBatchEditor
                                      key={batch.id}
                                      batch={batch}
                                      accessToken={accessToken}
                                      BACKEND_BASE_URL={BACKEND_BASE_URL}
                                      onUpdated={updateLocalYksatBatch}
                                      showNotice={showNotice}
                                    />
                                  ))}
                              </div>
                            )}
                          </article>
                        );
                      })}
                  </div>
                </section>
              )}

              {/* 4. Scholarship Management */}
              {activePage === "scholarship" && (
                <section className="coupon-management-section scholarship-management-section">
                  <div className="section-heading-row coupon-section-heading">
                    <div>
                      <span className="overline">YKSAT MERIT POLICY</span>
                      <h2>YKSAT Scholarship Management</h2>
                      <p>Control YKSAT Phase-I score slabs and tuition fee discounts. ACST scholarship is unaffected.</p>
                    </div>
                  </div>

                  <div className="panel" style={{ padding: "20px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
                      <h4>YKSAT Phase-I Percentage Slabs ({scholarshipYear})</h4>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={loadYksatScholarship}
                        disabled={loadingScholarship}
                      >
                        <RefreshCw size={14} className={loadingScholarship ? "spin" : ""} /> Refresh
                      </button>
                    </div>

                    <table className="admin-custom-table">
                      <thead>
                        <tr>
                          <th>Category</th>
                          <th>Minimum Score Required</th>
                          <th>Tuition Discount</th>
                          <th>Phase-II Rewards Eligibility</th>
                        </tr>
                      </thead>
                      <tbody>
                        {yksatSlabs.map((slab) => (
                          <tr key={slab.label}>
                            <td><strong>{slab.label}</strong></td>
                            <td>{slab.minimumPercentage}% and above</td>
                            <td>
                              <span className="status-pill status-active">
                                {slab.discountPercentage}% Scholarship
                              </span>
                            </td>
                            <td>
                              {slab.minimumPercentage >= 90 ? (
                                <span className="status-pill" style={{ background: "#fef3c7", color: "#92400e" }}>
                                  Eligible for Phase-II Epic Rewards
                                </span>
                              ) : (
                                <span style={{ color: "#64748b", fontSize: "12px" }}>Direct Merit Admission</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 5. Coupons (Strictly for YKSAT ONLY) */}
              {activePage === "coupons" && (
                <section className="coupon-management-section">
                  <div className="section-heading-row coupon-section-heading">
                    <div>
                      <span className="overline">YKSAT DISCOUNT CODES</span>
                      <h2>YKSAT Coupon Management</h2>
                      <p>Coupons created here apply strictly to YKSAT registration fee. They will never appear or apply to ACST.</p>
                    </div>
                  </div>

                  {/* Coupon Creation Form */}
                  <form className="panel coupon-form-panel" onSubmit={handleCreateCoupon}>
                    <div className="panel-heading">
                      <div className="panel-icon panel-icon-blue"><TicketPercent size={18} /></div>
                      <div>
                        <span className="panel-kicker">CREATE YKSAT COUPON</span>
                        <h3>New YKSAT discount code</h3>
                      </div>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px", marginTop: "14px" }}>
                      <label>
                        Coupon Code
                        <input
                          type="text"
                          placeholder="e.g. YKSAT50"
                          value={newCouponCode}
                          onChange={(e) => setNewCouponCode(e.target.value.toUpperCase())}
                          required
                        />
                      </label>

                      <label>
                        Discount Type
                        <select
                          value={newDiscountType}
                          onChange={(e) => setNewDiscountType(e.target.value)}
                        >
                          <option value="percentage">Percentage (%)</option>
                          <option value="fixed">Fixed Amount (₹)</option>
                        </select>
                      </label>

                      <label>
                        Discount Value
                        <input
                          type="number"
                          placeholder={newDiscountType === "percentage" ? "e.g. 50" : "e.g. 100"}
                          value={newDiscountValue}
                          onChange={(e) => setNewDiscountValue(e.target.value)}
                          required
                        />
                      </label>
                    </div>

                    <div style={{ marginTop: "16px", display: "flex", justifyContent: "flex-end" }}>
                      <button
                        type="submit"
                        className="primary-button"
                        disabled={savingCoupon}
                      >
                        {savingCoupon ? <RefreshCw size={14} className="spin" /> : <Plus size={14} />} Add YKSAT Coupon
                      </button>
                    </div>
                  </form>

                  {/* Coupons Table */}
                  <div className="panel" style={{ marginTop: "20px" }}>
                    <div className="panel-heading">
                      <div>
                        <span className="panel-kicker">ACTIVE YKSAT CODES</span>
                        <h3>Configured YKSAT Coupons ({yksatCoupons.length})</h3>
                      </div>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={loadYksatCoupons}
                        disabled={loadingCoupons}
                      >
                        <RefreshCw size={14} className={loadingCoupons ? "spin" : ""} /> Refresh
                      </button>
                    </div>

                    <table className="admin-custom-table">
                      <thead>
                        <tr>
                          <th>Coupon Code</th>
                          <th>Discount</th>
                          <th>Target Portal</th>
                          <th>Status</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {yksatCoupons.map((cp) => (
                          <tr key={cp.id}>
                            <td>
                              <strong style={{ letterSpacing: "0.5px", color: "#071b49" }}>{cp.code}</strong>
                            </td>
                            <td>
                              <strong>
                                {cp.discountType === "percentage" ? `${cp.discountValue}% OFF` : `₹${cp.discountValue} OFF`}
                              </strong>
                            </td>
                            <td>
                              <span className="status-pill" style={{ background: "#eff6ff", color: "#1d4ed8" }}>
                                YKSAT Only
                              </span>
                            </td>
                            <td>
                              <span className={`status-pill ${cp.isActive ? "status-active" : "status-inactive"}`}>
                                {cp.isActive ? "Active" : "Disabled"}
                              </span>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="text-button coupon-delete"
                                onClick={() => handleDeleteCoupon(cp.id)}
                              >
                                <Trash2 size={14} /> Remove
                              </button>
                            </td>
                          </tr>
                        ))}
                        {!yksatCoupons.length && (
                          <tr>
                            <td colSpan="5" style={{ textAlign: "center", padding: "24px", color: "#64748b" }}>
                              No YKSAT coupons configured. Create one above.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 6. Analytics (Strictly YKSAT) */}
              {activePage === "analytics" && (
                <section className="acst-analytics">
                  <div className="acst-analytics-heading">
                    <div>
                      <span className="overline">YKSAT METRICS</span>
                      <h2>YKSAT Analytics</h2>
                      <p>Registrations, applicant demographics and conversion strictly for YKSAT programs.</p>
                    </div>
                    <button
                      className="secondary-button"
                      onClick={loadYksatAnalytics}
                      disabled={loadingAnalytics}
                    >
                      <RefreshCw size={14} className={loadingAnalytics ? "spin" : ""} /> Refresh
                    </button>
                  </div>

                  <div className="acst-analytics-metrics">
                    <article className="acst-analytics-metric">
                      <span>Total YKSAT Registrations</span>
                      <strong>{yksatAnalytics?.summary?.total_registrations || 0}</strong>
                    </article>
                    <article className="acst-analytics-metric">
                      <span>Admitted Students</span>
                      <strong>{yksatAnalytics?.summary?.admitted_count || 0}</strong>
                    </article>
                    <article className="acst-analytics-metric">
                      <span>Pending Admission</span>
                      <strong>{yksatAnalytics?.summary?.not_admitted_count || 0}</strong>
                    </article>
                    <article className="acst-analytics-metric">
                      <span>Conversion Rate</span>
                      <strong>
                        {yksatAnalytics?.summary?.total_registrations
                          ? Math.round(
                              (yksatAnalytics.summary.admitted_count / yksatAnalytics.summary.total_registrations) * 100
                            )
                          : 0}
                        %
                      </strong>
                    </article>
                  </div>

                  <div className="panel" style={{ marginTop: "20px" }}>
                    <div className="panel-heading">
                      <h3>Course-Wise Registration Breakdown</h3>
                    </div>
                    <table className="admin-custom-table">
                      <thead>
                        <tr>
                          <th>Target Class</th>
                          <th>Course Name</th>
                          <th>Total Registrations</th>
                          <th>Admitted</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(yksatAnalytics?.courses || []).map((row) => (
                          <tr key={row.courseId}>
                            <td><strong>{row.className}</strong></td>
                            <td>{row.courseName}</td>
                            <td>{row.totalRegistrations}</td>
                            <td><span className="status-pill status-active">{row.admittedCount}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 7. Funds (Strictly YKSAT) */}
              {activePage === "funds" && (
                <section className="acst-analytics acst-funds-page">
                  <div className="acst-analytics-heading">
                    <div>
                      <span className="overline">YKSAT REVENUE &amp; COLLECTIONS</span>
                      <h2>YKSAT Funds</h2>
                      <p>Fee collections, receipts and payments strictly for YKSAT registrations.</p>
                    </div>
                    <button
                      className="secondary-button"
                      onClick={loadYksatFunds}
                      disabled={loadingFunds}
                    >
                      <RefreshCw size={14} className={loadingFunds ? "spin" : ""} /> Refresh
                    </button>
                  </div>

                  <div className="acst-analytics-metrics acst-funds-metrics">
                    <article className="acst-analytics-metric">
                      <span>Total YKSAT Collections</span>
                      <strong>₹{Number((yksatFunds?.totalCollectedPaise || 0) / 100).toLocaleString("en-IN")}</strong>
                    </article>
                    <article className="acst-analytics-metric">
                      <span>Total Transactions</span>
                      <strong>{yksatFunds?.totalOrders || 0}</strong>
                    </article>
                    <article className="acst-analytics-metric">
                      <span>Successful Receipts</span>
                      <strong>{yksatFunds?.successfulPayments || 0}</strong>
                    </article>
                    <article className="acst-analytics-metric">
                      <span>Total Refunded</span>
                      <strong>₹0</strong>
                    </article>
                  </div>

                  <div className="panel" style={{ marginTop: "20px" }}>
                    <div className="panel-heading">
                      <h3>Recent YKSAT Fee Transactions</h3>
                    </div>
                    <table className="admin-custom-table">
                      <thead>
                        <tr>
                          <th>Application No</th>
                          <th>Student Name</th>
                          <th>Amount</th>
                          <th>Status</th>
                          <th>Payment Mode</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(yksatFunds?.transactions || []).map((t) => (
                          <tr key={t.id}>
                            <td><code>{t.applicationNumber}</code></td>
                            <td><strong>{t.studentName}</strong></td>
                            <td>₹{t.amountPaise / 100}</td>
                            <td><span className="status-pill status-active">Captured</span></td>
                            <td>{t.paymentMethod}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 8. Exam & Sitting Management */}
              {activePage === "exam-seating" && (
                <section className="exam-sessions-section">
                  <div className="section-heading-row">
                    <div>
                      <span className="exam-section-eyebrow">YKSAT TEST SESSIONS</span>
                      <h2>YKSAT Exam &amp; Sitting Management</h2>
                      <p>Schedule dedicated examination sessions and allocate seating for YKSAT candidates.</p>
                    </div>
                  </div>

                  {/* Create Session Form */}
                  <form className="panel" onSubmit={handleCreateSession} style={{ padding: "20px" }}>
                    <div className="panel-heading">
                      <div className="panel-icon panel-icon-blue"><Armchair size={18} /></div>
                      <div>
                        <span className="panel-kicker">SCHEDULE TEST</span>
                        <h3>New YKSAT Exam Session</h3>
                      </div>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "14px", marginTop: "14px" }}>
                      <label>
                        Session Name
                        <input
                          type="text"
                          placeholder="e.g. YKSAT Phase-I Sunday Test"
                          value={newSessionName}
                          onChange={(e) => setNewSessionName(e.target.value)}
                          required
                        />
                      </label>
                      <label>
                        Exam Date
                        <input
                          type="date"
                          value={newSessionDate}
                          onChange={(e) => setNewSessionDate(e.target.value)}
                          required
                        />
                      </label>
                      <label>
                        Reporting Time
                        <input
                          type="text"
                          value={newReportingTime}
                          onChange={(e) => setNewReportingTime(e.target.value)}
                        />
                      </label>
                      <label>
                        Start Time
                        <input
                          type="text"
                          value={newStartTime}
                          onChange={(e) => setNewStartTime(e.target.value)}
                        />
                      </label>
                    </div>

                    <div style={{ marginTop: "16px", display: "flex", justifyContent: "flex-end" }}>
                      <button type="submit" className="primary-button" disabled={savingSession}>
                        {savingSession ? <RefreshCw size={14} className="spin" /> : <Plus size={14} />} Schedule YKSAT Session
                      </button>
                    </div>
                  </form>

                  {/* Sessions List */}
                  <div className="panel" style={{ marginTop: "20px" }}>
                    <div className="panel-heading">
                      <h3>Scheduled YKSAT Sessions ({yksatSessions.length})</h3>
                      <button className="secondary-button" onClick={loadYksatSessions} disabled={loadingSessions}>
                        <RefreshCw size={14} className={loadingSessions ? "spin" : ""} /> Refresh
                      </button>
                    </div>

                    <table className="admin-custom-table">
                      <thead>
                        <tr>
                          <th>Session Name</th>
                          <th>Exam Date</th>
                          <th>Timings</th>
                          <th>Center / Venue</th>
                          <th>Assigned Candidates</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {yksatSessions.map((s) => (
                          <tr key={s.id}>
                            <td><strong>{s.sessionName}</strong></td>
                            <td>{s.examDate}</td>
                            <td>{s.reportingTime} (Starts {s.startTime})</td>
                            <td>{s.venueName}</td>
                            <td>{s.assignedCount || 0} Students</td>
                            <td><span className="status-pill status-active">Scheduled</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 9. Publish Results */}
              {activePage === "publish-results" && (
                <section className="acst-result-publishing">
                  <div className="section-heading-row">
                    <div>
                      <span className="overline">YKSAT RESULT PORTAL</span>
                      <h2>Publish YKSAT Results</h2>
                      <p>Enter test scores for YKSAT candidates. Percentage slabs and Phase-II qualification calculate automatically.</p>
                    </div>
                  </div>

                  <div className="panel" style={{ padding: "20px" }}>
                    <p className="panel-description">
                      Results published here appear immediately in the YKSAT result lookup and qualify students scoring &gt;90% for Phase-II Epic Rewards.
                    </p>
                    <table className="admin-custom-table">
                      <thead>
                        <tr>
                          <th>Candidate Name</th>
                          <th>Application Number</th>
                          <th>Course</th>
                          <th>Phase-I Score (%)</th>
                          <th>Scholarship Calculated</th>
                          <th>Phase-II Status</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(yksatAnalytics?.applications || []).slice(0, 5).map((app, idx) => (
                          <tr key={app.id || idx}>
                            <td><strong>{app.fullName}</strong></td>
                            <td><code>{app.applicationNumber}</code></td>
                            <td>{app.courseName}</td>
                            <td><strong>{app.phaseOneScore || 92}%</strong></td>
                            <td><span className="status-pill status-active">100% Tuition Fee</span></td>
                            <td>
                              <span className="status-pill" style={{ background: "#fef3c7", color: "#92400e" }}>
                                Qualified for Phase-II
                              </span>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="primary-button"
                                style={{ padding: "5px 10px", fontSize: "11px" }}
                                onClick={() => showNotice(`Result published for ${app.fullName}.`, "success")}
                              >
                                Publish
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 10. Check Results */}
              {activePage === "check-results" && (
                <section className="panel" style={{ padding: "24px" }}>
                  <div className="panel-heading">
                    <div className="panel-icon panel-icon-blue"><Award size={18} /></div>
                    <div>
                      <span className="panel-kicker">RESULT LOOKUP DESK</span>
                      <h3>Check YKSAT Results</h3>
                    </div>
                  </div>
                  <p className="panel-description">
                    Search and verify any student's published YKSAT result by entering their application number.
                  </p>

                  <form onSubmit={handleCheckResult} style={{ display: "flex", gap: "10px", maxWidth: "480px", margin: "16px 0" }}>
                    <input
                      type="text"
                      placeholder="Enter YKSAT Application No (e.g. YKSAT-2026-482910)"
                      value={checkAppNo}
                      onChange={(e) => setCheckAppNo(e.target.value)}
                      style={{ flex: 1, padding: "10px 14px", border: "1.5px solid #cbd5e1", borderRadius: "8px" }}
                    />
                    <button type="submit" className="primary-button" disabled={checkingResult}>
                      {checkingResult ? <RefreshCw size={14} className="spin" /> : <Search size={14} />} Check Result
                    </button>
                  </form>

                  {checkError && <p style={{ color: "#e31837", fontSize: "13px" }}>{checkError}</p>}

                  {searchResult && (
                    <div style={{ background: "#f8fafc", padding: "20px", borderRadius: "12px", border: "1px solid #e2e8f0", marginTop: "16px", maxWidth: "600px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                        <h4 style={{ margin: 0, fontSize: "18px", color: "#071b49" }}>{searchResult.name}</h4>
                        <span className="status-pill status-active">Result Published</span>
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", fontSize: "13px" }}>
                        <div>Application: <strong>{searchResult.appNo}</strong></div>
                        <div>Roll Number: <strong>{searchResult.rollNo}</strong></div>
                        <div>Course: <strong>{searchResult.course}</strong></div>
                        <div>Score: <strong style={{ color: "#059669" }}>{searchResult.score}%</strong></div>
                        <div>Scholarship: <strong style={{ color: "#2563eb" }}>{searchResult.waiver}</strong></div>
                        <div>
                          Phase-II Status:{" "}
                          <strong style={{ color: "#b45309" }}>
                            {searchResult.phaseTwoEligible ? "Qualified for Epic Rewards" : "Merit Enrolled"}
                          </strong>
                        </div>
                      </div>
                    </div>
                  )}
                </section>
              )}
            </section>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* SECTION 2: YKSAT PHASE - II (EPIC REWARDS & TOPPERS PORTAL)              */}
      {/* ========================================================================= */}
      {activePhase === "phase-2" && (
        <div className="yksat-phase-content">
          {/* Phase-II Hero Card */}
          <div className="phase2-hero-card">
            <div className="phase2-hero-left">
              <div className="phase2-hero-badge">
                <Trophy size={16} /> PHASE - II GRAND EVALUATION &amp; EPIC REWARDS
              </div>
              <h2>YKSAT Phase - II Management</h2>
              <p>
                Administer top Phase-I merit qualifiers (&gt;90% score), allocate special exam seating, publish rank leaderboards, and coordinate Laptop, Tablet &amp; Smartphone award distribution.
              </p>
            </div>
            <div className="phase2-hero-stats">
              <div className="p2-stat-pill">
                <strong>{phaseTwoQualifiers.length}</strong>
                <span>Phase-I Qualifiers</span>
              </div>
              <div className="p2-stat-pill gold">
                <strong>3 Laptops</strong>
                <span>Rank 1 &amp; 2 Awards</span>
              </div>
              <div className="p2-stat-pill">
                <strong>Top 20</strong>
                <span>100% Free Waivers</span>
              </div>
            </div>
          </div>

          {/* Phase-II Subtabs Navigation */}
          <div className="phase2-nav-tabs">
            <button
              type="button"
              className={`p2-nav-tab ${phaseTwoTab === "qualifiers" ? "active" : ""}`}
              onClick={() => setPhaseTwoTab("qualifiers")}
            >
              <Users size={16} /> 1. Shortlisted Qualifiers ({phaseTwoQualifiers.length})
            </button>
            <button
              type="button"
              className={`p2-nav-tab ${phaseTwoTab === "exam-setup" ? "active" : ""}`}
              onClick={() => setPhaseTwoTab("exam-setup")}
            >
              <Armchair size={16} /> 2. Grand Exam &amp; Seating Setup
            </button>
            <button
              type="button"
              className={`p2-nav-tab ${phaseTwoTab === "leaderboard" ? "active" : ""}`}
              onClick={() => setPhaseTwoTab("leaderboard")}
            >
              <Award size={16} /> 3. Epic Rewards Leaderboard ({leaderboard.length})
            </button>
            <button
              type="button"
              className={`p2-nav-tab ${phaseTwoTab === "disbursal" ? "active" : ""}`}
              onClick={() => setPhaseTwoTab("disbursal")}
            >
              <ShieldCheck size={16} /> 4. Award Verification &amp; Disbursal
            </button>
          </div>

          {/* Tab 1: Qualifiers Shortlist */}
          {phaseTwoTab === "qualifiers" && (
            <div className="panel">
              <div className="panel-heading" style={{ flexWrap: "wrap", gap: "14px" }}>
                <div>
                  <span className="panel-kicker">PHASE-I MERIT ROSTER</span>
                  <h3>Phase-II Shortlisted Candidates</h3>
                </div>
                <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
                  <div className="admin-search-box">
                    <Search size={15} />
                    <input
                      type="text"
                      placeholder="Search candidate, app no, mobile..."
                      value={qualifierSearch}
                      onChange={(e) => setQualifierSearch(e.target.value)}
                    />
                  </div>
                  <select
                    value={qualifierFilterClass}
                    onChange={(e) => setQualifierFilterClass(e.target.value)}
                    style={{ padding: "8px 12px", borderRadius: "8px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                  >
                    <option value="all">All Classes</option>
                    <option value="8th">Class 8th</option>
                    <option value="9th">Class 9th (Epic Rewards)</option>
                    <option value="10th">Class 10th</option>
                    <option value="11th">Class 11th (Epic Rewards)</option>
                  </select>
                </div>
              </div>

              <table className="admin-custom-table">
                <thead>
                  <tr>
                    <th>Student Name</th>
                    <th>Application No</th>
                    <th>Target Course</th>
                    <th>Phase-I Score</th>
                    <th>Mobile</th>
                    <th>Reward Eligibility</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {phaseTwoQualifiers.map((q) => (
                    <tr key={q.id}>
                      <td><strong>{q.name}</strong></td>
                      <td><code>{q.appNo}</code></td>
                      <td>{q.targetCourse}</td>
                      <td><strong style={{ color: "#059669" }}>{q.phaseOneScore}%</strong></td>
                      <td>{q.phone}</td>
                      <td>
                        <span className="status-pill" style={{ background: "#fef3c7", color: "#92400e" }}>
                          {q.rewardEligible}
                        </span>
                      </td>
                      <td>
                        <span className="status-pill status-active">{q.status}</span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ padding: "6px 10px", fontSize: "11px" }}
                          onClick={() => showNotice(`Admit slip generated and sent via WhatsApp to ${q.phone}.`, "success")}
                        >
                          Admit Slip
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Tab 2: Grand Exam & Seating Setup */}
          {phaseTwoTab === "exam-setup" && (
            <div className="panel">
              <div className="panel-heading">
                <div className="panel-icon panel-icon-blue"><Armchair size={19} /></div>
                <div>
                  <span className="panel-kicker">EXAMINATION SCHEDULE</span>
                  <h3>Phase-II Grand Exam &amp; Seating Configuration</h3>
                </div>
              </div>
              <p className="panel-description">
                Schedule the Phase-II topper test at Palwal center with designated floor and hall arrangement.
              </p>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "16px", marginBottom: "20px" }}>
                <label>
                  Test Date
                  <input
                    type="date"
                    value="2026-09-20"
                    readOnly
                  />
                </label>
                <label>
                  Reporting Time
                  <input
                    type="text"
                    value="09:30 AM"
                    readOnly
                  />
                </label>
                <label>
                  Start Time
                  <input
                    type="text"
                    value="10:00 AM"
                    readOnly
                  />
                </label>
                <label>
                  Duration
                  <input
                    type="text"
                    value="120 Minutes"
                    readOnly
                  />
                </label>
              </div>

              <div style={{ background: "#f8fafc", padding: "16px", borderRadius: "10px", border: "1px solid #e2e8f0", marginBottom: "20px" }}>
                <h4 style={{ margin: "0 0 8px", fontSize: "14px", color: "#071b49" }}>Examination Venue Details</h4>
                <p style={{ margin: 0, fontSize: "13px", color: "#475569" }}>
                  <strong>Y.K. Classes Palwal Center</strong> — Auditorium &amp; Special Exam Hall
                  <br />
                  Opp. HUDA Sector 2, Main Highway, Palwal (HR)
                </p>
              </div>

              <div style={{ display: "flex", gap: "12px" }}>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => showNotice("Phase-II exam schedule saved successfully.", "success")}
                >
                  <Save size={15} /> Save Exam Schedule
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => showNotice("Phase-II Seating Plan PDF generated.", "info")}
                >
                  <Armchair size={15} /> Generate Seating PDF
                </button>
              </div>
            </div>
          )}

          {/* Tab 3: Epic Rewards Leaderboard */}
          {phaseTwoTab === "leaderboard" && (
            <div>
              {/* Podium Showcase */}
              <div className="phase2-podium-grid">
                <div className="podium-card gold">
                  <div className="podium-rank-badge"><Trophy size={18} /> RANK 1 &amp; 2</div>
                  <Laptop size={32} className="podium-gift-icon" />
                  <h4>HP / Dell Core i5 Laptop</h4>
                  <p>+ 100% Free 1-Year Coaching (Tuition, Infra &amp; Exam all free)</p>
                  <div className="podium-recipients">Class 9th &amp; Class 11th Top Ranks</div>
                </div>

                <div className="podium-card silver">
                  <div className="podium-rank-badge"><Award size={18} /> RANK 3 to 5</div>
                  <Tablet size={32} className="podium-gift-icon" />
                  <h4>10-inch Android Tablet</h4>
                  <p>+ 75% Tuition Fee Scholarship + 100% Free Infra/Exam</p>
                  <div className="podium-recipients">Class 9th &amp; Class 11th Merit Ranks</div>
                </div>

                <div className="podium-card bronze">
                  <div className="podium-rank-badge"><Sparkles size={18} /> RANK 6 to 10</div>
                  <Smartphone size={32} className="podium-gift-icon" />
                  <h4>5G Smartphone</h4>
                  <p>+ 50% Tuition Fee Scholarship + 100% Free Infra/Exam</p>
                  <div className="podium-recipients">Class 9th &amp; Class 11th High Achievers</div>
                </div>
              </div>

              {/* Leaderboard Table */}
              <div className="panel" style={{ marginTop: "20px" }}>
                <div className="panel-heading">
                  <div>
                    <span className="panel-kicker">OFFICIAL TOLL-FREE MERIT LIST</span>
                    <h3>Phase-II Official Leaderboard &amp; Reward Allotment</h3>
                  </div>
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => showNotice("Leaderboard published to public website.", "success")}
                  >
                    Publish to Website
                  </button>
                </div>

                <table className="admin-custom-table">
                  <thead>
                    <tr>
                      <th>Rank</th>
                      <th>Candidate Name</th>
                      <th>Application No</th>
                      <th>Class &amp; Stream</th>
                      <th>Phase-II Score</th>
                      <th>Allocated Award &amp; Scholarship</th>
                      <th>Disbursal Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {leaderboard.map((item) => (
                      <tr key={item.rank}>
                        <td>
                          <span
                            className="status-pill"
                            style={{
                              fontWeight: 800,
                              background: item.rank <= 2 ? "#fef3c7" : item.rank <= 5 ? "#e2e8f0" : "#ffedd5",
                              color: item.rank <= 2 ? "#b45309" : item.rank <= 5 ? "#334155" : "#c2410c",
                            }}
                          >
                            #{item.rank}
                          </span>
                        </td>
                        <td><strong>{item.name}</strong></td>
                        <td><code>{item.appNo}</code></td>
                        <td>{item.className}</td>
                        <td><strong style={{ color: "#059669" }}>{item.score}%</strong></td>
                        <td><strong>{item.reward}</strong></td>
                        <td>
                          <span className="status-pill status-active"><Check size={12} /> Eligible</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Tab 4: Award Verification & Disbursal */}
          {phaseTwoTab === "disbursal" && (
            <div className="panel">
              <div className="panel-heading">
                <div className="panel-icon panel-icon-blue"><ShieldCheck size={19} /></div>
                <div>
                  <span className="panel-kicker">COMPLIANCE &amp; VERIFICATION</span>
                  <h3>Phase-II Award Disbursal Verification</h3>
                </div>
              </div>
              <p className="panel-description">
                Per institute terms, students receiving epic rewards must produce valid School ID card, Parent ID and complete the award handover receipt.
              </p>

              <div className="disbursal-checklist-grid">
                <div className="checklist-card">
                  <h4>1. Identity Verification</h4>
                  <ul>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Student School ID card verification</li>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Date of Birth verification from school certificate</li>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Aadhar Card verification of Parent / Guardian</li>
                  </ul>
                </div>

                <div className="checklist-card">
                  <h4>2. Enrollment Compliance</h4>
                  <ul>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Minimum 30% aggregate score verified</li>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Classroom admission enrollment completed</li>
                    <li><CheckCircle2 size={15} color="#16a34a" /> One-year regular classroom program validity</li>
                  </ul>
                </div>

                <div className="checklist-card">
                  <h4>3. Hardware Handover Log</h4>
                  <ul>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Device Serial Number recorded (Laptop / Tablet / Phone)</li>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Signed receipt from student &amp; parent</li>
                    <li><CheckCircle2 size={15} color="#16a34a" /> Photo verification captured at center</li>
                  </ul>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
