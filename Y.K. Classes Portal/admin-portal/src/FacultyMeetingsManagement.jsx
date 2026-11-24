import { useCallback, useEffect, useState } from "react";
import { CalendarClock, CheckCircle2, Clock3, Plus, RefreshCw, Users, XCircle } from "lucide-react";
import "./FacultyMeetingsManagement.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const indiaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
const timeText = (value) => { const [h,m] = String(value || "").slice(0,5).split(":").map(Number); return Number.isFinite(h) ? new Date(2000,0,1,h,m||0).toLocaleTimeString("en-IN",{hour:"numeric",minute:"2-digit"}) : value; };
async function api(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, { ...options, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(options.headers || {}) }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Request failed.");
  return result;
}

export default function FacultyMeetingsManagement({ accessToken, showNotice }) {
  const [teachers, setTeachers] = useState([]);
  const [meetings, setMeetings] = useState([]);
  const [teacherIds, setTeacherIds] = useState([]);
  const [form, setForm] = useState({ meetingDate: indiaToday(), startsAt: "15:00", endsAt: "16:00", agenda: "" });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [teacherData, meetingData] = await Promise.all([api("/api/admin/teachers", accessToken), api("/api/admin/meetings", accessToken)]);
      setTeachers((teacherData.teachers || []).filter((item) => item.is_active));
      setMeetings(meetingData.meetings || []);
    } catch (e) { showNotice(e.message, "error"); }
    finally { setLoading(false); }
  }, [accessToken, showNotice]);
  useEffect(() => { refresh(); }, [refresh]);

  const toggleTeacher = (id) => setTeacherIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  const submit = async (event) => {
    event.preventDefault();
    if (!teacherIds.length) { showNotice("Select at least one faculty member.", "error"); return; }
    const names = teachers.filter((item) => teacherIds.includes(item.user_id)).map((item) => item.profile?.full_name || item.employee_code).join(", ");
    if (!window.confirm(`Publish this faculty meeting?\n\n${form.meetingDate} · ${form.startsAt}–${form.endsAt}\nFaculty: ${names}\n\nSelected teachers will receive in-app and email notifications. SMS/WhatsApp require provider setup.`)) return;
    setSaving(true);
    try {
      const result = await api("/api/admin/meetings", accessToken, { method: "POST", body: { ...form, teacherIds } });
      showNotice(result.message, "success"); setTeacherIds([]); setForm((current) => ({ ...current, agenda: "" })); await refresh();
    } catch (e) { showNotice(e.message, "error"); }
    finally { setSaving(false); }
  };

  const cancelMeeting = async (meeting) => {
    if (!window.confirm("Cancel this meeting? It will remain in Admin history.")) return;
    setBusyId(meeting.id);
    try { const result = await api(`/api/admin/meetings/${meeting.id}/status`, accessToken, { method: "PATCH", body: { status: "cancelled" } }); showNotice(result.message, "success"); await refresh(); }
    catch (e) { showNotice(e.message, "error"); }
    finally { setBusyId(""); }
  };

  const visibleMeetings = meetings.filter((item) => statusFilter === "all" || item.status === statusFilter);
  return <section className="faculty-meetings-page"><div className="faculty-meetings-heading"><div><span className="faculty-meetings-kicker">PEOPLE / FACULTY CALENDAR</span><h2>Assign a Meeting</h2><p>Schedule a meeting with selected faculty. Past meetings remain in Admin history.</p></div><button type="button" onClick={refresh} disabled={loading}><RefreshCw size={15} /> Refresh</button></div>
    <section className="faculty-meeting-panel"><header><div><h3><Plus size={17} /> Create faculty meeting</h3><p>Select date, timing, agenda and the teachers who must attend.</p></div><span><Users size={14} /> {teacherIds.length} selected</span></header>
      <form className="faculty-meeting-form" onSubmit={submit}><label>Meeting date<input type="date" min={indiaToday()} value={form.meetingDate} onChange={(e) => setForm((c) => ({ ...c, meetingDate: e.target.value }))} required /></label><label>Start time<input type="time" value={form.startsAt} onChange={(e) => setForm((c) => ({ ...c, startsAt: e.target.value }))} required /></label><label>End time<input type="time" value={form.endsAt} onChange={(e) => setForm((c) => ({ ...c, endsAt: e.target.value }))} required /></label><label className="faculty-meeting-agenda">Agenda / discussion points<textarea value={form.agenda} onChange={(e) => setForm((c) => ({ ...c, agenda: e.target.value }))} rows={3} minLength={10} maxLength={2000} placeholder="Write the purpose and key discussion points…" required /></label><div className="faculty-meeting-teachers"><strong>Select faculty</strong>{teachers.length ? <div>{teachers.map((teacher) => <label key={teacher.user_id}><input type="checkbox" checked={teacherIds.includes(teacher.user_id)} onChange={() => toggleTeacher(teacher.user_id)} /><span><b>{teacher.profile?.full_name || "Faculty"}</b><small>{teacher.employee_code} · {(teacher.subjects || []).join(", ")}</small></span></label>)}</div> : <p>No active faculty accounts found. Add faculty first.</p>}</div><footer><span>In-app and email notifications will be queued after confirmation.</span><button type="submit" disabled={saving || !teachers.length || !teacherIds.length}>{saving ? <RefreshCw size={15} className="meeting-spin" /> : <CalendarClock size={15} />} {saving ? "Publishing…" : "Confirm & publish meeting"}</button></footer></form>
    </section>
    <section className="faculty-meeting-panel"><header><div><h3><Clock3 size={17} /> Meeting history</h3><p>Scheduled, completed and cancelled meetings.</p></div><label className="meeting-filter">Status<select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}><option value="all">All meetings</option><option value="scheduled">Scheduled</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option></select></label></header>{loading ? <div className="meeting-empty">Loading meetings…</div> : !visibleMeetings.length ? <div className="meeting-empty">No meetings in this view.</div> : <div className="faculty-meeting-list">{visibleMeetings.map((meeting) => <article key={meeting.id}><div className="meeting-date-block"><strong>{new Date(`${meeting.meeting_date}T00:00:00`).toLocaleDateString("en-IN",{day:"2-digit",month:"short"})}</strong><small>{new Date(`${meeting.meeting_date}T00:00:00`).toLocaleDateString("en-IN",{year:"numeric"})}</small></div><div className="meeting-info"><strong>{timeText(meeting.starts_at)} – {timeText(meeting.ends_at)}</strong><p>{meeting.agenda}</p><small><Users size={12} /> {(meeting.attendees || []).map((item) => item.teacherName).join(", ") || "No attendees"}</small></div><div className="meeting-actions"><span className={`meeting-status ${meeting.status}`}>{meeting.status}</span>{meeting.status === "scheduled" ? <button type="button" disabled={busyId === meeting.id} onClick={() => cancelMeeting(meeting)}><XCircle size={14} /> Cancel</button> : meeting.status === "completed" ? <span className="meeting-completed"><CheckCircle2 size={14} /> In history</span> : null}</div></article>)}</div>}</section>
    <p className="faculty-meeting-note">Meetings automatically move to Completed after their end time. They disappear from the Staff Portal's active list but remain available in this Admin history.</p>
  </section>;
}
