import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  ArrowLeft,
  Armchair,
  Award,
  Building2,
  ChartNoAxesCombined,
  ChevronRight,
  TicketPercent,
  Wallet,
  BookOpen,
  CalendarDays,
  CalendarClock,
  FileClock,
  ClipboardList,
  MessageSquare,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  DoorClosed,
  DoorOpen,
  Eye,
  EyeOff,
  GraduationCap,
  LogOut,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Users,
  Plus,
  Trash2
} from "lucide-react";
import { supabase, supabaseConfigured } from "./lib/supabase";
import { navigatePortal } from "./lib/portalNavigation";
import FeeCollectionReport from "./FeeCollectionReport";
import FeeReceipts from "./FeeReceipts";
import FacultyManagement from "./FacultyManagement";
import ClassAssignments from "./ClassAssignments";
import StudentReviewsManagement from "./StudentReviewsManagement";
import MarketingWhatsAppManagement from "./MarketingWhatsAppManagement";
import StudentComplaintsManagement from "./StudentComplaintsManagement";
import FacultyMeetingsManagement from "./FacultyMeetingsManagement";
import AdminAcstResults from "./AdminAcstResults";
import AdmissionsDesk from "./AdmissionsDesk";
import StudentsManagement from "./StudentsManagement";
import ResumesManagement from "./ResumesManagement";
import YksatManagement from "./YksatManagement";
import { downloadAcstResultSheetPdf } from "./lib/acstResultPdf";

const BACKEND_BASE_URL = (
  import.meta.env.VITE_BACKEND_URL || "http://localhost:5001"
).replace(/\/$/, "");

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

