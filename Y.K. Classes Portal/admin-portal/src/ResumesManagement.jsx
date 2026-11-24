import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Award,
  BookOpen,
  BriefcaseBusiness,
  CalendarCheck,
  CalendarDays,
  CheckCircle2,
  Clock3,
  Download,
  FileText,
  Mail,
  MapPin,
  Phone,
  Presentation,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Users,
  UserX,
  X,
  XCircle,
} from "lucide-react";
import "./ResumesManagement.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");

const STATUS_OPTIONS = [
  { value: "all", label: "All applications" },
  { value: "new", label: "New submissions" },
  { value: "under_review", label: "Under review" },
  { value: "demo_invited", label: "Demo scheduled" },
  { value: "shortlisted", label: "Shortlisted" },
  { value: "hired", label: "Hired" },
  { value: "contacted", label: "Offer / Contacted" },
  { value: "rejected", label: "Rejected" },
];

const statusBadge = (status) => {
  switch (status) {
    case "hired":
    case "contacted":
      return { label: "Hired", className: "status-hired" };
    case "demo_invited":
    case "shortlisted":
      return { label: "Invited for Demo", className: "status-demo" };
    case "rejected":
      return { label: "Rejected", className: "status-rejected" };
    case "under_review":
      return { label: "Under Review", className: "status-review" };
    default:
      return { label: "New Application", className: "status-new" };
  }
};

const formatDate = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(date);
};

