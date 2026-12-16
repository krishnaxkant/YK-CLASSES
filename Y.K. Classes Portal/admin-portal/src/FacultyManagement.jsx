import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Mail,
  Phone,
  Plus,
  RefreshCw,
  ShieldCheck,
  UserRound,
  UserX,
  X,
} from "lucide-react";
import "./FacultyManagement.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");

async function api(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Request failed.");
  return result;
}

export default function FacultyManagement({ accessToken, showNotice }) {
  const [teachers, setTeachers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [form, setForm] = useState({ fullName: "", email: "", password: "", mobile: "", subjects: "" });
  const [showInitialPassword, setShowInitialPassword] = useState(false);
  const [createdCredentials, setCreatedCredentials] = useState(null);
  const [copied, setCopied] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api("/api/admin/teachers", accessToken);
      setTeachers(result.teachers || []);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setLoading(false);
    }
  }, [accessToken, showNotice]);

  useEffect(() => { refresh(); }, [refresh]);

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const result = await api("/api/admin/teachers", accessToken, {
        method: "POST",
        body: {
          ...form,
          subjects: form.subjects.split(",").map((item) => item.trim()).filter(Boolean),
        },
      });

      const portalUrl = result.credentials?.portalLoginUrl || "https://portal.ykclasses.in";
      const employeeCode = result.teacher?.employeeCode || "Created";

      setCreatedCredentials({
        fullName: form.fullName,
        email: form.email,
        password: form.password,
        mobile: form.mobile,
        employeeCode,
        portalLoginUrl: portalUrl,
      });

      showNotice?.(result.message || `Faculty account created! Credentials sent to ${form.email}.`, "success");
      setForm({ fullName: "", email: "", password: "", mobile: "", subjects: "" });
      await refresh();
    } catch (error) {
      showNotice?.(error.message || "Could not create faculty account.", "error");
    } finally {
      setSaving(false);
    }
  };

  const copyCredentials = () => {
    if (!createdCredentials) return;
    const text = `Y.K. Classes Staff Portal Login Credentials\n• Staff Portal: ${createdCredentials.portalLoginUrl}\n• Login Email: ${createdCredentials.email}\n• Password: ${createdCredentials.password}\n• Employee Code: ${createdCredentials.employeeCode}`;
    navigator.clipboard?.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const toggleActive = async (teacher) => {
    const next = !teacher.is_active;
    if (
      !window.confirm(
        next
          ? `Reactivate ${teacher.profile?.full_name || "this faculty account"}?`
          : `Deactivate ${teacher.profile?.full_name || "this faculty account"}? They will no longer be able to access the Staff Portal. Historical attendance and records will be preserved.`
      )
    )
      return;
    setBusyId(teacher.user_id);
    try {
      const result = await api(`/api/admin/teachers/${teacher.user_id}/active`, accessToken, {
        method: "PATCH",
        body: { isActive: next },
      });
      showNotice(result.message, "success");
      await refresh();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setBusyId("");
    }
  };

  return (
    <section className="faculty-page">
      {/* Heading */}
      <div className="faculty-heading">
        <div>
          <span className="faculty-kicker">PEOPLE / TEACHING TEAM</span>
          <h2>Faculty Management</h2>
          <p>Create secure Staff Portal accounts, assign subjects, and manage active faculty members.</p>
        </div>
        <button type="button" className="faculty-refresh" onClick={refresh} disabled={loading}>
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      {/* Stats */}
      <div className="faculty-stats">
        <article>
          <span>Total faculty</span>
          <strong>{teachers.length}</strong>
        </article>
        <article>
          <span>Active faculty</span>
          <strong>{teachers.filter((item) => item.is_active).length}</strong>
        </article>
        <article>
          <span>Inactive accounts</span>
          <strong>{teachers.filter((item) => !item.is_active).length}</strong>
        </article>
      </div>

      {/* Credentials Dispatched Success Banner */}
      {createdCredentials && (
        <section className="faculty-credentials-card" role="status">
          <div className="credentials-head">
            <div className="credentials-title">
              <CheckCircle2 size={20} className="icon-success" />
              <div>
                <h4>Faculty Account Activated &amp; Credentials Dispatched!</h4>
                <p>Login credentials have been officially delivered to the faculty member via Email, SMS &amp; WhatsApp.</p>
              </div>
            </div>
            <button
              type="button"
              className="credentials-close-btn"
              onClick={() => setCreatedCredentials(null)}
              title="Dismiss"
            >
              <X size={16} />
            </button>
          </div>

          <div className="credentials-body">
            <div className="cred-item">
              <span className="cred-label">Faculty Member</span>
              <strong className="cred-val">{createdCredentials.fullName}</strong>
            </div>
            <div className="cred-item">
              <span className="cred-label">Staff Portal Login URL</span>
              <a href={createdCredentials.portalLoginUrl} target="_blank" rel="noreferrer" className="cred-link">
                {createdCredentials.portalLoginUrl} <ExternalLink size={12} />
              </a>
            </div>
            <div className="cred-item">
              <span className="cred-label">Login Email</span>
              <code className="cred-code">{createdCredentials.email}</code>
            </div>
            <div className="cred-item">
              <span className="cred-label">Assigned Password</span>
              <code className="cred-code password-highlight">{createdCredentials.password}</code>
            </div>
            <div className="cred-item">
              <span className="cred-label">Employee Code</span>
              <strong className="cred-val code-val">{createdCredentials.employeeCode}</strong>
            </div>
          </div>

          <div className="credentials-foot">
            <button type="button" className="btn-copy-creds" onClick={copyCredentials}>
              {copied ? <CheckCircle2 size={14} /> : <Copy size={14} />}
              <span>{copied ? "Copied to Clipboard!" : "Copy Login Credentials"}</span>
            </button>
            <span className="credentials-note">
              <ShieldCheck size={14} /> Password is encrypted in Supabase Auth. Faculty can change it after initial login.
            </span>
          </div>
        </section>
      )}

      {/* Add Faculty Form */}
      <section className="faculty-panel">
        <header>
          <div>
            <h3><Plus size={17} /> Add faculty member</h3>
            <p>Enter faculty details and password. Login credentials will be automatically sent to the teacher.</p>
          </div>
          <span><ShieldCheck size={15} /> Automated Credentials Notification</span>
        </header>

        <form className="faculty-form" onSubmit={submit}>
          <label>
            Full name
            <input
              value={form.fullName}
              onChange={(e) => setForm({ ...form, fullName: e.target.value })}
              placeholder="e.g. Dr. Rajesh Sharma"
              required
            />
          </label>

          <label>
            Email address
            <input
              type="email"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              placeholder="faculty@example.com"
              required
            />
          </label>

          <label>
            Initial password
            <div className="password-input-wrap">
              <input
                type={showInitialPassword ? "text" : "password"}
                minLength={8}
                autoComplete="new-password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                placeholder="Set initial password (min 8 characters)"
                required
              />
              <button
                type="button"
                className="password-eye-btn"
                onClick={() => setShowInitialPassword((prev) => !prev)}
                aria-label={showInitialPassword ? "Hide password" : "Show password"}
                title={showInitialPassword ? "Hide password" : "Show password"}
              >
                {showInitialPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </label>

          <label>
            Mobile number (WhatsApp / SMS)
            <input
              type="tel"
              value={form.mobile}
              onChange={(e) => setForm({ ...form, mobile: e.target.value })}
              placeholder="+91 98765 43210"
              required
            />
          </label>

          <label className="faculty-subject-field">
            Assigned subjects
            <input
              value={form.subjects}
              onChange={(e) => setForm({ ...form, subjects: e.target.value })}
              placeholder="e.g. Mathematics, IIT-JEE Physics, Chemistry"
              required
            />
            <small>Separate multiple subjects with commas. Detailed class timetables are configured in Class Assignments.</small>
          </label>

          <div className="faculty-form-actions">
            <button type="submit" disabled={saving}>
              {saving ? <RefreshCw size={15} className="faculty-spin" /> : <Plus size={15} />}
              {saving ? "Creating & Sending Credentials…" : "Create Faculty Account & Send Credentials"}
            </button>
          </div>
        </form>
      </section>

      {/* Faculty Directory */}
      <section className="faculty-panel">
        <header>
          <div>
            <h3><UserRound size={17} /> Faculty directory</h3>
            <p>{teachers.length} faculty record(s)</p>
          </div>
        </header>

        {loading ? (
          <div className="faculty-empty">Loading faculty…</div>
        ) : !teachers.length ? (
          <div className="faculty-empty">No faculty members have been added yet.</div>
        ) : (
          <div className="faculty-list">
            {teachers.map((teacher) => (
              <article key={teacher.user_id}>
                <div className="faculty-avatar">
                  {(teacher.profile?.full_name || "F").slice(0, 1).toUpperCase()}
                </div>
                <div className="faculty-info">
                  <strong>{teacher.profile?.full_name || "Faculty"}</strong>
                  <small>{teacher.employee_code} · {teacher.contact?.contact_email || "Email unavailable"}</small>
                  <small>{teacher.contact?.mobile || "Mobile unavailable"}</small>
                  <div className="faculty-subjects">
                    {(teacher.subjects || []).map((subject) => (
                      <span key={subject}><BookOpen size={12} /> {subject}</span>
                    ))}
                  </div>
                </div>
                <div className="faculty-actions">
                  <span className={`faculty-status ${teacher.is_active ? "is-active" : "is-inactive"}`}>
                    {teacher.is_active ? "Active" : "Inactive"}
                  </span>
                  <button
                    type="button"
                    className={teacher.is_active ? "faculty-deactivate" : "faculty-reactivate"}
                    disabled={busyId === teacher.user_id}
                    onClick={() => toggleActive(teacher)}
                  >
                    {teacher.is_active ? (
                      <><UserX size={14} /> Deactivate</>
                    ) : (
                      <><ShieldCheck size={14} /> Reactivate</>
                    )}
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <p className="faculty-preserve-note">
        <ShieldCheck size={15} /> Faculty accounts are deactivated, not physically deleted, so historical attendance, assignments and audit records remain securely linked to the original teacher.
      </p>
    </section>
  );
}