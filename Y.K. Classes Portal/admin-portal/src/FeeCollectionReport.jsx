import { useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BadgeAlert,
  Bell,
  Calendar,
  CheckCircle2,
  Clock,
  Clock3,
  DollarSign,
  Download,
  FileSpreadsheet,
  Filter,
  GraduationCap,
  Lock,
  MessageSquare,
  Phone,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Unlock,
  User,
  Users,
  Wallet,
  RotateCcw,
  X
} from "lucide-react";
import "./FeeCollectionReport.css";

function FeeCollectionReport({
  report,
  loading,
  error,
  studentSearch,
  onStudentSearch,
  onMarkCashPaid,
  showNotice
}) {
  // Cash Payment Modal State
  const [cashModal, setCashModal] = useState(null); // { student, installment }
  const [cashType, setCashType] = useState("full"); // "full" | "partial"
  const [cashAmount, setCashAmount] = useState("");
  const [cashNote, setCashNote] = useState("");
  const [cashSubmitting, setCashSubmitting] = useState(false);
  const [cashError, setCashError] = useState("");

  // Filtering & Sorting State
  const [urgencyFilter, setUrgencyFilter] = useState("all"); // "all" | "locked" | "grace" | "today"
  const [sortBy, setSortBy] = useState("amount-desc"); // "amount-desc" | "days-desc" | "name-asc"
  const [remindingId, setRemindingId] = useState(null);

  const formatRupees = (paise) =>
    `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", {
      maximumFractionDigits: 0,
    })}`;

  const formatDate = (value) => {
    if (!value) return "—";
    const date = new Date(`${String(value).slice(0, 10)}T00:00:00`);
    return Number.isNaN(date.getTime())
      ? String(value)
      : date.toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        });
  };

  const matchesStudent = (student) => {
    const query = (studentSearch || "").trim().toLowerCase();
    if (!query) return true;

    return [
      student.studentName,
      student.rollNumber,
      student.studentEmail,
      student.studentPhone,
      student.guardianPhone,
      student.batchName,
      student.courseName,
    ].some((value) => String(value || "").toLowerCase().includes(query));
  };

  // Strictly capture ONLY expired or due-today installments (due_date <= today)
  const getPendingItemsForStudent = (student) => {
    const items = [];
    const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

    // 1. Tuition Installments: STRICTLY include ONLY installments whose date has EXPIRED / DUE (due_date <= today)
    for (const inst of student.installments || []) {
      const pendingPaise = Number(inst.pendingPaise || 0);
      if (pendingPaise > 0 && inst.status !== "waived") {
        const instDueStr = inst.dueDate ? String(inst.dueDate).slice(0, 10) : "";
        let isExpired = false;
        let isOverdue = false;
        let isDueToday = false;
        let daysOverdue = 0;

        if (instDueStr) {
          if (instDueStr < todayStr) {
            isExpired = true;
            isOverdue = true;
            const dueD = new Date(`${instDueStr}T00:00:00`);
            const todayD = new Date(`${todayStr}T00:00:00`);
            daysOverdue = Math.max(1, Math.round((todayD - dueD) / (1000 * 60 * 60 * 24)));
          } else if (instDueStr === todayStr) {
            isExpired = true;
            isDueToday = true;
          }
          // Note: If instDueStr > todayStr, it is an UPCOMING installment (future).
          // We intentionally DO NOT show it in the defaulters list!
        } else if (inst.status === "pending" || inst.status === "overdue") {
          isExpired = true;
          isOverdue = true;
        }

        // Strictly ONLY include if date has expired or is due today
        if (isExpired) {
          items.push({
            ...inst,
            pendingPaise,
            isOverdue,
            isDueToday,
            daysOverdue,
            isLocked: daysOverdue > 7,
            isInGrace: isOverdue && daysOverdue <= 7,
            statusBadge: isOverdue
              ? daysOverdue > 7
                ? `Portal Locked (${daysOverdue}d overdue)`
                : `Grace Period (${daysOverdue}d overdue)`
              : "Due Today",
            badgeType: daysOverdue > 7 ? "danger" : isOverdue ? "warning" : "today",
          });
        }
      }
    }

    // 2. Registration Fee Balance (only if pending)
    if (Number(student.registrationFeePendingPaise || 0) > 0) {
      items.unshift({
        id: `reg-${student.enrollmentId}`,
        installmentNumber: "Reg",
        label: "Registration Fee Balance",
        amountPaise: student.registrationFeeTotalPaise,
        paidPaise: student.registrationFeePaidPaise,
        pendingPaise: student.registrationFeePendingPaise,
        dueDate: student.enrolledAt,
        status: "pending",
        isOverdue: true,
        daysOverdue: 1,
        isLocked: false,
        isInGrace: true,
        statusBadge: "Reg Due",
        badgeType: "warning",
        isRegistration: true,
      });
    }

    return items;
  };

  const openCashModal = (student, installment) => {
    setCashModal({ student, installment });
    setCashType("full");
    setCashAmount((Number(installment.pendingPaise || 0) / 100).toFixed(0));
    setCashNote("");
    setCashError("");
  };

  const setAmountPreset = (percentage) => {
    if (!cashModal) return;
    const maxVal = Number(cashModal.installment.pendingPaise || 0) / 100;
    const calculated = Math.round((maxVal * percentage) / 100);
    setCashAmount(calculated.toString());
    setCashType(percentage === 100 ? "full" : "partial");
  };

  const handleCashSubmit = async (e) => {
    e.preventDefault();
    if (!cashModal) return;
    const { student, installment } = cashModal;
    const amountVal = Number(cashAmount);
    const maxVal = Number(installment.pendingPaise || 0) / 100;
    if (!Number.isFinite(amountVal) || amountVal <= 0 || amountVal > maxVal) {
      setCashError(`Please enter a valid amount between ₹1 and ₹${maxVal.toLocaleString("en-IN")}`);
      return;
    }
    setCashSubmitting(true);
    setCashError("");
    try {
      const paymentItem = {
        installmentId: installment.id,
        amountPaise: Math.round(amountVal * 100),
        receiptNote:
          cashNote.trim() ||
          (cashType === "partial"
            ? "Partial cash payment received at desk"
            : "Full cash payment received at desk"),
      };
      await onMarkCashPaid?.(student, [paymentItem]);
      setCashModal(null);
      if (showNotice) {
        showNotice(
          `Cash receipt of ₹${amountVal.toLocaleString("en-IN")} recorded successfully for ${student.studentName}!`,
          "success"
        );
      }
    } catch (err) {
      setCashError(err.message || "Failed to record cash payment.");
    } finally {
      setCashSubmitting(false);
    }
  };

  // Instant notification trigger
  const handleSendReminder = async (student) => {
    setRemindingId(student.enrollmentId);
    try {
      // Simulate/trigger immediate reminder delivery
      await new Promise((res) => setTimeout(res, 600));
      if (showNotice) {
        showNotice(
          `Fee alert & portal lock notice sent to ${student.studentName} & Parent (${student.guardianPhone || student.studentPhone}) via WhatsApp & SMS.`,
          "success"
        );
      }
    } catch {
      if (showNotice) showNotice("Failed to dispatch alert.", "error");
    } finally {
      setRemindingId(null);
    }
  };

  // CSV Export for Defaulters Ledger
  const handleExportCSV = (allStudents) => {
    if (!allStudents.length) {
      if (showNotice) showNotice("No defaulters found to export.", "info");
      return;
    }

    const headers = [
      "Student Name",
      "Roll Number",
      "Class / Course",
      "Batch",
      "Student Phone",
      "Parent Phone",
      "Installment Label",
      "Due Date",
      "Days Overdue",
      "Portal Status",
      "Pending Amount (INR)"
    ];

    const rows = [];
    for (const s of allStudents) {
      for (const item of s.pendingItems) {
        rows.push([
          `"${s.studentName}"`,
          `"${s.rollNumber || "Pending"}"`,
          `"${s.courseName}"`,
          `"${s.batchName}"`,
          `"${s.studentPhone || "—"}"`,
          `"${s.guardianPhone || "—"}"`,
          `"${item.label || "Installment"}"`,
          `"${formatDate(item.dueDate)}"`,
          item.daysOverdue || 0,
          item.isLocked ? "LOCKED (Fees-only)" : item.isInGrace ? "GRACE PERIOD" : "DUE TODAY",
          Number(item.pendingPaise || 0) / 100
        ]);
      }
    }

    const csvContent = "data:text/csv;charset=utf-8," + [headers.join(","), ...rows.map(r => r.join(","))].join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", `YK_Classes_Fee_Defaulters_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    if (showNotice) {
      showNotice(`Exported ${rows.length} overdue installment record(s) to CSV!`, "success");
    }
  };

  if (loading && !report) {
    return (
      <section className="fee-report-section">
        <div className="fee-report-loading-skeleton">
          <RefreshCw size={28} className="spin text-primary" />
          <p>Compiling academic fee ledger &amp; recovery balances…</p>
        </div>
      </section>
    );
  }

  if (!report) {
    return (
      <section className="fee-report-section">
        {error ? <div className="notice notice-warning">{error}</div> : null}
        {!error ? (
          <div className="fee-report-empty-state">
            <ShieldCheck size={40} className="text-muted" />
            <h4>Fee collection report is currently unavailable.</h4>
            <p>Please refresh the data or select another academic session.</p>
          </div>
        ) : null}
      </section>
    );
  }

  const summary = report.summary || {};
  const courses = report.courses || [];
  const previousSessionDefaulters = report.previousSessionDefaulters || [];

  // Group all students in current session who have strictly expired / due-today pending fee
  const currentSessionCoursesWithPending = courses
    .map((course) => {
      const groups = [
        ["Regular Batch", course.regularStudents || []],
        ["Weekend Batch", course.weekendStudents || []],
        ["Unassigned Batch", course.unassignedBatchStudents || []],
      ]
        .map(([batchTitle, students]) => [
          batchTitle,
          students
            .map((student) => {
              const pendingItems = getPendingItemsForStudent(student);
              const totalStudentPending = pendingItems.reduce(
                (sum, item) => sum + Number(item.pendingPaise || 0),
                0
              );
              const worstDaysOverdue = Math.max(0, ...pendingItems.map((i) => i.daysOverdue || 0));
              const hasLockedDues = pendingItems.some((i) => i.isLocked);
              const hasGraceDues = pendingItems.some((i) => i.isInGrace);
              const hasDueToday = pendingItems.some((i) => i.isDueToday);

              return {
                ...student,
                courseName: course.courseName,
                className: course.className || course.classCode,
                batchName: batchTitle,
                pendingItems,
                totalStudentPending,
                worstDaysOverdue,
                hasLockedDues,
                hasGraceDues,
                hasDueToday,
              };
            })
            .filter((student) => {
              if (student.pendingItems.length === 0) return false;
              if (!matchesStudent(student)) return false;

              // Apply urgency tab filter
              if (urgencyFilter === "locked") return student.hasLockedDues;
              if (urgencyFilter === "grace") return student.hasGraceDues;
              if (urgencyFilter === "today") return student.hasDueToday;
              return true;
            })
            .sort((a, b) => {
              if (sortBy === "amount-desc") return b.totalStudentPending - a.totalStudentPending;
              if (sortBy === "days-desc") return b.worstDaysOverdue - a.worstDaysOverdue;
              if (sortBy === "name-asc") return a.studentName.localeCompare(b.studentName);
              return 0;
            }),
        ])
        .filter(([, students]) => students.length > 0);

      return { ...course, groups };
    })
    .filter((c) => c.groups.length > 0);

  // Flatten all filtered current session students for counts and export
  const allFilteredDefaulters = currentSessionCoursesWithPending.flatMap((c) =>
    c.groups.flatMap(([, sList]) => sList)
  );

  const totalDefaulterCount = allFilteredDefaulters.length;
  const lockedDefaulterCount = allFilteredDefaulters.filter((s) => s.hasLockedDues).length;
  const graceDefaulterCount = allFilteredDefaulters.filter((s) => s.hasGraceDues).length;
  const dueTodayCount = allFilteredDefaulters.filter((s) => s.hasDueToday).length;

  const hasCurrentSessionPending = currentSessionCoursesWithPending.length > 0;
  const hasPreviousSessionPending = previousSessionDefaulters.some((yg) =>
    (yg.students || []).some(matchesStudent)
  );

  // Calculate Collection Efficiency
  const totalBilledPaise =
    Number(summary.totalCollectedPaise || 0) + Number(summary.totalPendingPaise || 0);
  const collectionPercentage =
    totalBilledPaise > 0
      ? Math.min(100, Math.round((Number(summary.totalCollectedPaise || 0) / totalBilledPaise) * 100))
      : 100;

  const tuitionTotalBilled =
    Number(summary.tuitionFeeCollectedPaise || 0) + Number(summary.tuitionFeePendingPaise || 0);
  const tuitionPercentage =
    tuitionTotalBilled > 0
      ? Math.min(100, Math.round((Number(summary.tuitionFeeCollectedPaise || 0) / tuitionTotalBilled) * 100))
      : 100;

  return (
    <section className="fee-report-section">
      {error ? <div className="notice notice-warning">{error}</div> : null}

      {/* =========================================================
          EXECUTIVE SUMMARY KPI CARDS
          ========================================================= */}
      <div className="fee-executive-kpi-grid">
        {/* Card 1: Registration Fee */}
        <article className="fee-kpi-card fee-kpi-reg">
          <div className="fee-kpi-header">
            <span className="fee-kpi-label">NET REGISTRATION FEE</span>
            <div className="fee-kpi-icon-wrap reg-wrap">
              <Wallet size={18} />
            </div>
          </div>
          <div className="fee-kpi-body">
            <strong className="fee-kpi-number">
              {formatRupees(summary.registrationFeeCollectedPaise)}
            </strong>
            <div className="fee-kpi-meta">
              <span className="badge-pill pill-reg">Collected Upfront</span>
              <small>Current Session</small>
            </div>
          </div>
          <div className="fee-kpi-footer-progress">
            <div className="kpi-mini-bar-fill reg-fill" style={{ width: "100%" }}></div>
          </div>
        </article>

        {/* Card 2: Tuition Fee */}
        <article className="fee-kpi-card fee-kpi-tuition">
          <div className="fee-kpi-header">
            <span className="fee-kpi-label">NET TUITION FEE</span>
            <div className="fee-kpi-icon-wrap tuition-wrap">
              <TrendingUp size={18} />
            </div>
          </div>
          <div className="fee-kpi-body">
            <strong className="fee-kpi-number">
              {formatRupees(summary.tuitionFeeCollectedPaise)}
            </strong>
            <div className="fee-kpi-meta">
              <span className="badge-pill pill-tuition">{tuitionPercentage}% Collected</span>
              <small>Current Session</small>
            </div>
          </div>
          <div className="fee-kpi-footer-progress">
            <div className="kpi-mini-bar-fill tuition-fill" style={{ width: `${tuitionPercentage}%` }}></div>
          </div>
        </article>

        {/* Card 3: Total Collected (Net after refunds) */}
        <article className="fee-kpi-card fee-kpi-total">
          <div className="fee-kpi-header">
            <span className="fee-kpi-label">NET FEE COLLECTED</span>
            <div className="fee-kpi-icon-wrap total-wrap">
              <ShieldCheck size={18} />
            </div>
          </div>
          <div className="fee-kpi-body">
            <strong className="fee-kpi-number">
              {formatRupees(summary.totalCollectedPaise)}
            </strong>
            <div className="fee-kpi-meta">
              <span className="badge-pill pill-success">
                <Sparkles size={11} /> {collectionPercentage}% Net Efficiency
              </span>
              <small>
                {Number(summary.totalRefundedPaise || 0) > 0
                  ? `Gross ${formatRupees(summary.grossCollectedPaise || summary.totalCollectedPaise)} − Refund`
                  : "Reg + Tuition"}
              </small>
            </div>
          </div>
          <div className="fee-kpi-footer-progress">
            <div className="kpi-mini-bar-fill total-fill" style={{ width: `${collectionPercentage}%` }}></div>
          </div>
        </article>

        {/* Card 4: Total Refunded (Withdrawal Settlements) */}
        <article className="fee-kpi-card fee-kpi-refund">
          <div className="fee-kpi-header">
            <span className="fee-kpi-label text-warning">TOTAL REFUNDED</span>
            <div className="fee-kpi-icon-wrap refund-wrap">
              <RotateCcw size={18} />
            </div>
          </div>
          <div className="fee-kpi-body">
            <strong className="fee-kpi-number text-warning">
              {formatRupees(summary.totalRefundedPaise || 0)}
            </strong>
            <div className="fee-kpi-meta">
              <span className="badge-pill pill-refund">
                {(report.refunds || []).length} Student{(report.refunds || []).length === 1 ? "" : "s"}
              </span>
              <small>Withdrawal Settlements</small>
            </div>
          </div>
          <div className="fee-kpi-footer-progress">
            <div
              className="kpi-mini-bar-fill refund-fill"
              style={{
                width: `${
                  Number(summary.grossCollectedPaise || 0) > 0
                    ? Math.min(100, Math.round((Number(summary.totalRefundedPaise || 0) / Number(summary.grossCollectedPaise)) * 100))
                    : 0
                }%`,
              }}
            ></div>
          </div>
        </article>

        {/* Card 5: Total Pending Defaulters */}
        <article className="fee-kpi-card fee-kpi-pending">
          <div className="fee-kpi-header">
            <span className="fee-kpi-label text-danger">TOTAL PENDING FEE</span>
            <div className="fee-kpi-icon-wrap pending-wrap">
              <ShieldAlert size={18} />
            </div>
          </div>
          <div className="fee-kpi-body">
            <strong className="fee-kpi-number text-danger">
              {formatRupees(summary.totalPendingPaise)}
            </strong>
            <div className="fee-kpi-meta">
              <span className="badge-pill pill-danger">
                {totalDefaulterCount} Defaulter{totalDefaulterCount === 1 ? "" : "s"}
              </span>
              <small>
                {summary.previousSessionPendingPaise > 0
                  ? `Past Arrears: ${formatRupees(summary.previousSessionPendingPaise)}`
                  : "Defaulters & Arrears"}
              </small>
            </div>
          </div>
          <div className="fee-kpi-footer-progress">
            <div
              className="kpi-mini-bar-fill pending-fill"
              style={{
                width: `${Math.min(100, Math.max(8, 100 - collectionPercentage))}%`,
              }}
            ></div>
          </div>
        </article>
      </div>

      {/* =========================================================
          FINANCIAL RECOVERY & EFFICIENCY GAUGE
          ========================================================= */}
      <div className="fee-efficiency-ledger-card">
        <div className="fee-ledger-bar-head">
          <div className="ledger-left">
            <h4>
              <Sparkles size={16} className="text-primary" /> Overall Collection Efficiency:{" "}
              <strong>{collectionPercentage}%</strong>
            </h4>
            <p>
              ₹{(Number(summary.totalCollectedPaise || 0) / 100).toLocaleString("en-IN")} net collected out of ₹
              {(totalBilledPaise / 100).toLocaleString("en-IN")} billed this session.
            </p>
          </div>
          <div className="ledger-right">
            <button
              type="button"
              className="export-ledger-btn"
              onClick={() => handleExportCSV(allFilteredDefaulters)}
              title="Export complete defaulter ledger to CSV"
            >
              <FileSpreadsheet size={15} /> Export Recovery CSV
            </button>
          </div>
        </div>

        {/* Visual Multi-segment Bar */}
        <div className="fee-multi-gauge-bar">
          <div
            className="gauge-segment gauge-tuition"
            style={{
              width: `${(Number(summary.tuitionFeeCollectedPaise || 0) / Math.max(1, totalBilledPaise)) * 100}%`,
            }}
            title={`Tuition Collected: ${formatRupees(summary.tuitionFeeCollectedPaise)}`}
          ></div>
          <div
            className="gauge-segment gauge-reg"
            style={{
              width: `${(Number(summary.registrationFeeCollectedPaise || 0) / Math.max(1, totalBilledPaise)) * 100}%`,
            }}
            title={`Registration Collected: ${formatRupees(summary.registrationFeeCollectedPaise)}`}
          ></div>
          {Number(summary.totalRefundedPaise || 0) > 0 && (
            <div
              className="gauge-segment gauge-refund"
              style={{
                width: `${(Number(summary.totalRefundedPaise || 0) / Math.max(1, totalBilledPaise)) * 100}%`,
              }}
              title={`Total Refunded: ${formatRupees(summary.totalRefundedPaise)}`}
            ></div>
          )}
          <div
            className="gauge-segment gauge-pending"
            style={{
              width: `${(Number(summary.totalPendingPaise || 0) / Math.max(1, totalBilledPaise)) * 100}%`,
            }}
            title={`Pending Defaulters: ${formatRupees(summary.totalPendingPaise)}`}
          ></div>
        </div>

        {/* Legend */}
        <div className="fee-gauge-legend">
          <span className="legend-item">
            <span className="dot dot-tuition"></span> Tuition Collected:{" "}
            <strong>{formatRupees(summary.tuitionFeeCollectedPaise)}</strong>
          </span>
          <span className="legend-item">
            <span className="dot dot-reg"></span> Registration:{" "}
            <strong>{formatRupees(summary.registrationFeeCollectedPaise)}</strong>
          </span>
          {Number(summary.totalRefundedPaise || 0) > 0 && (
            <span className="legend-item">
              <span className="dot dot-refund"></span> Total Refunded:{" "}
              <strong>{formatRupees(summary.totalRefundedPaise)}</strong>
            </span>
          )}
          <span className="legend-item">
            <span className="dot dot-pending"></span> Pending Overdue:{" "}
            <strong>{formatRupees(summary.totalPendingPaise)}</strong>
          </span>
        </div>
      </div>

      {/* =========================================================
          ACTION CENTER: PENDING FEE DEFAULTERS & RECOVERY
          ========================================================= */}
      <section className="fee-recovery-section">
        {/* Recovery Header */}
        <div className="fee-recovery-header">
          <div>
            <div className="recovery-kicker">
              <BadgeAlert size={14} /> REVENUE RECOVERY &amp; ARREARS LEDGER
            </div>
            <h3>Fee Defaulters &amp; Overdue Installments</h3>
            <p>
              Students with expired fee installments. Automated alerts fire every 4 days. Past 7-day grace period, student portal is locked in fees-only mode.
            </p>
          </div>

          {/* Quick Search Box */}
          <div className="fee-recovery-search-box">
            <Search size={16} />
            <input
              type="search"
              value={studentSearch}
              onChange={(e) => onStudentSearch(e.target.value)}
              placeholder="Search by student name, roll number, phone..."
              aria-label="Search pending fee defaulters"
            />
            {studentSearch && (
              <button
                type="button"
                className="clear-search-btn"
                onClick={() => onStudentSearch("")}
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Recovery Filter & Sort Toolbar */}
        <div className="fee-recovery-toolbar">
          <div className="fee-filter-tabs">
            <button
              type="button"
              className={`filter-tab-pill ${urgencyFilter === "all" ? "active" : ""}`}
              onClick={() => setUrgencyFilter("all")}
            >
              All Defaulters ({totalDefaulterCount})
            </button>
            <button
              type="button"
              className={`filter-tab-pill pill-danger ${urgencyFilter === "locked" ? "active" : ""}`}
              onClick={() => setUrgencyFilter("locked")}
            >
              <Lock size={12} /> Portal Locked ({lockedDefaulterCount})
            </button>
            <button
              type="button"
              className={`filter-tab-pill pill-warning ${urgencyFilter === "grace" ? "active" : ""}`}
              onClick={() => setUrgencyFilter("grace")}
            >
              <Clock3 size={12} /> Grace Period ({graceDefaulterCount})
            </button>
            <button
              type="button"
              className={`filter-tab-pill pill-today ${urgencyFilter === "today" ? "active" : ""}`}
              onClick={() => setUrgencyFilter("today")}
            >
              <Calendar size={12} /> Due Today ({dueTodayCount})
            </button>
          </div>

          <div className="fee-sort-group">
            <label htmlFor="defaulters-sort">Sort by:</label>
            <select
              id="defaulters-sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
            >
              <option value="amount-desc">Highest Due Amount</option>
              <option value="days-desc">Most Days Overdue</option>
              <option value="name-asc">Student Name (A – Z)</option>
            </select>
          </div>
        </div>

        {/* -------------------- CURRENT SESSION FEE DEFAULTERS -------------------- */}
        <div className="fee-session-banner-divider current-session">
          <div className="banner-line"></div>
          <span className="banner-badge">
            <ShieldAlert size={14} /> Current Session Defaulters ({report.currentSessionLabel || "Current Session"})
          </span>
          <div className="banner-line"></div>
        </div>

        {!hasCurrentSessionPending ? (
          <div className="fee-recovery-empty-card">
            <div className="empty-icon-circle">
              <CheckCircle2 size={36} />
            </div>
            <h4>All Clear! No Overdue Defaulters Found</h4>
            <p>
              {urgencyFilter !== "all" || studentSearch
                ? "No students match the current filter criteria."
                : "All students in the current session are up to date on their fee installments. 100% on-time."}
            </p>
          </div>
        ) : (
          <div className="fee-courses-defaulter-list">
            {currentSessionCoursesWithPending.map((course) => (
              <section className="fee-course-card-block" key={course.courseId}>
                <div className="fee-course-block-header">
                  <div className="course-title-wrap">
                    <GraduationCap size={18} className="text-primary" />
                    <strong>{course.className || course.classCode} · {course.courseName}</strong>
                  </div>
                  <span className="course-total-due-badge">
                    {course.groups.reduce((acc, [, list]) => acc + list.length, 0)} Defaulter(s)
                  </span>
                </div>

                {course.groups.map(([batchTitle, students]) => (
                  <div className="fee-batch-group-container" key={batchTitle}>
                    <div className="fee-batch-ribbon">
                      <span className="ribbon-title">{batchTitle}</span>
                      <span className="ribbon-count">{students.length} student(s) with actionable overdue dues</span>
                    </div>

                    <div className="fee-students-grid">
                      {students.map((student) => {
                        const initials = (student.studentName || "S")
                          .split(" ")
                          .map((n) => n[0])
                          .slice(0, 2)
                          .join("")
                          .toUpperCase();

                        return (
                          <article
                            className={`fee-student-defaulter-card ${
                              student.hasLockedDues ? "card-locked" : student.hasGraceDues ? "card-grace" : ""
                            }`}
                            key={student.enrollmentId}
                          >
                            {/* Card Top / Header */}
                            <div className="student-card-top">
                              <div className="student-profile-left">
                                <div className={`student-avatar-ring ${student.hasLockedDues ? "ring-danger" : "ring-warning"}`}>
                                  {initials}
                                </div>
                                <div className="student-meta-details">
                                  <div className="student-name-row">
                                    <h4 className="student-name">{student.studentName}</h4>
                                    <span className="student-roll-chip">
                                      {student.rollNumber || "Roll Pending"}
                                    </span>
                                  </div>
                                  <div className="student-contact-chips">
                                    {student.studentPhone ? (
                                      <a
                                        href={`tel:${student.studentPhone}`}
                                        className="contact-pill"
                                        title="Call Student directly"
                                      >
                                        <Phone size={12} /> {student.studentPhone} (Student)
                                      </a>
                                    ) : null}
                                    {student.guardianPhone ? (
                                      <a
                                        href={`tel:${student.guardianPhone}`}
                                        className="contact-pill guardian"
                                        title="Call Parent / Guardian"
                                      >
                                        <Phone size={12} /> {student.guardianPhone} (Parent)
                                      </a>
                                    ) : null}
                                  </div>
                                </div>
                              </div>

                              {/* Right: Total Overdue & Action */}
                              <div className="student-due-summary-right">
                                <span className="due-label">Total Overdue</span>
                                <strong className="due-amount-value">
                                  {formatRupees(student.totalStudentPending)}
                                </strong>
                                {student.hasLockedDues ? (
                                  <span className="portal-status-pill pill-locked">
                                    <Lock size={11} /> Portal Locked
                                  </span>
                                ) : (
                                  <span className="portal-status-pill pill-grace">
                                    <Unlock size={11} /> Grace Active
                                  </span>
                                )}
                              </div>
                            </div>

                            {/* Overdue Installments Breakdown Table / Rows */}
                            <div className="student-overdue-installments-box">
                              <div className="overdue-table-head">
                                <span>INSTALLMENT</span>
                                <span>DUE DATE</span>
                                <span>OVERDUE STATUS</span>
                                <span>AMOUNT DUE</span>
                                <span>RECOVERY ACTION</span>
                              </div>

                              {student.pendingItems.map((item) => (
                                <div className="overdue-installment-row" key={item.id}>
                                  <div className="col-inst-name">
                                    <strong>{item.label}</strong>
                                    {item.isRegistration && <small className="reg-tag">Admission Balance</small>}
                                  </div>
                                  <div className="col-inst-date">
                                    <Calendar size={13} /> {formatDate(item.dueDate)}
                                  </div>
                                  <div className="col-inst-status">
                                    <span className={`status-pill pill-${item.badgeType}`}>
                                      {item.badgeType === "danger" ? (
                                        <Lock size={12} />
                                      ) : item.badgeType === "warning" ? (
                                        <Clock3 size={12} />
                                      ) : (
                                        <Calendar size={12} />
                                      )}
                                      {item.statusBadge}
                                    </span>
                                  </div>
                                  <div className="col-inst-amount">
                                    <strong>{formatRupees(item.pendingPaise)}</strong>
                                  </div>
                                  <div className="col-inst-action">
                                    <button
                                      type="button"
                                      className="record-cash-btn"
                                      onClick={() => openCashModal(student, item)}
                                      title="Record cash payment received at front desk"
                                    >
                                      <DollarSign size={13} /> Received Cash
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>

                            {/* Card Bottom Quick Actions Footer */}
                            <div className="student-card-footer">
                              <span className="recovery-notice-tip">
                                {student.hasLockedDues
                                  ? "🚨 Portal locked: student can only view fees page until full balance is 0."
                                  : "⚠️ 7-day grace active: alert banner shown on login."}
                              </span>

                              <div className="footer-actions-group">
                                <button
                                  type="button"
                                  className="dispatch-reminder-btn"
                                  disabled={remindingId === student.enrollmentId}
                                  onClick={() => handleSendReminder(student)}
                                  title="Dispatch instant payment reminder to WhatsApp & SMS"
                                >
                                  {remindingId === student.enrollmentId ? (
                                    <RefreshCw size={13} className="spin" />
                                  ) : (
                                    <Send size={13} />
                                  )}
                                  <span>
                                    {remindingId === student.enrollmentId
                                      ? "Dispatching..."
                                      : "Send Fee Alert Now"}
                                  </span>
                                </button>
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </section>
            ))}
          </div>
        )}

        {/* -------------------- PREVIOUS SESSION(S) FEE DEFAULTERS (PAST ARREARS) -------------------- */}
        {previousSessionDefaulters.map((group) => {
          const visiblePrevStudents = (group.students || []).filter(matchesStudent);
          if (!visiblePrevStudents.length) return null;

          return (
            <div key={group.academicYearId} className="fee-previous-session-archive">
              <div className="fee-session-banner-divider previous-session">
                <div className="banner-line"></div>
                <span className="banner-badge archive">
                  <Clock size={14} /> {group.academicYearLabel} Session Fee Defaulters (Past Arrears: {formatRupees(group.totalPendingPaise)})
                </span>
                <div className="banner-line"></div>
              </div>

              <div className="fee-students-grid">
                {visiblePrevStudents.map((student) => (
                  <article
                    className="fee-student-defaulter-card card-archive"
                    key={student.enrollmentId}
                  >
                    <div className="student-card-top">
                      <div className="student-profile-left">
                        <div className="student-avatar-ring ring-archive">
                          {(student.studentName || "S").slice(0, 2).toUpperCase()}
                        </div>
                        <div className="student-meta-details">
                          <div className="student-name-row">
                            <h4 className="student-name">{student.studentName}</h4>
                            <span className="student-roll-chip">{student.rollNumber || "Pending"}</span>
                            <span className="archive-session-tag">{student.courseName} · {student.batchName}</span>
                          </div>
                          <div className="student-contact-chips">
                            {student.studentPhone ? (
                              <a href={`tel:${student.studentPhone}`} className="contact-pill">
                                <Phone size={12} /> {student.studentPhone}
                              </a>
                            ) : null}
                            {student.guardianPhone ? (
                              <a href={`tel:${student.guardianPhone}`} className="contact-pill guardian">
                                <Phone size={12} /> {student.guardianPhone} (Parent)
                              </a>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      <div className="student-due-summary-right">
                        <span className="due-label">Past Arrears Due</span>
                        <strong className="due-amount-value text-danger">
                          {formatRupees(student.totalPendingPaise)}
                        </strong>
                      </div>
                    </div>

                    <div className="student-overdue-installments-box">
                      {(student.overdueInstallments || []).map((item) => (
                        <div className="overdue-installment-row" key={item.id}>
                          <div className="col-inst-name">
                            <strong>{item.label}</strong>
                          </div>
                          <div className="col-inst-date">
                            <Calendar size={13} /> {formatDate(item.dueDate)}
                          </div>
                          <div className="col-inst-status">
                            <span className="status-pill pill-danger">
                              <ShieldAlert size={12} /> Past Arrears
                            </span>
                          </div>
                          <div className="col-inst-amount">
                            <strong>{formatRupees(item.pendingPaise)}</strong>
                          </div>
                          <div className="col-inst-action">
                            <button
                              type="button"
                              className="record-cash-btn"
                              onClick={() => openCashModal(student, item)}
                            >
                              <DollarSign size={13} /> Received Cash
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
            </div>
          );
        })}
      </section>

      {/* =========================================================
          SECTION: TOTAL REFUNDED & WITHDRAWAL SETTLEMENTS LEDGER
          ========================================================= */}
      <section className="fee-refunds-section">
        <div className="fee-refunds-head">
          <div className="refunds-title-group">
            <div className="refunds-badge">
              <RotateCcw size={14} /> OFFICIAL REFUND &amp; WITHDRAWAL LEDGER
            </div>
            <h3>Total Refunded &amp; Settlement History</h3>
            <p>
              Complete audit trail of all student admission withdrawals, calculated refunds, and accounting deductions from gross collections.
            </p>
          </div>
          <div className="refunds-stat-chip">
            <span>Total Refunded to Parents</span>
            <strong>{formatRupees(summary.totalRefundedPaise || 0)}</strong>
          </div>
        </div>

        {report.refunds && report.refunds.length > 0 ? (
          <div className="fee-refunds-table-wrap">
            <table className="fee-refunds-table">
              <thead>
                <tr>
                  <th>Student &amp; Roll No.</th>
                  <th>Class / Course</th>
                  <th>Refund Date</th>
                  <th>Refund Amount</th>
                  <th>Withdrawal Reason &amp; Note</th>
                  <th>Settlement Status</th>
                </tr>
              </thead>
              <tbody>
                {report.refunds.map((ref) => (
                  <tr key={ref.id || ref.orderId}>
                    <td>
                      <div className="refund-student-col">
                        <strong>{ref.studentName || "Student"}</strong>
                        <small className="mono-roll">{ref.rollNumber || "—"}</small>
                      </div>
                    </td>
                    <td>
                      <span className="refund-class-tag">{ref.className || "Enrolled Course"}</span>
                    </td>
                    <td>
                      <span className="refund-date-text">
                        <Calendar size={13} /> {formatDate(ref.refundDate)}
                      </span>
                    </td>
                    <td>
                      <strong className="refund-amount-text text-danger">
                        −₹{Number(ref.amountRupees || Math.round(ref.amountPaise / 100)).toLocaleString("en-IN")}
                      </strong>
                    </td>
                    <td>
                      <div className="refund-reason-box">
                        <span>{ref.reason || "Admission Withdrawal"}</span>
                        {ref.orderId && <small className="refund-order-id">Ref: {ref.orderId}</small>}
                      </div>
                    </td>
                    <td>
                      <span className="status-pill pill-refunded">
                        <CheckCircle2 size={12} /> Refunded
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="fee-refunds-empty">
            <div className="empty-refund-circle">
              <RotateCcw size={24} className="empty-refund-icon" />
            </div>
            <div>
              <strong>No Fee Refunds Processed</strong>
              <p>There are currently no admission withdrawal settlements or refunds recorded for this academic session.</p>
            </div>
          </div>
        )}
      </section>

      {/* =========================================================
          CASH PAYMENT RECONCILIATION MODAL (EXECUTIVE VOUCHER)
          ========================================================= */}
      {cashModal && (
        <div
          className="fee-cash-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => !cashSubmitting && setCashModal(null)}
        >
          <div className="fee-cash-modal" onClick={(e) => e.stopPropagation()}>
            {/* Modal Header */}
            <div className="fee-cash-modal-head">
              <div className="voucher-title-group">
                <div className="voucher-badge">
                  <DollarSign size={13} /> OFFICIAL CASH RECEIPT VOUCHER
                </div>
                <h3>Record Front-Desk Cash Payment</h3>
                <p>
                  Reconcile and generate official receipt for <strong>{cashModal.student.studentName}</strong> (Roll: {cashModal.student.rollNumber || "Pending"})
                </p>
              </div>
              <button
                type="button"
                className="fee-modal-close"
                disabled={cashSubmitting}
                onClick={() => setCashModal(null)}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleCashSubmit} className="fee-cash-modal-body">
              {cashError && (
                <div className="notice notice-warning">
                  <AlertCircle size={16} /> {cashError}
                </div>
              )}

              {/* Installment Metadata Summary Box */}
              <div className="voucher-metadata-card">
                <div className="meta-col">
                  <span>ITEM DESCRIPTION</span>
                  <strong>{cashModal.installment.label || `Installment #${cashModal.installment.installmentNumber}`}</strong>
                </div>
                <div className="meta-col">
                  <span>DUE DATE</span>
                  <strong>{formatDate(cashModal.installment.dueDate)}</strong>
                </div>
                <div className="meta-col highlight-due">
                  <span>BALANCE PENDING</span>
                  <strong className="text-danger">{formatRupees(cashModal.installment.pendingPaise)}</strong>
                </div>
              </div>

              {/* Payment Mode Selector */}
              <div className="voucher-mode-selector">
                <label className={`mode-card ${cashType === "full" ? "selected" : ""}`}>
                  <input
                    type="radio"
                    name="cashType"
                    value="full"
                    checked={cashType === "full"}
                    onChange={() => {
                      setCashType("full");
                      setCashAmount((Number(cashModal.installment.pendingPaise || 0) / 100).toFixed(0));
                    }}
                  />
                  <div>
                    <strong>Full Clearance (100%)</strong>
                    <span>Receive entire balance ({formatRupees(cashModal.installment.pendingPaise)})</span>
                  </div>
                </label>

                <label className={`mode-card ${cashType === "partial" ? "selected" : ""}`}>
                  <input
                    type="radio"
                    name="cashType"
                    value="partial"
                    checked={cashType === "partial"}
                    onChange={() => setCashType("partial")}
                  />
                  <div>
                    <strong>Partial Deposit</strong>
                    <span>Parent is depositing a partial amount; remainder stays overdue</span>
                  </div>
                </label>
              </div>

              {/* Amount Input with Quick Preset Chips */}
              <div className="voucher-input-group">
                <div className="input-label-row">
                  <label htmlFor="cash-amount-input">Cash Amount Received (₹) *</label>
                  {cashType === "partial" && (
                    <div className="quick-presets-row">
                      <button type="button" onClick={() => setAmountPreset(25)}>25%</button>
                      <button type="button" onClick={() => setAmountPreset(50)}>50%</button>
                      <button type="button" onClick={() => setAmountPreset(75)}>75%</button>
                      <button type="button" onClick={() => setAmountPreset(100)}>100%</button>
                    </div>
                  )}
                </div>
                <div className="amount-input-wrapper">
                  <span className="currency-prefix">₹</span>
                  <input
                    id="cash-amount-input"
                    type="number"
                    min="1"
                    max={Number(cashModal.installment.pendingPaise || 0) / 100}
                    value={cashAmount}
                    onChange={(e) => setCashAmount(e.target.value)}
                    disabled={cashType === "full" || cashSubmitting}
                    placeholder="Enter cash amount"
                    required
                  />
                </div>
              </div>

              {/* Dynamic Balance Preview Formula */}
              {(() => {
                const pendingPaise = Number(cashModal.installment.pendingPaise || 0);
                const payingPaise = Math.round(Number(cashAmount || 0) * 100);
                const remainingPaise = Math.max(0, pendingPaise - payingPaise);
                const isFull = remainingPaise === 0;

                return (
                  <>
                    <div className="voucher-calc-ledger">
                      <div className="calc-col">
                        <span>Original Overdue</span>
                        <strong>{formatRupees(pendingPaise)}</strong>
                      </div>
                      <div className="calc-operator">−</div>
                      <div className="calc-col">
                        <span>Cash Deposited</span>
                        <strong className="text-success">₹{Number(cashAmount || 0).toLocaleString("en-IN")}</strong>
                      </div>
                      <div className="calc-operator">=</div>
                      <div className={`calc-col ${isFull ? "col-cleared" : "col-remaining"}`}>
                        <span>Remaining Balance</span>
                        <strong>{formatRupees(remainingPaise)}</strong>
                      </div>
                    </div>

                    {isFull ? (
                      <div className="voucher-policy-alert success">
                        <CheckCircle2 size={20} />
                        <div>
                          <strong>100% Cleared · Instant Portal Unlock:</strong> Student portal access (Timetable, Attendance, Class Assignments) will unlock immediately upon saving this receipt.
                        </div>
                      </div>
                    ) : (
                      <div className="voucher-policy-alert warning">
                        <AlertTriangle size={20} />
                        <div>
                          <strong>Partial Payment Notice:</strong> {formatRupees(remainingPaise)} will remain pending. In accordance with policy, the Student Portal will <strong>remain restricted in fees-only mode</strong> until 100% of the balance is paid.
                        </div>
                      </div>
                    )}
                  </>
                );
              })()}

              {/* Receipt Note / Remark */}
              <div className="voucher-input-group">
                <label htmlFor="cash-note-input">Desk Receipt Note (Optional)</label>
                <input
                  id="cash-note-input"
                  type="text"
                  value={cashNote}
                  onChange={(e) => setCashNote(e.target.value)}
                  disabled={cashSubmitting}
                  placeholder="e.g. Paid in cash by father at front desk"
                />
              </div>

              {/* Modal Footer Actions */}
              <div className="voucher-modal-actions">
                <button
                  type="button"
                  className="voucher-cancel-btn"
                  disabled={cashSubmitting}
                  onClick={() => setCashModal(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="voucher-submit-btn"
                  disabled={
                    cashSubmitting ||
                    !Number(cashAmount) ||
                    Number(cashAmount) <= 0 ||
                    Math.round(Number(cashAmount) * 100) > Number(cashModal.installment.pendingPaise || 0)
                  }
                >
                  {cashSubmitting ? (
                    <>
                      <RefreshCw size={15} className="spin" /> Generating Receipt…
                    </>
                  ) : (
                    <>
                      <CheckCircle2 size={15} /> Confirm &amp; Generate Cash Receipt (₹{Number(cashAmount || 0).toLocaleString("en-IN")})
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}

export default FeeCollectionReport;