async function apiRequest(path, accessToken, options = {}) {
  const response = await fetch(`${BACKEND_BASE_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      ...(options.headers || {}),
    },
    ...(options.body ? { body: options.body } : {}),
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) {
    throw new Error(result.message || "The request could not be completed.");
  }
  return result;
}


function pdfSafeText(value) {
  return String(value ?? "—")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "?")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/[\r\n]+/g, " ");
}

function downloadAcstSeatingPlanPdf(session, previewData) {
  const assignments = [...(previewData?.assignments || [])].sort((a, b) =>
    String(a.floorName || "").localeCompare(String(b.floorName || "")) ||
    String(a.locationName || "").localeCompare(String(b.locationName || "")) ||
    Number(a.seatNumber || 0) - Number(b.seatNumber || 0)
  );
  const lines = [
    `Session: ${session?.sessionName || "ACST Examination"}`,
    `Exam date: ${session?.examDate || "—"}`,
    `Reporting: ${session?.reportingTime || "—"}   Start: ${session?.startTime || "—"}   Duration: ${session?.durationMinutes || "—"} minutes`,
    `Venue: ${session?.venueName || "Y.K. Classes"}  ${session?.venueAddress || ""}`,
    `Total assigned students: ${assignments.length}`,
    "",
    "STUDENT                         APPLICATION NO.         CLASS / COURSE                  FLOOR / ROOM                 SEAT",
    "-------------------------------------------------------------------------------------------------------------------------------",
    ...assignments.map((item) =>
      `${String(item.fullName || "Student").slice(0, 29).padEnd(30)} ${String(item.applicationNumber || "—").slice(0, 22).padEnd(23)} ${String(`${item.className || item.classCode || ""} / ${item.courseName || ""}`).slice(0, 28).padEnd(29)} ${String(`${item.floorName || ""} / ${item.locationName || ""}`).slice(0, 27).padEnd(28)} ${item.seatNumber ?? "—"}`
    ),
  ].map(pdfSafeText);

  const rowsPerPage = 43;
  const pageLines = [];
  for (let i = 0; i < lines.length; i += rowsPerPage) pageLines.push(lines.slice(i, i + rowsPerPage));
  if (!pageLines.length) pageLines.push(["No seating assignments found."]);

  const objects = [];
  const pageObjectIds = pageLines.map((_, index) => 5 + index * 2);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageLines.length} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>");

  pageLines.forEach((page, index) => {
    const contentId = 4 + index * 2;
    const pageId = 5 + index * 2;
    const pageHeading = index === 0 ? "Y.K. CLASSES - ACST SEATING PLAN" : "Y.K. CLASSES - ACST SEATING PLAN (CONTINUED)";
    const content = [
      "BT",
      "/F1 13 Tf",
      "38 555 Td",
      `(${pdfSafeText(pageHeading)}) Tj`,
      "/F1 7 Tf",
      ...page.map((line) => `0 -11 Td (${line}) Tj`),
      "ET",
    ].join("\n");
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
  });

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  const blob = new Blob([pdf], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  const safeName = String(session?.sessionName || "ACST-Seating-Plan").replace(/[^a-z0-9-_]+/gi, "-");
  anchor.href = url;
  anchor.download = `${safeName}-${session?.examDate || "session"}.pdf`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function LoginScreen({ onLogin }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rollNumber, setRollNumber] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedRole, setSelectedRole] = useState(() => {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const roleParam = urlParams.get("role");
      if (["admin", "student", "staff"].includes(roleParam)) return roleParam;

      const path = window.location.pathname.replace(/\/+$/, "");
      if (path === "/student" || path.startsWith("/student/")) return "student";
      if (path === "/staff" || path.startsWith("/staff/")) return "staff";
      if (path === "/admin" || path.startsWith("/admin/")) return "admin";

      const envRole = import.meta.env.VITE_DEFAULT_PORTAL_ROLE;
      if (["admin", "student", "staff"].includes(envRole)) return envRole;

      const saved = window.localStorage.getItem("yk-classes-portal-role");
      if (["admin", "student", "staff"].includes(saved)) return saved;
    } catch {
      // Ignore URL parsing errors
    }
    return "admin";
  });
  const [direction, setDirection] = useState("from-right");
  const [transitioning, setTransitioning] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  const selectRole = (role) => {
    if (role === selectedRole || busy || transitioning) return;
    const roles = ["admin", "student", "staff"];
    setDirection(roles.indexOf(role) > roles.indexOf(selectedRole) ? "from-left" : "from-right");
    setSelectedRole(role);
    setError("");
  };

  const revealDashboard = (role, session) => {
    setTransitioning(true);
    window.localStorage.setItem("yk-classes-portal-role", role);
    window.setTimeout(() => {
      window.localStorage.removeItem("yk-classes-portal-pending-role");
      navigatePortal(role === "admin" ? "/admin" : `/${role}`);
      if (role === "admin") onLogin(session);
    }, 480);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!supabaseConfigured || !supabase) {
      setError("Portal Supabase settings are missing. Please configure the portal environment variables.");
      return;
    }

    setBusy(true);
    setError("");
    window.localStorage.setItem("yk-classes-portal-pending-role", selectedRole);
    try {
      if (selectedRole === "student") {
        const response = await fetch(`${BACKEND_BASE_URL}/api/student/login/dob`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rollNumber: rollNumber.trim().toUpperCase(), dateOfBirth }),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true || !result.tokenHash) {
          throw new Error(result.message || "Unable to verify the roll number and date of birth.");
        }
        const { data, error: otpError } = await supabase.auth.verifyOtp({
          token_hash: result.tokenHash,
          type: "magiclink",
        });
        if (otpError) throw otpError;
        if (!data.session) throw new Error("Student login could not create a secure session.");
        revealDashboard("student", data.session);
      } else {
        const { data, error: signInError } = await supabase.auth.signInWithPassword({
          email: email.trim().toLowerCase(),
          password,
        });
        if (signInError) throw signInError;
        if (!data.session) throw new Error("No active session was returned.");
        revealDashboard(selectedRole, data.session);
      }
    } catch (loginError) {
      window.localStorage.removeItem("yk-classes-portal-pending-role");
      setError(loginError.message || "Unable to sign in. Please check your credentials.");
    } finally {
      setBusy(false);
    }
  };

  const roleName = selectedRole.charAt(0).toUpperCase() + selectedRole.slice(1);

  return (
    <main className={`login-shell ${transitioning ? "login-is-transitioning" : ""}`}>
      <div className="login-decoration login-decoration-one" />
      <div className="login-decoration login-decoration-two" />
      <section className="login-card login-card-unified">
        <div className="brand-logo">
          <img src="/yk-logo.png" alt="Y.K. Classes Logo" />
        </div>
        <span className="overline">Y.K. CLASSES</span>
        <h1>Welcome Back</h1>
        <p className="login-description">Choose your portal and sign in securely.</p>

        <div className="login-role-selector" role="tablist" aria-label="Choose portal">
          <button type="button" role="tab" aria-selected={selectedRole === "admin"} className={`login-role-option ${selectedRole === "admin" ? "active" : ""}`} disabled={busy || transitioning} onClick={() => selectRole("admin")}>
            <ShieldCheck size={18} /><span>Admin</span>
          </button>
          <button type="button" role="tab" aria-selected={selectedRole === "student"} className={`login-role-option ${selectedRole === "student" ? "active" : ""}`} disabled={busy || transitioning} onClick={() => selectRole("student")}>
            <GraduationCap size={18} /><span>Student</span>
          </button>
          <button type="button" role="tab" aria-selected={selectedRole === "staff"} className={`login-role-option ${selectedRole === "staff" ? "active" : ""}`} disabled={busy || transitioning} onClick={() => selectRole("staff")}>
            <Users size={18} /><span>Staff</span>
          </button>
        </div>

        <div key={selectedRole} className={`login-role-form-stage ${direction}`}>
          <div className="login-selected-heading">
            <h2>{roleName} Login</h2>
            <p>
              {selectedRole === "admin"
                ? "Sign in to manage your Y.K. Classes institute."
                : selectedRole === "student"
                  ? "Enter your registered roll number and date of birth."
                  : "Sign in with the faculty email and password provided by Admin."}
            </p>
          </div>

          <form className="login-form" onSubmit={handleSubmit}>
            {selectedRole === "student" ? (
              <>
                <label>
                  Student roll number
                  <input
                    type="text"
                    value={rollNumber}
                    onChange={(event) => setRollNumber(event.target.value.toUpperCase())}
                    placeholder="Enter Your Roll No."
                    autoComplete="username"
                    required
                  />
                </label>
                <label>
                  Date of birth (DDMMYYYY)
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]{8}"
                    maxLength={8}
                    value={dateOfBirth}
                    onChange={(event) => setDateOfBirth(event.target.value.replace(/\D/g, "").slice(0, 8))}
                    placeholder="Enter Your DOB"
                    autoComplete="bday"
                    required
                  />
                  <span className="login-field-hint">Use 8 digits in DDMMYYYY format.</span>
                </label>
              </>
            ) : (
              <>
                <label>
                  {selectedRole === "admin" ? "Admin email" : "Staff email"}
                  <input
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="Enter Your Email"
                    autoComplete="username"
                    required
                  />
                </label>
                <label>
                  Password
                  <div className="password-input-wrap">
                    <input
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder="Enter Your Password"
                      autoComplete="current-password"
                      required
                    />
                    <button
                      type="button"
                      className="password-eye-btn"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      title={showPassword ? "Hide password" : "Show password"}
                    >
                      {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </div>
                </label>
              </>
            )}

            {error ? <p className="form-error" role="alert">{error}</p> : null}
            <button
              className="primary-button login-button"
              type="submit"
              disabled={busy || transitioning || !supabaseConfigured || (selectedRole === "student" && dateOfBirth.length !== 8)}
            >
              {busy ? <RefreshCw className="spin" size={17} /> : selectedRole === "admin" ? <ShieldCheck size={17} /> : <ArrowUpRight size={17} />}
              {busy ? "Verifying..." : `Sign in as ${roleName}`}
            </button>
          </form>
          <p className="login-footnote"><ShieldCheck size={14} /> Secure access · Your role is verified by the server.</p>
        </div>
      </section>
      {transitioning ? (
        <div className="login-transition-overlay" role="status" aria-live="polite">
          <div className="login-transition-mark">YK</div>
          <strong>Opening your {roleName.toLowerCase()} dashboard</strong>
          <span>Securing your session...</span>
        </div>
      ) : null}
    </main>
  );
}

function BatchEditor({ batch, accessToken, onUpdated, showNotice }) {
  const [registrationOpensAt, setRegistrationOpensAt] = useState(
    toLocalDateTimeInput(batch.registration_opens_at)
  );
  const [registrationClosesAt, setRegistrationClosesAt] = useState(
    toLocalDateTimeInput(batch.registration_closes_at)
  );
  const [startDateDraft, setStartDateDraft] = useState(batch.start_date_draft || "");
  const [isActive, setIsActive] = useState(batch.is_active);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setRegistrationOpensAt(toLocalDateTimeInput(batch.registration_opens_at));
    setRegistrationClosesAt(toLocalDateTimeInput(batch.registration_closes_at));
    setStartDateDraft(batch.start_date_draft || "");
    setIsActive(batch.is_active);
  }, [
    batch.id,
    batch.registration_opens_at,
    batch.registration_closes_at,
    batch.start_date_draft,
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
      const result = await apiRequest(`/api/admin/batches/${batch.id}`, accessToken, {
        method: "PATCH",
        body: JSON.stringify({
          registrationOpensAt: fromLocalDateTimeInput(registrationOpensAt),
          registrationClosesAt: fromLocalDateTimeInput(registrationClosesAt),
          startDateDraft: startDateDraft || null,
          isActive,
        }),
      });
      showNotice(`${batch.batch_name} settings saved.`, "success");
      onUpdated(result.batch);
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
      const result = await apiRequest(`/api/admin/batches/${batch.id}`, accessToken, {
        method: "PATCH",
        body: JSON.stringify({ startDateDraft, publishStartDate: true }),
      });
      showNotice(`${batch.batch_name} start date published to the website.`, "success");
      onUpdated(result.batch);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const unpublishStartDate = async () => {
    setBusy(true);
    try {
      const result = await apiRequest(`/api/admin/batches/${batch.id}`, accessToken, {
        method: "PATCH",
        body: JSON.stringify({ unpublishStartDate: true }),
      });
      showNotice(`${batch.batch_name} start date is now hidden from the website.`, "success");
      onUpdated(result.batch);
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
          <p>{batch.academicYearLabel || "Academic year"}</p>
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
        Registration dates control when ACST checkout is available. The teaching date stays hidden until you publish it.
      </p>
    </article>
  );
}

function CouponManagement({ accessToken, showNotice }) {
  const [coupons, setCoupons] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [code, setCode] = useState("");
  const [discountType, setDiscountType] = useState("fixed");
  const [discountValue, setDiscountValue] = useState("");
  const [isActive, setIsActive] = useState(true);

  const loadCoupons = useCallback(async () => {
    try {
      const result = await apiRequest("/api/admin/coupons", accessToken);
      setCoupons(result.coupons || []);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setLoading(false);
    }
  }, [accessToken, showNotice]);

  useEffect(() => {
    loadCoupons();
  }, [loadCoupons]);

  const resetForm = () => {
    setEditingId(null);
    setCode("");
    setDiscountType("fixed");
    setDiscountValue("");
    setIsActive(true);
  };

  const saveCoupon = async (event) => {
    event.preventDefault();
    if (!code.trim() || !discountValue || Number(discountValue) <= 0) {
      showNotice("Enter a coupon code and a discount greater than zero.", "error");
      return;
    }
    if (discountType === "percentage" && Number(discountValue) > 100) {
      showNotice("Percentage discount cannot exceed 100%.", "error");
      return;
    }

    setSaving(true);
    try {
      await apiRequest(
        editingId ? `/api/admin/coupons/${editingId}` : "/api/admin/coupons",
        accessToken,
        {
          method: editingId ? "PATCH" : "POST",
          body: JSON.stringify({
            code: code.trim().toUpperCase(),
            discountType,
            discountValue: Number(discountValue),
            isActive,
          }),
        }
      );
      showNotice(editingId ? "Coupon updated successfully." : "Coupon created successfully.", "success");
      resetForm();
      await loadCoupons();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const editCoupon = (coupon) => {
    setEditingId(coupon.id);
    setCode(coupon.code);
    setDiscountType(coupon.discount_type);
    setDiscountValue(String(coupon.discount_value));
    setIsActive(coupon.is_active);
    document.getElementById("acst-coupon-management")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const toggleCoupon = async (coupon) => {
    try {
      await apiRequest(`/api/admin/coupons/${coupon.id}`, accessToken, {
        method: "PATCH",
        body: JSON.stringify({
          code: coupon.code,
          discountType: coupon.discount_type,
          discountValue: Number(coupon.discount_value),
          isActive: !coupon.is_active,
        }),
      });
      showNotice(`${coupon.code} ${coupon.is_active ? "disabled" : "enabled"}.`, "success");
      await loadCoupons();
    } catch (error) {
      showNotice(error.message, "error");
    }
  };

  const deleteCoupon = async (coupon) => {
    if (!window.confirm(`Delete coupon ${coupon.code}? This cannot be undone.`)) return;
    try {
      await apiRequest(`/api/admin/coupons/${coupon.id}`, accessToken, { method: "DELETE" });
      showNotice(`${coupon.code} deleted.`, "success");
      if (editingId === coupon.id) resetForm();
      await loadCoupons();
    } catch (error) {
      showNotice(error.message, "error");
    }
  };

  return (
    <section className="coupon-management-section" id="acst-coupon-management">
      <div className="section-heading-row coupon-section-heading">
        <div>
          <span className="overline">ACST PROMOTIONS</span>
          <h2>Coupon Management</h2>
          <p>Create and control the coupon codes accepted on the ACST registration form.</p>
        </div>
        <span className="coupon-count">{coupons.length} coupon{coupons.length === 1 ? "" : "s"}</span>
      </div>

      <div className="coupon-management-grid">
        <form className="panel coupon-editor-panel" onSubmit={saveCoupon}>
          <div className="panel-heading">
            <div className="panel-icon panel-icon-amber"><Sparkles size={19} /></div>
            <div><span className="panel-kicker">{editingId ? "EDIT EXISTING OFFER" : "NEW OFFER"}</span><h3>{editingId ? "Update coupon" : "Create coupon"}</h3></div>
          </div>
          <label>Coupon code
            <input value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} placeholder="e.g. WELCOME50" minLength={3} maxLength={30} pattern="[A-Za-z0-9_-]{3,30}" required />
            <small>3–30 characters. Letters, numbers, hyphen and underscore.</small>
          </label>
          <div className="coupon-form-row">
            <label>Discount type
              <select value={discountType} onChange={(event) => setDiscountType(event.target.value)}>
                <option value="fixed">Fixed amount (₹)</option>
                <option value="percentage">Percentage (%)</option>
              </select>
            </label>
            <label>Discount value
              <input type="number" min="0.01" step="0.01" max={discountType === "percentage" ? "100" : undefined} value={discountValue} onChange={(event) => setDiscountValue(event.target.value)} placeholder={discountType === "fixed" ? "100" : "10"} required />
            </label>
          </div>
          <label className="coupon-active-toggle"><span>Coupon status</span><span className="checkbox-line"><input type="checkbox" checked={isActive} onChange={(event) => setIsActive(event.target.checked)} /> Active and usable on website</span></label>
          <p className="coupon-editor-note">Coupon discounts apply only to the ACST registration fee. They do not reduce tuition fees or scholarship amounts.</p>
          <div className="coupon-editor-actions">
            <button className="primary-button" type="submit" disabled={saving}>{saving ? <RefreshCw className="spin" size={15} /> : <Save size={15} />}{editingId ? "Save changes" : "Create coupon"}</button>
            {editingId && <button className="secondary-button" type="button" onClick={resetForm}>Cancel edit</button>}
          </div>
        </form>

        <article className="panel coupon-list-panel">
          <div className="panel-heading">
            <div className="panel-icon panel-icon-blue"><ShieldCheck size={19} /></div>
            <div><span className="panel-kicker">LIVE COUPON RECORDS</span><h3>Saved coupons</h3></div>
            <button className="icon-button coupon-refresh" type="button" title="Refresh coupons" onClick={loadCoupons}><RefreshCw size={16} /></button>
          </div>
          {loading ? <div className="empty-batch-state"><RefreshCw className="spin" size={16} /> Loading coupons...</div> : coupons.length === 0 ? <div className="empty-batch-state">No coupons have been created yet.</div> : (
            <div className="coupon-table-wrap">
              <table className="coupon-table">
                <thead><tr><th>Coupon</th><th>Discount</th><th>Status</th><th>Actions</th></tr></thead>
                <tbody>{coupons.map((coupon) => (
                  <tr key={coupon.id}>
                    <td><strong>{coupon.code}</strong><small>Updated {formatDate(coupon.updated_at)}</small></td>
                    <td>{coupon.discount_type === "fixed" ? `₹${Number(coupon.discount_value).toLocaleString("en-IN")}` : `${Number(coupon.discount_value)}%`}<small>{coupon.discount_type === "fixed" ? "Fixed amount" : "Percentage"}</small></td>
                    <td><span className={`status-pill ${coupon.is_active ? "status-active" : "status-inactive"}`}>{coupon.is_active ? "Active" : "Disabled"}</span></td>
                    <td><div className="coupon-row-actions"><button type="button" className="text-button" onClick={() => editCoupon(coupon)}>Edit</button><button type="button" className="text-button" onClick={() => toggleCoupon(coupon)}>{coupon.is_active ? "Disable" : "Enable"}</button><button type="button" className="text-button coupon-delete" onClick={() => deleteCoupon(coupon)}>Delete</button></div></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </article>
      </div>
    </section>
  );
}
function ScholarshipManagement({ accessToken, showNotice }) {
  const defaultSlabs = [
    { minimumPercentage: 90, discountPercentage: 50, isActive: true },
    { minimumPercentage: 80, discountPercentage: 35, isActive: true },
    { minimumPercentage: 70, discountPercentage: 25, isActive: true },
    { minimumPercentage: 60, discountPercentage: 15, isActive: true },
    { minimumPercentage: 50, discountPercentage: 10, isActive: true },
    { minimumPercentage: 0, discountPercentage: 0, isActive: true },
  ];

  const [academicYears, setAcademicYears] = useState([]);
  const [selectedYearId, setSelectedYearId] = useState("");
  const [slabs, setSlabs] = useState(defaultSlabs);
  const [isActive, setIsActive] = useState(false);
  const [policyInfo, setPolicyInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const loadScholarship = useCallback(async () => {
    try {
      const result = await apiRequest("/api/admin/acst-scholarship", accessToken);
      const years = result.scholarship?.academicYears || [];

      setAcademicYears(years);

      setSelectedYearId((current) => {
        if (current && years.some((year) => year.id === current)) return current;
        return years.find((year) => year.isCurrent)?.id || years[0]?.id || "";
      });
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setLoading(false);
    }
  }, [accessToken, showNotice]);

  useEffect(() => {
    loadScholarship();
  }, [loadScholarship]);

  useEffect(() => {
    if (!selectedYearId) return;

    const year = academicYears.find((item) => item.id === selectedYearId);
    if (!year) return;

    const policies = year.policies || [];
    const policy = policies.find((item) => item.isActive) || policies[0] || null;

    setPolicyInfo(policy);
    setIsActive(Boolean(policy?.isActive));
    setSlabs(
      policy?.slabs?.length
        ? policy.slabs.map((slab) => ({
          minimumPercentage: Number(slab.minimumPercentage),
          discountPercentage: Number(slab.discountPercentage),
          isActive: slab.isActive,
        }))
        : defaultSlabs
    );
  }, [selectedYearId, academicYears]);

  const updateSlab = (index, field, value) => {
    setSlabs((current) =>
      current.map((slab, slabIndex) =>
        slabIndex === index
          ? {
            ...slab,
            [field]:
              field === "isActive"
                ? value
                : value === ""
                  ? ""
                  : Number(value),
          }
          : slab
      )
    );
  };

  const addSlab = () => {
    const usedValues = new Set(slabs.map((slab) => Number(slab.minimumPercentage)));
    let newMinimum = 99;

    while (usedValues.has(newMinimum) && newMinimum > 0) {
      newMinimum -= 1;
    }

    if (slabs.length >= 20 || newMinimum <= 0) {
      showNotice("No more scholarship slabs can be added.", "error");
      return;
    }

    setSlabs((current) => [
      ...current,
      {
        minimumPercentage: newMinimum,
        discountPercentage: 0,
        isActive: true,
      },
    ]);
  };

  const removeSlab = (index) => {
    if (Number(slabs[index]?.minimumPercentage) === 0) {
      showNotice("The 0% minimum score slab cannot be removed.", "error");
      return;
    }

    setSlabs((current) => current.filter((_, i) => i !== index));
  };

  const saveScholarship = async (event) => {
    event.preventDefault();

    if (!selectedYearId) {
      showNotice("Please select an academic year.", "error");
      return;
    }

    const thresholds = slabs.map((slab) => Number(slab.minimumPercentage));
    const hasEnabledFloor = slabs.some(
      (slab) => Number(slab.minimumPercentage) === 0 && slab.isActive
    );

    if (
      slabs.length === 0 ||
      slabs.some(
        (slab) =>
          slab.minimumPercentage === "" ||
          slab.discountPercentage === "" ||
          !Number.isFinite(Number(slab.minimumPercentage)) ||
          !Number.isFinite(Number(slab.discountPercentage)) ||
          Number(slab.minimumPercentage) < 0 ||
          Number(slab.minimumPercentage) > 100 ||
          Number(slab.discountPercentage) < 0 ||
          Number(slab.discountPercentage) > 100
      )
    ) {
      showNotice("Enter valid score and discount percentages between 0 and 100.", "error");
      return;
    }

    if (new Set(thresholds).size !== thresholds.length) {
      showNotice("Two slabs cannot have the same minimum score.", "error");
      return;
    }

    if (!hasEnabledFloor) {
      showNotice("An enabled 0% minimum score slab is required.", "error");
      return;
    }

    setSaving(true);

    try {
      await apiRequest("/api/admin/acst-scholarship", accessToken, {
        method: "PUT",
        body: JSON.stringify({
          academicYearId: selectedYearId,
          isActive,
          slabs: slabs.map((slab) => ({
            minimumPercentage: Number(slab.minimumPercentage),
            discountPercentage: Number(slab.discountPercentage),
            isActive: slab.isActive,
          })),
        }),
      });

      showNotice("ACST scholarship policy saved successfully.", "success");
      await loadScholarship();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="coupon-management-section scholarship-management-section">
      <div className="section-heading-row coupon-section-heading">
        <div>
          <span className="overline">ACST SCHOLARSHIPS</span>
          <h2>Scholarship Management</h2>
          <p>Configure score-based tuition fee discounts for each academic year.</p>
        </div>
      </div>

      <form className="panel scholarship-panel" onSubmit={saveScholarship}>
        {loading ? (
          <div className="empty-batch-state">
            <RefreshCw className="spin" size={16} /> Loading scholarship settings...
          </div>
        ) : (
          <>
            <div className="scholarship-toolbar">
              <label>
                Academic year
                <select
                  value={selectedYearId}
                  onChange={(event) => setSelectedYearId(event.target.value)}
                  disabled={!academicYears.length}
                >
                  {academicYears.length === 0 && <option value="">No academic year found</option>}
                  {academicYears.map((year) => (
                    <option key={year.id} value={year.id}>
                      {year.label}{year.isCurrent ? " (Current)" : ""}
                    </option>
                  ))}
                </select>
              </label>

              <label className="coupon-active-toggle">
                <span>Policy status</span>
                <span className="checkbox-line">
                  <input
                    type="checkbox"
                    checked={isActive}
                    onChange={(event) => setIsActive(event.target.checked)}
                  />
                  Active on ACST results
                </span>
              </label>
            </div>

            {policyInfo && (
              <p className="scholarship-policy-info">
                Policy version: <strong>v{policyInfo.version}</strong>
                {" · "}
                Existing scholarship awards: <strong>{policyInfo.awardsCount || 0}</strong>
              </p>
            )}

            <div className="scholarship-table-wrap">
              <table className="coupon-table scholarship-table">
                <thead>
                  <tr>
                    <th>Minimum ACST score (%)</th>
                    <th>Tuition discount (%)</th>
                    <th>Slab status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {slabs.map((slab, index) => (
                    <tr key={index}>
                      <td>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.01"
                          value={slab.minimumPercentage}
                          onChange={(event) =>
                            updateSlab(index, "minimumPercentage", event.target.value)
                          }
                          required
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.01"
                          value={slab.discountPercentage}
                          onChange={(event) =>
                            updateSlab(index, "discountPercentage", event.target.value)
                          }
                          required
                        />
                      </td>
                      <td>
                        <label className="checkbox-line">
                          <input
                            type="checkbox"
                            checked={slab.isActive}
                            onChange={(event) =>
                              updateSlab(index, "isActive", event.target.checked)
                            }
                          />
                          Enabled
                        </label>
                      </td>
                      <td>
                        {Number(slab.minimumPercentage) === 0 ? (
                          <span className="scholarship-required-label">Required floor</span>
                        ) : (
                          <button
                            type="button"
                            className="text-button coupon-delete"
                            onClick={() => removeSlab(index)}
                          >
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="coupon-editor-note">
              Scholarship discounts apply only to tuition fees, never to the ACST registration fee.
              An enabled 0% minimum score slab is required. Existing awarded scholarships remain
              unchanged when a new policy version is saved.
            </p>

            <div className="coupon-editor-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={addSlab}
                disabled={slabs.length >= 20}
              >
                + Add score slab
              </button>
              <button
                className="primary-button"
                type="submit"
                disabled={saving || loading || !selectedYearId}
              >
                {saving ? <RefreshCw className="spin" size={15} /> : <Save size={15} />}
                Save scholarship policy
              </button>
            </div>
          </>
        )}
      </form>
    </section>
  );
}
function FeeManagement({
  accessToken,
  academicYears,
  selectedAcademicYearId,
  onAcademicYearChange,
  showNotice,
}) {
  const [feeReport, setFeeReport] = useState(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState("");
  const [studentSearch, setStudentSearch] = useState("");

  const loadFeeReport = useCallback(async () => {
    if (!accessToken) return;

    setReportLoading(true);
    setReportError("");

    try {
      const query = selectedAcademicYearId
        ? `?academicYearId=${encodeURIComponent(selectedAcademicYearId)}`
        : "";

      const result = await apiRequest(
        `/api/admin/fee-management-report${query}`,
        accessToken
      );

      setFeeReport(result);
    } catch (error) {
      setFeeReport(null);
      setReportError(
        error.message || "Could not load fee information."
      );
    } finally {
      setReportLoading(false);
    }
  }, [accessToken, selectedAcademicYearId]);

  useEffect(() => {
    loadFeeReport();
  }, [loadFeeReport]);

  const markStudentCashPayments = useCallback(async (student, installmentsOrPayments) => {
    if (!student?.studentId || !Array.isArray(installmentsOrPayments) || !installmentsOrPayments.length) return null;
    let payments = [];
    if (installmentsOrPayments[0].installmentId && installmentsOrPayments[0].amountPaise) {
      payments = installmentsOrPayments;
    } else {
      for (const installment of installmentsOrPayments) {
        const remainingPaise = Number(installment.pendingPaise || 0);
        const defaultAmount = (remainingPaise / 100).toFixed(2);
        const rawAmount = window.prompt(`Cash amount received for ${installment.label || "this installment"} (₹). Remaining: ₹${defaultAmount}`, defaultAmount);
        if (rawAmount === null) return null;
        const amount = Number(rawAmount);
        if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) > remainingPaise) {
          showNotice(`Enter a valid amount not greater than ${defaultAmount} for ${installment.label || "the installment"}.`, "error");
          return null;
        }
        payments.push({ installmentId: installment.id, amountPaise: Math.round(amount * 100) });
      }
      const receiptNote = window.prompt("Optional note for these cash receipts (or leave blank):", "") || "";
      payments.forEach((item) => { item.receiptNote = receiptNote; });
    }

    try {
      const result = await apiRequest(`/api/admin/students/${student.studentId}/cash-payments`, accessToken, {
        method: "POST",
        body: JSON.stringify({ payments }),
      });
      const receiptNumbers = result.receiptNumbers || [];
      showNotice(`${result.message || "Cash payment recorded."}${receiptNumbers.length ? ` Receipt numbers: ${receiptNumbers.join(", ")}` : ""}${result.accountClosed ? " Student fee-only portal access is now closed." : ""}`, "success");
      await loadFeeReport();
      return result;
    } catch (error) {
      showNotice(error.message || "Could not record cash payments.", "error");
      throw error;
    }
  }, [accessToken, loadFeeReport, showNotice]);

  return (
    <section className="fee-management-section">
      <div className="fee-management-header-row">
        <div className="fee-management-title-group">
          <span className="fee-kicker-overline">ACADEMIC FINANCE / REPORTS</span>
          <h2>Fee Management</h2>
          <p>
            Monitor registration fees, tuition collections, and installment-wise pending balances.
          </p>
        </div>

        <div className="fee-header-toolbar">
          <div className="fee-session-select-wrapper">
            <span className="fee-toolbar-label">
              <CalendarDays size={13} /> Academic Year
            </span>
            <div className="fee-select-box">
              <select
                value={selectedAcademicYearId || ""}
                onChange={(event) =>
                  onAcademicYearChange?.(event.target.value)
                }
                disabled={!academicYears.length}
                aria-label="Select Academic Session"
              >
                <option value="">Current academic year</option>

                {academicYears.map((year) => (
                  <option key={year.id} value={year.id}>
                    {year.label} {year.is_current ? "• (Current)" : ""}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} className="fee-select-chevron" />
            </div>
          </div>

          <button
            type="button"
            className="fee-refresh-header-btn"
            onClick={loadFeeReport}
            disabled={reportLoading}
            title="Refresh fee collection report"
          >
            <RefreshCw
              size={14}
              className={reportLoading ? "spin" : ""}
            />
            <span>Refresh data</span>
          </button>
        </div>
      </div>

      <FeeCollectionReport
        report={feeReport}
        loading={reportLoading}
        error={reportError}
        studentSearch={studentSearch}
        onStudentSearch={setStudentSearch}
        onMarkCashPaid={markStudentCashPayments}
        showNotice={showNotice}
      />
    </section>
  );
}
function FeeCreation({
  accessToken,
  courses,
  academicYears,
  showNotice,
}) {
  const [feePlans, setFeePlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState(null);

  const [form, setForm] = useState({
    courseId: "",
    academicYearId: "",
    batchType: "regular",
    registrationFee: "",
    tuitionFee: "",
  });

  const [installments, setInstallments] = useState([]);

  const loadFeePlans = useCallback(async () => {
    setLoading(true);
    try {
      const result = await apiRequest("/api/admin/fee-plans", accessToken);
      setFeePlans(result.feePlans || []);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setLoading(false);
    }
  }, [accessToken, showNotice]);

  useEffect(() => {
    loadFeePlans();
  }, [loadFeePlans]);

  const resetForm = () => {
    setEditingId(null);
    setForm({
      courseId: "",
      academicYearId: "",
      batchType: "regular",
      registrationFee: "",
      tuitionFee: "",
    });
    setInstallments([]);
  };

  const updateForm = (field, value) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const addInstallment = () => {
    setInstallments((current) => [
      ...current,
      {
        label: `Installment ${current.length + 1}`,
        amount: "",
        daysAfterEnrollment: "0",
      },
    ]);
  };

  const updateInstallment = (index, field, value) => {
    setInstallments((current) =>
      current.map((item, i) =>
        i === index ? { ...item, [field]: value } : item
      )
    );
  };

  const removeInstallment = (index) => {
    setInstallments((current) =>
      current.filter((_, i) => i !== index)
    );
  };

  const editPlan = (plan) => {
    setEditingId(plan.id);

    setForm({
      courseId: plan.course_id,
      academicYearId: plan.academic_year_id,
      batchType: plan.batch_type,
      registrationFee: String(Number(plan.registration_fee_paise) / 100),
      tuitionFee: String(Number(plan.tuition_fee_paise) / 100),
    });

    setInstallments(
      (plan.installments || []).map((item) => ({
        label: item.label || "",
        amount: String(Number(item.amount_paise) / 100),
        daysAfterEnrollment: String(item.days_after_enrollment),
      }))
    );

    document.getElementById("fee-plan-editor")?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  };

  const savePlan = async (event) => {
    event.preventDefault();

    if (!form.courseId || !form.academicYearId) {
      showNotice("Please select a course and academic year.", "error");
      return;
    }

    const registrationFee = Number(form.registrationFee);
    const tuitionFee = Number(form.tuitionFee);

    if (
      form.registrationFee.trim() === "" ||
      form.tuitionFee.trim() === "" ||
      !Number.isFinite(registrationFee) ||
      !Number.isFinite(tuitionFee) ||
      registrationFee < 0 ||
      tuitionFee < 0
    ) {
      showNotice("Enter valid registration and tuition fees.", "error");
      return;
    }

    const tuitionFeePaise = Math.round(tuitionFee * 100);
    const registrationFeePaise = Math.round(registrationFee * 100);

    const preparedInstallments = installments.map((item, index) => ({
      installmentNumber: index + 1,
      label: item.label.trim(),
      amountPaise: Math.round(Number(item.amount) * 100),
      daysAfterEnrollment: Number(item.daysAfterEnrollment),
    }));

    if (
      preparedInstallments.some(
        (item) =>
          !item.label ||
          item.label.length > 80 ||
          !Number.isSafeInteger(item.amountPaise) ||
          item.amountPaise <= 0 ||
          !Number.isInteger(item.daysAfterEnrollment) ||
          item.daysAfterEnrollment < 0
      )
    ) {
      showNotice("Check installment labels, amounts and due-day values.", "error");
      return;
    }

    const installmentTotal = preparedInstallments.reduce(
      (total, item) => total + item.amountPaise,
      0
    );

    if (
      (tuitionFeePaise === 0 && preparedInstallments.length > 0) ||
      (tuitionFeePaise > 0 && preparedInstallments.length === 0) ||
      installmentTotal !== tuitionFeePaise
    ) {
      showNotice(
        `Installment total must exactly equal tuition fee. Current installment total: ₹${(installmentTotal / 100).toLocaleString("en-IN")}.`,
        "error"
      );
      return;
    }

    const payload = {
      courseId: form.courseId,
      academicYearId: form.academicYearId,
      batchType: form.batchType,
      registrationFeePaise,
      tuitionFeePaise,
      installments: preparedInstallments,
    };

    setSaving(true);

    try {
      if (editingId) {
        await apiRequest(`/api/admin/fee-plans/${editingId}`, accessToken, {
          method: "PATCH",
          body: JSON.stringify({
            registrationFeePaise,
            tuitionFeePaise,
            installments: preparedInstallments,
          }),
        });

        showNotice("Fee plan updated successfully.", "success");
      } else {
        await apiRequest("/api/admin/fee-plans", accessToken, {
          method: "POST",
          body: JSON.stringify(payload),
        });

        showNotice("Fee plan created successfully.", "success");
      }

      resetForm();
      await loadFeePlans();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const togglePlan = async (plan) => {
    try {
      await apiRequest(`/api/admin/fee-plans/${plan.id}`, accessToken, {
        method: "PATCH",
        body: JSON.stringify({ isActive: !plan.is_active }),
      });

      showNotice(
        plan.is_active ? "Fee plan deactivated." : "Fee plan activated.",
        "success"
      );

      await loadFeePlans();
    } catch (error) {
      showNotice(error.message, "error");
    }
  };

  const formatRupees = (paise) =>
    `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", {
      maximumFractionDigits: 2,
    })}`;

  return (
    <section className="fee-management-section">
      <div className="section-heading-row">
        <div>
          <span className="overline">ACADEMIC FINANCE / CONFIGURATION</span>
          <h2>Fee Creation</h2>
          <p>
            Create and manage course-wise Regular and Weekend fee plans,
            registration fees and tuition installments.
          </p>
        </div>
      </div>

      <article className="panel fee-editor-panel" id="fee-plan-editor">
        <div className="panel-heading">
          <div className="panel-icon panel-icon-blue">
            <GraduationCap size={19} />
          </div>
          <div>
            <span className="panel-kicker">FEE PLAN CONFIGURATION</span>
            <h3>{editingId ? "Edit fee plan" : "Create a fee plan"}</h3>
          </div>
        </div>

        <p className="panel-description">
          Registration fee and tuition fee are separate. ACST registration fee
          is not the tuition fee.
        </p>

        <form onSubmit={savePlan}>
          <div className="fee-form-grid">
            <label>
              Course
              <select
                value={form.courseId}
                onChange={(e) => updateForm("courseId", e.target.value)}
                required
                disabled={Boolean(editingId)}
              >
                <option value="">Select course</option>
                {courses.map((course) => (
                  <option key={course.id} value={course.id}>
                    {course.class_code} · {course.course_name}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Academic year
              <select
                value={form.academicYearId}
                onChange={(e) => updateForm("academicYearId", e.target.value)}
                required
                disabled={Boolean(editingId)}
              >
                <option value="">Select academic year</option>
                {academicYears.map((year) => (
                  <option key={year.id} value={year.id}>
                    {year.label}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Batch type
              <select
                value={form.batchType}
                onChange={(e) => updateForm("batchType", e.target.value)}
                disabled={Boolean(editingId)}
              >
                <option value="regular">Regular</option>
                <option value="weekend">Weekend</option>
              </select>
            </label>

            <label>
              Registration fee (₹)
              <input
                type="number"
                min="0"
                step="0.01"
                value={form.registrationFee}
                onChange={(e) => updateForm("registrationFee", e.target.value)}
                placeholder="Enter registration fee"
                required
              />
            </label>

            <label>
              Tuition fee (₹)
              <input
                type="number"
                min="0"
                step="0.01"
                value={form.tuitionFee}
                onChange={(e) => updateForm("tuitionFee", e.target.value)}
                placeholder="Enter total tuition fee"
                required
              />
            </label>
          </div>

          <div className="fee-installments-heading">
            <div>
              <h4>Tuition installments</h4>
              <p>Installment amounts must add up to the total tuition fee.</p>
            </div>
            <button
              type="button"
              className="secondary-button"
              onClick={addInstallment}
            >
              + Add installment
            </button>
          </div>

          {installments.length === 0 ? (
            <div className="empty-batch-state">
              No installments added yet.
            </div>
          ) : (
            <div className="fee-installment-list">
              {installments.map((item, index) => (
                <div className="fee-installment-row" key={index}>
                  <strong>#{index + 1}</strong>

                  <label>
                    Label
                    <input
                      value={item.label}
                      maxLength={80}
                      onChange={(e) =>
                        updateInstallment(index, "label", e.target.value)
                      }
                      placeholder="e.g. First installment"
                    />
                  </label>

                  <label>
                    Amount (₹)
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={item.amount}
                      onChange={(e) =>
                        updateInstallment(index, "amount", e.target.value)
                      }
                      placeholder="Amount"
                    />
                  </label>

                  <label>
                    Due after enrollment (days)
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={item.daysAfterEnrollment}
                      onChange={(e) =>
                        updateInstallment(
                          index,
                          "daysAfterEnrollment",
                          e.target.value
                        )
                      }
                    />
                  </label>

                  <button
                    type="button"
                    className="text-button coupon-delete"
                    onClick={() => removeInstallment(index)}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="fee-form-actions">
            <button type="submit" className="primary-button" disabled={saving}>
              {saving ? (
                <RefreshCw size={15} className="spin" />
              ) : (
                <Save size={15} />
              )}
              {editingId ? "Save fee plan" : "Create fee plan"}
            </button>

            {editingId && (
              <button
                type="button"
                className="secondary-button"
                onClick={resetForm}
                disabled={saving}
              >
                Cancel editing
              </button>
            )}
          </div>
        </form>
      </article>

      <div className="fee-plans-heading">
        <h3>Existing fee plans</h3>
        <span>{feePlans.length} plans</span>
      </div>

      {loading ? (
        <div className="empty-batch-state">
          <RefreshCw size={16} className="spin" /> Loading fee plans...
        </div>
      ) : feePlans.length === 0 ? (
        <div className="empty-batch-state">
          No fee plans created yet. Create your first plan above.
        </div>
      ) : (
        <div className="fee-plan-list">
          {feePlans.map((plan) => (
            <article className="course-admin-card fee-plan-card" key={plan.id}>
              <div className="course-admin-heading">
                <div>
                  <span>{plan.batch_type?.toUpperCase()}</span>
                  <h3>
                    {plan.course?.class_code} · {plan.course?.course_name}
                  </h3>
                  <small>{plan.academic_year?.label}</small>
                </div>

                <span
                  className={`status-pill ${plan.is_active ? "status-active" : "status-inactive"
                    }`}
                >
                  {plan.is_active ? "Active" : "Disabled"}
                </span>
              </div>

              <div className="fee-plan-amounts">
                <div>
                  <span>Registration fee</span>
                  <strong>{formatRupees(plan.registration_fee_paise)}</strong>
                </div>
                <div>
                  <span>Total tuition fee</span>
                  <strong>{formatRupees(plan.tuition_fee_paise)}</strong>
                </div>
              </div>

              <div className="fee-plan-installment-summary">
                <strong>Installments ({plan.installments?.length || 0})</strong>
                {(plan.installments || []).map((item) => (
                  <div key={item.id}>
                    <span>
                      {item.installment_number}. {item.label}
                    </span>
                    <span>{formatRupees(item.amount_paise)}</span>
                  </div>
                ))}
              </div>

              <div className="fee-form-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => editPlan(plan)}
                >
                  Edit plan
                </button>
                <button
                  type="button"
                  className={plan.is_active ? "danger-button" : "primary-button"}
                  onClick={() => togglePlan(plan)}
                >
                  {plan.is_active ? "Deactivate" : "Activate"}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function AcstAnalytics({ accessToken }) {
  const [data, setData] = useState(null), [busy, setBusy] = useState(true), [error, setError] = useState(""), [selectedCourseKey, setSelectedCourseKey] = useState(""), [tab, setTab] = useState("admitted"), [search, setSearch] = useState("");
  const load = useCallback(async () => { if (!accessToken) return; setBusy(true); setError(""); try { const r = await fetch(`${BACKEND_BASE_URL}/api/admin/acst-analytics`, { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } }); const j = await r.json().catch(() => ({})); if (!r.ok || j.success !== true) throw new Error(j.message || "ACST analytics could not be loaded."); setData(j.analytics || {}); } catch (e) { setError(e.message || "Unable to load analytics."); } finally { setBusy(false); } }, [accessToken]);
  useEffect(() => { load(); }, [load]);
  const summary = data?.summary || {};
  const courses = data?.courses || [];
  const applications = data?.applications || [];
  const annualHistory = data?.annualHistory || [];
  const get = (o, s, c, d = 0) => o?.[s] ?? o?.[c] ?? d;
  const fmt = (v) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(Number(v || 0) / 100);
  const fmtDate = (v) => { if (!v) return "—"; const d = new Date(v); return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString("en-IN"); };
  const getCourseKey = (item) =>
    `${String(item.classCode ?? item.class_code ?? "")}::${String(item.courseName ?? item.course_name ?? "")}`;

  const selectedCourse = courses.find(
    (course) => getCourseKey(course) === selectedCourseKey
  );

  const courseRows = applications.filter(
    (application) => getCourseKey(application) === selectedCourseKey
  );

  const visible = courseRows.filter((a) => {
    const admitted = Boolean(
      a.admitted ?? a.is_admitted ?? a.isAdmitted ?? false
    );

    if ((tab === "admitted") !== admitted) return false;

    const q = search.trim().toLowerCase();

    return !q || [
      a.full_name,
      a.fullName,
      a.name,
      a.email,
      a.phone,
      a.application_number,
      a.applicationNumber,
      a.roll_number,
      a.rollNumber
    ].some((v) => String(v || "").toLowerCase().includes(q));
  });
  const metric = (label, value, detail = "") => <article className="acst-analytics-metric" key={label}><span>{label}</span><strong>{value}</strong>{detail ? <small>{detail}</small> : null}</article>;
  return <section className="acst-analytics">
    <div className="acst-analytics-heading"><div><span className="overline">ACST REPORTING</span><h2>ACST Analytics</h2><p>Class-wise registrations and admission conversion across ACST courses.</p>{data?.period ? <small className="acst-year-period">Current ACST year: {fmtDate(data.period.startDate)} – {fmtDate(data.period.endDate)}</small> : null}</div><button className="secondary-button" onClick={load} disabled={busy}><RefreshCw size={15} className={busy ? "spin" : ""} /> Refresh</button></div>
    {error ? <div className="notice notice-warning"><AlertCircle size={17} />{error}</div> : null}
    <div className="acst-analytics-metrics">{metric("Total registrations", Number(get(summary, "total_registrations", "totalRegistrations")))}{metric("Admitted", Number(get(summary, "admitted_count", "admittedCount")))}{metric("Not admitted", Number(get(summary, "not_admitted_count", "notAdmittedCount")))}{metric("Admission conversion", `${Number(get(summary, "total_registrations", "totalRegistrations")) ? ((Number(get(summary, "admitted_count", "admittedCount")) / Number(get(summary, "total_registrations", "totalRegistrations"))) * 100).toFixed(1) : "0.0"}%`)}</div>
    <article className="panel acst-analytics-panel"><div><span className="overline">REGISTRATION BREAKDOWN</span><h2>Course-wise registrations</h2><p>Click a class row to see admitted and not-admitted applicants.</p></div><div className="acst-analytics-table-wrap"><table className="acst-analytics-table"><thead><tr><th>Class</th><th>Registrations</th><th>Admitted</th><th>Not admitted</th><th></th></tr></thead><tbody>
      {courses.map((c) => {
        const key = getCourseKey(c);

        return (
          <tr
            key={c.courseId}
            className={selectedCourseKey === key ? "is-selected" : ""}
            onClick={() => {
              setSelectedCourseKey(key);
              setSearch("");
            }}
          >
            <td>
              <strong>{c.className} · {c.courseName}</strong>
            </td>

            <td>{Number(c.totalRegistrations || 0)}</td>
            <td>{Number(c.admittedCount || 0)}</td>
            <td>{Number(c.notAdmittedCount || 0)}</td>

            <td>
              <button
                className="acst-inline-link"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedCourseKey(key);
                  setSearch("");
                }}
              >
                View details →
              </button>
            </td>
          </tr>
        );
      })}

      {!courses.length && (
        <tr>
          <td colSpan="5" className="acst-analytics-empty">
            No course records returned.
          </td>
        </tr>
      )}
    </tbody></table></div></article>
    {selectedCourseKey ? <article className="panel acst-analytics-panel"><div className="acst-analytics-section-heading"><div><span className="overline">APPLICANT DETAILS</span><h2>
      {selectedCourse
        ? `${selectedCourse.className} · ${selectedCourse.courseName}`
        : "Selected course"} applicants
    </h2><p>Admission status must be computed from actual student and enrollment records.</p></div><button className="secondary-button" onClick={() => setSelectedCourseKey("")}>Close</button></div><div className="acst-analytics-controls"><div className="acst-analytics-tabs"><button className={tab === "admitted" ? "active" : ""} onClick={() => setTab("admitted")}>Admitted</button><button className={tab === "not-admitted" ? "active" : ""} onClick={() => setTab("not-admitted")}>Not admitted</button></div><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search name, application no., phone or roll no." /></div><div className="acst-analytics-table-wrap"><table className="acst-analytics-table"><thead><tr><th>Applicant</th><th>Application no.</th><th>Email / Phone</th><th>Batch</th><th>Roll number</th><th>Admission</th></tr></thead><tbody>{visible.map((a, i) => <tr key={a.id ?? a.application_id ?? a.applicationId ?? i}><td><strong>{a.full_name ?? a.fullName ?? a.name ?? "—"}</strong></td><td>{a.application_number ?? a.applicationNumber ?? "—"}</td><td>
      <div>{a.email || "—"}</div>
      <small>
        {a.phone ? `Mobile: ${a.phone}` : "Mobile not available"}
      </small>
    </td><td>{a.batch_name ?? a.batchName ?? "—"}</td><td>{a.roll_number ?? a.rollNumber ?? "—"}</td><td>{tab === "admitted" ? "Admitted" : "Not admitted"}</td></tr>)}{!visible.length ? <tr><td colSpan="6" className="acst-analytics-empty">No matching applicants.</td></tr> : null}</tbody></table></div></article> : null}
    <article className="panel acst-analytics-panel acst-annual-history-panel">
      <div><span className="overline">ARCHIVED ACST YEARS</span><h2>Previous Year Analytics</h2><p>Each 1 April rollover preserves the previous year's registrations, admissions and course-wise conversion.</p></div>
      {annualHistory.length ? annualHistory.map((item) => {
        const archived = item.analytics || {};
        const archivedSummary = archived.summary || {};
        return <div className="acst-annual-year-card" key={item.acstYear}>
          <div className="acst-annual-year-heading"><div><strong>ACST {item.acstYear}–{Number(item.acstYear) + 1}</strong><small>{fmtDate(item.periodStart)} – {fmtDate(item.periodEnd)}</small></div><span>Archived {fmtDate(item.archivedAt)}</span></div>
          <div className="acst-analytics-metrics acst-annual-metrics">
            {metric("Total registrations", Number(get(archivedSummary, "total_registrations", "totalRegistrations")), "Historical total")}
            {metric("Admissions", Number(get(archivedSummary, "admitted_count", "admittedCount")), "Converted to admission")}
            {metric("Not admitted", Number(get(archivedSummary, "not_admitted_count", "notAdmittedCount")), "No admission record")}
          </div>
          <div className="acst-analytics-table-wrap"><table className="acst-analytics-table"><thead><tr><th>Class</th><th>Course</th><th>Registrations</th><th>Admissions</th><th>Not admitted</th></tr></thead><tbody>
            {(archived.courses || []).map((course) => <tr key={`${item.acstYear}-${course.classCode}-${course.courseId}`}><td>{course.className || course.classCode}</td><td>{course.courseName}</td><td>{course.totalRegistrations || 0}</td><td>{course.admittedCount || 0}</td><td>{course.notAdmittedCount || 0}</td></tr>)}
            {!(archived.courses || []).length ? <tr><td colSpan="5" className="acst-analytics-empty">No course-wise records in this archived year.</td></tr> : null}
          </tbody></table></div>
        </div>;
      }) : <p className="acst-analytics-empty">No previous ACST year has been archived yet. The first archive will be created after the 1 April rollover.</p>}
    </article>
  </section>;
}


function AcstFunds({ accessToken }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!accessToken) return;
    setBusy(true);
    setError("");

    try {
      const response = await fetch(`${BACKEND_BASE_URL}/api/admin/acst-analytics`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
      });
      const result = await response.json().catch(() => ({}));

      if (!response.ok || result.success !== true) {
        throw new Error(result.message || "ACST funds could not be loaded.");
      }

      setData(result.analytics || {});
    } catch (loadError) {
      setError(loadError.message || "Unable to load ACST funds.");
    } finally {
      setBusy(false);
    }
  }, [accessToken]);

  useEffect(() => {
    load();
  }, [load]);

  const summary = data?.fundsSummary || data?.summary || {};
  const payments = data?.paymentReport || [];
  const annualHistory = data?.annualHistory || [];
  const get = (snakeCase, camelCase) => summary?.[snakeCase] ?? summary?.[camelCase] ?? 0;
  const formatRupees = (paise) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 2,
    }).format(Number(paise || 0) / 100);

  const financialMetrics = [
    ["Original registration fees", formatRupees(get("original_fee_paise", "originalFeePaise"))],
    ["Coupon discounts", formatRupees(get("coupon_discount_paise", "couponDiscountPaise"))],
    ["Captured amount", formatRupees(get("gross_collected_paise", "grossCollectedPaise"))],
    ["Refunds processed", formatRupees(get("refunded_paise", "refundedPaise"))],
    ["Net collected", formatRupees(get("net_collected_paise", "netCollectedPaise"))],
    ["Pending orders", Number(get("pending_orders", "pendingOrders"))],
    ["Expired orders", Number(get("expired_orders", "expiredOrders"))],
    ["Failed attempts", Number(get("failed_attempts", "failedAttempts"))],
    ["Pending refunds", Number(get("pending_refunds", "pendingRefunds"))],
  ];

  return (
    <section className="acst-analytics acst-funds-page">
      <div className="acst-analytics-heading">
        <div>
          <span className="overline">ACST FINANCIAL RECORDS</span>
          <h2>ACST Funds</h2>
          <p>ACST registration-fee collections, discounts, refunds and payment orders. Tuition installments are not included.</p>
          {data?.period ? <small className="acst-year-period">Current ACST year: {formatDate(data.period.startDate)} – {formatDate(data.period.endDate)}</small> : null}
        </div>
        <button className="secondary-button" type="button" onClick={load} disabled={busy}>
          <RefreshCw size={15} className={busy ? "spin" : ""} /> Refresh
        </button>
      </div>

      {error ? <div className="notice notice-warning"><AlertCircle size={17} />{error}</div> : null}
      {busy && !data ? (
        <div className="empty-batch-state"><RefreshCw size={16} className="spin" /> Loading ACST funds...</div>
      ) : (
        <>
          <div className="acst-analytics-finance acst-funds-metrics">
            {financialMetrics.map(([label, value]) => (
              <div key={label}><span>{label}</span><strong>{value}</strong></div>
            ))}
          </div>

          <article className="panel acst-analytics-panel">
            <div>
              <span className="overline">PAYMENT TRANSACTIONS</span>
              <h2>ACST registration payments</h2>
              <p>Individual ACST registration orders and their current payment status.</p>
            </div>

            <div className="acst-analytics-table-wrap">
              <table className="acst-analytics-table">
                <thead>
                  <tr>
                    <th>Applicant</th>
                    <th>Mobile Number</th>
                    <th>Course</th>
                    <th>Application No.</th>
                    <th>Paid</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((payment, index) => {
                    const phone = payment.phone || "";
                    const phoneHref = phone.replace(/[^\d+]/g, "");
                    const rawStatus = String(payment.status || "").toLowerCase();
                    const statusLabel = ({
                      paid: "Paid",
                      failed: "Failed",
                      expired: "Expired",
                      created: "Pending",
                      authorized: "Authorized",
                    })[rawStatus] || rawStatus || "Unknown";
                    const courseLabel = [payment.className, payment.courseName].filter(Boolean).join(" · ") || "—";

                    return (
                      <tr key={payment.orderId || index}>
                        <td><strong>{payment.fullName || "—"}</strong></td>
                        <td>
                          {phone ? <a href={`tel:${phoneHref}`}>{phone}</a> : "—"}
                        </td>
                        <td>{courseLabel}</td>
                        <td>{payment.applicationNumber || "—"}</td>
                        <td>{formatRupees(payment.actualPaidPaise)}</td>
                        <td>
                          <span className={`status-pill ${rawStatus === "paid" ? "status-active" : "status-inactive"}`}>
                            {statusLabel}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                  {!payments.length ? (
                    <tr><td colSpan="6" className="acst-analytics-empty">No ACST payment records found.</td></tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </article>

          <article className="panel acst-analytics-panel acst-annual-history-panel">
            <div>
              <span className="overline">PREVIOUS ACST YEARS</span>
              <h2>Annual Funds History</h2>
              <p>Archived collections remain available after the 1 April financial-year rollover.</p>
            </div>
            <div className="acst-analytics-table-wrap">
              <table className="acst-analytics-table">
                <thead><tr><th>ACST Year</th><th>Period</th><th>Gross Collected</th><th>Refunds</th><th>Net Collected</th><th>Paid Orders</th></tr></thead>
                <tbody>
                  {annualHistory.map((item) => {
                    const fund = item.funds || {};
                    const old = fund.summary || {};
                    const amount = (key) => Number(old[key] || 0);
                    return <tr key={item.acstYear}>
                      <td><strong>{item.acstYear}–{Number(item.acstYear) + 1}</strong></td>
                      <td>{formatDate(item.periodStart)} – {formatDate(item.periodEnd)}</td>
                      <td>{formatRupees(amount("gross_collected_paise"))}</td>
                      <td>{formatRupees(amount("refunded_paise"))}</td>
                      <td><strong>{formatRupees(amount("net_collected_paise"))}</strong></td>
                      <td>{amount("paid_orders")}</td>
                    </tr>;
                  })}
                  {!annualHistory.length ? <tr><td colSpan="6" className="acst-analytics-empty">No previous ACST year has been archived yet. The first archive is created after 1 April rollover.</td></tr> : null}
                </tbody>
              </table>
            </div>
          </article>
        </>
      )}
    </section>
  );
}


function getSubjectsForClass(classCode = "", className = "", courseName = "") {
  const cName = String(className || "").toLowerCase();
  const crs = String(courseName || "").toLowerCase();

  const isNeet = crs.includes("neet") || crs.includes("medical") || cName.includes("neet");
  const isJee = crs.includes("jee") || crs.includes("engineering") || cName.includes("jee");

  if (isNeet) {
    return [
      { key: "physics", label: "Physics", icon: "⚡", defaultMax: 25 },
      { key: "chemistry", label: "Chemistry", icon: "🧪", defaultMax: 25 },
      { key: "biology", label: "Biology", icon: "🌿", defaultMax: 50 },
    ];
  }

  if (isJee) {
    return [
      { key: "physics", label: "Physics", icon: "⚡", defaultMax: 33.33 },
      { key: "chemistry", label: "Chemistry", icon: "🧪", defaultMax: 33.33 },
      { key: "mathematics", label: "Mathematics", icon: "📐", defaultMax: 33.34 },
    ];
  }

  // Foundation: Class 7th, 8th, 9th, 10th (5 subjects)
  return [
    { key: "physics", label: "Physics", icon: "⚡", defaultMax: 20 },
    { key: "chemistry", label: "Chemistry", icon: "🧪", defaultMax: 20 },
    { key: "biology", label: "Biology", icon: "🌿", defaultMax: 20 },
    { key: "mathematics", label: "Mathematics", icon: "📐", defaultMax: 20 },
    { key: "mental_ability", label: "Mental Ability", icon: "🧠", defaultMax: 20 },
  ];
}

function AcstResultPublishing({ accessToken, showNotice }) {
  const [sessions, setSessions] = useState([]);
  const [sessionId, setSessionId] = useState("");
  const [applicants, setApplicants] = useState([]);
  const [classCode, setClassCode] = useState("");
  const [courseId, setCourseId] = useState("");
  const [marks, setMarks] = useState({});
  const [loading, setLoading] = useState(true);
  const [studentsLoading, setStudentsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState("");
  const [subjectMaxMarks, setSubjectMaxMarks] = useState({});

  const loadSessions = useCallback(async () => {
    if (!accessToken) return;
    setLoading(true);
    setError("");
    try {
      const result = await apiRequest("/api/admin/acst-results/sessions", accessToken);
      const records = result.sessions || [];
      setSessions(records);
      setSessionId((current) => records.some((item) => item.id === current) ? current : records[0]?.id || "");
    } catch (loadError) {
      setError(loadError.message || "Could not load completed ACST sessions.");
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  const loadApplicants = useCallback(async (selectedSessionId) => {
    if (!accessToken || !selectedSessionId) {
      setApplicants([]);
      return;
    }
    setStudentsLoading(true);
    setError("");
    try {
      const result = await apiRequest(`/api/admin/acst-results/sessions/${selectedSessionId}/applicants`, accessToken);
      const records = result.applicants || [];
      setApplicants(records);

      const loadedMarks = {};
      for (const item of records) {
        let cachedSubMarks = item.subjectScores || item.subjectMarks || {};
        try {
          const raw = localStorage.getItem(`acst_sub_marks_${selectedSessionId}_${item.applicationId}`) ||
                      (item.applicationNumber ? localStorage.getItem(`acst_sub_marks_${selectedSessionId}_${item.applicationNumber.toUpperCase()}`) : null) ||
                      (item.applicationNumber ? localStorage.getItem(`acst_sub_marks_${item.applicationNumber.toUpperCase()}`) : null);
          if (raw && (!cachedSubMarks || Object.keys(cachedSubMarks).length === 0)) cachedSubMarks = JSON.parse(raw);
        } catch {}

        loadedMarks[item.applicationId] = {
          marksObtained: item.marksObtained == null ? "" : String(item.marksObtained),
          totalMarks: item.totalMarks == null ? "100" : String(item.totalMarks),
          subjectMarks: cachedSubMarks,
        };
      }
      setMarks(loadedMarks);

      const first = records[0];
      setClassCode(first?.classCode || "");
      setCourseId(first?.courseId || "");
      return records;
    } catch (loadError) {
      setApplicants([]);
      setError(loadError.message || "Could not load students for this session.");
    } finally {
      setStudentsLoading(false);
    }
  }, [accessToken]);

  useEffect(() => { loadSessions(); }, [loadSessions]);
  useEffect(() => { if (sessionId) loadApplicants(sessionId); }, [sessionId, loadApplicants]);

  const classOptions = [...new Map(applicants.map((item) => [item.classCode, { value: item.classCode, label: item.className || item.classCode }])).values()];
  const courseOptions = [...new Map(applicants.filter((item) => item.classCode === classCode).map((item) => [item.courseId, { value: item.courseId, label: item.courseName || "Course" }])).values()];
  const visibleApplicants = applicants.filter((item) => item.classCode === classCode && item.courseId === courseId);
  const enteredCount = visibleApplicants.filter((item) => !item.isPublished && marks[item.applicationId]?.marksObtained !== "" && marks[item.applicationId]?.totalMarks !== "").length;
  const publishedCount = visibleApplicants.filter((item) => item.isPublished).length;
  const selectedSession = sessions.find((item) => item.id === sessionId);

  // Class-specific subject scheme
  const activeSubjects = useMemo(() => {
    return getSubjectsForClass(classCode, visibleApplicants[0]?.className || "", visibleApplicants[0]?.courseName || "");
  }, [classCode, visibleApplicants]);

  // Load saved or default max marks for active subjects
  useEffect(() => {
    if (!sessionId || !classCode) return;
    const cacheKey = `acst_scheme_${sessionId}_${classCode}_${courseId}`;
    let saved = null;
    try {
      const raw = localStorage.getItem(cacheKey);
      if (raw) saved = JSON.parse(raw);
    } catch {}

    const scheme = {};
    for (const sub of activeSubjects) {
      scheme[sub.key] = saved?.[sub.key] !== undefined && saved[sub.key] !== "" ? Number(saved[sub.key]) : sub.defaultMax;
    }
    setSubjectMaxMarks(scheme);
  }, [sessionId, classCode, courseId, activeSubjects]);

  // Overall paper total calculated strictly from the sum of active subjects' max marks
  const activeTotalMax = useMemo(() => {
    let sum = 0;
    for (const sub of activeSubjects) {
      const val = subjectMaxMarks[sub.key];
      sum += Number(val !== "" && val !== undefined ? val : sub.defaultMax);
    }
    return Math.round(sum * 100) / 100;
  }, [activeSubjects, subjectMaxMarks]);

  // Update a single subject's max mark and sync overall paper total across all students
  const updateSubjectMaxMark = (subjectKey, value) => {
    const numericVal = value === "" ? "" : Math.max(0, Number(value));
    setSubjectMaxMarks((prev) => {
      const updatedScheme = { ...prev, [subjectKey]: numericVal };

      // Compute new overall paper total from all subjects
      let sumTotal = 0;
      for (const sub of activeSubjects) {
        const val = updatedScheme[sub.key];
        sumTotal += Number(val !== "" && val !== undefined ? val : sub.defaultMax);
      }
      const computedOverallTotal = Math.round(sumTotal * 100) / 100;

      // Persist scheme to localStorage
      try {
        localStorage.setItem(`acst_scheme_${sessionId}_${classCode}_${courseId}`, JSON.stringify(updatedScheme));
      } catch {}

      // Update all students' totalMarks in state to this new overall paper total
      setMarks((oldMarks) => {
        const next = { ...oldMarks };
        for (const appId in next) {
          next[appId] = {
            ...next[appId],
            totalMarks: String(computedOverallTotal),
          };
        }
        return next;
      });

      return updatedScheme;
    });
  };

  // Quick Preset to set all subjects to equal marks (e.g. 20 each, 15 each, 25 each)
  const applyPreset = (val) => {
    const updated = {};
    for (const sub of activeSubjects) {
      updated[sub.key] = val;
    }
    setSubjectMaxMarks(updated);
    const computedOverallTotal = Math.round(activeSubjects.length * val * 100) / 100;

    try {
      localStorage.setItem(`acst_scheme_${sessionId}_${classCode}_${courseId}`, JSON.stringify(updated));
    } catch {}

    setMarks((oldMarks) => {
      const next = { ...oldMarks };
      for (const appId in next) {
        next[appId] = {
          ...next[appId],
          totalMarks: String(computedOverallTotal),
        };
      }
      return next;
    });
  };

  const updateSubjectMark = (applicationId, subjectKey, value) => {
    setMarks((previous) => {
      const current = previous[applicationId] || { marksObtained: "", totalMarks: String(activeTotalMax), subjectMarks: {} };
      const nextSubMarks = {
        ...(current.subjectMarks || {}),
        [subjectKey]: value,
      };

      // Auto-compute total obtained from subjects
      let sumObtained = 0;
      let anyEntered = false;
      for (const sub of activeSubjects) {
        const val = nextSubMarks[sub.key];
        if (val !== undefined && val !== "" && !isNaN(val)) {
          sumObtained += Number(val);
          anyEntered = true;
        }
      }

      // Save to localStorage immediately
      try {
        localStorage.setItem(`acst_sub_marks_${sessionId}_${applicationId}`, JSON.stringify(nextSubMarks));
        const appItem = applicants.find((a) => a.applicationId === applicationId);
        if (appItem?.applicationNumber) {
          localStorage.setItem(`acst_sub_marks_${sessionId}_${appItem.applicationNumber.toUpperCase()}`, JSON.stringify(nextSubMarks));
          localStorage.setItem(`acst_sub_marks_${appItem.applicationNumber.toUpperCase()}`, JSON.stringify(nextSubMarks));
        }
      } catch {}

      return {
        ...previous,
        [applicationId]: {
          ...current,
          subjectMarks: nextSubMarks,
          marksObtained: anyEntered ? String(Math.round(sumObtained * 100) / 100) : current.marksObtained,
          totalMarks: String(activeTotalMax),
        },
      };
    });
  };

  const updateMark = (applicationId, field, value) => {
    setMarks((previous) => ({
      ...previous,
      [applicationId]: { ...(previous[applicationId] || {}), [field]: value },
    }));
  };

  const saveResults = async () => {
    const resultRows = visibleApplicants.filter((item) => !item.isPublished && marks[item.applicationId]?.marksObtained !== "" && marks[item.applicationId]?.totalMarks !== "");
    if (!resultRows.length) {
      showNotice("Enter marks for at least one student before saving.", "error");
      return;
    }

    // Validate subject marks do not exceed subject max marks
    for (const item of resultRows) {
      const studentSubMarks = marks[item.applicationId]?.subjectMarks || {};
      for (const sub of activeSubjects) {
        const enteredVal = studentSubMarks[sub.key];
        const maxVal = Number(subjectMaxMarks[sub.key] ?? sub.defaultMax);
        if (enteredVal !== undefined && enteredVal !== "" && Number(enteredVal) > maxVal) {
          showNotice(`Check ${sub.label} marks for ${item.fullName}: cannot exceed max ${maxVal}.`, "error");
          return;
        }
      }
    }

    const payload = resultRows.map((item) => ({
      application_id: item.applicationId,
      application_number: item.applicationNumber,
      marks_obtained: Number(marks[item.applicationId].marksObtained),
      total_marks: Number(activeTotalMax),
      subject_scores: marks[item.applicationId]?.subjectMarks || {},
    }));

    if (payload.some((item) => !Number.isFinite(item.marks_obtained) || !Number.isFinite(item.total_marks) || item.total_marks <= 0 || item.marks_obtained < 0 || item.marks_obtained > item.total_marks)) {
      showNotice("Check marks: obtained marks must be between zero and total marks.", "error");
      return;
    }

    setSaving(true);
    try {
      const result = await apiRequest(`/api/admin/acst-results/sessions/${sessionId}/save`, accessToken, {
        method: "POST",
        body: JSON.stringify({ classCode, courseId, results: payload, subjectMaxMarks }),
      });
      // Store session subject mapping
      try {
        localStorage.setItem(`acst_scheme_${sessionId}_${classCode}_${courseId}`, JSON.stringify(subjectMaxMarks));
        localStorage.setItem(`acst_scheme_${sessionId}_${classCode}`, JSON.stringify(subjectMaxMarks));
      } catch {}

      showNotice(result.message || "Result drafts saved successfully.", "success");
      await loadApplicants(sessionId);
    } catch (saveError) {
      showNotice(saveError.message || "Could not save results. Check whether an active scholarship policy covers these marks.", "error");
    } finally {
      setSaving(false);
    }
  };

  const publishResults = async () => {
    const draftCount = visibleApplicants.filter((item) => !item.isPublished && item.marksObtained != null).length;
    if (!draftCount) {
      showNotice("Save result drafts before publishing this class/course group.", "error");
      return;
    }
    const confirmed = window.confirm(`Publish ACST results for ${selectedSession?.sessionName || "this session"} — ${visibleApplicants[0]?.className || classCode} / ${visibleApplicants[0]?.courseName || "selected course"}?\n\nPublished results become locked and notification jobs are queued.`);
    if (!confirmed) return;
    setPublishing(true);
    try {
      const result = await apiRequest(`/api/admin/acst-results/sessions/${sessionId}/publish`, accessToken, {
        method: "POST",
        body: JSON.stringify({ classCode, courseId }),
      });
      showNotice(`${result.message || "Results published."} ${result.notificationsQueued ?? 0} notification job(s) queued.`, "success");
      const refreshedApplicants = await loadApplicants(sessionId);
      const publishedGroup = (refreshedApplicants || []).filter((item) => item.classCode === classCode && item.courseId === courseId && item.isPublished);
      if (publishedGroup.length) {
        const enrichedGroup = publishedGroup.map(item => ({
          ...item,
          subjectMarks: marks[item.applicationId]?.subjectMarks || {},
        }));
        downloadAcstResultSheetPdf(selectedSession, {
          classCode,
          className: publishedGroup[0].className,
          courseName: publishedGroup[0].courseName,
        }, enrichedGroup);
        showNotice("Published result sheet PDF downloaded successfully.", "success");
      }
    } catch (publishError) {
      showNotice(publishError.message || "Could not publish results.", "error");
    } finally {
      setPublishing(false);
    }
  };

  const [unlocking, setUnlocking] = useState(false);

  // Unlock published result(s) to allow editing subject breakdown and updating paper total
  const unlockResults = async (targetAppId = null) => {
    const isSingle = Boolean(targetAppId);
    const msg = isSingle 
      ? "Unlock this student's result to edit subject marks and recalculate percentage?" 
      : `Unlock ${publishedCount} published result(s) in this class/course to re-edit subject marks and update paper total?`;
    if (!window.confirm(msg)) return;

    setUnlocking(true);
    try {
      const payload = isSingle 
        ? { applicationId: targetAppId }
        : { classCode, courseId };
      const res = await apiRequest(`/api/admin/acst-results/sessions/${sessionId}/unlock`, accessToken, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showNotice(res.message || "Results unlocked for editing. You can now edit marks and save drafts.", "success");
      await loadApplicants(sessionId);
    } catch (err) {
      showNotice(err.message || "Could not unlock results.", "error");
    } finally {
      setUnlocking(false);
    }
  };

  return (
    <section className="acst-result-publishing">
      <div className="acst-analytics-heading">
        <div>
          <span className="overline">ACST MANAGEMENT</span>
          <h2>Publish ACST Results</h2>
          <p>Select a completed exam date, then enter subject-wise marks and publish results class and course wise.</p>
        </div>
        <button type="button" className="secondary-button" onClick={loadSessions} disabled={loading}><RefreshCw size={15} className={loading ? "spin" : ""} /> Refresh</button>
      </div>
      {error ? <div className="notice notice-warning"><AlertCircle size={17} />{error}</div> : null}
      <div className="panel acst-result-controls">
        <label>Completed ACST session / exam date
          <select value={sessionId} onChange={(event) => setSessionId(event.target.value)} disabled={loading || !sessions.length}>
            <option value="">Select ACST session</option>
            {sessions.map((item) => <option key={item.id} value={item.id}>{item.sessionName} · {formatDate(item.examDate)}</option>)}
          </select>
        </label>
        <label>Class
          <select value={classCode} onChange={(event) => { setClassCode(event.target.value); const nextCourse = applicants.find((item) => item.classCode === event.target.value)?.courseId || ""; setCourseId(nextCourse); }} disabled={!classOptions.length}>
            <option value="">Select class</option>
            {classOptions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
        <label>Course
          <select value={courseId} onChange={(event) => setCourseId(event.target.value)} disabled={!courseOptions.length}>
            <option value="">Select course</option>
            {courseOptions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
      </div>

      {loading || studentsLoading ? (
        <div className="empty-batch-state"><RefreshCw size={16} className="spin" /> Loading result students...</div>
      ) : !sessions.length ? (
        <div className="empty-batch-state">No completed ACST sessions are available for result entry yet.</div>
      ) : sessionId && classCode && courseId ? (
        <article className="panel acst-result-list-panel">
          <div className="acst-result-list-heading">
            <div>
              <span className="overline">{selectedSession?.sessionName || "ACST SESSION"}</span>
              <h3>{visibleApplicants[0]?.className || classCode} · {visibleApplicants[0]?.courseName || "Course"}</h3>
              <p>{visibleApplicants.length} assigned student(s) · {publishedCount} result(s) already published</p>
            </div>
            <div className="acst-result-actions">
              {publishedCount > 0 && (
                <button
                  type="button"
                  className="secondary-button btn-unlock-group"
                  onClick={() => unlockResults()}
                  disabled={unlocking || saving || publishing}
                  title="Unlock published results in this group to enter/edit subject marks"
                >
                  {unlocking ? "Unlocking..." : `🔓 Unlock Group to Edit (${publishedCount})`}
                </button>
              )}
              <button type="button" className="secondary-button" onClick={saveResults} disabled={saving || !enteredCount}>
                {saving ? "Saving..." : `Save drafts (${enteredCount})`}
              </button>
              <button type="button" className="primary-button" onClick={publishResults} disabled={publishing || saving || !visibleApplicants.some((item) => !item.isPublished && item.marksObtained != null)}>
                {publishing ? "Publishing..." : "Publish this group"}
              </button>
            </div>
          </div>

          {/* Interactive Class-Specific Subject Scheme Configuration Bar */}
          <div className="acst-subject-config-bar">
            <div className="subject-config-title">
              <Sparkles size={18} style={{ color: "#d97706", flexShrink: 0 }} />
              <div>
                <strong>{visibleApplicants[0]?.className || classCode} Subject Marks Setup ({activeSubjects.length} Subjects)</strong>
                <span className="subject-scheme-hint">Har subject ke maximum marks set karein. In sabka sum automatically Overall Paper Total banayega:</span>
              </div>
            </div>

            <div className="subject-max-inputs-row">
              {activeSubjects.map((sub) => (
                <div key={sub.key} className="subject-max-pill">
                  <span>{sub.icon} {sub.label}:</span>
                  <input
                    type="number"
                    min="1"
                    step="0.5"
                    value={subjectMaxMarks[sub.key] ?? sub.defaultMax}
                    onChange={(e) => updateSubjectMaxMark(sub.key, e.target.value)}
                    title={`Set maximum marks for ${sub.label}`}
                  />
                  <small>Max</small>
                </div>
              ))}

              <div className="subject-total-max-pill">
                <span>Overall Paper Total:</span>
                <strong>{activeTotalMax} Marks</strong>
              </div>

              {/* Quick Presets */}
              <div className="scheme-presets-wrap">
                <span className="presets-label">Presets:</span>
                <button
                  type="button"
                  className="preset-tag-btn"
                  onClick={() => applyPreset(20)}
                  title="Set all subjects to 20 marks"
                >
                  All 20 ({activeSubjects.length * 20})
                </button>
                <button
                  type="button"
                  className="preset-tag-btn"
                  onClick={() => applyPreset(15)}
                  title="Set all subjects to 15 marks"
                >
                  All 15 ({activeSubjects.length * 15})
                </button>
                <button
                  type="button"
                  className="preset-tag-btn"
                  onClick={() => applyPreset(25)}
                  title="Set all subjects to 25 marks"
                >
                  All 25 ({activeSubjects.length * 25})
                </button>
              </div>
            </div>
          </div>

          <div className="acst-analytics-table-wrap">
            <table className="acst-analytics-table acst-result-entry-table">
              <thead>
                <tr>
                  <th style={{ width: "35px", textAlign: "center" }}>#</th>
                  <th style={{ minWidth: "160px" }}>Student &amp; App No.</th>
                  <th style={{ width: "75px", textAlign: "center" }}>Status</th>
                  {activeSubjects.map((sub) => (
                    <th key={sub.key} className="th-subject-col">
                      <span className="th-subject-name">{sub.icon} {sub.label}</span>
                      <span className="th-subject-max">Max: {subjectMaxMarks[sub.key] ?? sub.defaultMax}</span>
                    </th>
                  ))}
                  <th className="th-calc-col" style={{ width: "125px", textAlign: "center" }}>
                    Marks Obtained
                    <span className="th-overall-total-sub">Out of {activeTotalMax}</span>
                  </th>
                  <th className="th-calc-col" style={{ width: "85px", textAlign: "center" }}>Percentage</th>
                  <th style={{ width: "95px", textAlign: "center" }}>Result</th>
                </tr>
              </thead>
              <tbody>
                {visibleApplicants.map((item, index) => {
                  const value = marks[item.applicationId] || {};
                  const itemSubMarks = value.subjectMarks || {};
                  const studentPaperTotal = item.isPublished 
                    ? Number(item.totalMarks || activeTotalMax) 
                    : Number(activeTotalMax);
                  const currentMarksObt = value.marksObtained !== "" && value.marksObtained != null 
                    ? Number(value.marksObtained) 
                    : (item.marksObtained != null ? Number(item.marksObtained) : null);
                  const percentage = studentPaperTotal > 0 && currentMarksObt != null 
                    ? (currentMarksObt / studentPaperTotal * 100).toFixed(2) 
                    : "—";

                  return (
                    <tr key={item.applicationId}>
                      <td style={{ textAlign: "center" }}>{index + 1}</td>
                      <td>
                        <div className="student-compact-cell">
                          <strong>{item.fullName}</strong>
                          <code className="app-num-code">{item.applicationNumber}</code>
                        </div>
                      </td>
                      <td style={{ textAlign: "center" }}>
                        <span className={`status-pill ${item.testStatus === "appeared" || item.isPublished ? "status-active" : "status-inactive"}`} style={{ fontSize: "11px", padding: "3px 6px", whiteSpace: "nowrap" }}>
                          {item.isPublished ? "Appeared" : item.testStatus === "appeared" ? "Appeared" : "On save"}
                        </span>
                      </td>

                      {/* Class-Specific Subject Mark Inputs */}
                      {activeSubjects.map((sub) => {
                        const maxVal = Number(subjectMaxMarks[sub.key] ?? sub.defaultMax);
                        const currentVal = itemSubMarks[sub.key] ?? "";
                        const isOverMax = currentVal !== "" && Number(currentVal) > maxVal;

                        return (
                          <td key={sub.key} className="td-subject-input">
                            <input
                              type="number"
                              min="0"
                              max={maxVal}
                              step="0.5"
                              placeholder=""
                              value={currentVal}
                              disabled={item.isPublished}
                              className={isOverMax ? "input-over-max" : ""}
                              onChange={(e) => updateSubjectMark(item.applicationId, sub.key, e.target.value)}
                              title={item.isPublished ? "Result is Published. Click '🔓 Edit Marks' to unlock." : `${sub.label} score out of ${maxVal}`}
                            />
                          </td>
                        );
                      })}

                      {/* Auto-computed Total Obtained with Overall Paper Total */}
                      <td className="td-total-obtained">
                        <div className="obtained-cell-wrap">
                          <input
                            type="number"
                            min="0"
                            max={studentPaperTotal}
                            step="0.01"
                            value={value.marksObtained ?? ""}
                            disabled={item.isPublished}
                            onChange={(event) => updateMark(item.applicationId, "marksObtained", event.target.value)}
                            placeholder=""
                            title={item.isPublished ? "Result is Published. Click '🔓 Edit Marks' to unlock." : "Total marks obtained (auto-calculated from subjects)"}
                          />
                          <span className="total-paper-fraction">/ {studentPaperTotal}</span>
                        </div>
                      </td>

                      {/* Percentage strictly calculated from marksObtained / total */}
                      <td className="td-percentage" style={{ textAlign: "center" }}>
                        <span className={percentage !== "—" && Number(percentage) >= 75 ? "badge-pct high-pct" : "badge-pct"}>
                          {percentage !== "—" ? `${percentage}%` : "—"}
                        </span>
                      </td>

                      {/* Result Status & Unlock Action */}
                      <td style={{ textAlign: "center" }}>
                        {item.isPublished ? (
                          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "4px" }}>
                            <span className="status-pill status-active" style={{ fontSize: "11px" }}>Published</span>
                            <button
                              type="button"
                              className="btn-unlock-pill"
                              onClick={() => unlockResults(item.applicationId)}
                              disabled={unlocking}
                              title="Click to unlock this student and enter/edit subject marks"
                            >
                              🔓 Edit Marks
                            </button>
                          </div>
                        ) : (
                          <span className={`status-pill ${item.marksObtained != null && item.marksObtained !== "" ? "status-pending" : "status-inactive"}`} style={{ fontSize: "11px" }}>
                            {item.marksObtained != null && item.marksObtained !== "" ? "Draft saved" : "Not entered"}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!visibleApplicants.length ? <tr><td colSpan={6 + activeSubjects.length} className="acst-analytics-empty">No students were assigned to this class/course for the selected session.</td></tr> : null}
              </tbody>
            </table>
          </div>
          <p className="acst-result-policy-note">
            Subject-wise marks automatically calculate Total Marks and Percentage based on the configured overall paper total ({activeTotalMax} Marks). Saving marks records the student as Appeared and applies the active scholarship slab automatically.
          </p>
        </article>
      ) : null}
    </section>
  );
}

function AcstCompletionCelebration({ sessions, onClose }) {
  if (!sessions?.length) return null;
  return (
    <div className="acst-celebration-backdrop" role="dialog" aria-modal="true" aria-labelledby="acst-celebration-title">
      <div className="acst-celebration-card">
        <div className="acst-celebration-sparkles"><Sparkles size={26} /><span>✦</span><span>✧</span></div>
        <span className="overline">SESSION COMPLETED</span>
        <h2 id="acst-celebration-title">Congratulations!</h2>
        <p>Your ACST session{sessions.length > 1 ? "s have" : " has"} been successfully completed.</p>
        <div className="acst-celebration-sessions">
          {sessions.map((item) => <div key={item.id}><strong>{item.sessionName}</strong><span>{formatDate(item.examDate)} · {item.assignedStudentsArchived || 0} seating record(s) archived</span></div>)}
        </div>
        <button type="button" className="primary-button" onClick={onClose}>Continue to Admin Portal</button>
      </div>
    </div>
  );
}

function ExamSessionManagement({ accessToken, showNotice }) {
  const emptyForm = {
    sessionName: "",
    examDate: "",
    reportingTime: "",
    startTime: "",
    durationMinutes: "",
    venueName: "",
    venueAddress: "",
  };

  const [sessions, setSessions] = useState([]);
  const [form, setForm] = useState(emptyForm);
  const [editingId, setEditingId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [selectedApplicantSessionId, setSelectedApplicantSessionId] = useState("");

  const [applicantData, setApplicantData] = useState(null);
  const [applicantLoading, setApplicantLoading] = useState(false);

  // Seat Allocation states
  const [seatMapData, setSeatMapData] = useState(null);
  const [seatMapLoading, setSeatMapLoading] = useState(false);

  const [selectedLocationId, setSelectedLocationId] = useState("");

  const [selectedApplicantIds, setSelectedApplicantIds] = useState([]);
  const [selectedApplicantDetails, setSelectedApplicantDetails] = useState([]);

  const [selectedApplicantForSeat, setSelectedApplicantForSeat] = useState("");
  const [changingAssignment, setChangingAssignment] = useState(null);

  const [draftSeatAssignments, setDraftSeatAssignments] = useState([]);
  const [savingAssignments, setSavingAssignments] = useState(false);

  const [applicantFilters, setApplicantFilters] = useState({
    classCode: "",
    courseId: "",
    search: "",
  });

  const [applicantOptions, setApplicantOptions] = useState({
    classes: [],
    courses: [],
  });
  // Final Seating Preview states
  const [previewSessionId, setPreviewSessionId] = useState("");
  const [previewData, setPreviewData] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [publishing, setPublishing] = useState(false);
  const updateField = (field, value) => {
    setForm((previous) => ({
      ...previous,
      [field]: value,
    }));
  };

  const loadSessions = async () => {
    setLoading(true);

    try {
      const result = await apiRequest(
        "/api/admin/exam-sessions",
        accessToken
      );

      setSessions(result?.sessions || []);
    } catch (error) {
      showNotice(
        error.message || "Could not load exam sessions.",
        "error"
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSessions();
  }, [accessToken]);

  const resetForm = () => {
    setForm(emptyForm);
    setEditingId(null);
  };

  const startEditing = (session) => {
    if (session.status !== "draft") {
      showNotice("Only Draft sessions can be edited.", "error");
      return;
    }

    setEditingId(session.id);

    setForm({
      sessionName: session.sessionName || "",
      examDate: session.examDate?.slice(0, 10) || "",
      reportingTime: session.reportingTime?.slice(0, 5) || "",
      startTime: session.startTime?.slice(0, 5) || "",
      durationMinutes: String(session.durationMinutes || ""),
      venueName: session.venueName || "",
      venueAddress: session.venueAddress || "",
    });

    document
      .getElementById("acst-session-form")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleSubmit = async (event) => {
    event.preventDefault();

    if (!form.sessionName.trim()) {
      showNotice("Enter an exam session name.", "error");
      return;
    }

    if (form.reportingTime > form.startTime) {
      showNotice(
        "Reporting time cannot be later than start time.",
        "error"
      );
      return;
    }

    const duration = Number(form.durationMinutes);

    if (!Number.isInteger(duration) || duration < 1 || duration > 600) {
      showNotice("Duration must be between 1 and 600 minutes.", "error");
      return;
    }

    setSaving(true);

    const payload = {
      sessionName: form.sessionName.trim(),
      academicYearId: null,
      examDate: form.examDate,
      reportingTime: form.reportingTime,
      startTime: form.startTime,
      durationMinutes: duration,
      venueName: form.venueName.trim(),
      venueAddress: form.venueAddress.trim(),
    };

    try {
      const result = await apiRequest(
        editingId
          ? `/api/admin/exam-sessions/${editingId}`
          : "/api/admin/exam-sessions",
        accessToken,
        {
          method: editingId ? "PATCH" : "POST",
          body: JSON.stringify(payload),
        }
      );

      if (result?.success === false) {
        throw new Error(result.error || "Could not save exam session.");
      }

      showNotice(
        result?.message ||
        (editingId
          ? "Exam session updated successfully."
          : "Draft exam session created successfully."),
        "success"
      );

      resetForm();
      await loadSessions();
    } catch (error) {
      showNotice(
        error.message || "Could not save exam session.",
        "error"
      );
    } finally {
      setSaving(false);
    }
  };


  const removeSession = async (session) => {
    const confirmed = window.confirm(
      `Are you sure you want to remove "${session.sessionName}"?\n\nOnly this Draft session will be removed. This action cannot be undone.`
    );

    if (!confirmed) return;

    setDeletingId(session.id);

    try {
      const result = await apiRequest(
        `/api/admin/exam-sessions/${session.id}`,
        accessToken,
        {
          method: "DELETE",
        }
      );

      showNotice(
        result.message || "Draft exam session removed successfully.",
        "success"
      );

      await loadSessions();
    } catch (error) {
      showNotice(
        error.message || "Could not remove exam session.",
        "error"
      );
    } finally {
      setDeletingId(null);
    }
  };


  const loadSessionApplicants = async (sessionId, filters = {}) => {
    if (!sessionId) return;

    setApplicantLoading(true);

    try {
      const params = new URLSearchParams();

      if (filters.classCode) {
        params.set("classCode", filters.classCode);
      }

      if (filters.courseId) {
        params.set("courseId", filters.courseId);
      }

      if (filters.search?.trim()) {
        params.set("search", filters.search.trim());
      }

      const query = params.toString();

      const result = await apiRequest(
        `/api/admin/exam-sessions/${sessionId}/applicants${query ? `?${query}` : ""}`,
        accessToken
      );

      setApplicantData(result);

      // Save filter options from the complete applicant list.
      if (
        !filters.classCode &&
        !filters.courseId &&
        !filters.search?.trim()
      ) {
        const records = result.applicants || [];

        const classMap = new Map();
        const courseMap = new Map();

        records.forEach((applicant) => {
          if (applicant.classCode) {
            classMap.set(applicant.classCode, {
              value: applicant.classCode,
              label: applicant.className || applicant.classCode,
            });
          }

          if (applicant.courseId) {
            courseMap.set(applicant.courseId, {
              value: applicant.courseId,
              label: applicant.courseName || "Course",
            });
          }
        });

        setApplicantOptions({
          classes: Array.from(classMap.values()),
          courses: Array.from(courseMap.values()),
        });
      }
    } catch (error) {
      setApplicantData(null);
      showNotice(
        error.message || "Could not load applicants.",
        "error"
      );
    } finally {
      setApplicantLoading(false);
    }
  };
  const loadSessionPreview = async (sessionId) => {
    if (!sessionId) return;

    setPreviewSessionId(sessionId);
    setPreviewLoading(true);
    setPreviewError("");
    setPreviewData(null);

    try {
      const result = await apiRequest(
        `/api/admin/exam-sessions/${sessionId}/preview`,
        accessToken
      );

      setPreviewData(result);
    } catch (error) {
      setPreviewData(null);
      setPreviewError(
        error.message || "Could not load the final seating preview."
      );
    } finally {
      setPreviewLoading(false);
    }
  };
  const publishSeatingPlan = async () => {
    const session = sessions.find(
      (item) => item.id === previewSessionId
    );

    if (!session || session.status !== "draft") {
      showNotice("Only Draft sessions can be published.", "error");
      return;
    }

    if (!previewData?.canPublish) {
      showNotice(
        "Resolve all pre-publish validation issues first.",
        "error"
      );
      return;
    }

    // Prevent publishing while this session has unsaved seat changes.
    if (
      selectedApplicantSessionId === previewSessionId &&
      (draftSeatAssignments.length > 0 || changingAssignment)
    ) {
      showNotice(
        "Save or cancel pending seat allocation changes before publishing.",
        "error"
      );
      return;
    }

    const assignedCount = Number(
      previewData.summary?.assignedStudents ??
      (previewData.assignments || []).length
    );

    if (!assignedCount) {
      showNotice("At least one student must have an assigned seat.", "error");
      return;
    }

    const confirmed = window.confirm(
      `Publish seating plan for "${session.sessionName}"?\n\n` +
      `${assignedCount} assigned student(s) will be included.\n\n` +
      `Only assigned students in this session will be published. ` +
      `Unassigned paid applicants can be assigned to another session.\n\n` +
      `Publishing will lock this session and cannot be undone.\n\n` +
      `Email notification jobs will be queued. SMS and WhatsApp provider delivery must be configured separately.\n\nContinue?`
    );

    if (!confirmed) return;

    setPublishing(true);

    try {
      const result = await apiRequest(
        `/api/admin/exam-sessions/${previewSessionId}/publish`,
        accessToken,
        {
          method: "POST",
        }
      );

      try {
        downloadAcstSeatingPlanPdf(session, previewData);
      } catch (downloadError) {
        console.error("Automatic ACST seating PDF download failed:", downloadError);
      }

      setPreviewSessionId("");
      setPreviewData(null);
      setPreviewError("");

      showNotice(
        `${result.message || "Seating plan published."} Seating plan PDF download has been started.`,
        "success"
      );

      await loadSessions();
    } catch (error) {
      showNotice(
        error.message || "Could not publish the seating plan.",
        "error"
      );
    } finally {
      setPublishing(false);
    }
  };
  const activeSessions = sessions.filter((item) => !item.isCompleted);
  const completedSessions = sessions.filter((item) => item.isCompleted);

  const loadSessionSeatMap = async (sessionId) => {
    if (!sessionId) return;

    setSeatMapLoading(true);

    try {
      const result = await apiRequest(
        `/api/admin/exam-sessions/${sessionId}/seat-map`,
        accessToken
      );

      setSeatMapData(result);

      const locations = result.locations || [];

      setSelectedLocationId((previous) => {
        if (locations.some((item) => item.locationId === previous)) {
          return previous;
        }

        return (
          locations.find((item) => item.availableSeatsCount > 0)?.locationId ||
          locations[0]?.locationId ||
          ""
        );
      });
    } catch (error) {
      setSeatMapData(null);

      showNotice(
        error.message || "Could not load the seating layout.",
        "error"
      );
    } finally {
      setSeatMapLoading(false);
    }
  };

  const openApplicantPool = async (session) => {
    if (session.status !== "draft") {
      showNotice("Only Draft sessions can manage applicants.", "error");
      return;
    }

    const emptyFilters = {
      classCode: "",
      courseId: "",
      search: "",
    };

    setSelectedApplicantSessionId(session.id);
    setApplicantFilters(emptyFilters);

    setApplicantOptions({
      classes: [],
      courses: [],
    });

    setApplicantData(null);

    // Reset previous session's temporary selections
    setSelectedApplicantIds([]);
    setSelectedApplicantDetails([]);
    setSelectedApplicantForSeat("");
    setDraftSeatAssignments([]);
    setChangingAssignment(null);

    setSeatMapData(null);
    setSelectedLocationId("");

    await Promise.all([
      loadSessionApplicants(session.id, emptyFilters),
      loadSessionSeatMap(session.id),
    ]);

    document
      .getElementById("acst-applicant-pool")
      ?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
  };

  const updateApplicantFilter = (field, value) => {
    const nextFilters = {
      ...applicantFilters,
      [field]: value,
    };

    setApplicantFilters(nextFilters);

    loadSessionApplicants(
      selectedApplicantSessionId,
      nextFilters
    );
  };

  const selectedApplicantSession = sessions.find(
    (session) => session.id === selectedApplicantSessionId
  );

  const visibleApplicants = applicantData?.applicants || [];

  const visibleApplicantCount = visibleApplicants.length;

  const visibleAssignedCount = visibleApplicants.filter(
    (item) => item.isAssigned
  ).length;

  const visibleAvailableCount = visibleApplicants.filter(
    (item) => !item.isAssigned
  ).length;


  const selectedApplicantRecords = selectedApplicantDetails.filter(
    (applicant) => !applicant.isAssigned
  );

  const unassignedSelectedApplicants = selectedApplicantRecords.filter(
    (applicant) =>
      !draftSeatAssignments.some(
        (item) => item.applicationId === applicant.applicationId
      )
  );

  const selectedLocation = seatMapData?.locations?.find(
    (location) => location.locationId === selectedLocationId
  );


  const visualSeatColumns =
    selectedLocation?.layoutMode === "bench"
      ? Array.from(
        new Set(
          (selectedLocation.seats || [])
            .map((seat) => seat.columnNumber)
            .filter((number) => number != null)
        )
      )
        .sort((a, b) => a - b)
        .map((columnNumber) => ({
          columnNumber,
          benches: Array.from(
            new Set(
              selectedLocation.seats
                .filter((seat) => seat.columnNumber === columnNumber)
                .map((seat) => seat.benchNumber)
                .filter((number) => number != null)
            )
          )
            .sort((a, b) => a - b)
            .map((benchNumber) => ({
              benchNumber,
              seats: selectedLocation.seats
                .filter(
                  (seat) =>
                    seat.columnNumber === columnNumber &&
                    seat.benchNumber === benchNumber
                )
                .sort((a, b) =>
                  String(a.benchSide).localeCompare(String(b.benchSide))
                ),
            })),
        }))
      : [];

  const locationAvailableCount = selectedLocation
    ? selectedLocation.seats.filter(
      (seat) =>
        seat.isAvailable &&
        !draftSeatAssignments.some(
          (assignment) => assignment.seatId === seat.seatId
        )
    ).length
    : 0;


  const toggleApplicantSelection = (applicant, checked) => {
    if (applicant.isAssigned) return;

    if (checked) {
      setSelectedApplicantIds((previous) =>
        previous.includes(applicant.applicationId)
          ? previous
          : [...previous, applicant.applicationId]
      );

      setSelectedApplicantDetails((previous) =>
        previous.some(
          (item) => item.applicationId === applicant.applicationId
        )
          ? previous
          : [...previous, applicant]
      );
    } else {
      setSelectedApplicantIds((previous) =>
        previous.filter((id) => id !== applicant.applicationId)
      );

      setSelectedApplicantDetails((previous) =>
        previous.filter(
          (item) => item.applicationId !== applicant.applicationId
        )
      );

      setDraftSeatAssignments((previous) =>
        previous.filter(
          (item) => item.applicationId !== applicant.applicationId
        )
      );

      if (selectedApplicantForSeat === applicant.applicationId) {
        setSelectedApplicantForSeat("");
      }
    }
  };


  const startChangingApplicantSeat = (applicant) => {
    if (selectedApplicantSession?.status !== "draft") {
      showNotice("Only Draft sessions allow seat changes.", "error");
      return;
    }

    if (draftSeatAssignments.length > 0) {
      showNotice(
        "Save or clear your pending seat previews before changing an existing assignment.",
        "error"
      );
      return;
    }

    if (!applicant.seatAssignment?.assignmentId) {
      showNotice("Assignment details could not be found.", "error");
      return;
    }

    setChangingAssignment({
      assignmentId: applicant.seatAssignment.assignmentId,
      applicationId: applicant.applicationId,
      fullName: applicant.fullName,
      currentSeatLabel:
        `${applicant.seatAssignment.floorName || `Floor ${applicant.seatAssignment.floorNumber}`} · ` +
        `${applicant.seatAssignment.locationName} · Seat ${applicant.seatAssignment.seatNumber}`,
    });

    setSelectedApplicantForSeat("");

    document
      .getElementById("exam-seat-map-container")
      ?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
  };

  const removeApplicantAssignment = async (applicant) => {
    if (selectedApplicantSession?.status !== "draft") {
      showNotice("Only Draft sessions allow assignment removal.", "error");
      return;
    }

    if (draftSeatAssignments.length > 0 || changingAssignment) {
      showNotice(
        "Finish or cancel your current seat allocation operation first.",
        "error"
      );
      return;
    }

    const assignmentId = applicant.seatAssignment?.assignmentId;

    if (!assignmentId) {
      showNotice("Assignment details could not be found.", "error");
      return;
    }

    const confirmed = window.confirm(
      `Remove ${applicant.fullName}'s seat assignment?\n\n` +
      `${applicant.seatAssignment.locationName} · Seat ${applicant.seatAssignment.seatNumber}\n\n` +
      `The student will return to the unassigned applicant list.`
    );

    if (!confirmed) return;

    setSavingAssignments(true);

    try {
      const result = await apiRequest(
        `/api/admin/exam-sessions/${selectedApplicantSessionId}/assignments/${assignmentId}`,
        accessToken,
        {
          method: "DELETE",
        }
      );

      showNotice(
        result.message || "Seat assignment removed successfully.",
        "success"
      );

      await Promise.all([
        loadSessionApplicants(
          selectedApplicantSessionId,
          applicantFilters
        ),
        loadSessionSeatMap(selectedApplicantSessionId),
        loadSessions(),
      ]);
    } catch (error) {
      showNotice(
        error.message || "Could not remove seat assignment.",
        "error"
      );
    } finally {
      setSavingAssignments(false);
    }
  };


  const handleSeatTileClick = async (seat) => {
    // CASE 1: Admin is changing an existing applicant's seat.
    if (changingAssignment) {
      const confirmed = window.confirm(
        `Change ${changingAssignment.fullName}'s seat?\n\n` +
        `Current: ${changingAssignment.currentSeatLabel}\n` +
        `New: ${selectedLocation?.floorName} · ${selectedLocation?.displayName} · Seat ${seat.seatNumber}`
      );

      if (!confirmed) return;

      setSavingAssignments(true);

      try {
        const result = await apiRequest(
          `/api/admin/exam-sessions/${selectedApplicantSessionId}/assignments/${changingAssignment.assignmentId}/seat`,
          accessToken,
          {
            method: "PATCH",
            body: JSON.stringify({
              seatId: seat.seatId,
            }),
          }
        );

        setChangingAssignment(null);

        showNotice(
          result.message || "Applicant seat changed successfully.",
          "success"
        );

        await Promise.all([
          loadSessionApplicants(
            selectedApplicantSessionId,
            applicantFilters
          ),
          loadSessionSeatMap(selectedApplicantSessionId),
          loadSessions(),
        ]);
      } catch (error) {
        showNotice(
          error.message || "Could not change applicant seat.",
          "error"
        );
      } finally {
        setSavingAssignments(false);
      }

      return;
    }

    // CASE 2: Remove a seat from the local, unsaved preview.
    const existingAssignment = draftSeatAssignments.find(
      (item) => item.seatId === seat.seatId
    );

    if (existingAssignment) {
      setDraftSeatAssignments((previous) =>
        previous.filter((item) => item.seatId !== seat.seatId)
      );

      setSelectedApplicantForSeat(existingAssignment.applicationId);
      return;
    }

    // CASE 3: Assign a new applicant in the local preview.
    if (!selectedApplicantForSeat) {
      showNotice("Select an applicant before choosing a seat.", "error");
      return;
    }

    const applicant = selectedApplicantRecords.find(
      (item) => item.applicationId === selectedApplicantForSeat
    );

    if (!applicant) {
      showNotice("Selected applicant is no longer available.", "error");
      return;
    }

    setDraftSeatAssignments((previous) => [
      ...previous,
      {
        applicationId: applicant.applicationId,
        seatId: seat.seatId,
      },
    ]);

    setSelectedApplicantForSeat("");

    showNotice(
      `Seat ${seat.seatNumber} assigned to ${applicant.fullName} in preview.`,
      "success"
    );
  };


  const renderSeatTile = (seat) => {
    const draftAssignment = draftSeatAssignments.find(
      (item) => item.seatId === seat.seatId
    );

    const previewApplicant = draftAssignment
      ? selectedApplicantDetails.find(
        (item) => item.applicationId === draftAssignment.applicationId
      )
      : null;

    const occupied = seat.isAvailable === false && !draftAssignment;

    const seatClass = draftAssignment
      ? "assigned"
      : occupied
        ? "occupied"
        : "available";

    return (
      <button
        key={seat.seatId}
        type="button"
        className={`exam-seat-tile ${seatClass}`}
        onClick={() => handleSeatTileClick(seat)}
        disabled={savingAssignments || occupied}
        title={
          occupied
            ? `Occupied by ${seat.assignedApplicant?.fullName || "another applicant"}`
            : draftAssignment
              ? "Click to remove this preview assignment"
              : changingAssignment
                ? "Select this seat for the seat change"
                : "Click to assign the selected applicant"
        }
      >
        <strong>Seat {seat.seatNumber}</strong>

        {seat.columnNumber != null ? (
          <span>
            Column {seat.columnNumber}
            {" · "}
            Bench {seat.benchNumber}
            {" · "}
            {seat.benchSide}
          </span>
        ) : (
          <span>Individual seat</span>
        )}

        {draftAssignment ? (
          <small>
            {previewApplicant?.fullName || "Selected"}
            <br />
            Preview · Click to remove
          </small>
        ) : occupied ? (
          <small>
            {seat.assignedApplicant?.fullName || "Occupied"}
            <br />
            Already assigned
          </small>
        ) : (
          <small>Available</small>
        )}
      </button>
    );
  };


  // Build a readable preview across multiple rooms/locations.
  const draftAssignmentPreview = draftSeatAssignments.map((assignment) => {
    const applicant = selectedApplicantDetails.find(
      (item) => item.applicationId === assignment.applicationId
    );

    const location = (seatMapData?.locations || []).find((item) =>
      (item.seats || []).some(
        (seat) => seat.seatId === assignment.seatId
      )
    );

    const seat = location?.seats?.find(
      (item) => item.seatId === assignment.seatId
    );

    return {
      ...assignment,
      applicantName: applicant?.fullName || "Applicant",
      applicationNumber: applicant?.applicationNumber || "—",
      floorName: location?.floorName || "—",
      locationName: location?.displayName || "—",
      seatNumber: seat?.seatNumber ?? "—",
      columnNumber: seat?.columnNumber,
      benchNumber: seat?.benchNumber,
      benchSide: seat?.benchSide,
    };
  });


  const saveSeatAssignments = async () => {
    if (!selectedApplicantSessionId) {
      showNotice("Select an exam session first.", "error");
      return;
    }

    if (selectedApplicantRecords.length === 0) {
      showNotice("Select applicants before assigning seats.", "error");
      return;
    }

    if (draftSeatAssignments.length !== selectedApplicantRecords.length) {
      showNotice(
        "Please assign a seat to every selected applicant before saving.",
        "error"
      );
      return;
    }

    const confirmed = window.confirm(
      `Save ${draftSeatAssignments.length} seat assignments for "${selectedApplicantSession?.sessionName}"?\n\nThe selected applicants will be marked as scheduled for this exam date.`
    );

    if (!confirmed) return;

    setSavingAssignments(true);

    try {
      const result = await apiRequest(
        `/api/admin/exam-sessions/${selectedApplicantSessionId}/assign-seats`,
        accessToken,
        {
          method: "POST",
          body: JSON.stringify({
            assignments: draftSeatAssignments,
          }),
        }
      );

      if (result?.success !== true) {
        throw new Error(
          result?.message || "Could not save seat assignments."
        );
      }

      showNotice(
        result.message || "Seat assignments saved successfully.",
        "success"
      );

      // Clear the temporary selection after successful save.
      setSelectedApplicantIds([]);
      setSelectedApplicantDetails([]);
      setSelectedApplicantForSeat("");
      setDraftSeatAssignments([]);

      await Promise.all([
        loadSessionApplicants(
          selectedApplicantSessionId,
          applicantFilters
        ),
        loadSessionSeatMap(selectedApplicantSessionId),
        loadSessions(),
      ]);
    } catch (error) {
      showNotice(
        error.message || "Could not save seat assignments.",
        "error"
      );
    } finally {
      setSavingAssignments(false);
    }
  };


  const formatTime = (value) => {
    return value ? value.slice(0, 5) : "—";
  };

  return (
    <section className="exam-sessions-section">
      <div className="exam-sessions-heading">
        <div>
          <span className="exam-section-eyebrow">ACST MANAGEMENT</span>
          <h2>Exam Sessions</h2>
          <p>Create and manage ACST exam schedules.</p>
        </div>

        <button
          type="button"
          className="exam-refresh-button"
          onClick={loadSessions}
          disabled={loading}
        >
          {loading ? "Loading..." : "Refresh"}
        </button>
      </div>

      <div className="exam-session-form-panel" id="acst-session-form">
        <div className="exam-session-panel-heading">
          <div>
            <h3>{editingId ? "Edit Draft Session" : "Create Exam Session"}</h3>
            <p>
              {editingId
                ? "Update the details of this draft session."
                : "New sessions are saved as Draft until you publish them."}
            </p>
          </div>

          {editingId && (
            <span className="exam-status-badge draft">EDITING DRAFT</span>
          )}
        </div>

        <form onSubmit={handleSubmit} className="exam-session-form">
          <div className="exam-session-field">
            <label htmlFor="exam-session-name">Session Name *</label>
            <input
              id="exam-session-name"
              type="text"
              placeholder="Example: ACST November 2026 - Morning"
              value={form.sessionName}
              onChange={(event) =>
                updateField("sessionName", event.target.value)
              }
              required
              maxLength={150}
            />
          </div>

          <div className="exam-session-field">
            <label htmlFor="exam-session-date">Exam Date *</label>
            <input
              id="exam-session-date"
              type="date"
              value={form.examDate}
              onChange={(event) =>
                updateField("examDate", event.target.value)
              }
              required
            />
          </div>

          <div className="exam-session-field">
            <label htmlFor="exam-reporting-time">Reporting Time *</label>
            <input
              id="exam-reporting-time"
              type="time"
              value={form.reportingTime}
              onChange={(event) =>
                updateField("reportingTime", event.target.value)
              }
              required
            />
          </div>

          <div className="exam-session-field">
            <label htmlFor="exam-start-time">Exam Start Time *</label>
            <input
              id="exam-start-time"
              type="time"
              value={form.startTime}
              onChange={(event) =>
                updateField("startTime", event.target.value)
              }
              required
            />
          </div>

          <div className="exam-session-field">
            <label htmlFor="exam-duration">Duration (minutes) *</label>
            <input
              id="exam-duration"
              type="number"
              min="1"
              max="600"
              placeholder="Example: 180"
              value={form.durationMinutes}
              onChange={(event) =>
                updateField("durationMinutes", event.target.value)
              }
              required
            />
          </div>

          <div className="exam-session-field">
            <label htmlFor="exam-venue-name">Venue Name</label>
            <input
              id="exam-venue-name"
              type="text"
              placeholder="Leave blank to use configured ACST venue"
              value={form.venueName}
              onChange={(event) =>
                updateField("venueName", event.target.value)
              }
            />
          </div>

          <div className="exam-session-field exam-session-field-full">
            <label htmlFor="exam-venue-address">Venue Address</label>
            <textarea
              id="exam-venue-address"
              rows="2"
              placeholder="Leave blank to use configured ACST venue address"
              value={form.venueAddress}
              onChange={(event) =>
                updateField("venueAddress", event.target.value)
              }
            />
          </div>

          <div className="exam-session-form-actions">
            {editingId && (
              <button
                type="button"
                className="exam-secondary-button"
                onClick={resetForm}
                disabled={saving}
              >
                Cancel Editing
              </button>
            )}

            <button
              type="submit"
              className="exam-primary-button"
              disabled={saving}
            >
              {saving
                ? "Saving..."
                : editingId
                  ? "Update Draft"
                  : "Create Draft Session"}
            </button>
          </div>
        </form>
      </div>

      <div className="exam-session-list-panel">
        <div className="exam-session-panel-heading">
          <div>
            <h3>Active Exam & Sitting Management</h3>
            <p>{activeSessions.length} active session(s). Completed sessions are stored in history below.</p>
          </div>
        </div>

        {loading ? (
          <p className="exam-session-empty">Loading exam sessions...</p>
        ) : activeSessions.length === 0 ? (
          <p className="exam-session-empty">
            No active exam sessions. Create a new draft session above or review completed sessions below.
          </p>
        ) : (
          <div className="exam-session-table-wrapper">
            <table className="exam-session-table">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Exam Date</th>
                  <th>Reporting</th>
                  <th>Start</th>
                  <th>Duration</th>
                  <th>Assigned</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>

              <tbody>
                {activeSessions.map((session) => (
                  <tr key={session.id}>
                    <td>
                      <strong>{session.sessionName}</strong>
                      <span className="exam-session-subtext">
                        {session.venueName || "Configured ACST venue"}
                      </span>
                    </td>

                    <td>{session.examDate || "—"}</td>
                    <td>{formatTime(session.reportingTime)}</td>
                    <td>{formatTime(session.startTime)}</td>
                    <td>{session.durationMinutes} min</td>
                    <td>{session.assignedCount ?? 0}</td>

                    <td>
                      <span
                        className={`exam-status-badge ${session.status}`}
                      >
                        {session.status}
                      </span>
                    </td>

                    <td>

                      {session.status === "draft" ? (
                        <div className="exam-session-actions">
                          <button
                            type="button"
                            className="exam-applicants-button"
                            onClick={() => openApplicantPool(session)}
                            disabled={deletingId === session.id}
                          >
                            Applicants
                          </button>
                          <button
                            type="button"
                            className="exam-applicants-button"
                            onClick={() => loadSessionPreview(session.id)}
                            disabled={deletingId === session.id || previewLoading}
                          >
                            Final Preview
                          </button>
                          <button
                            type="button"
                            className="exam-edit-button"
                            onClick={() => startEditing(session)}
                            disabled={deletingId === session.id}
                          >
                            Edit
                          </button>

                          <button
                            type="button"
                            className="exam-remove-button"
                            onClick={() => removeSession(session)}
                            disabled={deletingId === session.id}
                          >
                            {deletingId === session.id ? "Removing..." : "Remove"}
                          </button>
                        </div>
                      ) : (
                        <div className="exam-session-actions">
                          <button
                            type="button"
                            className="exam-applicants-button"
                            onClick={() => loadSessionPreview(session.id)}
                            disabled={previewLoading}
                          >
                            View Seating
                          </button>

                          <span className="exam-session-readonly">
                            Read only
                          </span>
                        </div>
                      )}

                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {completedSessions.length > 0 ? (
        <div className="exam-session-list-panel acst-completed-session-history">
          <div className="exam-session-panel-heading">
            <div><h3>Completed ACST Session History</h3><p>{completedSessions.length} completed session(s) archived. Their original assignments and notification references are preserved.</p></div>
          </div>
          <div className="exam-session-table-wrapper">
            <table className="exam-session-table">
              <thead><tr><th>Session</th><th>Exam Date</th><th>Students Archived</th><th>Completed At</th><th>Status</th></tr></thead>
              <tbody>{completedSessions.map((item) => <tr key={item.id}>
                <td><strong>{item.sessionName}</strong><span className="exam-session-subtext">Historical seating plan retained</span></td>
                <td>{formatDate(item.examDate)}</td>
                <td>{item.archivedAssignmentCount ?? item.assignedCount ?? 0}</td>
                <td>{formatDate(item.completedAt, true)}</td>
                <td><span className="exam-status-badge completed">Completed</span></td>
              </tr>)}</tbody>
            </table>
          </div>
        </div>
      ) : null}

      {previewSessionId && (
        <div
          className="exam-applicant-pool-panel"
          id="acst-final-seating-preview"
        >
          <div className="exam-session-panel-heading">
            <div>
              <span className="exam-section-eyebrow">
                PRE-PUBLISH REVIEW
              </span>

              <h3>Final Seating Preview</h3>

              <p>
                {previewData?.session?.sessionName ||
                  sessions.find((item) => item.id === previewSessionId)
                    ?.sessionName ||
                  "Exam Session"}
                {" · "}
                {previewData?.session?.examDate || ""}
              </p>
            </div>

            <div className="exam-session-actions">
              <button
                type="button"
                className="exam-refresh-button"
                onClick={() => loadSessionPreview(previewSessionId)}
                disabled={previewLoading}
              >
                {previewLoading ? "Loading..." : "Refresh Preview"}
              </button>

              <button
                type="button"
                className="exam-secondary-button"
                onClick={() => {
                  setPreviewSessionId("");
                  setPreviewData(null);
                  setPreviewError("");
                }}
                disabled={previewLoading}
              >
                Close
              </button>
            </div>
          </div>

          {previewLoading ? (
            <p className="exam-session-empty">
              Checking seating assignments and validation...
            </p>
          ) : previewError ? (
            <p className="exam-session-empty">
              {previewError}
            </p>
          ) : !previewData ? (
            <p className="exam-session-empty">
              Preview information is not available.
            </p>
          ) : (
            <>
              {/* SESSION DETAILS */}
              <div className="exam-session-table-wrapper">
                <table className="exam-session-table">
                  <tbody>
                    <tr>
                      <th>Exam Date</th>
                      <td>{previewData.session?.examDate || "—"}</td>
                      <th>Reporting Time</th>
                      <td>{formatTime(previewData.session?.reportingTime)}</td>
                    </tr>

                    <tr>
                      <th>Start Time</th>
                      <td>{formatTime(previewData.session?.startTime)}</td>
                      <th>Duration</th>
                      <td>
                        {previewData.session?.durationMinutes || "—"} minutes
                      </td>
                    </tr>

                    <tr>
                      <th>Venue</th>
                      <td>{previewData.session?.venueName || "—"}</td>
                      <th>Venue Address</th>
                      <td>
                        {previewData.session?.venueAddress || "Not configured"}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {/* SEATING SUMMARY */}
              <div className="exam-applicant-summary">
                <div>
                  <span>Assigned Students</span>
                  <strong>
                    {previewData.summary?.assignedStudents ?? 0}
                  </strong>
                </div>

                <div>
                  <span>Total Active Seats</span>
                  <strong>
                    {previewData.summary?.totalActiveSeats ?? 0}
                  </strong>
                </div>

                <div>
                  <span>Occupied Seats</span>
                  <strong>
                    {previewData.summary?.occupiedSeats ?? 0}
                  </strong>
                </div>

                <div>
                  <span>Available Seats</span>
                  <strong>
                    {previewData.summary?.availableSeats ?? 0}
                  </strong>
                </div>

                <div>
                  <span>Unassigned Paid Applicants</span>
                  <strong>
                    {previewData.summary?.unassignedPaidApplicants ?? 0}
                  </strong>
                </div>

                <div>
                  <span>Invalid Assignments</span>
                  <strong>
                    {previewData.summary?.invalidAssignments ?? 0}
                  </strong>
                </div>
              </div>

              {/* VALIDATION RESULTS */}
              <div className="exam-seat-preview-panel">
                <div className="exam-seat-map-title">
                  <div>
                    <h4>Pre-Publish Validation</h4>
                    <p>
                      The system checks seating, payment and session details.
                    </p>
                  </div>

                  <span
                    className={`exam-status-badge ${previewData.canPublish ? "published" : "draft"
                      }`}
                  >
                    {previewData.canPublish
                      ? "Checks Passed"
                      : "Action Required"}
                  </span>
                </div>

                {(previewData.validationIssues || []).length > 0 ? (
                  <ul>
                    {previewData.validationIssues.map((issue, index) => (
                      <li key={`${index}-${issue}`}>
                        {issue}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>
                    No validation issues were found.
                  </p>
                )}

                <p>
                  Publishing locks this session and queues notification jobs
                  for assigned applicants. Actual SMS, email and WhatsApp
                  delivery requires the notification dispatcher and provider
                  integrations to be activated.
                </p>

                <div className="exam-session-actions">
                  <button
                    type="button"
                    className="exam-primary-button"
                    disabled={
                      !previewData.canPublish ||
                      publishing ||
                      previewLoading ||
                      sessions.find(
                        (item) => item.id === previewSessionId
                      )?.status !== "draft"
                    }
                    onClick={publishSeatingPlan}
                  >
                    {publishing
                      ? "Publishing Seating Plan..."
                      : "Publish Seating Plan"}
                  </button>
                </div>
              </div>

              {/* ROOM-WISE SEATING PREVIEW */}
              <div className="exam-seat-preview-panel">
                <div className="exam-seat-map-title">
                  <div>
                    <h4>Room-wise Seating Arrangement</h4>
                    <p>
                      Review each assigned student's physical seat.
                    </p>
                  </div>

                  <span className="exam-seat-capacity">
                    {(previewData.assignments || []).length} assignments
                  </span>
                </div>

                {(previewData.locations || [])
                  .filter(
                    (location) =>
                      Number(location.totalActiveSeats || 0) > 0
                  )
                  .map((location) => {
                    const locationAssignments = (
                      previewData.assignments || []
                    )
                      .filter(
                        (item) =>
                          item.locationId === location.locationId
                      )
                      .sort(
                        (a, b) =>
                          Number(a.seatNumber) - Number(b.seatNumber)
                      );

                    return (
                      <div
                        className="exam-seat-preview-panel"
                        key={location.locationId}
                      >
                        <div className="exam-seat-map-title">
                          <div>
                            <h4>
                              {location.floorName}
                              {" · "}
                              {location.displayName}
                            </h4>

                            <p>
                              {location.spaceType || "Space"} ·{" "}
                              {locationAssignments.length} assigned ·{" "}
                              {location.availableSeatsCount} available /{" "}
                              {location.totalActiveSeats} total seats
                            </p>
                          </div>
                        </div>

                        {locationAssignments.length === 0 ? (
                          <p className="exam-session-empty">
                            No applicants assigned in this location.
                          </p>
                        ) : (
                          <div className="exam-session-table-wrapper">
                            <table className="exam-session-table">
                              <thead>
                                <tr>
                                  <th>Seat</th>
                                  <th>Student</th>
                                  <th>Application No.</th>
                                  <th>Class</th>
                                  <th>Course</th>
                                  <th>Bench Details</th>
                                </tr>
                              </thead>

                              <tbody>
                                {locationAssignments.map((item) => (
                                  <tr key={item.assignmentId}>
                                    <td>
                                      <strong>{item.seatNumber}</strong>
                                    </td>

                                    <td>
                                      <strong>{item.fullName}</strong>
                                    </td>

                                    <td>{item.applicationNumber}</td>

                                    <td>{item.className || item.classCode || "—"}</td>

                                    <td>{item.courseName || "—"}</td>

                                    <td>
                                      {item.columnNumber != null
                                        ? `Column ${item.columnNumber} · Bench ${item.benchNumber} · ${item.benchSide}`
                                        : "Individual seat"}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })}

                {(previewData.locations || []).filter(
                  (location) =>
                    Number(location.totalActiveSeats || 0) > 0
                ).length === 0 && (
                    <p className="exam-session-empty">
                      No active seating layouts have configured seats.
                    </p>
                  )}
              </div>
            </>
          )}
        </div>
      )}
      {selectedApplicantSessionId && (
        <div className="exam-applicant-pool-panel" id="acst-applicant-pool">
          <div className="exam-session-panel-heading">
            <div>
              <span className="exam-section-eyebrow">
                SESSION-WISE APPLICANT MANAGEMENT
              </span>

              <h3>Applicant Pool</h3>

              <p>
                {selectedApplicantSession?.sessionName} ·{" "}
                {selectedApplicantSession?.examDate}
              </p>
            </div>

            <button
              type="button"
              className="exam-refresh-button"
              onClick={() =>
                loadSessionApplicants(
                  selectedApplicantSessionId,
                  applicantFilters
                )
              }
              disabled={applicantLoading}
            >
              {applicantLoading ? "Loading..." : "Refresh"}
            </button>
          </div>

          {applicantData && (
            <>
              <div className="exam-applicant-summary">
                <div>
                  <span>Eligible Applicants</span>
                  <strong>
                    {visibleApplicantCount}
                  </strong>
                </div>

                <div>
                  <span>Already Assigned</span>
                  <strong>
                    {visibleAssignedCount}
                  </strong>
                </div>

                <div>
                  <span>Available</span>
                  <strong>
                    {visibleAvailableCount}
                  </strong>
                </div>
              </div>

              <div className="exam-applicant-filters">
                <div className="exam-session-field">
                  <label htmlFor="applicant-class-filter">Class</label>

                  <select
                    id="applicant-class-filter"
                    value={applicantFilters.classCode}
                    onChange={(event) =>
                      updateApplicantFilter("classCode", event.target.value)
                    }
                  >
                    <option value="">All Classes</option>

                    {applicantOptions.classes.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="exam-session-field">
                  <label htmlFor="applicant-course-filter">Course</label>

                  <select
                    id="applicant-course-filter"
                    value={applicantFilters.courseId}
                    onChange={(event) =>
                      updateApplicantFilter("courseId", event.target.value)
                    }
                  >
                    <option value="">All Courses</option>

                    {applicantOptions.courses.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="exam-session-field exam-applicant-search">
                  <label htmlFor="applicant-search">Search Applicant</label>

                  <input
                    id="applicant-search"
                    type="text"
                    placeholder="Application no. / Name / Mobile"
                    value={applicantFilters.search}
                    onChange={(event) =>
                      setApplicantFilters((previous) => ({
                        ...previous,
                        search: event.target.value,
                      }))
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        loadSessionApplicants(
                          selectedApplicantSessionId,
                          applicantFilters
                        );
                      }
                    }}
                  />
                </div>

                <div className="exam-applicant-filter-actions">
                  <button
                    type="button"
                    className="exam-primary-button"
                    disabled={applicantLoading}
                    onClick={() =>
                      loadSessionApplicants(
                        selectedApplicantSessionId,
                        applicantFilters
                      )
                    }
                  >
                    Search
                  </button>

                  <button
                    type="button"
                    className="exam-secondary-button"
                    disabled={applicantLoading}
                    onClick={() => {
                      const emptyFilters = {
                        classCode: "",
                        courseId: "",
                        search: "",
                      };

                      setApplicantFilters(emptyFilters);

                      loadSessionApplicants(
                        selectedApplicantSessionId,
                        emptyFilters
                      );
                    }}
                  >
                    Reset
                  </button>
                </div>
              </div>
            </>
          )}

          {applicantLoading ? (
            <p className="exam-session-empty">
              Loading eligible applicants...
            </p>
          ) : !applicantData ? (
            <p className="exam-session-empty">
              Could not load applicant information.
            </p>
          ) : (applicantData.applicants || []).length === 0 ? (
            <p className="exam-session-empty">
              No eligible applicants found for the selected filters.
            </p>
          ) : (
            <div className="exam-session-table-wrapper">
              <table className="exam-session-table exam-applicant-table">
                <thead>
                  <tr>
                    <th>Select</th>
                    <th>Application No.</th>
                    <th>Student</th>
                    <th>Student Mobile</th>
                    <th>Guardian Mobile</th>
                    <th>Class</th>
                    <th>Course</th>
                    <th>Payment</th>
                    <th>Assignment</th>
                  </tr>
                </thead>

                <tbody>
                  {applicantData.applicants.map((applicant) => (
                    <tr key={applicant.applicationId}>
                      <td>
                        <input
                          type="checkbox"
                          className="exam-applicant-checkbox"
                          checked={selectedApplicantIds.includes(applicant.applicationId)}
                          disabled={applicant.isAssigned}
                          onChange={(event) =>
                            toggleApplicantSelection(applicant, event.target.checked)
                          }
                        />
                      </td>
                      <td>
                        <strong>{applicant.applicationNumber}</strong>
                      </td>

                      <td>
                        <strong>{applicant.fullName}</strong>
                        <span className="exam-session-subtext">
                          {applicant.email}
                        </span>
                      </td>

                      <td>
                        <a href={`tel:${applicant.mobileNumber}`}>
                          {applicant.mobileNumber}
                        </a>
                      </td>

                      <td>
                        <a href={`tel:${applicant.guardianMobileNumber}`}>
                          {applicant.guardianMobileNumber}
                        </a>
                      </td>

                      <td>{applicant.className || applicant.classCode}</td>

                      <td>{applicant.courseName}</td>

                      <td>
                        <span className="exam-status-badge published">
                          {applicant.paymentStatus}
                        </span>
                      </td>


                      <td>
                        {applicant.isAssigned ? (
                          <div className="exam-assignment-cell">
                            <div>
                              <span className="exam-status-badge published">
                                Assigned
                              </span>

                              {applicant.seatAssignment && (
                                <span className="exam-session-subtext">
                                  {applicant.seatAssignment.floorName ||
                                    `Floor ${applicant.seatAssignment.floorNumber}`}
                                  {" · "}
                                  {applicant.seatAssignment.locationName}
                                  {" · Seat "}
                                  {applicant.seatAssignment.seatNumber}
                                </span>
                              )}
                            </div>

                            <div className="exam-assignment-actions">
                              {sessions.find(
                                (session) => session.id === selectedApplicantSessionId
                              )?.status === "draft" && (
                                  <>
                                    <button
                                      type="button"
                                      className="exam-edit-button"
                                      disabled={
                                        savingAssignments ||
                                        Boolean(changingAssignment) ||
                                        draftSeatAssignments.length > 0
                                      }
                                      onClick={() => startChangingApplicantSeat(applicant)}
                                    >
                                      Change Seat
                                    </button>

                                    <button
                                      type="button"
                                      className="exam-remove-button"
                                      disabled={
                                        savingAssignments ||
                                        Boolean(changingAssignment) ||
                                        draftSeatAssignments.length > 0
                                      }
                                      onClick={() => removeApplicantAssignment(applicant)}
                                    >
                                      Remove
                                    </button>
                                  </>
                                )}
                            </div>
                          </div>
                        ) : (
                          <span className="exam-status-badge draft">
                            Available
                          </span>
                        )}
                      </td>

                    </tr>
                  ))}
                </tbody>
              </table>

            </div>
          )}

          {applicantData && (
            <section className="exam-seat-allocation-panel">
              {changingAssignment && (
                <div className="exam-seat-change-banner">
                  <div>
                    <strong>
                      Changing seat for {changingAssignment.fullName}
                    </strong>

                    <span>
                      Current seat: {changingAssignment.currentSeatLabel}
                    </span>

                    <p>
                      Select a new available seat from the physical seat map.
                    </p>
                  </div>

                  <button
                    type="button"
                    className="exam-secondary-button"
                    onClick={() => setChangingAssignment(null)}
                    disabled={savingAssignments}
                  >
                    Cancel Change
                  </button>
                </div>
              )}
              <div className="exam-seat-allocation-heading">
                <div>
                  <span className="exam-section-eyebrow">
                    SEATING MANAGEMENT
                  </span>

                  <h3>Assign Physical Seats</h3>

                  <p>
                    Select applicants, choose a location and click available seats.
                  </p>
                </div>

                <button
                  type="button"
                  className="exam-refresh-button"
                  disabled={seatMapLoading || savingAssignments}
                  onClick={() =>
                    loadSessionSeatMap(selectedApplicantSessionId)
                  }
                >
                  {seatMapLoading ? "Loading..." : "Refresh Seat Map"}
                </button>
              </div>

              <div className="exam-seat-allocation-summary">
                <div>
                  <span>Applicants Selected</span>
                  <strong>{selectedApplicantRecords.length}</strong>
                </div>

                <div>
                  <span>Seats Assigned in Preview</span>
                  <strong>{draftSeatAssignments.length}</strong>
                </div>

                <div>
                  <span>Seats Remaining</span>
                  <strong>
                    {Math.max(
                      0,
                      selectedApplicantRecords.length - draftSeatAssignments.length
                    )}
                  </strong>
                </div>
              </div>

              <div className="exam-seat-controls">

                <div className="exam-session-field">
                  <label htmlFor="exam-seat-location">
                    Floor / Room / Hall / Library
                  </label>

                  <select
                    id="exam-seat-location"
                    value={selectedLocationId}
                    onChange={(event) =>
                      setSelectedLocationId(event.target.value)
                    }
                    disabled={!seatMapData}
                  >
                    <option value="">Select a location</option>

                    {(seatMapData?.locations || []).map((location) => (
                      <option
                        key={location.locationId}
                        value={location.locationId}
                      >
                        {location.floorName} · {location.displayName}
                        {" ("}
                        {location.availableSeatsCount}
                        {" / "}
                        {location.totalActiveSeats}
                        {" available)"}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="exam-session-field">
                  <label htmlFor="exam-seat-applicant">
                    Applicant to Assign
                  </label>

                  <select
                    id="exam-seat-applicant"
                    value={selectedApplicantForSeat}
                    onChange={(event) =>
                      setSelectedApplicantForSeat(event.target.value)
                    }
                    disabled={
                      Boolean(changingAssignment) ||
                      unassignedSelectedApplicants.length === 0
                    }
                  >
                    <option value="">
                      {unassignedSelectedApplicants.length === 0
                        ? "Select applicants first"
                        : "Choose a selected applicant"}
                    </option>

                    {unassignedSelectedApplicants.map((applicant) => (
                      <option
                        key={applicant.applicationId}
                        value={applicant.applicationId}
                      >
                        {applicant.fullName} · {applicant.applicationNumber}
                      </option>
                    ))}
                  </select>
                </div>

              </div>

              <div
                className="exam-seat-map-container"
                id="exam-seat-map-container"
              >

                <div className="exam-seat-map-title">
                  <div>
                    <h4>
                      {selectedLocation
                        ? `${selectedLocation.floorName} · ${selectedLocation.displayName}`
                        : "Physical Seat Map"}
                    </h4>

                    <p>
                      {changingAssignment
                        ? `Choose a replacement seat for ${changingAssignment.fullName}.`
                        : "Click an available seat to assign it to the selected applicant. Click an assigned preview seat to remove that preview assignment."}
                    </p>
                  </div>

                  {selectedLocation && (
                    <span className="exam-seat-capacity">
                      {locationAvailableCount} / {selectedLocation.totalActiveSeats} available
                    </span>
                  )}
                </div>

                {seatMapLoading ? (
                  <p className="exam-session-empty">
                    Loading building layout...
                  </p>
                ) : !seatMapData ? (
                  <p className="exam-session-empty">
                    Seating layout could not be loaded.
                  </p>
                ) : !selectedLocation ? (
                  <p className="exam-session-empty">
                    No active building locations are available.
                  </p>
                ) : selectedLocation.totalActiveSeats === 0 ? (
                  <div className="exam-seat-empty-state">
                    <strong>No seats configured in this location.</strong>
                    <p>
                      Open ACST → Exam Building and configure this room,
                      hall or library layout first.
                    </p>
                  </div>
                ) : selectedLocation.availableSeatsCount === 0 ? (
                  <div className="exam-seat-empty-state">
                    <strong>Seat details could not be loaded.</strong>
                    <p>Refresh the seat map and try again.</p>
                  </div>
                ) : (
                  <div className="exam-seat-map-grid">


                    <>
                      <div className="exam-seat-legend">
                        <span>
                          <i className="exam-seat-legend-dot available-dot" />
                          Available
                        </span>

                        <span>
                          <i className="exam-seat-legend-dot occupied-dot" />
                          Occupied
                        </span>

                        <span>
                          <i className="exam-seat-legend-dot preview-dot" />
                          Preview assignment
                        </span>
                      </div>

                      {selectedLocation.layoutMode === "bench" ? (
                        <div className="exam-visual-bench-layout">
                          {visualSeatColumns.map((column) => (
                            <div
                              className="exam-visual-column"
                              key={column.columnNumber}
                            >
                              <div className="exam-visual-column-heading">
                                Column {column.columnNumber}
                              </div>

                              <div className="exam-visual-bench-list">
                                {column.benches.map((bench) => (
                                  <div
                                    className="exam-visual-bench"
                                    key={`${column.columnNumber}-${bench.benchNumber}`}
                                  >
                                    <div className="exam-visual-bench-heading">
                                      Bench {bench.benchNumber}
                                    </div>

                                    <div className="exam-visual-bench-seats">
                                      {bench.seats.map(renderSeatTile)}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="exam-seat-map-grid">
                          {selectedLocation.seats.map(renderSeatTile)}
                        </div>
                      )}
                    </>


                  </div>
                )}
              </div>

              {draftAssignmentPreview.length > 0 && (
                <div className="exam-seat-preview-panel">
                  <div className="exam-seat-map-title">
                    <div>
                      <h4>Assignment Preview</h4>
                      <p>
                        These assignments are not saved yet.
                      </p>
                    </div>

                    <span className="exam-seat-capacity">
                      {draftAssignmentPreview.length} students
                    </span>
                  </div>

                  <div className="exam-session-table-wrapper">
                    <table className="exam-session-table">
                      <thead>
                        <tr>
                          <th>Applicant</th>
                          <th>Application No.</th>
                          <th>Floor</th>
                          <th>Room / Space</th>
                          <th>Seat</th>
                          <th>Column / Bench / Side</th>
                        </tr>
                      </thead>

                      <tbody>
                        {draftAssignmentPreview.map((item) => (
                          <tr key={item.applicationId}>
                            <td>
                              <strong>{item.applicantName}</strong>
                            </td>

                            <td>{item.applicationNumber}</td>
                            <td>{item.floorName}</td>
                            <td>{item.locationName}</td>
                            <td>{item.seatNumber}</td>

                            <td>
                              {item.columnNumber != null
                                ? `C${item.columnNumber} · B${item.benchNumber} · ${item.benchSide}`
                                : "Individual"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="exam-seat-save-actions">
                <p>
                  {draftSeatAssignments.length === 0
                    ? "Select an applicant and click an available seat to begin."
                    : `${draftSeatAssignments.length} of ${selectedApplicantRecords.length} selected applicants have seats in the preview.`}
                </p>

                <button
                  type="button"
                  className="exam-primary-button"
                  disabled={
                    savingAssignments ||
                    draftSeatAssignments.length === 0 ||
                    draftSeatAssignments.length !== selectedApplicantRecords.length
                  }
                  onClick={saveSeatAssignments}
                >
                  {savingAssignments
                    ? "Saving Assignments..."
                    : `Save Assignments (${draftSeatAssignments.length})`}
                </button>
              </div>

            </section>
          )}

        </div>
      )}

    </section>
  );
}


function ExamBuildingManagement({ accessToken, showNotice }) {
  const [floors, setFloors] = useState([]);
  const [locations, setLocations] = useState([]);

  const [floor, setFloor] = useState("");
  const [selectedLocationId, setSelectedLocationId] = useState("");

  const [columns, setColumns] = useState([]);

  const [newSpaceName, setNewSpaceName] = useState("");
  const [newSpaceType, setNewSpaceType] = useState("room");
  const [hallLayoutMode, setHallLayoutMode] = useState("bench");
  const [selectedHallMode, setSelectedHallMode] = useState("bench");
  const [individualSeatCount, setIndividualSeatCount] = useState(0);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);

  const loadBuilding = useCallback(async () => {
    setLoading(true);

    try {
      const [buildingResult, floorsResult] = await Promise.all([
        apiRequest("/api/admin/exam-building", accessToken),
        apiRequest("/api/admin/exam-building/floors", accessToken),
      ]);

      const nextLocations = buildingResult.building?.locations || [];
      const nextFloors = floorsResult.floors || [];

      setLocations(nextLocations);
      setFloors(nextFloors);

      setFloor((current) =>
        nextFloors.some((item) => String(item.floorNumber) === current)
          ? current
          : String(nextFloors[0]?.floorNumber || "")
      );
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setLoading(false);
    }
  }, [accessToken, showNotice]);

  useEffect(() => {
    loadBuilding();
  }, [loadBuilding]);

  const selectedFloor = floors.find(
    (item) => String(item.floorNumber) === floor
  );

  const floorLocations = useMemo(
    () =>
      locations.filter(
        (item) => String(item.floorNumber) === floor
      ),
    [locations, floor]
  );

  const configurableLocations = useMemo(
    () => floorLocations.filter((item) =>
      ["room", "hall", "library"].includes(item.spaceType)
    ),
    [floorLocations]
  );

  const selectedLocation = locations.find(
    (item) => item.id === selectedLocationId
  );

  useEffect(() => {
    if (
      !configurableLocations.some(
        (item) => item.id === selectedLocationId
      )
    ) {
      setSelectedLocationId(configurableLocations[0]?.id || "");
    }
  }, [configurableLocations, selectedLocationId]);

  useEffect(() => {
    setColumns(
      (selectedLocation?.columns || []).map((column) => ({
        columnNumber: column.columnNumber,
        benchCount: column.benches?.length || 0,
      }))
    );

    setIndividualSeatCount(
      selectedLocation?.individualSeats?.length || 0
    );

    setSelectedHallMode(
      selectedLocation?.layoutMode || "bench"
    );
  }, [selectedLocationId, locations]);

  const addFloor = async () => {
    const name = window.prompt(
      "Enter new floor name (e.g. Basement, 4th Floor):"
    );

    if (name === null) return;

    if (!name.trim()) {
      showNotice("Enter a valid floor name.", "error");
      return;
    }

    setCreating(true);

    try {
      const result = await apiRequest(
        "/api/admin/exam-building/floors",
        accessToken,
        {
          method: "POST",
          body: JSON.stringify({
            floorName: name.trim(),
          }),
        }
      );

      await loadBuilding();

      setFloor(String(result.floor.floorNumber));

      showNotice(`${result.floor.floorName} created successfully.`, "success");
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setCreating(false);
    }
  };

  const renameFloor = async () => {
    if (!selectedFloor) return;

    const name = window.prompt(
      "Enter the new floor name:",
      selectedFloor.floorName
    );

    if (name === null) return;

    if (!name.trim()) {
      showNotice("Enter a valid floor name.", "error");
      return;
    }

    setCreating(true);

    try {
      await apiRequest(
        `/api/admin/exam-building/floors/${selectedFloor.floorNumber}`,
        accessToken,
        {
          method: "PATCH",
          body: JSON.stringify({
            floorName: name.trim(),
          }),
        }
      );

      await loadBuilding();

      showNotice("Floor renamed successfully.", "success");
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setCreating(false);
    }
  };

  const addLocation = async (event) => {
    event.preventDefault();

    if (!floor || !newSpaceName.trim()) {
      showNotice("Select a floor and enter a space name.", "error");
      return;
    }

    const layoutMode =
      newSpaceType === "room"
        ? "bench"
        : newSpaceType === "library"
          ? "individual"
          : hallLayoutMode;

    setCreating(true);

    try {
      const result = await apiRequest(
        "/api/admin/exam-building/locations",
        accessToken,
        {
          method: "POST",
          body: JSON.stringify({
            floorNumber: Number(floor),
            spaceType: newSpaceType,
            displayName: newSpaceName.trim(),
            layoutMode,
          }),
        }
      );

      const createdLocation = result.location;

      setNewSpaceName("");

      await loadBuilding();

      if (createdLocation.spaceType === "room") {
        setSelectedLocationId(createdLocation.id);
      }

      showNotice(
        `${createdLocation.displayName} created successfully.`,
        "success"
      );
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setCreating(false);
    }
  };

  const renameLocation = async (location) => {
    const name = window.prompt(
      "Enter the new room/space name:",
      location.displayName
    );

    if (name === null) return;

    if (!name.trim()) {
      showNotice("Enter a valid name.", "error");
      return;
    }

    setCreating(true);

    try {
      await apiRequest(
        `/api/admin/exam-building/locations/${location.id}`,
        accessToken,
        {
          method: "PATCH",
          body: JSON.stringify({
            displayName: name.trim(),
          }),
        }
      );

      await loadBuilding();

      showNotice("Room/space renamed successfully.", "success");
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setCreating(false);
    }
  };
  const removeLocation = async (location) => {
    const confirmed = window.confirm(
      `Are you sure you want to remove "${location.displayName}"?\n\nThis space will disappear from the active inventory. Existing exam records will be preserved.`
    );

    if (!confirmed) return;

    try {
      const result = await apiRequest(
        `/api/admin/exam-building/locations/${location.id}`,
        accessToken,
        {
          method: "DELETE",
        }
      );

      if (result?.success === false) {
        throw new Error(result.error || "Could not remove this space.");
      }

      showNotice(result?.message || "Space removed successfully.");

      await loadBuilding();
    } catch (error) {
      showNotice(error.message || "Could not remove this space.");
    }
  };
  const addColumn = () => {
    if (columns.length >= 20) {
      showNotice("Maximum 20 columns are allowed.", "error");
      return;
    }

    setColumns((current) => [
      ...current,
      {
        columnNumber: current.length + 1,
        benchCount: 5,
      },
    ]);
  };

  const updateBenchCount = (index, value) => {
    setColumns((current) =>
      current.map((column, i) =>
        i === index
          ? {
            ...column,
            benchCount: value === "" ? "" : Number(value),
          }
          : column
      )
    );
  };

  const removeColumn = (index) => {
    setColumns((current) =>
      current
        .filter((_, i) => i !== index)
        .map((column, i) => ({
          ...column,
          columnNumber: i + 1,
        }))
    );
  };

  const totalBenches = columns.reduce(
    (total, column) => total + (Number(column.benchCount) || 0),
    0
  );

  const totalSeats = totalBenches * 2;

  let nextSeatNumber = 1;

  const previewColumns = columns.map((column) => ({
    ...column,
    benches: Array.from(
      { length: Number(column.benchCount) || 0 },
      (_, index) => {
        const first = nextSeatNumber;
        const second = nextSeatNumber + 1;

        nextSeatNumber += 2;

        return {
          benchNumber: index + 1,
          seats: [first, second],
        };
      }
    ),
  }));

  const saveLayout = async () => {
    if (!selectedLocationId) {
      showNotice("Please select a room.", "error");
      return;
    }

    if (
      columns.length === 0 ||
      columns.some(
        (column, index) =>
          column.columnNumber !== index + 1 ||
          !Number.isInteger(column.benchCount) ||
          column.benchCount < 1 ||
          column.benchCount > 100
      ) ||
      totalBenches > 500
    ) {
      showNotice("Check columns and bench counts.", "error");
      return;
    }

    if (
      !window.confirm(
        `Save ${columns.length} columns, ${totalBenches} benches and ${totalSeats} seats for ${selectedLocation.displayName}?`
      )
    ) {
      return;
    }

    setSaving(true);

    try {
      const result = await apiRequest(
        `/api/admin/exam-building/locations/${selectedLocationId}/layout`,
        accessToken,
        {
          method: "PUT",
          body: JSON.stringify({ columns }),
        }
      );

      showNotice(
        `${result.layout.seatCount} seats created successfully.`,
        "success"
      );

      await loadBuilding();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const saveHallMode = async () => {
    if (!selectedLocation || selectedLocation.spaceType !== "hall") return;

    setSaving(true);

    try {
      await apiRequest(
        `/api/admin/exam-building/locations/${selectedLocation.id}/hall-layout`,
        accessToken,
        {
          method: "PUT",
          body: JSON.stringify({
            layoutMode: selectedHallMode,
          }),
        }
      );

      showNotice("Hall seating mode saved successfully.", "success");
      await loadBuilding();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const saveIndividualSeats = async () => {
    if (!selectedLocation) return;

    if (
      !Number.isInteger(individualSeatCount) ||
      individualSeatCount < 1 ||
      individualSeatCount > 1000
    ) {
      showNotice("Enter between 1 and 1000 seats.", "error");
      return;
    }

    if (
      !window.confirm(
        `Configure ${individualSeatCount} individual seats for ${selectedLocation.displayName}?`
      )
    ) {
      return;
    }

    setSaving(true);

    try {
      const result = await apiRequest(
        `/api/admin/exam-building/locations/${selectedLocation.id}/individual-seats`,
        accessToken,
        {
          method: "PUT",
          body: JSON.stringify({
            seatCount: individualSeatCount,
          }),
        }
      );

      showNotice(
        `${result.layout.seatCount} individual seats saved successfully.`,
        "success"
      );

      await loadBuilding();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="batches-section exam-building-section">
      <div className="section-heading-row">
        <div>
          <span className="overline">ACST EXAMINATION MANAGEMENT</span>
          <h2>Building Layout Designer</h2>
          <p>
            Create floors, name rooms and configure examination seating.
          </p>
        </div>

        <button
          className="secondary-button"
          type="button"
          onClick={loadBuilding}
          disabled={loading}
        >
          <RefreshCw size={15} className={loading ? "spin" : ""} />
          Refresh
        </button>
      </div>

      {loading ? (
        <div className="empty-batch-state">
          <RefreshCw size={16} className="spin" />
          Loading building...
        </div>
      ) : (
        <>
          <article className="panel exam-building-panel">
            <div className="panel-heading">
              <div className="panel-icon panel-icon-blue">
                <DoorOpen size={19} />
              </div>
              <div>
                <span className="panel-kicker">DYNAMIC BUILDING</span>
                <h3>Floor Management</h3>
              </div>
            </div>

            <div className="batch-form-grid">
              <label>
                Select floor
                <select
                  value={floor}
                  onChange={(event) => {
                    setFloor(event.target.value);
                    setSelectedLocationId("");
                  }}
                >
                  <option value="">Select floor</option>
                  {floors.filter(item => item.isActive).map((item) => (
                    <option
                      key={item.floorNumber}
                      value={item.floorNumber}
                    >
                      {item.floorName}
                    </option>
                  ))}
                </select>
              </label>

              <div className="batch-editor-actions">
                <button
                  className="primary-button"
                  type="button"
                  onClick={addFloor}
                  disabled={creating}
                >
                  <Plus size={15} /> Add floor
                </button>

                <button
                  className="secondary-button"
                  type="button"
                  onClick={renameFloor}
                  disabled={creating || !selectedFloor}
                >
                  Rename floor
                </button>
              </div>
            </div>

            {selectedFloor && (
              <div className="panel-heading" style={{ marginTop: 24 }}>
                <div>
                  <span className="panel-kicker">SELECTED FLOOR</span>
                  <h3>{selectedFloor.floorName}</h3>
                </div>
              </div>
            )}
          </article>

          {selectedFloor && (
            <>
              <article className="panel exam-building-panel">
                <div className="panel-heading">
                  <div className="panel-icon panel-icon-blue">
                    <Plus size={19} />
                  </div>
                  <div>
                    <span className="panel-kicker">ADD BUILDING SPACE</span>
                    <h3>Create room or space</h3>
                  </div>
                </div>

                <form onSubmit={addLocation}>
                  <div className="batch-form-grid">
                    <label>
                      Space type
                      <select
                        value={newSpaceType}
                        onChange={(event) =>
                          setNewSpaceType(event.target.value)
                        }
                      >
                        <option value="room">Room</option>
                        <option value="hall">Hall</option>
                        <option value="library">Library</option>
                      </select>
                    </label>

                    <label>
                      Room / Space name
                      <input
                        value={newSpaceName}
                        onChange={(event) =>
                          setNewSpaceName(event.target.value)
                        }
                        placeholder="e.g. A1, A2, B1, Library 3"
                        maxLength={40}
                        required
                      />
                    </label>

                    {newSpaceType === "hall" && (
                      <label>
                        Hall seating type
                        <select
                          value={hallLayoutMode}
                          onChange={(event) =>
                            setHallLayoutMode(event.target.value)
                          }
                        >
                          <option value="bench">Bench based (2 seats)</option>
                          <option value="individual">Individual seats</option>
                        </select>
                      </label>
                    )}
                  </div>

                  <button
                    type="submit"
                    className="primary-button"
                    disabled={creating || !newSpaceName.trim()}
                  >
                    {creating ? (
                      <RefreshCw size={15} className="spin" />
                    ) : (
                      <Plus size={15} />
                    )}
                    Create {newSpaceType}
                  </button>
                </form>
              </article>

              <article className="panel exam-building-panel">
                <div className="panel-heading">
                  <div>
                    <span className="panel-kicker">FLOOR INVENTORY</span>
                    <h3>Rooms and spaces</h3>
                  </div>
                  <span className="status-pill status-active">
                    {floorLocations.length} spaces
                  </span>
                </div>

                {floorLocations.length === 0 ? (
                  <div className="empty-batch-state">
                    No rooms or spaces created on this floor yet.
                  </div>
                ) : (
                  floorLocations.map((location) => (
                    <div
                      key={location.id}
                      className="exam-location-row"
                    >
                      <div>
                        <strong>{location.displayName}</strong>
                        <p className="exam-location-meta">
                          {location.spaceType.toUpperCase()}
                          {location.spaceType === "room"
                            ? ` · ${location.columns?.length || 0} columns`
                            : ` · ${location.layoutMode || "Layout not configured"}`}
                        </p>
                      </div>

                      <div className="batch-editor-actions">
                        {location.spaceType === "room" && (
                          <button
                            type="button"
                            className="secondary-button"
                            onClick={() => setSelectedLocationId(location.id)}
                          >
                            Configure seating
                          </button>
                        )}

                        <button
                          type="button"
                          className="text-button"
                          onClick={() => renameLocation(location)}
                          disabled={creating}
                        >
                          Rename
                        </button>
                        <button
                          type="button"
                          className="exam-remove-button"
                          onClick={() => removeLocation(location)}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </article>
            </>
          )}


          {selectedLocation && (
            <article className="panel exam-building-panel">
              <div className="panel-heading">
                <div>
                  <span className="panel-kicker">SEATING CONFIGURATION</span>
                  <h3>
                    {selectedFloor?.floorName} · {selectedLocation.displayName}
                  </h3>
                </div>
                <span className="status-pill status-active">
                  {selectedLocation.spaceType.toUpperCase()}
                </span>
              </div>

              {/* HALL CONFIGURATION */}

              {selectedLocation.spaceType === "hall" && (
                <div className="exam-hall-configuration">
                  <label>
                    Hall seating arrangement
                    <select
                      value={selectedHallMode}
                      onChange={(event) =>
                        setSelectedHallMode(event.target.value)
                      }
                    >
                      <option value="bench">Columns and two-seat benches</option>
                      <option value="individual">Individual numbered seats</option>
                    </select>
                  </label>

                  <button
                    type="button"
                    className="primary-button"
                    onClick={saveHallMode}
                    disabled={saving || selectedHallMode === selectedLocation.layoutMode}
                  >
                    {saving ? (
                      <RefreshCw size={15} className="spin" />
                    ) : (
                      <Save size={15} />
                    )}
                    Save hall arrangement
                  </button>
                </div>
              )}

              {/* LIBRARY / INDIVIDUAL HALL CONFIGURATION */}

              {(
                selectedLocation.spaceType === "library" ||
                (
                  selectedLocation.spaceType === "hall" &&
                  selectedLocation.layoutMode === "individual"
                )
              ) && (
                  <div className="exam-individual-seating">
                    <p className="panel-description">
                      Configure the total number of separately numbered seats.
                    </p>

                    <label>
                      Total individual seats
                      <input
                        type="number"
                        min="1"
                        max="1000"
                        value={individualSeatCount}
                        onChange={(event) =>
                          setIndividualSeatCount(
                            event.target.value === ""
                              ? ""
                              : Number(event.target.value)
                          )
                        }
                        placeholder="e.g. 50"
                      />
                    </label>

                    <button
                      type="button"
                      className="primary-button"
                      onClick={saveIndividualSeats}
                      disabled={saving}
                    >
                      {saving ? (
                        <RefreshCw size={15} className="spin" />
                      ) : (
                        <Save size={15} />
                      )}
                      Save individual seating
                    </button>

                    {selectedLocation.individualSeats?.length > 0 && (
                      <>
                        <div className="acst-analytics-metrics">
                          <article className="acst-analytics-metric">
                            <span>Configured seats</span>
                            <strong>{selectedLocation.individualSeats.length}</strong>
                          </article>
                        </div>

                        <div className="exam-individual-seat-grid">
                          {selectedLocation.individualSeats.map((seat) => (
                            <div key={seat.id} className="exam-seat-number">
                              {seat.seatNumber}
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}

              {/* ROOM / BENCH-BASED HALL CONFIGURATION */}

              {(
                selectedLocation.spaceType === "room" ||
                (
                  selectedLocation.spaceType === "hall" &&
                  selectedLocation.layoutMode === "bench"
                )
              ) && (
                  <>
                    <p className="panel-description">
                      Every bench accommodates two students. Seat numbering
                      continues automatically across columns.
                    </p>

                    <div className="exam-column-editor">
                      {columns.map((column, index) => (
                        <div
                          className="panel"
                          key={column.columnNumber}
                          style={{ padding: 18 }}
                        >
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                            }}
                          >
                            <h4>Column {column.columnNumber}</h4>

                            <button
                              type="button"
                              className="text-button coupon-delete"
                              onClick={() => removeColumn(index)}
                            >
                              <Trash2 size={15} /> Remove
                            </button>
                          </div>

                          <label>
                            Number of benches
                            <input
                              type="number"
                              min="1"
                              max="100"
                              value={column.benchCount}
                              onChange={(event) =>
                                updateBenchCount(index, event.target.value)
                              }
                            />
                          </label>

                          <p className="panel-description">
                            {(Number(column.benchCount) || 0) * 2} seats
                          </p>
                        </div>
                      ))}
                    </div>

                    <div className="coupon-editor-actions">
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={addColumn}
                        disabled={columns.length >= 20}
                      >
                        <Plus size={15} /> Add column
                      </button>

                      <button
                        type="button"
                        className="primary-button"
                        onClick={saveLayout}
                        disabled={
                          saving ||
                          columns.length === 0 ||
                          totalBenches <= 0 ||
                          totalBenches > 500
                        }
                      >
                        {saving ? (
                          <RefreshCw size={15} className="spin" />
                        ) : (
                          <Save size={15} />
                        )}
                        Save seating layout
                      </button>
                    </div>

                    <div className="exam-seat-preview-grid">
                      {previewColumns.map((column) => (
                        <div
                          key={column.columnNumber}
                          className="exam-seat-column"
                        >
                          <h4>Column {column.columnNumber}</h4>

                          {column.benches.map((bench) => (
                            <div
                              key={bench.benchNumber}
                              className="exam-seat-bench"
                            >
                              <p>Bench {bench.benchNumber}</p>

                              <div>
                                {bench.seats.map((seat) => (
                                  <div
                                    key={seat}
                                    className="exam-seat-number"
                                  >
                                    {seat}
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>

                    <div className="acst-analytics-finance acst-analytics-finance-three">
                      <div>
                        <span>Columns</span>
                        <strong>{columns.length}</strong>
                      </div>
                      <div>
                        <span>Benches</span>
                        <strong>{totalBenches}</strong>
                      </div>
                      <div>
                        <span>Total seats</span>
                        <strong>{totalSeats}</strong>
                      </div>
                    </div>
                  </>
                )}
            </article>
          )}

        </>
      )}
    </section>
  );
}


function AcstManagementHome({ onSelect, admissionsOpen }) {
  const pages = [
    {
      id: "registration-switch",
      title: "ACST Registration Switch",
      description: "Open or close public ACST registration and manage the closed-message.",
      icon: <DoorOpen size={22} />,
      tone: "blue",
    },
    {
      id: "registration-fee",
      title: "ACST Registration Fee",
      description: "Configure the registration amount charged on the ACST website.",
      icon: <Save size={22} />,
      tone: "green",
    },
    {
      id: "course-batch",
      title: "Course & Batch Setup",
      description: "Control course availability and manage Regular and Weekend batches.",
      icon: <GraduationCap size={22} />,
      tone: "purple",
    },
    {
      id: "scholarship",
      title: "ACST Scholarship Management",
      description: "Manage scholarship policies, score slabs and discounts.",
      icon: <Award size={22} />,
      tone: "amber",
    },
    {
      id: "coupons",
      title: "ACST Coupon Management",
      description: "Create, edit and control ACST registration-fee coupons.",
      icon: <TicketPercent size={22} />,
      tone: "rose",
    },
    {
      id: "analytics",
      title: "ACST Analytics",
      description: "Review registration numbers and admission conversion by course.",
      icon: <ChartNoAxesCombined size={22} />,
      tone: "cyan",
    },
    {
      id: "funds",
      title: "ACST Funds",
      description: "Review ACST registration collections, payment orders and refunds.",
      icon: <Wallet size={22} />,
      tone: "green",
    },
    {
      id: "exam-seating",
      title: "ACST Exam & Sitting Management",
      description: "Create exam sessions, allocate students and publish seating plans.",
      icon: <Armchair size={22} />,
      tone: "blue",
    },
    {
      id: "publish-results",
      title: "Publish ACST Results",
      description: "Enter and publish session-wise results by class and course.",
      icon: <Award size={22} />,
      tone: "purple",
    },
    {
      id: "check-results",
      title: "Check ACST Results",
      description: "Securely look up a student's already-published result by exam session and application number.",
      icon: <Award size={22} />,
      tone: "cyan",
    },
  ];

  return (
    <section className="acst-dashboard-home">
      <div className="acst-dashboard-intro">
        <div>
          <span className="overline">Y.K. CLASSES / ADMIN / ACST</span>
          <h2>ACST Management</h2>
          <p>Choose a module to manage registrations, courses, scholarships, payments and examinations.</p>
        </div>
        <span className={`master-status ${admissionsOpen ? "master-status-open" : "master-status-closed"}`}>
          <span className="status-dot" /> ACST {admissionsOpen ? "Open" : "Closed"}
        </span>
      </div>

      <div className="acst-management-grid">
        {pages.map((page) => (
          <button
            type="button"
            className="acst-management-card"
            key={page.id}
            onClick={() => onSelect(page.id)}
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
  );
}


function AdminPortalApp() {
  const [session, setSession] = useState(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [dashboard, setDashboard] = useState(null);
  const [loadingDashboard, setLoadingDashboard] = useState(false);
  const [dashboardError, setDashboardError] = useState("");
  const [notice, setNotice] = useState(null);
  const [completionNotices, setCompletionNotices] = useState([]);
  const completionNoticeTokenRef = useRef(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingAcstFee, setSavingAcstFee] = useState(false);
  const [creatingBatches, setCreatingBatches] = useState(false);
  const [updatingCourseId, setUpdatingCourseId] = useState(null);
  const [selectedAcademicYearId, setSelectedAcademicYearId] = useState("");
  const [admissionsOpen, setAdmissionsOpen] = useState(false);
  const [closedMessage, setClosedMessage] = useState("Sorry, ACST registrations are closed now.");
  const [openMonth, setOpenMonth] = useState(11);
  const [acstRegistrationFee, setAcstRegistrationFee] = useState("200");
  const [openDay, setOpenDay] = useState(1);
  const [closeMonth, setCloseMonth] = useState(3);
  const [closeDay, setCloseDay] = useState(15);
  const [filter, setFilter] = useState("all");
  const [activeSection, setActiveSection] = useState("acst");
  const [activeAcstPage, setActiveAcstPage] = useState("home");

  const showNotice = useCallback((message, type = "success") => {
    setNotice({ message, type });
    window.clearTimeout(showNotice.timeoutId);
    showNotice.timeoutId = window.setTimeout(() => setNotice(null), 5000);
  }, []);

  const refreshDashboard = useCallback(async (accessToken) => {
    if (!accessToken) return;
    setLoadingDashboard(true);
    setDashboardError("");
    try {
      const result = await apiRequest("/api/admin/admission-control", accessToken);
      setDashboard(result);
      const setting = result.settings;
      setAdmissionsOpen(setting.admissions_open);
      setClosedMessage(setting.closed_message);
      setAcstRegistrationFee(
        String(Number(setting.acst_registration_fee_paise) / 100)
      );
      setOpenMonth(setting.annual_registration_open_month);
      setOpenDay(setting.annual_registration_open_day);
      setCloseMonth(setting.annual_registration_close_month);
      setCloseDay(setting.annual_registration_close_day);
      const defaultYear = (result.academicYears || []).find((year) => year.is_current) || result.academicYears?.[0];
      setSelectedAcademicYearId((current) => current || defaultYear?.id || "");
    } catch (error) {
      setDashboardError(error.message);
      setDashboard(null);
    } finally {
      setLoadingDashboard(false);
    }
  }, []);

  useEffect(() => {
    if (!supabase) {
      setAuthChecking(false);
      return undefined;
    }

    let mounted = true;
    supabase.auth.getSession().then(({ data, error }) => {
      if (!mounted) return;
      if (error) setDashboardError(error.message);
      setSession(data?.session || null);
      setAuthChecking(false);
    });

    const { data: authListener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (window.localStorage.getItem("yk-classes-portal-pending-role")) return;
      setSession(nextSession);
    });

    return () => {
      mounted = false;
      authListener.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (authChecking || session || window.localStorage.getItem("yk-classes-portal-pending-role")) return;
    if (window.location.pathname === "/admin" || window.location.pathname.startsWith("/admin/")) {
      window.localStorage.removeItem("yk-classes-portal-role");
      navigatePortal("/");
    }
  }, [authChecking, session]);

  useEffect(() => {
    const activeRole = window.localStorage.getItem("yk-classes-portal-role");
    if (session?.access_token && (!activeRole || activeRole === "admin")) {
      refreshDashboard(session.access_token);
      if (completionNoticeTokenRef.current !== session.access_token) {
        completionNoticeTokenRef.current = session.access_token;
        apiRequest("/api/admin/acst-session-completions", session.access_token)
          .then((result) => setCompletionNotices(result.sessions || []))
          .catch((error) => console.error("ACST completion notice load failed:", error.message));
      }
    } else {
      completionNoticeTokenRef.current = null;
      setDashboard(null);
      setCompletionNotices([]);
      setLoadingDashboard(false);
    }
  }, [session, refreshDashboard]);

  const allCourses = useMemo(
    () => dashboard?.courses || [],
    [dashboard]
  );

  const activeCourses = useMemo(
    () => allCourses.filter((course) => course.is_active),
    [allCourses]
  );

  const filteredCourses = useMemo(() => {
    if (filter === "all") return allCourses;
    return allCourses.filter((course) => course.category === filter);
  }, [allCourses, filter]);

  const saveAdmissionSettings = async (nextOpen = admissionsOpen) => {
    if (!session?.access_token) return;
    setSavingSettings(true);
    try {
      const result = await apiRequest("/api/admin/admission-control", session.access_token, {
        method: "PUT",
        body: JSON.stringify({
          admissionsOpen: nextOpen,
          closedMessage,
          annualRegistrationOpenMonth: Number(openMonth),
          annualRegistrationOpenDay: Number(openDay),
          annualRegistrationCloseMonth: Number(closeMonth),
          annualRegistrationCloseDay: Number(closeDay),
          acstRegistrationFeePaise: Math.round(
            Number(acstRegistrationFee) * 100
          ),
        }),
      });
      setAdmissionsOpen(result.settings.admissions_open);
      setClosedMessage(result.settings.closed_message);
      setAcstRegistrationFee(
        String(Number(result.settings.acst_registration_fee_paise) / 100)
      );
      showNotice(nextOpen ? "ACST registration is now OPEN on the public website." : "ACST registration is now CLOSED on the public website.", "success");
      await refreshDashboard(session.access_token);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSavingSettings(false);
    }
  };

  const saveAcstFee = async () => {
    if (!session?.access_token) return;

    const fee = Number(acstRegistrationFee);

    if (!Number.isSafeInteger(fee) || fee <= 0 || fee > 1000000) {
      showNotice("Please enter a valid ACST registration fee.", "error");
      return;
    }

    setSavingAcstFee(true);

    try {
      const result = await apiRequest(
        "/api/admin/acst-registration-fee",
        session.access_token,
        {
          method: "PUT",
          body: JSON.stringify({
            acstRegistrationFeePaise: Math.round(fee * 100),
          }),
        }
      );

      setAcstRegistrationFee(
        String(Number(result.settings.acst_registration_fee_paise) / 100)
      );

      showNotice("ACST registration fee saved successfully.", "success");

      await refreshDashboard(session.access_token);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSavingAcstFee(false);
    }
  };

  const toggleCourseAvailability = async (course) => {
    if (!session?.access_token || updatingCourseId) return;
    const nextIsActive = !course.is_active;
    setUpdatingCourseId(course.id);
    try {
      const result = await apiRequest(`/api/admin/courses/${course.id}`, session.access_token, {
        method: "PATCH",
        body: JSON.stringify({ isActive: nextIsActive }),
      });
      setDashboard((current) => current ? {
        ...current,
        courses: current.courses.map((item) =>
          item.id === course.id ? { ...item, is_active: result.course.is_active } : item
        ),
      } : current);
      showNotice(
        `${course.className} · ${course.course_name} ${result.course.is_active ? "enabled" : "disabled"} for ACST.`,
        "success"
      );
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setUpdatingCourseId(null);
    }
  };

  const createDefaultBatches = async () => {
    if (!selectedAcademicYearId || !session?.access_token) {
      showNotice("Select an academic year first.", "error");
      return;
    }
    setCreatingBatches(true);
    try {
      const result = await apiRequest("/api/admin/batches/ensure-defaults", session.access_token, {
        method: "POST",
        body: JSON.stringify({ academicYearId: selectedAcademicYearId }),
      });
      showNotice(result.message, "success");
      await refreshDashboard(session.access_token);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setCreatingBatches(false);
    }
  };

  const logout = async () => {
    if (supabase) await supabase.auth.signOut();
    window.localStorage.removeItem("yk-classes-portal-role");
    navigatePortal("/");
    setSession(null);
    setDashboard(null);
    setDashboardError("");
  };

  const updateLocalBatch = (updated) => {
    setDashboard((current) => current ? {
      ...current,
      batches: current.batches.map((batch) => batch.id === updated.id ? { ...batch, ...updated } : batch),
    } : current);
  };

  if (authChecking) {
    return <div className="loading-screen"><span className="loading-mark">YK</span><p>Checking secure session...</p></div>;
  }

  if (!session) {
    return <LoginScreen onLogin={setSession} />;
  }

  if (loadingDashboard && !dashboard) {
    return (
      <div className="loading-screen">
        <div className="loading-logo">
          <img src="/yk-logo.png" alt="Y.K. Classes Logo" />
        </div>
        <p>Loading admin workspace...</p>
      </div>
    );
  }

  if (!dashboard) {
    return (
      <main className="access-error-shell">
        <section className="access-error-card">
          <div className="error-icon"><ShieldCheck size={26} /></div>
          <span className="overline">ADMIN ACCESS CHECK</span>
          <h1>Admin access required</h1>
          <p>{dashboardError || "This account is not authorised to use the Admin Portal."}</p>
          <p className="access-help">Only an active Supabase profile with the <strong>admin</strong> role can enter this workspace.</p>
          <button className="secondary-button" onClick={logout}><LogOut size={16} /> Sign out</button>
        </section>
      </main>
    );
  }

  const coursesById = new Map((dashboard.courses || []).map((course) => [course.id, course]));
  const selectedYear = (dashboard.academicYears || []).find((year) => year.id === selectedAcademicYearId);
  const acstPageTitles = {
    "registration-switch": "ACST Registration Switch",
    "registration-fee": "ACST Registration Fee",
    "course-batch": "Course & Batch Setup",
    scholarship: "ACST Scholarship Management",
    coupons: "ACST Coupon Management",
    analytics: "ACST Analytics",
    funds: "ACST Funds",
    "exam-seating": "ACST Exam & Sitting Management",
    "publish-results": "Publish ACST Results",
    "check-results": "Check ACST Results",
  };

  return (
    <div className="admin-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark brand-mark-small">
            <img src="/yk-logo.png" alt="Y.K. Classes" />
          </div>
          <div><strong>Y.K. Classes</strong><span>ADMIN WORKSPACE</span></div>
        </div>
        <div className="sidebar-section-label">WORKSPACE</div>

        <button
          type="button"
          className={`sidebar-link ${activeSection === "acst" ? "sidebar-link-active" : ""}`}
          onClick={() => {
            setActiveSection("acst");
            setActiveAcstPage("home");
          }}
        >
          <SlidersHorizontal size={17} />
          ACST Management
        </button>

        <button
          type="button"
          className={`sidebar-link ${activeSection === "yksat" ? "sidebar-link-active" : ""}`}
          onClick={() => {
            setActiveSection("yksat");
          }}
        >
          <Award size={17} />
          YKSAT Management
        </button>

        <button
          type="button"
          className={`sidebar-link ${activeSection === "admissions" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("admissions")}
        >
          <GraduationCap size={17} />
          Admissions Desk
        </button>

        <button
          type="button"
          className={`sidebar-link ${activeSection === "students" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("students")}
        >
          <Users size={17} />
          Student Management
        </button>

        <button
          type="button"
          className={`sidebar-link ${activeSection === "fees" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("fees")}
        >
          <BookOpen size={17} />
          Fee Management
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "faculty-meetings" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("faculty-meetings")}
        >
          <CalendarClock size={17} />
          Faculty Meetings
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "reviews" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("reviews")}
        >
          <MessageSquare size={17} />
          Student Reviews
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "marketing" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("marketing")}
        >
          <Send size={17} />
          Marketing &amp; WhatsApp
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "resumes" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("resumes")}
        >
          <FileClock size={17} />
          Resumes
        </button>

        <button
          type="button"
          className={`sidebar-link ${activeSection === "complaints" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("complaints")}
        >
          <ClipboardList size={17} />
          Complaints
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "class-assignments" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("class-assignments")}
        >
          <CalendarDays size={17} />
          Class Assignments
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "faculty" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("faculty")}
        >
          <Users size={17} />
          Faculty
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "receipts" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("receipts")}
        >
          <Wallet size={17} />
          Fee Receipts
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "fee-creation" ? "sidebar-link-active" : ""
            }`}
          onClick={() => setActiveSection("fee-creation")}
        >
          <Save size={17} />
          Fee Creation
        </button>
        <button
          type="button"
          className={`sidebar-link ${activeSection === "building-layout" ? "sidebar-link-active" : ""}`}
          onClick={() => setActiveSection("building-layout")}
        >
          <Building2 size={17} />
          Building Layout Designer
        </button>
        <div className="sidebar-note">
          <ShieldCheck size={17} />
          <div><strong>Secure workspace</strong><span>Admin-only controls. Changes are verified by the backend.</span></div>
        </div>
        <button className="sidebar-logout" onClick={logout}><LogOut size={17} /> Sign out</button>
      </aside>

      <main className="admin-main">
        <header className="topbar">
          <div>
            <span className="overline">Y.K. CLASSES / ADMIN</span>
            <h1>
              {(() => {
                if (activeSection === "acst") {
                  return activeAcstPage === "home" ? "ACST Management" : acstPageTitles[activeAcstPage];
                }
                const sectionTitles = {
                  yksat: "YKSAT Management",
                  admissions: "Admissions Desk",
                  students: "Students",
                  fees: "Fee Management",
                  "faculty-meetings": "Faculty Meetings",
                  reviews: "Student Reviews",
                  marketing: "Marketing & WhatsApp",
                  resumes: "Resumes",
                  complaints: "Student Complaints",
                  "class-assignments": "Class Assignments",
                  faculty: "Faculty Management",
                  receipts: "Fee Receipts",
                  "fee-creation": "Fee Creation",
                  "building-layout": "Building Layout Designer",
                };
                return sectionTitles[activeSection] || "Admin Workspace";
              })()}
            </h1>
          </div>
          <div className="topbar-right">
            <div className="admin-identity"><span className="admin-avatar">{dashboard.admin?.fullName?.charAt(0)?.toUpperCase() || "A"}</span><span><strong>{dashboard.admin?.fullName || "Administrator"}</strong><small>Administrator</small></span></div>
            <button className="icon-button" title="Refresh dashboard" onClick={() => refreshDashboard(session.access_token)} disabled={loadingDashboard}><RefreshCw size={17} className={loadingDashboard ? "spin" : ""} /></button>
          </div>
        </header>

        {notice && <div className={`toast toast-${notice.type}`} role="status">{notice.type === "success" ? <CheckCircle2 size={17} /> : <AlertCircle size={17} />}{notice.message}</div>}
        {completionNotices.length > 0 ? <AcstCompletionCelebration sessions={completionNotices} onClose={() => setCompletionNotices([])} /> : null}
        {activeSection === "acst" ? (
          activeAcstPage === "home" ? (
            <AcstManagementHome
              onSelect={setActiveAcstPage}
              admissionsOpen={admissionsOpen}
            />
          ) : (
            <section className="acst-subpage-shell">
              <div className="acst-subpage-toolbar">
                <button
                  type="button"
                  className="acst-back-button"
                  onClick={() => setActiveAcstPage("home")}
                >
                  <ArrowLeft size={16} /> Back to ACST Management
                </button>
                <span>ACST MANAGEMENT / {acstPageTitles[activeAcstPage]}</span>
              </div>

              {activeAcstPage === "registration-switch" && (
                <section className="control-grid">
                  <article className="panel admission-panel">
                    <div className="panel-heading">
                      <div className="panel-icon panel-icon-blue"><DoorOpen size={19} /></div>
                      <div><span className="panel-kicker">ACST REGISTRATION STATUS</span><h3>ACST registration switch</h3></div>
                    </div>
                    <p className="panel-description">When ACST is closed, students can still view course information, but they cannot submit a new ACST registration or start payment.</p>
                    <div className={`admission-state-box ${admissionsOpen ? "state-box-open" : "state-box-closed"}`}>
                      <div><span>Current status</span><strong>{admissionsOpen ? "ACST registration is open" : "ACST registration is closed"}</strong></div>
                      <span className="status-tag">{admissionsOpen ? "LIVE" : "CLOSED"}</span>
                    </div>
                    <div className="admission-switch-actions">
                      <button className="primary-button button-open" onClick={() => saveAdmissionSettings(true)} disabled={savingSettings || admissionsOpen}>
                        <DoorOpen size={16} /> Open ACST registration
                      </button>
                      <button className="danger-button" onClick={() => saveAdmissionSettings(false)} disabled={savingSettings || !admissionsOpen}>
                        <DoorClosed size={16} /> Close ACST registration
                      </button>
                    </div>
                    <label className="message-label">Message shown on the website when ACST registration is closed
                      <textarea rows="2" maxLength={300} value={closedMessage} onChange={(event) => setClosedMessage(event.target.value)} />
                    </label>
                    <button className="secondary-button save-message-button" onClick={() => saveAdmissionSettings(admissionsOpen)} disabled={savingSettings}>
                      {savingSettings ? <RefreshCw className="spin" size={15} /> : <Save size={15} />} Save closed message
                    </button>
                  </article>
                </section>
              )}

              {activeAcstPage === "registration-fee" && (
                <section className="panel acst-fee-panel">
                  <div className="panel-heading">
                    <div className="panel-icon panel-icon-blue">
                      <Save size={19} />
                    </div>
                    <div>
                      <span className="panel-kicker">ACST PAYMENT SETTINGS</span>
                      <h3>ACST Registration Fee</h3>
                    </div>
                  </div>

                  <p className="panel-description">
                    Set the registration fee charged to students during ACST registration.
                  </p>

                  <label>
                    Registration fee (₹)
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={acstRegistrationFee}
                      onChange={(event) =>
                        setAcstRegistrationFee(event.target.value)
                      }
                      placeholder="Enter ACST registration fee"
                    />
                  </label>

                  <button
                    type="button"
                    className="primary-button"
                    onClick={saveAcstFee}
                    disabled={savingAcstFee}
                  >
                    {savingAcstFee ? (
                      <RefreshCw size={15} className="spin" />
                    ) : (
                      <Save size={15} />
                    )}
                    Save ACST Fee
                  </button>
                </section>
              )}

              {activeAcstPage === "course-batch" && (
                <section className="batches-section">
                  <div className="section-heading-row">
                    <div><span className="overline">COURSE & BATCH SETUP</span><h2>Course and batch availability</h2><p>Enable or disable each course independently, then configure its Regular and Weekend batches.</p></div>
                    <div className="batch-setup-action">
                      <label>Academic year
                        <select value={selectedAcademicYearId} onChange={(event) => setSelectedAcademicYearId(event.target.value)} disabled={!dashboard.academicYears?.length}>
                          <option value="">Choose academic year</option>
                          {(dashboard.academicYears || []).map((year) => <option key={year.id} value={year.id}>{year.label}{year.is_current ? " (Current)" : ""}</option>)}
                        </select>
                      </label>
                      <button className="primary-button" onClick={createDefaultBatches} disabled={creatingBatches || !selectedAcademicYearId}>
                        {creatingBatches ? <RefreshCw className="spin" size={15} /> : <Users size={15} />} Create missing batch pairs
                      </button>
                    </div>
                  </div>

                  {!dashboard.academicYears?.length && <div className="notice notice-warning"><AlertCircle size={17} /> No academic year is configured in Supabase yet. Add an academic year before creating course batches.</div>}
                  {dashboard.academicYears?.length > 0 && !activeCourses.length && <div className="notice notice-warning"><AlertCircle size={17} /> No active courses were found in the academic catalogue.</div>}

                  <div className="batch-toolbar">
                    <div className="batch-count"><GraduationCap size={17} /><strong>{activeCourses.length}/{allCourses.length}</strong> active courses <span>·</span> <strong>{dashboard.batches.filter((batch) => batch.batch_type).length}</strong> managed batch records</div>
                    <div className="filter-tabs">
                      <button className={filter === "all" ? "filter-active" : ""} onClick={() => setFilter("all")}>All</button>
                      <button className={filter === "engineering" ? "filter-active" : ""} onClick={() => setFilter("engineering")}>Engineering</button>
                      <button className={filter === "medical" ? "filter-active" : ""} onClick={() => setFilter("medical")}>Medical</button>
                      <button className={filter === "foundation" || filter === "boards" ? "filter-active" : ""} onClick={() => setFilter("foundation")}>Foundation</button>
                    </div>
                  </div>

                  <div className="course-admin-list">
                    {filteredCourses.map((course) => {
                      const courseBatches = dashboard.batches.filter((batch) => batch.course_id === course.id && batch.academic_year_id === selectedAcademicYearId && batch.batch_type);
                      return (
                        <article className={`course-admin-card ${!course.is_active ? "course-admin-card-inactive" : ""}`} key={course.id}>
                          <div className="course-admin-heading">
                            <div><span>{course.category.toUpperCase()}</span><h3>{course.className} · {course.course_name}</h3></div>
                            <div className="course-admin-actions">
                              <span className={`status-pill ${course.is_active ? "status-active" : "status-inactive"}`}>
                                {course.is_active ? "Course enabled" : "Course disabled"}
                              </span>
                              <button
                                className={course.is_active ? "danger-button course-toggle-button" : "primary-button course-toggle-button"}
                                type="button"
                                onClick={() => toggleCourseAvailability(course)}
                                disabled={Boolean(updatingCourseId)}
                              >
                                {updatingCourseId === course.id ? <RefreshCw className="spin" size={13} /> : null}
                                {course.is_active ? "Disable course" : "Enable course"}
                              </button>
                              <span className="course-admin-batch-count">{courseBatches.length}/2 batches</span>
                            </div>
                          </div>
                          {courseBatches.length === 0 ? (
                            <div className="empty-batch-state"><Clock3 size={17} /> No batch records for this academic year yet. Use “Create missing batch pairs”.</div>
                          ) : (
                            <div className="batch-editor-grid">
                              {courseBatches.sort((a, b) => a.batch_type.localeCompare(b.batch_type)).map((batch) => (
                                <BatchEditor key={batch.id} batch={batch} accessToken={session.access_token} onUpdated={updateLocalBatch} showNotice={showNotice} />
                              ))}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              )}

              {activeAcstPage === "exam-seating" && (
                <ExamSessionManagement
                  accessToken={session.access_token}
                  showNotice={showNotice}
                />
              )}

              {activeAcstPage === "publish-results" && (
                <AcstResultPublishing accessToken={session.access_token} showNotice={showNotice} />
              )}

              {activeAcstPage === "check-results" && (
                <AdminAcstResults accessToken={session.access_token} />
              )}

              {activeAcstPage === "coupons" && (
                <CouponManagement accessToken={session.access_token} showNotice={showNotice} />
              )}

              {activeAcstPage === "scholarship" && (
                <ScholarshipManagement accessToken={session.access_token} showNotice={showNotice} />
              )}

              {activeAcstPage === "analytics" && (
                <AcstAnalytics accessToken={session.access_token} />
              )}

              {activeAcstPage === "funds" && (
                <AcstFunds accessToken={session.access_token} />
              )}
            </section>
          )
        ) : activeSection === "yksat" ? (
          <YksatManagement
            accessToken={session.access_token}
            dashboard={dashboard}
            showNotice={showNotice}
            refreshDashboard={refreshDashboard}
          />
        ) : activeSection === "admissions" ? (
          <AdmissionsDesk accessToken={session.access_token} />
        ) : activeSection === "students" ? (
          <StudentsManagement accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "receipts" ? (
          <FeeReceipts accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "faculty" ? (
          <FacultyManagement accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "faculty-meetings" ? (
          <FacultyMeetingsManagement accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "reviews" ? (
          <StudentReviewsManagement accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "marketing" ? (
          <MarketingWhatsAppManagement accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "resumes" ? (
          <ResumesManagement accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "complaints" ? (
          <StudentComplaintsManagement accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "class-assignments" ? (
          <ClassAssignments accessToken={session.access_token} showNotice={showNotice} />
        ) : activeSection === "building-layout" ? (
          <ExamBuildingManagement
            accessToken={session.access_token}
            showNotice={showNotice}
          />
        ) : activeSection === "fees" ? (
          <FeeManagement
            accessToken={session.access_token}
            academicYears={dashboard.academicYears || []}
            selectedAcademicYearId={selectedAcademicYearId}
            onAcademicYearChange={setSelectedAcademicYearId}
            showNotice={showNotice}
          />
        ) : (
          <FeeCreation
            accessToken={session.access_token}
            courses={allCourses}
            academicYears={dashboard.academicYears || []}
            showNotice={showNotice}
          />
        )}
        <footer className="admin-footer"><span>Y.K. Classes Admin Portal</span><span><ShieldCheck size={14} /> Changes are saved securely through the backend.</span></footer>
      </main>
    </div >
  );
}

const monthOptions = [
  { value: 1, label: "January" }, { value: 2, label: "February" },
  { value: 3, label: "March" }, { value: 4, label: "April" },
  { value: 5, label: "May" }, { value: 6, label: "June" },
  { value: 7, label: "July" }, { value: 8, label: "August" },
  { value: 9, label: "September" }, { value: 10, label: "October" },
  { value: 11, label: "November" }, { value: 12, label: "December" },
];

function monthName(value) {
  return monthOptions.find((month) => month.value === Number(value))?.label || "";
}

const StudentPortalApp = lazy(async () => {
  const [, module] = await Promise.all([
    import("./role-portals/student-portal.css"),
    import("./role-portals/StudentPortalApp.jsx"),
  ]);
  return { default: module.default };
});

const StaffPortalApp = lazy(async () => {
  const [, module] = await Promise.all([
    import("./role-portals/staff-portal.css"),
    import("./role-portals/StaffPortalApp.jsx"),
  ]);
  return { default: module.default };
});

class StaffPortalErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error("Staff Portal render error:", error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, background: "#090909", color: "#edf0f4" }}>
          <section style={{ width: "min(520px, 100%)", padding: 28, border: "1px solid #343434", borderRadius: 16, background: "#171717" }}>
            <h1 style={{ marginTop: 0 }}>Staff Portal could not open</h1>
            <p style={{ color: "#b8c1ca", lineHeight: 1.6, overflowWrap: "anywhere" }}>{this.state.error?.message || "An unexpected error occurred while rendering the Staff Portal."}</p>
            <button type="button" onClick={() => { window.localStorage.removeItem("yk-classes-portal-role"); navigatePortal("/"); }} style={{ border: 0, borderRadius: 8, padding: "11px 15px", background: "#9be7c2", color: "#10251d", fontWeight: 800, cursor: "pointer" }}>
              Back to portal login
            </button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}

function App() {
  const [currentPath, setCurrentPath] = useState(() => {
    const path = window.location.pathname.replace(/\/+$/, "") || "/";
    const savedRole = window.localStorage.getItem("yk-classes-portal-role");
    return path === "/" && ["admin", "student", "staff"].includes(savedRole) ? (savedRole === "admin" ? "/admin" : `/${savedRole}`) : path;
  });

  useEffect(() => {
    const syncPath = () => setCurrentPath(window.location.pathname.replace(/\/+$/, "") || "/");
    window.addEventListener("popstate", syncPath);
    if (window.location.pathname !== currentPath) window.history.replaceState(null, "", currentPath);
    return () => window.removeEventListener("popstate", syncPath);
  }, []);

  if (currentPath === "/student" || currentPath.startsWith("/student/")) {
    return (
      <div className="portal-dashboard-reveal" key={currentPath}>
        <Suspense fallback={<div className="loading-screen"><span className="loading-mark">YK</span><p>Loading Student Portal...</p></div>}>
          <StudentPortalApp />
        </Suspense>
      </div>
    );
  }
  if (currentPath === "/staff" || currentPath.startsWith("/staff/")) {
    return (
      <div className="portal-dashboard-reveal" key={currentPath}>
        <StaffPortalErrorBoundary>
          <Suspense fallback={<div className="loading-screen"><span className="loading-mark">YK</span><p>Loading Staff Portal...</p></div>}>
            <StaffPortalApp />
          </Suspense>
        </StaffPortalErrorBoundary>
      </div>
    );
  }
  return (
    <div className={currentPath === "/admin" || currentPath.startsWith("/admin/") ? "portal-dashboard-reveal" : undefined}>
      <AdminPortalApp />
    </div>
  );
}

export default App;
