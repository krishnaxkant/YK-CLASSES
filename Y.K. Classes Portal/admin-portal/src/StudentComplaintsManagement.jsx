import { useCallback, useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, RefreshCw, Send, ShieldCheck } from "lucide-react";
import "./StudentComplaintsManagement.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
async function api(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, { ...options, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(options.headers || {}) }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Request failed.");
  return result;
}

export default function StudentComplaintsManagement({ accessToken, showNotice }) {
  const [complaints, setComplaints] = useState([]);
  const [status, setStatus] = useState("pending");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [drafts, setDrafts] = useState({});
  const refresh = useCallback(async () => {
    setLoading(true);
    try { const result = await api(`/api/admin/complaints?status=${status}`, accessToken); setComplaints(result.complaints || []); setDrafts((current) => { const next = { ...current }; for (const item of result.complaints || []) if (!next[item.id]) next[item.id] = { status: item.status, adminNote: item.admin_note || "" }; return next; }); }
    catch (e) { showNotice(e.message, "error"); }
    finally { setLoading(false); }
  }, [accessToken, status, showNotice]);
  useEffect(() => { refresh(); }, [refresh]);

  const updateComplaint = async (complaint) => {
    const draft = drafts[complaint.id] || { status: complaint.status, adminNote: complaint.admin_note || "" };
    if (!window.confirm(`Update ${complaint.studentName}'s complaint “${complaint.subject}” to ${draft.status.replaceAll("_", " ")}? The student will receive an in-app status notification.`)) return;
    setBusyId(complaint.id);
    try { const result = await api(`/api/admin/complaints/${complaint.id}`, accessToken, { method: "PATCH", body: draft }); showNotice(result.message, "success"); await refresh(); }
    catch (e) { showNotice(e.message, "error"); }
    finally { setBusyId(""); }
  };

  return <section className="student-complaints-admin"><div className="student-complaints-heading"><div><span className="admin-inbox-kicker">STUDENT SUPPORT / INBOX</span><h2>Student Complaints</h2><p>Review issues raised by students and update their resolution status.</p></div><button type="button" onClick={refresh} disabled={loading}><RefreshCw size={15} /> Refresh</button></div><div className="student-complaints-filter"><label>Status<select value={status} onChange={(e) => setStatus(e.target.value)}><option value="pending">Pending</option><option value="in_progress">In progress</option><option value="resolved">Resolved</option><option value="rejected">Rejected</option></select></label><span>{complaints.length} complaint(s)</span></div>{loading ? <div className="student-complaint-empty">Loading complaints…</div> : !complaints.length ? <div className="student-complaint-empty">No complaints in this status.</div> : <div className="student-complaint-admin-list">{complaints.map((item) => { const draft = drafts[item.id] || { status: item.status, adminNote: item.admin_note || "" }; return <article key={item.id}><header><div><strong>{item.subject}</strong><small>{item.studentName} · {item.rollNumber} · {item.course_label}</small></div><span className={`complaint-admin-status ${item.status}`}>{item.status.replaceAll("_", " ")}</span></header><div className="complaint-admin-meta"><span>{item.category.replaceAll("_", " ")}</span><span>Submitted {new Date(item.created_at).toLocaleString("en-IN")}</span></div><p>{item.description}</p><div className="complaint-admin-update"><label>Update status<select value={draft.status} onChange={(e) => setDrafts((current) => ({ ...current, [item.id]: { ...draft, status: e.target.value } }))}><option value="pending">Pending</option><option value="in_progress">In progress</option><option value="resolved">Resolved</option><option value="rejected">Rejected</option></select></label><label>Admin note<textarea value={draft.adminNote} onChange={(e) => setDrafts((current) => ({ ...current, [item.id]: { ...draft, adminNote: e.target.value } }))} rows={2} maxLength={1000} placeholder="Optional response or resolution note" /></label><button type="button" disabled={busyId === item.id} onClick={() => updateComplaint(item)}><Send size={14} /> {busyId === item.id ? "Saving…" : "Save update"}</button></div></article>; })}</div>}<p className="student-complaint-note"><ShieldCheck size={15} /> Students receive an in-app notification whenever Admin updates their complaint status.</p></section>;
}
