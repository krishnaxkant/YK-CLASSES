import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarClock,
  Clock3,
  Plus,
  RefreshCw,
  ShieldCheck,
  UserRound,
  MapPin,
  CheckCircle2,
  AlertCircle,
  Radio,
  Building2,
  CalendarDays,
  Sparkles
} from "lucide-react";
import "./ClassAssignments.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

async function api(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Request failed.");
  return result;
}

function getClassStatus(entry, targetDateStr, now) {
  const todayStr = today();
  if (targetDateStr > todayStr) return "upcoming";
  if (targetDateStr < todayStr) return "over";

  const istTimeParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "numeric",
    minute: "numeric",
    second: "numeric"
  }).formatToParts(now);
  const curH = parseInt(istTimeParts.find((p) => p.type === "hour")?.value || "0", 10);
  const curM = parseInt(istTimeParts.find((p) => p.type === "minute")?.value || "0", 10);
  const curMins = curH * 60 + curM;

  const [startH, startM] = String(entry.starts_at).split(":").map(Number);
  const [endH, endM] = String(entry.ends_at).split(":").map(Number);
  const startMins = startH * 60 + startM;
  const endMins = endH * 60 + endM;

  if (curMins < startMins) {
    return "upcoming";
  } else if (curMins >= startMins && curMins <= endMins) {
    return "live";
  } else {
    return "over";
  }
}

