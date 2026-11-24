import { useEffect, useState } from "react";
import { ClipboardCheck, RefreshCw, History } from "lucide-react";
import "./AttendanceAudit.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");

export default function AttendanceAudit({ accessToken }) {
  const [sessions, setSessions] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [audit, setAudit] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadSessions = async () => {
    setLoading(true); setError("");
    try {
      const response = await fetch(`${API_BASE}/api/admin/attendance-sessions`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) throw new Error(result.message || "Could not load attendance sessions.");
      setSessions(result.sessions || []);
      if (!selectedId && result.sessions?.length) setSelectedId(result.sessions[0].id);
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  };

  const loadAudit = async (sessionId) => {
    if (!sessionId) { setAudit([]); return; }
    try {
      const response = await fetch(`${API_BASE}/api/admin/attendance-sessions/${sessionId}/audit`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) throw new Error(result.message || "Could not load attendance history.");
      setAudit(result.audit || []);
    } catch (e) { setError(e.message); }
  };

  useEffect(() => { void loadSessions(); }, [accessToken]);
  useEffect(() => { void loadAudit(selectedId); }, [selectedId, accessToken]);

  const selected = sessions.find((item) => item.id === selectedId);
  return <section className="attendance-audit">
    <header><div><span>ATTENDANCE MANAGEMENT</span><h1>Attendance correction history</h1><p>Review original submissions and every subsequent Present / Absent correction.</p></div><button onClick={() => { void loadSessions(); if (selectedId) void loadAudit(selectedId); }}><RefreshCw size={15}/> Refresh</button></header>
    {error ? <div className="attendance-audit-error">{error}</div> : null}
    <label className="attendance-audit-select">Attendance session<select value={selectedId} onChange={(e) => setSelectedId(e.target.value)}><option value="">Select a session</option>{sessions.map((item) => <option key={item.id} value={item.id}>{item.class_date} · {item.subject} · {item.batch?.batch_name || "Batch"}</option>)}</select></label>
    {loading ? <div className="attendance-audit-empty">Loading sessions…</div> : !sessions.length ? <div className="attendance-audit-empty"><ClipboardCheck size={28}/><strong>No attendance sessions found</strong></div> : selected ? <><div className="attendance-audit-session"><strong>{selected.subject}</strong><span>{selected.class_date} · {selected.batch?.batch_name || "Batch"} · {String(selected.starts_at || "").slice(0,5)}–{String(selected.ends_at || "").slice(0,5)}</span></div><div className="attendance-audit-list">{audit.length ? audit.map((item) => <article key={item.id}><div className="attendance-audit-icon"><History size={17}/></div><div><strong>{item.change_type === "submitted" ? "Attendance submitted" : "Attendance corrected"}</strong><p>{item.previous_status ? `${item.previous_status.toUpperCase()} → ` : ""}{item.new_status.toUpperCase()}</p><small>Student ID: {item.student_id}</small><small>By {item.changed_by_name} · {new Date(item.changed_at).toLocaleString("en-IN")}</small></div></article>) : <div className="attendance-audit-empty">No audit entries for this session.</div>}</div></> : null}
  </section>;
}