const formatSize = (bytes) => {
  const size = Number(bytes || 0);
  if (!Number.isFinite(size) || size <= 0) return "Size unavailable";
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`;
};

async function api(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) {
    throw new Error(result.message || `Request failed (${response.status}).`);
  }
  return result;
}

export default function ResumesManagement({ accessToken, showNotice }) {
  const [resumes, setResumes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  // Quick note edits
  const [notes, setNotes] = useState({});
  const [busyId, setBusyId] = useState("");

  // Modal State for Reject, Demo, Hire
  const [activeModal, setActiveModal] = useState(null); // { type: 'reject'|'demo'|'hire', resume: {...} }
  const [submittingAction, setSubmittingAction] = useState(false);

  // Reject Form
  const [rejectionReason, setRejectionReason] = useState("");
  const [rejectNotes, setRejectNotes] = useState("");

  // Demo Form
  const [demoDate, setDemoDate] = useState("");
  const [demoTime, setDemoTime] = useState("");
  const [demoTopic, setDemoTopic] = useState("");
  const [demoVenue, setDemoVenue] = useState("");
  const [demoInstructions, setDemoInstructions] = useState("");
  const [demoNotes, setDemoNotes] = useState("");

  // Hire Form
  const [hireSalary, setHireSalary] = useState("");
  const [hireJoiningDate, setHireJoiningDate] = useState("");
  const [hireDesignation, setHireDesignation] = useState("");
  const [hireVenue, setHireVenue] = useState("");
  const [hireInstructions, setHireInstructions] = useState("");
  const [hireNotes, setHireNotes] = useState("");

  const refresh = useCallback(async (quiet = false) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    setError("");
    try {
      const result = await api("/api/admin/resumes", accessToken);
      const rows = Array.isArray(result.resumes) ? result.resumes : [];
      setResumes(rows);
      setNotes(Object.fromEntries(rows.map((item) => [item.id, item.admin_notes || ""])));
    } catch (e) {
      setError(e.message || "Could not load submitted resumes.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [accessToken]);

  useEffect(() => { void refresh(); }, [refresh]);

  const stats = useMemo(() => ({
    total: resumes.length,
    new: resumes.filter((item) => (item.status || "new") === "new").length,
    demo: resumes.filter((item) => ["demo_invited", "shortlisted"].includes(item.status)).length,
    hired: resumes.filter((item) => ["hired", "contacted"].includes(item.status)).length,
    rejected: resumes.filter((item) => item.status === "rejected").length,
  }), [resumes]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return resumes.filter((item) => {
      const status = item.status || "new";
      if (statusFilter !== "all") {
        if (statusFilter === "demo_invited" && !["demo_invited", "shortlisted"].includes(status)) return false;
        if (statusFilter === "hired" && !["hired", "contacted"].includes(status)) return false;
        if (!["demo_invited", "hired"].includes(statusFilter) && status !== statusFilter) return false;
      }
      if (!query) return true;
      return [item.applicant_name, item.subject, item.email, item.phone, item.original_file_name, item.admin_notes]
        .some((value) => String(value || "").toLowerCase().includes(query));
    });
  }, [resumes, search, statusFilter]);

  // Modal Openers
  const openRejectModal = (resume) => {
    setRejectionReason("");
    setRejectNotes(resume.admin_notes || "");
    setActiveModal({ type: "reject", resume });
  };

  const openDemoModal = (resume) => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 2);
    const defaultDate = tomorrow.toISOString().split("T")[0];

    setDemoDate(defaultDate);
    setDemoTime("11:00 AM");
    setDemoTopic(resume.subject ? `${resume.subject} Teaching Demo` : "");
    setDemoVenue("Y.K. Classes Main Campus, Palwal");
    setDemoInstructions("Please prepare a 20–30 minute teaching demo. Carry your updated resume, academic degree marksheets, and ID proof.");
    setDemoNotes(resume.admin_notes || "");
    setActiveModal({ type: "demo", resume });
  };

  const openHireModal = (resume) => {
    const joining = new Date();
    joining.setDate(joining.getDate() + 7);
    const defaultJoining = joining.toISOString().split("T")[0];

    setHireSalary("");
    setHireJoiningDate(defaultJoining);
    setHireDesignation(resume.subject ? `${resume.subject} Faculty` : "Senior Faculty");
    setHireVenue("Director's Office, Y.K. Classes Main Campus, Palwal");
    setHireInstructions("Please report with original certificates, Aadhaar card, PAN card, and 2 passport photos for formal documentation.");
    setHireNotes(resume.admin_notes || "");
    setActiveModal({ type: "hire", resume });
  };

  const closeModal = () => {
    if (submittingAction) return;
    setActiveModal(null);
  };

  // Submit Action (Reject, Demo, Hire)
  const handleActionSubmit = async (e) => {
    e.preventDefault();
    if (!activeModal || submittingAction) return;
    const { type, resume } = activeModal;
    setSubmittingAction(true);

    try {
      const body = { action: type };

      if (type === "reject") {
        if (!rejectionReason.trim()) throw new Error("Please specify the reason for rejection.");
        body.rejectionReason = rejectionReason.trim();
        body.adminNotes = rejectNotes.trim();
      } else if (type === "demo") {
        if (!demoDate.trim() || !demoTime.trim()) throw new Error("Please enter both Demo Date and Time.");
        body.demoDate = demoDate.trim();
        body.demoTime = demoTime.trim();
        body.demoTopic = demoTopic.trim() || "Prepared Subject Demo";
        body.demoVenue = demoVenue.trim() || "Y.K. Classes Main Campus, Palwal";
        body.instructions = demoInstructions.trim();
        body.adminNotes = demoNotes.trim();
      } else if (type === "hire") {
        if (!hireSalary.trim()) throw new Error("Please enter the Offered Remuneration / Salary.");
        if (!hireJoiningDate.trim()) throw new Error("Please select the Date of Joining.");
        body.salary = hireSalary.trim();
        body.joiningDate = hireJoiningDate.trim();
        body.designation = hireDesignation.trim() || "Faculty Member";
        body.venue = hireVenue.trim() || "Director's Office";
        body.instructions = hireInstructions.trim();
        body.adminNotes = hireNotes.trim();
      }

      const result = await api(`/api/admin/resumes/${encodeURIComponent(resume.id)}/action`, accessToken, {
        method: "POST",
        body,
      });

      // Update local state
      setResumes((current) => current.map((item) =>
        item.id === resume.id
          ? {
              ...item,
              ...(result.resume || {}),
              status: result.resume?.status || item.status,
              admin_notes: result.resume?.admin_notes || item.admin_notes,
            }
          : item
      ));

      showNotice?.(result.message || "Candidate status updated & notification sent successfully!", "success");
      closeModal();
    } catch (err) {
      showNotice?.(err.message || "Could not complete this action.", "error");
    } finally {
      setSubmittingAction(false);
    }
  };

  // Quick manual save for internal notes
  const saveQuickNote = async (resume) => {
    const nextNotes = notes[resume.id] ?? resume.admin_notes ?? "";
    if (nextNotes === (resume.admin_notes || "")) return;
    setBusyId(resume.id);
    try {
      const result = await api(`/api/admin/resumes/${encodeURIComponent(resume.id)}/status`, accessToken, {
        method: "PATCH",
        body: { status: resume.status || "new", adminNotes: nextNotes },
      });
      setResumes((current) => current.map((item) => item.id === resume.id ? { ...item, admin_notes: nextNotes } : item));
      showNotice?.(result.message || "Internal note updated.", "success");
    } catch (e) {
      showNotice?.(e.message || "Could not update internal note.", "error");
    } finally {
      setBusyId("");
    }
  };

  return (
    <section className="resumes-page">
      {/* Page Heading */}
      <header className="resumes-heading">
        <div>
          <span className="resumes-kicker">TALENT RECRUITMENT &amp; HIRING</span>
          <h2>Candidate Applications &amp; Resumes</h2>
          <p>
            Evaluate applicant resumes, invite candidates for demo lectures, extend formal job offers, or record polite rejections with automated candidate notifications.
          </p>
        </div>
        <button
          type="button"
          className="resumes-refresh"
          onClick={() => refresh(true)}
          disabled={loading || refreshing}
        >
          <RefreshCw size={15} className={refreshing ? "resumes-spin" : ""} />
          <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
        </button>
      </header>

      {/* Recruitment Stats Bar */}
      <div className="resumes-stats" aria-label="Recruitment stats">
        <article className="resumes-stat-card">
          <span className="resumes-stat-icon total"><Users size={18} /></span>
          <div>
            <small>Total Applications</small>
            <strong>{stats.total}</strong>
          </div>
        </article>

        <article className="resumes-stat-card">
          <span className="resumes-stat-icon new"><FileText size={18} /></span>
          <div>
            <small>New Submissions</small>
            <strong>{stats.new}</strong>
          </div>
        </article>

        <article className="resumes-stat-card">
          <span className="resumes-stat-icon demo"><Presentation size={18} /></span>
          <div>
            <small>Demo Scheduled</small>
            <strong>{stats.demo}</strong>
          </div>
        </article>

        <article className="resumes-stat-card">
          <span className="resumes-stat-icon hired"><Award size={18} /></span>
          <div>
            <small>Hired / Offered</small>
            <strong>{stats.hired}</strong>
          </div>
        </article>

        <article className="resumes-stat-card">
          <span className="resumes-stat-icon rejected"><UserX size={18} /></span>
          <div>
            <small>Rejected</small>
            <strong>{stats.rejected}</strong>
          </div>
        </article>
      </div>

      {/* Applications Panel */}
      <section className="resumes-panel">
        <div className="resumes-panel-heading">
          <div>
            <h3><BriefcaseBusiness size={17} /> Applicant Profiles</h3>
            <p>Showing {filtered.length} of {resumes.length} candidates</p>
          </div>
          <span className="resumes-secure-label"><ShieldCheck size={14} /> Confidential Admin Data</span>
        </div>

        {/* Toolbar */}
        <div className="resumes-toolbar">
          <label className="resumes-search">
            <Search size={16} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search by candidate name, email, phone, or notes…"
            />
          </label>

          <label className="resumes-filter">
            <span>Filter Status</span>
            <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
              {STATUS_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>{item.label}</option>
              ))}
            </select>
          </label>
        </div>

        {/* List Content */}
        {error ? (
          <div className="resumes-error" role="alert">
            <div>
              <XCircle size={18} />
              <div>
                <strong>Failed to load applications</strong>
                <p>{error}</p>
              </div>
            </div>
            <button type="button" onClick={() => refresh()} disabled={loading}>Try again</button>
          </div>
        ) : loading ? (
          <div className="resumes-state">
            <RefreshCw size={24} className="resumes-spin" />
            <strong>Loading candidate applications…</strong>
            <span>Fetching the latest records from the recruitment database</span>
          </div>
        ) : !filtered.length ? (
          <div className="resumes-state">
            <span className="resumes-state-icon"><FileText size={24} /></span>
            <strong>{resumes.length ? "No matching candidate found" : "No resumes submitted yet"}</strong>
            <span>{resumes.length ? "Try clearing search filters." : "When applicants apply on the Careers page, they will appear here."}</span>
          </div>
        ) : (
          <div className="resumes-list">
            {filtered.map((item) => {
              const status = item.status || "new";
              const badge = statusBadge(status);
              const noteChanged = (notes[item.id] ?? item.admin_notes ?? "") !== (item.admin_notes || "");

              return (
                <article className="resume-card" key={item.id}>
                  {/* Column 1: Candidate Contact & Status */}
                  <div className="resume-col-candidate">
                    <div className="resume-avatar">
                      {(item.applicant_name || "C").trim().slice(0, 1).toUpperCase()}
                    </div>
                    <div className="resume-applicant-info">
                      <div className="resume-name-row">
                        <h4>{item.applicant_name || "Unnamed Applicant"}</h4>
                        <span className={`resume-status-pill ${badge.className}`}>{badge.label}</span>
                      </div>
                      <div className="resume-subject-badge">
                        <BookOpen size={12} />
                        <span><strong>Subject:</strong> {item.subject || "Not Specified"}</span>
                      </div>
                      <div className="resume-contact-details">
                        <span><Mail size={13} /> {item.email || "No email"}</span>
                        <span><Phone size={13} /> {item.phone || "No phone"}</span>
                      </div>
                      <div className="resume-applied-date">
                        <CalendarDays size={13} />
                        <small>Submitted: {formatDate(item.created_at)}</small>
                      </div>
                    </div>
                  </div>

                  {/* Column 2: Resume Document */}
                  <div className="resume-col-file">
                    <div className="resume-file-chip">
                      <span className="file-chip-icon"><FileText size={18} /></span>
                      <div className="file-chip-meta">
                        <strong title={item.original_file_name}>{item.original_file_name || "Resume document"}</strong>
                        <small>{formatSize(item.file_size_bytes)} · {String(item.mime_type || "PDF").replace("application/", "").toUpperCase()}</small>
                      </div>
                    </div>
                    {item.downloadUrl ? (
                      <a className="resume-open-btn" href={item.downloadUrl} target="_blank" rel="noreferrer">
                        <Download size={13} /> Open Resume
                      </a>
                    ) : (
                      <span className="resume-file-missing">Link expired (Refresh)</span>
                    )}
                  </div>

                  {/* Column 3: Action History / Notes Summary */}
                  <div className="resume-col-summary">
                    {item.admin_notes ? (
                      <div className={`resume-notes-badge ${
                        status === "rejected"
                          ? "notes-badge-rejected"
                          : status === "demo_invited" || status === "shortlisted"
                            ? "notes-badge-demo"
                            : status === "hired" || status === "contacted"
                              ? "notes-badge-hired"
                              : ""
                      }`}>
                        <span className="notes-badge-tag">
                          {status === "rejected"
                            ? "DECISION: REJECTED"
                            : status === "demo_invited" || status === "shortlisted"
                              ? "DECISION: DEMO SCHEDULED"
                              : status === "hired" || status === "contacted"
                                ? "DECISION: CANDIDATE HIRED"
                                : "RECRUITMENT UPDATE"}
                        </span>
                        <p title={item.admin_notes}>{item.admin_notes}</p>
                      </div>
                    ) : (
                      <span className="resume-no-notes">
                        {status === "rejected"
                          ? "Application marked as rejected."
                          : status === "demo_invited" || status === "shortlisted"
                            ? "Candidate invited for demo."
                            : status === "hired" || status === "contacted"
                              ? "Candidate hired."
                              : "No actions taken yet. Choose an action on the right to proceed."}
                      </span>
                    )}
                  </div>

                  {/* Column 4: Side Status & Lifecycle Actions */}
                  <div className="resume-col-actions">
                    {/* 1. If REJECTED */}
                    {status === "rejected" ? (
                      <div className="resume-side-status-card side-status-rejected">
                        <div className="side-status-head">
                          <span className="side-status-badge badge-rejected">
                            <XCircle size={13} /> REJECTED
                          </span>
                          <span className="side-status-time">Decision sent</span>
                        </div>
                        <p className="side-status-subtext subtext-rejected">
                          Rejection email &amp; SMS notification dispatched.
                        </p>
                        <div className="side-status-reopen-row">
                          <button
                            type="button"
                            className="btn-side-reopen"
                            onClick={() => openDemoModal(item)}
                            title="Re-open candidate and invite for Demo"
                          >
                            <Presentation size={12} /> Invite Demo
                          </button>
                          <button
                            type="button"
                            className="btn-side-reopen"
                            onClick={() => openHireModal(item)}
                            title="Re-open candidate and Hire"
                          >
                            <Award size={12} /> Hire
                          </button>
                        </div>
                      </div>
                    ) : status === "demo_invited" || status === "shortlisted" ? (
                      /* 2. If INVITED FOR DEMO */
                      <div className="resume-side-status-card side-status-demo">
                        <div className="side-status-head">
                          <span className="side-status-badge badge-demo">
                            <Presentation size={13} /> INVITED FOR DEMO
                          </span>
                          <span className="side-status-time">Demo Pending</span>
                        </div>
                        <p className="side-status-subtext subtext-demo">
                          Demo schedule dispatched to candidate.
                        </p>
                        <div className="side-status-next-actions">
                          <button
                            type="button"
                            className="btn-action btn-action-hire"
                            onClick={() => openHireModal(item)}
                            title="Candidate cleared demo: Proceed to hire"
                          >
                            <Award size={13} />
                            <span>Hire</span>
                          </button>
                          <button
                            type="button"
                            className="btn-action btn-action-reject"
                            onClick={() => openRejectModal(item)}
                            title="Candidate failed demo: Reject"
                          >
                            <UserX size={13} />
                            <span>Reject</span>
                          </button>
                        </div>
                        <button
                          type="button"
                          className="btn-side-reinvite"
                          onClick={() => openDemoModal(item)}
                          title="Reschedule demo date or time"
                        >
                          <CalendarCheck size={11} /> Reschedule Demo
                        </button>
                      </div>
                    ) : status === "hired" || status === "contacted" ? (
                      /* 3. If HIRED */
                      <div className="resume-side-status-card side-status-hired">
                        <div className="side-status-head">
                          <span className="side-status-badge badge-hired">
                            <CheckCircle2 size={13} /> HIRED &amp; APPOINTED
                          </span>
                          <span className="side-status-time">Offer sent</span>
                        </div>
                        <p className="side-status-subtext subtext-hired">
                          Official offer letter &amp; joining date dispatched.
                        </p>
                        <button
                          type="button"
                          className="btn-side-reopen"
                          onClick={() => openHireModal(item)}
                          title="Update appointment details or salary"
                        >
                          <Award size={12} /> Update Offer
                        </button>
                      </div>
                    ) : (
                      /* 4. If NEW / UNDER REVIEW */
                      <div className="resume-side-new-wrap">
                        <div className="resume-three-actions">
                          {/* 1. DEMO INVITATION */}
                          <button
                            type="button"
                            className="btn-action btn-action-demo"
                            onClick={() => openDemoModal(item)}
                            title="Invite candidate for Demo Lecture"
                          >
                            <Presentation size={14} />
                            <span>Invite Demo</span>
                          </button>

                          {/* 2. HIRE CANDIDATE */}
                          <button
                            type="button"
                            className="btn-action btn-action-hire"
                            onClick={() => openHireModal(item)}
                            title="Decide salary, date of joining and hire"
                          >
                            <Award size={14} />
                            <span>Hire</span>
                          </button>

                          {/* 3. REJECT */}
                          <button
                            type="button"
                            className="btn-action btn-action-reject"
                            onClick={() => openRejectModal(item)}
                            title="Reject application and provide reason"
                          >
                            <UserX size={14} />
                            <span>Reject</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Quick Internal Note */}
                    <div className="resume-quick-note">
                      <input
                        value={notes[item.id] ?? item.admin_notes ?? ""}
                        onChange={(e) => setNotes((cur) => ({ ...cur, [item.id]: e.target.value }))}
                        placeholder="Internal note…"
                        maxLength={500}
                      />
                      {noteChanged && (
                        <button
                          type="button"
                          className="btn-save-note"
                          onClick={() => saveQuickNote(item)}
                          disabled={busyId === item.id}
                        >
                          {busyId === item.id ? <RefreshCw size={12} className="resumes-spin" /> : <CheckCircle2 size={12} />}
                          <span>Save</span>
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* =========================================================================
          MODAL 1: REJECT APPLICATION (ASKS FOR REASON & SENDS NOTIFICATION)
          ========================================================================= */}
      {activeModal?.type === "reject" && (
        <div className="resumes-modal-backdrop" onClick={closeModal}>
          <div className="resumes-modal-card modal-reject" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-header-icon reject-icon">
                <UserX size={22} />
              </div>
              <div>
                <h3>Reject Application</h3>
                <p>Provide the rejection reason. An official notification will be sent to the candidate.</p>
              </div>
              <button type="button" className="modal-close-btn" onClick={closeModal} disabled={submittingAction}>
                <X size={18} />
              </button>
            </div>

            <div className="modal-candidate-strip">
              <div><strong>Candidate:</strong> {activeModal.resume.applicant_name}</div>
              {activeModal.resume.subject && (
                <div><strong>Subject:</strong> {activeModal.resume.subject}</div>
              )}
              <div><strong>Contact:</strong> {activeModal.resume.phone} · {activeModal.resume.email}</div>
            </div>

            <form onSubmit={handleActionSubmit} className="modal-form">
              <label className="modal-field">
                <span className="field-title">
                  Reason for Rejection <span className="req">*</span>
                </span>
                <textarea
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="e.g. Currently we do not have an open vacancy for this specific subject/grade. We will keep your CV for future openings."
                  rows={4}
                  required
                  disabled={submittingAction}
                />
              </label>

              {/* Quick Presets for Rejection */}
              <div className="quick-presets">
                <span className="presets-label">Quick Suggestions:</span>
                <button
                  type="button"
                  className="preset-btn"
                  onClick={() => setRejectionReason("Currently no open vacancy in this subject. We will preserve your CV for upcoming academic sessions.")}
                >
                  No Current Vacancy
                </button>
                <button
                  type="button"
                  className="preset-btn"
                  onClick={() => setRejectionReason("Looking for faculty with 3+ years of dedicated IIT-JEE Advanced coaching experience.")}
                >
                  JEE Experience Criteria
                </button>
                <button
                  type="button"
                  className="preset-btn"
                  onClick={() => setRejectionReason("The position has been fulfilled by an earlier candidate. Your profile is retained in our talent pool.")}
                >
                  Position Fulfilled
                </button>
              </div>

              <label className="modal-field">
                <span className="field-title">Internal Admin Note (Optional)</span>
                <input
                  type="text"
                  value={rejectNotes}
                  onChange={(e) => setRejectNotes(e.target.value)}
                  placeholder="Private note for institute team (not sent to applicant)"
                  disabled={submittingAction}
                />
              </label>

              <div className="modal-alert-box alert-reject">
                <ShieldCheck size={16} />
                <span>The applicant will receive this rejection update along with the specified reason via Email, SMS &amp; WhatsApp.</span>
              </div>

              <div className="modal-actions">
                <button type="button" className="modal-cancel-btn" onClick={closeModal} disabled={submittingAction}>
                  Cancel
                </button>
                <button type="submit" className="modal-submit-btn btn-danger" disabled={submittingAction}>
                  {submittingAction ? (
                    <>
                      <RefreshCw size={14} className="resumes-spin" />
                      <span>Sending Notification…</span>
                    </>
                  ) : (
                    <>
                      <UserX size={15} />
                      <span>Confirm Rejection &amp; Send</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =========================================================================
          MODAL 2: DEMO LECTURE INVITATION (DATE, TIME, TOPIC, VENUE, NOTIFICATION)
          ========================================================================= */}
      {activeModal?.type === "demo" && (
        <div className="resumes-modal-backdrop" onClick={closeModal}>
          <div className="resumes-modal-card modal-demo" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-header-icon demo-icon">
                <Presentation size={22} />
              </div>
              <div>
                <h3>Invite for Demo Lecture &amp; Interview</h3>
                <p>Specify the date, time, and guidelines. An official invitation letter will be sent.</p>
              </div>
              <button type="button" className="modal-close-btn" onClick={closeModal} disabled={submittingAction}>
                <X size={18} />
              </button>
            </div>

            <div className="modal-candidate-strip">
              <div><strong>Candidate:</strong> {activeModal.resume.applicant_name}</div>
              {activeModal.resume.subject && (
                <div><strong>Subject:</strong> {activeModal.resume.subject}</div>
              )}
              <div><strong>Contact:</strong> {activeModal.resume.phone} · {activeModal.resume.email}</div>
            </div>

            <form onSubmit={handleActionSubmit} className="modal-form">
              <div className="modal-row-grid">
                <label className="modal-field">
                  <span className="field-title">Demo Date <span className="req">*</span></span>
                  <input
                    type="date"
                    value={demoDate}
                    onChange={(e) => setDemoDate(e.target.value)}
                    required
                    disabled={submittingAction}
                  />
                </label>

                <label className="modal-field">
                  <span className="field-title">Demo Time <span className="req">*</span></span>
                  <input
                    type="text"
                    value={demoTime}
                    onChange={(e) => setDemoTime(e.target.value)}
                    placeholder="e.g. 11:30 AM"
                    required
                    disabled={submittingAction}
                  />
                </label>
              </div>

              <label className="modal-field">
                <span className="field-title">Topic / Subject for Demo</span>
                <input
                  type="text"
                  value={demoTopic}
                  onChange={(e) => setDemoTopic(e.target.value)}
                  placeholder="e.g. Physics - Mechanics (Class 11) or Chemistry - Organic Mechanisms"
                  disabled={submittingAction}
                />
              </label>

              <label className="modal-field">
                <span className="field-title">Venue / Mode</span>
                <input
                  type="text"
                  value={demoVenue}
                  onChange={(e) => setDemoVenue(e.target.value)}
                  placeholder="e.g. Y.K. Classes Main Campus, Palwal (Offline) or Google Meet link"
                  disabled={submittingAction}
                />
              </label>

              <label className="modal-field">
                <span className="field-title">Instructions / Documents to Bring</span>
                <textarea
                  value={demoInstructions}
                  onChange={(e) => setDemoInstructions(e.target.value)}
                  placeholder="e.g. Prepare a 20-30 minute board presentation. Carry original degree marksheets and ID proof."
                  rows={2}
                  disabled={submittingAction}
                />
              </label>

              <label className="modal-field">
                <span className="field-title">Internal Admin Note (Optional)</span>
                <input
                  type="text"
                  value={demoNotes}
                  onChange={(e) => setDemoNotes(e.target.value)}
                  placeholder="Private internal note"
                  disabled={submittingAction}
                />
              </label>

              <div className="modal-alert-box alert-demo">
                <CalendarCheck size={16} />
                <span>The candidate will receive an official invitation letter with this complete schedule via Email, SMS &amp; WhatsApp.</span>
              </div>

              <div className="modal-actions">
                <button type="button" className="modal-cancel-btn" onClick={closeModal} disabled={submittingAction}>
                  Cancel
                </button>
                <button type="submit" className="modal-submit-btn btn-demo" disabled={submittingAction}>
                  {submittingAction ? (
                    <>
                      <RefreshCw size={14} className="resumes-spin" />
                      <span>Sending Invitation…</span>
                    </>
                  ) : (
                    <>
                      <Presentation size={15} />
                      <span>Send Demo Invitation</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =========================================================================
          MODAL 3: HIRE CANDIDATE (SALARY, JOINING DATE, DESIGNATION, OFFER LETTER)
          ========================================================================= */}
      {activeModal?.type === "hire" && (
        <div className="resumes-modal-backdrop" onClick={closeModal}>
          <div className="resumes-modal-card modal-hire" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-header-icon hire-icon">
                <Award size={22} />
              </div>
              <div>
                <h3>Hire Candidate &amp; Send Offer Letter</h3>
                <p>Decide remuneration, date of joining, and role. A formal selection letter will be sent.</p>
              </div>
              <button type="button" className="modal-close-btn" onClick={closeModal} disabled={submittingAction}>
                <X size={18} />
              </button>
            </div>

            <div className="modal-candidate-strip">
              <div><strong>Candidate:</strong> {activeModal.resume.applicant_name}</div>
              {activeModal.resume.subject && (
                <div><strong>Subject:</strong> {activeModal.resume.subject}</div>
              )}
              <div><strong>Contact:</strong> {activeModal.resume.phone} · {activeModal.resume.email}</div>
            </div>

            <form onSubmit={handleActionSubmit} className="modal-form">
              <div className="modal-row-grid">
                <label className="modal-field">
                  <span className="field-title">Offered Remuneration / Salary <span className="req">*</span></span>
                  <input
                    type="text"
                    value={hireSalary}
                    onChange={(e) => setHireSalary(e.target.value)}
                    placeholder="e.g. ₹65,000 / month or ₹8.5 LPA"
                    required
                    disabled={submittingAction}
                  />
                </label>

                <label className="modal-field">
                  <span className="field-title">Date of Joining <span className="req">*</span></span>
                  <input
                    type="date"
                    value={hireJoiningDate}
                    onChange={(e) => setHireJoiningDate(e.target.value)}
                    required
                    disabled={submittingAction}
                  />
                </label>
              </div>

              <div className="modal-row-grid">
                <label className="modal-field">
                  <span className="field-title">Designation / Role</span>
                  <input
                    type="text"
                    value={hireDesignation}
                    onChange={(e) => setHireDesignation(e.target.value)}
                    placeholder="e.g. Senior IIT-JEE Physics Faculty"
                    disabled={submittingAction}
                  />
                </label>

                <label className="modal-field">
                  <span className="field-title">Reporting Venue / Time</span>
                  <input
                    type="text"
                    value={hireVenue}
                    onChange={(e) => setHireVenue(e.target.value)}
                    placeholder="e.g. Director's Office at 9:30 AM"
                    disabled={submittingAction}
                  />
                </label>
              </div>

              <label className="modal-field">
                <span className="field-title">Required Documents &amp; Instructions</span>
                <textarea
                  value={hireInstructions}
                  onChange={(e) => setHireInstructions(e.target.value)}
                  placeholder="e.g. Please bring original educational marksheets, Aadhaar card, PAN card, 2 passport photos, and bank account details."
                  rows={2}
                  disabled={submittingAction}
                />
              </label>

              <label className="modal-field">
                <span className="field-title">Internal Admin Note (Optional)</span>
                <input
                  type="text"
                  value={hireNotes}
                  onChange={(e) => setHireNotes(e.target.value)}
                  placeholder="Private internal note"
                  disabled={submittingAction}
                />
              </label>

              <div className="modal-alert-box alert-hire">
                <Sparkles size={16} />
                <span>The candidate will receive an official Job Offer &amp; Joining Letter with the specified salary and joining date via Email, SMS &amp; WhatsApp.</span>
              </div>

              <div className="modal-actions">
                <button type="button" className="modal-cancel-btn" onClick={closeModal} disabled={submittingAction}>
                  Cancel
                </button>
                <button type="submit" className="modal-submit-btn btn-hire" disabled={submittingAction}>
                  {submittingAction ? (
                    <>
                      <RefreshCw size={14} className="resumes-spin" />
                      <span>Sending Job Offer…</span>
                    </>
                  ) : (
                    <>
                      <Award size={15} />
                      <span>Confirm Hire &amp; Send Offer</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Footnote */}
      <p className="resumes-footnote">
        <ShieldCheck size={13} />
        All hiring decisions, rejection reasons, and candidate salary details are securely stored and encrypted for authorized administrators.
      </p>
    </section>
  );
}