export default function ClassAssignments({ accessToken, showNotice }) {
  const [catalog, setCatalog] = useState({
    teachers: [],
    batches: [],
    floors: ["Ground Floor", "1st Floor", "2nd Floor", "3rd Floor"],
    rooms: ["Room 101", "Room 102", "Room 103", "Room 201", "Room 202", "Lab 1", "Smart Classroom"]
  });
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState("");

  // Filter states
  const [viewDate, setViewDate] = useState(today());
  const [selectedBatchFilter, setSelectedBatchFilter] = useState("");
  const [nowTime, setNowTime] = useState(new Date());

  // Form states strictly adhering to user requirements:
  // Faculty member, Subject, Class Batch, Select Date, Class Start Time, Class End Time, Floor, Class Room
  const [form, setForm] = useState({
    teacherId: "",
    subject: "",
    batchId: "",
    date: today(),
    startsAt: "16:00",
    endsAt: "17:00",
    floor: "1st Floor",
    room: "Room 101"
  });

  // Keep live time ticking every 10 seconds for real-time Upcoming -> Live -> Over transitions
  useEffect(() => {
    const timer = setInterval(() => setNowTime(new Date()), 10000);
    return () => clearInterval(timer);
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [catalogData, entryData] = await Promise.all([
        api("/api/admin/class-assignments/catalog", accessToken),
        api("/api/admin/class-assignments", accessToken)
      ]);
      setCatalog({
        teachers: catalogData.teachers || [],
        batches: catalogData.batches || [],
        floors: catalogData.floors || ["Ground Floor", "1st Floor", "2nd Floor", "3rd Floor"],
        rooms: catalogData.rooms || ["Room 101", "Room 102", "Room 103", "Room 201", "Room 202", "Lab 1", "Smart Classroom"]
      });
      setEntries(entryData.entries || []);
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setLoading(false);
    }
  }, [accessToken, showNotice]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const selectedTeacher = catalog.teachers.find((item) => item.user_id === form.teacherId);
  const teacherSubjects = selectedTeacher?.subjects || [];
  const activeBatches = catalog.batches.filter((item) => item.course);
  const selectedBatch = activeBatches.find((item) => item.id === form.batchId);

  // Auto-select first subject when teacher changes
  useEffect(() => {
    if (selectedTeacher && !teacherSubjects.includes(form.subject)) {
      setForm((current) => ({ ...current, subject: teacherSubjects[0] || "" }));
    }
  }, [form.teacherId, teacherSubjects, form.subject, selectedTeacher]);

  const submit = async (event) => {
    event.preventDefault();
    if (saving) return;

    if (!form.teacherId) return showNotice("Please select a faculty member.", "error");
    if (!form.subject) return showNotice("Please select a subject.", "error");
    if (!form.batchId) return showNotice("Please select a class batch.", "error");
    if (!form.date) return showNotice("Please select a class date.", "error");
    if (!form.startsAt) return showNotice("Please enter class start time.", "error");
    if (!form.endsAt) return showNotice("Please enter class end time.", "error");
    if (form.endsAt <= form.startsAt) return showNotice("Class end time must be later than start time.", "error");

    const teacherName = selectedTeacher?.fullName || "Faculty Member";
    const batchTitle = selectedBatch
      ? `${selectedBatch.course?.class_code} · ${selectedBatch.course?.course_name} (${selectedBatch.batch_name})`
      : "Selected Batch";
    const venue = [form.floor, form.room].filter(Boolean).join(" · ");

    const confirmed = window.confirm(
      `Confirm and arrange this class?\n\n• Faculty: ${teacherName}\n• Subject: ${form.subject}\n• Batch: ${batchTitle}\n• Date: ${form.date}\n• Time: ${form.startsAt} – ${form.endsAt}\n• Venue: ${venue || "Unassigned"}\n\nAn instant notification will be delivered immediately to ${teacherName} via Email, SMS & WhatsApp. In addition, an automated 5-minute pre-class reminder will be sent before start time.`
    );
    if (!confirmed) return;

    setSaving(true);
    try {
      const roomLabel = venue;
      const result = await api("/api/admin/class-assignments", accessToken, {
        method: "POST",
        body: {
          teacherId: form.teacherId,
          batchId: form.batchId,
          subject: form.subject,
          date: form.date,
          startsAt: form.startsAt,
          endsAt: form.endsAt,
          floor: form.floor,
          room: form.room,
          roomLabel
        }
      });
      showNotice(result.message || "Class arranged successfully and faculty notified.", "success");
      // Set the schedule view date to match the arranged class date
      setViewDate(form.date);
      if (form.batchId) setSelectedBatchFilter(form.batchId);
      await refresh();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (entry) => {
    if (
      !window.confirm(
        `Deactivate / cancel this assigned class (${entry.subject} · ${String(entry.starts_at).slice(0, 5)})?`
      )
    )
      return;
    setBusyId(entry.id);
    try {
      const result = await api(`/api/admin/class-assignments/${entry.id}/active`, accessToken, {
        method: "PATCH",
        body: { isActive: false }
      });
      showNotice(result.message, "success");
      await refresh();
    } catch (error) {
      showNotice(error.message, "error");
    } finally {
      setBusyId("");
    }
  };

  // Determine weekday of viewDate (0 = Sun, 1 = Mon ... 6 = Sat)
  const viewWeekday = useMemo(() => {
    const d = new Date(`${viewDate}T00:00:00Z`);
    return d.getUTCDay();
  }, [viewDate]);

  // Filter classes assigned for viewDate and selectedBatchFilter
  const classesForViewDate = useMemo(() => {
    return entries
      .filter((entry) => {
        if (entry.day_of_week !== viewWeekday) return false;
        if (entry.valid_from && entry.valid_from > viewDate) return false;
        if (entry.valid_until && entry.valid_until < viewDate) return false;
        if (selectedBatchFilter && entry.batch_id !== selectedBatchFilter) return false;
        return true;
      })
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
  }, [entries, viewWeekday, viewDate, selectedBatchFilter]);

  const liveClassesCount = useMemo(() => {
    return classesForViewDate.filter((e) => e.is_active && getClassStatus(e, viewDate, nowTime) === "live").length;
  }, [classesForViewDate, viewDate, nowTime]);

  const upcomingClassesCount = useMemo(() => {
    return classesForViewDate.filter((e) => e.is_active && getClassStatus(e, viewDate, nowTime) === "upcoming").length;
  }, [classesForViewDate, viewDate, nowTime]);

  const overClassesCount = useMemo(() => {
    return classesForViewDate.filter((e) => e.is_active && getClassStatus(e, viewDate, nowTime) === "over").length;
  }, [classesForViewDate, viewDate, nowTime]);

  const activeBatchObj = activeBatches.find((b) => b.id === selectedBatchFilter);

  return (
    <section className="class-assignments-page">
      {/* Header */}
      <div className="class-assignments-heading">
        <div>
          <span className="class-assignments-kicker">DAILY ACADEMIC SCHEDULER</span>
          <h2>Class Assignments &amp; Batch Timetable</h2>
          <p>
            Arrange daily faculty classes with instant alerts &amp; 5-minute pre-class reminders.
          </p>
        </div>
        <button type="button" className="refresh-btn" onClick={refresh} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} /> Refresh Schedules
        </button>
      </div>

      {/* Panel 1: Create / Arrange Class Form */}
      <section className="class-assignment-panel">
        <header>
          <div>
            <h3>
              <Plus size={18} /> Arrange Daily Faculty Class
            </h3>
            <p>
              Faculty member, subject, batch, date, time &amp; classroom venue. Faculty receives immediate SMS, WhatsApp &amp; Email.
            </p>
          </div>
          <span className="badge-conflict">
            <ShieldCheck size={14} /> Collision Protected
          </span>
        </header>

        <form className="class-assignment-form" onSubmit={submit}>
          {/* 1. Faculty Member */}
          <label>
            <span className="field-title">
              Faculty Member <span className="req">*</span>
            </span>
            <select
              required
              value={form.teacherId}
              onChange={(e) => setForm((c) => ({ ...c, teacherId: e.target.value, subject: "" }))}
            >
              <option value="">Select active faculty member</option>
              {catalog.teachers.map((item) => (
                <option key={item.user_id} value={item.user_id}>
                  {item.fullName} · {item.employee_code}
                </option>
              ))}
            </select>
          </label>

          {/* 2. Subject */}
          <label>
            <span className="field-title">
              Subject <span className="req">*</span>
            </span>
            <select
              required
              value={form.subject}
              onChange={(e) => setForm((c) => ({ ...c, subject: e.target.value }))}
              disabled={!teacherSubjects.length}
            >
              <option value="">
                {form.teacherId
                  ? teacherSubjects.length
                    ? "Select teaching subject"
                    : "No subjects assigned to this faculty"
                  : "First select a faculty member"}
              </option>
              {teacherSubjects.map((subject) => (
                <option key={subject} value={subject}>
                  {subject}
                </option>
              ))}
            </select>
          </label>

          {/* 3. Class / Batch */}
          <label>
            <span className="field-title">
              Class Batch <span className="req">*</span>
            </span>
            <select
              required
              value={form.batchId}
              onChange={(e) => setForm((c) => ({ ...c, batchId: e.target.value }))}
            >
              <option value="">Select target class batch</option>
              {activeBatches.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.course?.class_code} · {item.course?.course_name} · {item.batch_name} ({item.batch_type})
                </option>
              ))}
            </select>
          </label>

          {/* 4. Select Date */}
          <label>
            <span className="field-title">
              Select Date <span className="req">*</span>
            </span>
            <input
              type="date"
              required
              value={form.date}
              onChange={(e) => setForm((c) => ({ ...c, date: e.target.value }))}
            />
          </label>

          {/* 5. Class Start Time */}
          <label>
            <span className="field-title">
              Class Start Time <span className="req">*</span>
            </span>
            <input
              type="time"
              required
              value={form.startsAt}
              onChange={(e) => setForm((c) => ({ ...c, startsAt: e.target.value }))}
            />
          </label>

          {/* 6. Class End Time */}
          <label>
            <span className="field-title">
              Class End Time <span className="req">*</span>
            </span>
            <input
              type="time"
              required
              value={form.endsAt}
              onChange={(e) => setForm((c) => ({ ...c, endsAt: e.target.value }))}
            />
          </label>

          {/* 7. Floor */}
          <label>
            <span className="field-title">Floor</span>
            <input
              type="text"
              list="floors-list"
              value={form.floor}
              onChange={(e) => setForm((c) => ({ ...c, floor: e.target.value }))}
              placeholder="e.g. 1st Floor"
            />
            <datalist id="floors-list">
              {catalog.floors.map((fl) => (
                <option key={fl} value={fl} />
              ))}
            </datalist>
          </label>

          {/* 8. Class Room */}
          <label>
            <span className="field-title">Class Room</span>
            <input
              type="text"
              list="rooms-list"
              value={form.room}
              onChange={(e) => setForm((c) => ({ ...c, room: e.target.value }))}
              placeholder="e.g. Room 101"
            />
            <datalist id="rooms-list">
              {catalog.rooms.map((rm) => (
                <option key={rm} value={rm} />
              ))}
            </datalist>
          </label>

          {/* Submit Action */}
          <div className="class-assignment-form-actions">
            <div className="form-summary-chip">
              <Sparkles size={14} />
              <span>
                {selectedTeacher ? selectedTeacher.fullName : "Choose faculty"} ·{" "}
                {form.subject || "Subject"} ·{" "}
                {selectedBatch ? selectedBatch.batch_name : "Batch"} ·{" "}
                {form.startsAt}–{form.endsAt}
              </span>
            </div>

            <button
              type="submit"
              className="submit-schedule-btn"
              disabled={saving || !form.teacherId || !form.batchId || !form.subject || !form.date}
            >
              {saving ? <RefreshCw size={15} className="spin" /> : <Plus size={15} />}
              <span>{saving ? "Arranging Class…" : "Arrange Class & Send Instant Notification"}</span>
            </button>
          </div>
        </form>
      </section>

      {/* Panel 2: Today's Assigned Classes for the Batch (Replacing Screenshot Area) */}
      <section className="class-assignment-panel">
        <header className="schedule-header">
          <div>
            <h3>
              <CalendarClock size={18} /> Today&apos;s Assigned Classes by Batch
            </h3>
            <p>
              Real-time live status: switches dynamically to <strong>Upcoming</strong>,{" "}
              <strong>Live Now</strong> and <strong>Class Over</strong> based on start and end time.
            </p>
          </div>

          <div className="schedule-header-stats">
            <span className="stat-pill stat-live">
              <span className="pulse-dot"></span> {liveClassesCount} Live
            </span>
            <span className="stat-pill stat-upcoming">
              <Clock3 size={12} /> {upcomingClassesCount} Upcoming
            </span>
            <span className="stat-pill stat-over">
              <CheckCircle2 size={12} /> {overClassesCount} Over
            </span>
          </div>
        </header>

        {/* Filter Controls Bar */}
        <div className="schedule-filters-bar">
          <div className="filter-group">
            <label htmlFor="batch-filter">Target Class Batch:</label>
            <select
              id="batch-filter"
              value={selectedBatchFilter}
              onChange={(e) => setSelectedBatchFilter(e.target.value)}
            >
              <option value="">All Batches (Showing All Classes)</option>
              {activeBatches.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.course?.class_code} · {item.course?.course_name} · {item.batch_name}
                </option>
              ))}
            </select>
          </div>

          <div className="filter-group">
            <label htmlFor="date-filter">Schedule Date:</label>
            <input
              id="date-filter"
              type="date"
              value={viewDate}
              onChange={(e) => setViewDate(e.target.value)}
            />
            {viewDate !== today() && (
              <button
                type="button"
                className="reset-today-btn"
                onClick={() => setViewDate(today())}
              >
                Jump to Today
              </button>
            )}
          </div>
        </div>

        {/* Classes List View */}
        {loading ? (
          <div className="class-assignment-empty">
            <RefreshCw size={24} className="spin" />
            <p>Loading assigned classes…</p>
          </div>
        ) : !classesForViewDate.length ? (
          <div className="class-assignment-empty">
            <CalendarClock size={36} />
            <h4>
              {selectedBatchFilter
                ? `Aaj iss batch me koi class assigned nahi hai`
                : `No classes scheduled for ${viewDate === today() ? "today" : viewDate}`}
            </h4>
            <p>
              {selectedBatchFilter
                ? `Upar diye gaye form se iss batch (${activeBatchObj?.batch_name || "batch"}) ke liye class arrange karein.`
                : "Upar form se faculty ki class schedule karein. Faculty ko turant alert and 5-min pehele reminder send hoga."}
            </p>
          </div>
        ) : (
          <div className="class-assignment-list">
            {classesForViewDate.map((entry) => {
              const status = entry.is_active ? getClassStatus(entry, viewDate, nowTime) : "inactive";

              return (
                <article
                  key={entry.id}
                  className={`class-card ${status === "live" ? "card-live" : ""}`}
                >
                  {/* Time Block */}
                  <div className="class-assignment-time">
                    <strong className="time-range">
                      {String(entry.starts_at).slice(0, 5)} – {String(entry.ends_at).slice(0, 5)}
                    </strong>
                    <span className="time-date">
                      {viewDate === today() ? "Today" : viewDate}
                    </span>
                  </div>

                  {/* Main Details */}
                  <div className="class-assignment-info">
                    <div className="subject-row">
                      <strong className="subject-name">{entry.subject}</strong>
                      <span className="batch-pill">
                        {entry.class_code || entry.course?.class_code} · {entry.course?.course_name || "Course"} · {entry.batch?.batch_name || "Batch"} ({entry.batch?.batch_type || "Regular"})
                      </span>
                    </div>

                    <div className="meta-chips-row">
                      <span className="meta-chip faculty-chip">
                        <UserRound size={13} />
                        <span>{entry.teacherName}</span>
                      </span>

                      {entry.room_label && (
                        <span className="meta-chip venue-chip">
                          <MapPin size={13} />
                          <span>{entry.room_label}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Status & Actions */}
                  <div className="class-assignment-actions">
                    {/* Dynamic Status: Upcoming / Live / Class Over */}
                    {status === "live" ? (
                      <span className="class-status-pill status-live" title="Class is currently in progress">
                        <span className="pulse-dot"></span> LIVE NOW
                      </span>
                    ) : status === "upcoming" ? (
                      <span className="class-status-pill status-upcoming" title="Class will begin at start time">
                        <Clock3 size={13} /> UPCOMING
                      </span>
                    ) : status === "over" ? (
                      <span className="class-status-pill status-over" title="Class hours completed">
                        <CheckCircle2 size={13} /> CLASS OVER
                      </span>
                    ) : (
                      <span className="class-status-pill status-inactive">
                        DEACTIVATED
                      </span>
                    )}

                    {/* Deactivate / Cancel Button */}
                    {entry.is_active && (
                      <button
                        type="button"
                        className="deactivate-btn"
                        disabled={busyId === entry.id}
                        onClick={() => toggleActive(entry)}
                        title="Cancel or deactivate this class"
                      >
                        Deactivate
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Footer Info Notice */}
      <div className="class-assignment-note">
        <ShieldCheck size={16} />
        <div>
          <strong>Auto Notifications &amp; Attendance Reminders:</strong>
          <span>
            {" "}Class arrange hote he faculty ke registered Mobile &amp; Email par instant timetable message bheja jata hai.
            Class shuru hone se theek <strong>5 minute pehele</strong> faculty ke paas reminder message jaata hai ki class time par lein aur attendance lena na bhoolein.
          </span>
        </div>
      </div>
    </section>
  );
}
