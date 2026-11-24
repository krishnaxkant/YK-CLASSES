import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  CalendarClock,
  CalendarDays,
  CheckCircle2,
  Clock3,
  GraduationCap,
  LogOut,
  RefreshCw,
  ShieldCheck,
  UserRound,
  X
} from "lucide-react";
import { supabase, supabaseConfigured } from "./lib/supabase";
import { navigatePortal } from "../lib/portalNavigation";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");

async function loadTeacherDashboard(token) {
  const response = await fetch(`${API_BASE}/api/teacher/dashboard`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) {
    throw new Error(result.message || "Unable to verify Staff Portal access.");
  }
  const meetingsResponse = await fetch(`${API_BASE}/api/teacher/meetings`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const meetingsResult = await meetingsResponse.json().catch(() => ({}));
  return {
    ...result,
    meetings: meetingsResponse.ok && meetingsResult.success ? meetingsResult.meetings || [] : [],
  };
}

export default function StaffPortalApp() {
  const [session, setSession] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedClass, setSelectedClass] = useState(null);
  const [roster, setRoster] = useState([]);
  const [attendanceSessionId, setAttendanceSessionId] = useState(null);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [attendanceDate, setAttendanceDate] = useState(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date())
  );
  const [attendanceTopic, setAttendanceTopic] = useState("");
  const [attendanceSaving, setAttendanceSaving] = useState(false);
  const [attendanceError, setAttendanceError] = useState("");
  const [activeTab, setActiveTab] = useState("dashboard");
  const [clockTick, setClockTick] = useState(Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setClockTick(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  const verifySession = useCallback(async (nextSession) => {
    setSession(nextSession);
    if (!nextSession?.access_token) {
      setDashboard(null);
      setLoading(false);
      window.localStorage.removeItem("yk-classes-portal-role");
      if (window.location.pathname.startsWith("/staff")) navigatePortal("/?role=staff");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const nextDashboard = await loadTeacherDashboard(nextSession.access_token);
      if (!nextDashboard?.teacher || typeof nextDashboard.teacher !== "object") {
        throw new Error(
          "Your login was accepted, but this account is not linked to an active teacher profile. Please ask the Admin to check your Staff account in Faculty Management."
        );
      }
      setDashboard(nextDashboard);
    } catch (e) {
      setError(e?.message || "The Staff dashboard could not be loaded.");
      setDashboard(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!supabaseConfigured) {
      setLoading(false);
      return;
    }
    let mounted = true;

    supabase.auth
      .getSession()
      .then(({ data, error: sessionError }) => {
        if (!mounted) return;
        if (sessionError) {
          setError(sessionError.message || "Unable to read the Staff login session.");
          setLoading(false);
          return;
        }
        void verifySession(data?.session || null);
      })
      .catch((sessionError) => {
        if (!mounted) return;
        setError(sessionError?.message || "Unable to read the Staff login session.");
        setLoading(false);
      });

    const { data: listener } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (!mounted || event === "INITIAL_SESSION") return;
      window.setTimeout(() => {
        if (mounted) void verifySession(nextSession);
      }, 0);
    });
    return () => {
      mounted = false;
      listener.subscription.unsubscribe();
    };
  }, [verifySession]);

  const loadClassRoster = async (classItem, date = attendanceDate) => {
    if (!session?.access_token) return;
    setRosterLoading(true);
    setAttendanceError("");
    setSelectedClass(classItem);
    try {
      const response = await fetch(
        `${API_BASE}/api/teacher/classes/${classItem.id}/students?date=${encodeURIComponent(date)}`,
        { headers: { Authorization: `Bearer ${session.access_token}` } }
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success !== true) throw new Error(result.message || "Could not load class students.");
      setAttendanceSessionId(result.sessionId || null);
      setRoster((result.students || []).map((student) => ({ ...student, status: student.status || "" })));
    } catch (e) {
      setAttendanceError(e.message);
      setRoster([]);
    } finally {
      setRosterLoading(false);
    }
  };

  const saveAttendance = async () => {
    if (!selectedClass || !session?.access_token) return;
    if (!roster.length || roster.some((student) => !student.status)) {
      setAttendanceError("Mark Present or Absent for every student before saving.");
      return;
    }
    setAttendanceSaving(true);
    setAttendanceError("");
    try {
      const response = await fetch(`${API_BASE}/api/teacher/classes/${selectedClass.id}/attendance`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          classDate: attendanceDate,
          topic: attendanceTopic,
          records: roster.map((student) => ({ studentId: student.id, status: student.status })),
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success !== true) throw new Error(result.message || "Could not save attendance.");
      setNotice(
        `${attendanceSessionId ? "Attendance Updated Successfully!" : "Attendance Successfully Submitted!"} Present: ${
          result.presentCount
        }, Absent: ${result.absentCount}.`
      );
      await loadClassRoster(selectedClass, attendanceDate);
      const updated = await loadTeacherDashboard(session.access_token);
      setDashboard(updated);
    } catch (e) {
      setAttendanceError(e.message);
    } finally {
      setAttendanceSaving(false);
    }
  };

  const markTeacherNotificationRead = async (notificationId) => {
    if (!session?.access_token) return;
    try {
      const response = await fetch(`${API_BASE}/api/teacher/notifications/${notificationId}/read`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success !== true) throw new Error(result.message || "Could not update notification.");
      setDashboard((current) => ({
        ...current,
        notifications: (current?.notifications || []).map((item) =>
          item.id === notificationId ? { ...item, read_at: new Date().toISOString() } : item
        ),
      }));
    } catch (e) {
      setError(e.message);
    }
  };

  const signOut = async () => {
    window.localStorage.removeItem("yk-classes-portal-role");
    try {
      await supabase?.auth.signOut();
    } finally {
      setSession(null);
      setDashboard(null);
      navigatePortal("/?role=staff");
    }
  };

  if (!supabaseConfigured) {
    return (
      <main className="staff-error-screen dark-canvas">
        <section className="staff-error-card">
          <ShieldCheck size={34} />
          <span className="staff-eyebrow">STAFF PORTAL</span>
          <h1>Staff Portal setup required</h1>
          <p>Portal environment settings are missing.</p>
        </section>
      </main>
    );
  }

  if (!session && loading) {
    return (
      <main className="staff-loading dark-canvas">
        <RefreshCw className="spin" /> Checking your Staff login…
      </main>
    );
  }
  if (!session) {
    return (
      <main className="staff-loading dark-canvas">
        <RefreshCw className="spin" /> Returning to the Y.K. Classes secure login...
      </main>
    );
  }
  if (loading) {
    return (
      <main className="staff-loading dark-canvas">
        <RefreshCw className="spin" /> Loading your faculty workspace…
      </main>
    );
  }
  if (error || !dashboard) {
    return (
      <main className="staff-error-screen dark-canvas">
        <section className="staff-error-card">
          <ShieldCheck size={34} />
          <span className="staff-eyebrow">STAFF PORTAL</span>
          <h1>Faculty Workspace</h1>
          <p>{error || "No faculty dashboard data was returned by the backend."}</p>
          <div className="staff-error-actions">
            <button type="button" onClick={() => void verifySession(session)}>
              Try again
            </button>
            <button type="button" className="secondary" onClick={() => void signOut()}>
              Back to login
            </button>
          </div>
        </section>
      </main>
    );
  }

  const teacher = dashboard.teacher || {};
  const teacherInitials = (teacher.fullName || "Faculty")
    .split(" ")
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <div className="dark-portal-layout">
      {/* Top Navigation Bar matching Student Portal aesthetic */}
      <header className="dark-top-nav">
        <div className="dark-nav-left">
          <div className="user-avatar-badge staff-avatar-badge">{teacherInitials}</div>
          <span className="user-role-label">Staff / Faculty</span>
        </div>

        <nav className="nav-center-pills" aria-label="Faculty Navigation">
          <button
            type="button"
            className={`nav-pill-btn ${activeTab === "dashboard" ? "active" : ""}`}
            onClick={() => setActiveTab("dashboard")}
          >
            Dashboard
          </button>
          <button
            type="button"
            className={`nav-pill-btn ${activeTab === "classes" ? "active" : ""}`}
            onClick={() => setActiveTab("classes")}
          >
            Today's Classes
          </button>
          <button
            type="button"
            className={`nav-pill-btn ${activeTab === "meetings" ? "active" : ""}`}
            onClick={() => setActiveTab("meetings")}
          >
            Faculty Meetings
          </button>
          <button
            type="button"
            className={`nav-pill-btn ${activeTab === "subjects" ? "active" : ""}`}
            onClick={() => setActiveTab("subjects")}
          >
            My Subjects
          </button>
        </nav>

        <div className="dark-nav-right">
          <div className="staff-top-profile">
            <span className="staff-name-text">{teacher.fullName}</span>
            <small className="staff-emp-code">({teacher.employeeCode})</small>
            <button type="button" className="settings-icon-btn" onClick={signOut} title="Sign Out">
              <LogOut size={18} />
            </button>
          </div>
        </div>
      </header>

      {/* Main Workspace Body */}
      <main className="dark-workspace-body">
        {notice && (
          <div className="dark-banner success-banner">
            <CheckCircle2 size={17} />
            <span>{notice}</span>
            <button type="button" className="banner-close" onClick={() => setNotice("")}>
              ×
            </button>
          </div>
        )}
        {error && <div className="dark-banner error-banner">{error}</div>}

        {/* Dashboard Tab */}
        {activeTab === "dashboard" && (
          <section className="dark-section-view">
            <div className="page-heading-block">
              <h1>Welcome, {teacher.fullName?.split(" ")[0] || "Faculty"}.</h1>
              <p className="page-subheading">
                Employee Code: <span className="brand-highlight">{teacher.employeeCode}</span> · Department:{" "}
                {teacher.subjects?.join(", ") || "General Faculty"}
              </p>
            </div>

            <div className="dark-grid-cards">
              <article className="dark-card metric-card">
                <div className="metric-header">
                  <CalendarDays size={18} />
                  <span>Today's Sessions</span>
                </div>
                <strong className="metric-value">{dashboard.todayClasses?.length || 0}</strong>
                <small className="metric-caption">Scheduled lectures</small>
              </article>

              <article className="dark-card metric-card">
                <div className="metric-header">
                  <BookOpen size={18} />
                  <span>Assigned Subjects</span>
                </div>
                <strong className="metric-value">{teacher.subjects?.length || 0}</strong>
                <small className="metric-caption">Teaching disciplines</small>
              </article>

              <article className="dark-card metric-card">
                <div className="metric-header">
                  <CalendarClock size={18} />
                  <span>Upcoming Meetings</span>
                </div>
                <strong className="metric-value">{dashboard.meetings?.length || 0}</strong>
                <small className="metric-caption">Faculty conferences</small>
              </article>

              <article className="dark-card metric-card">
                <div className="metric-header">
                  <ShieldCheck size={18} />
                  <span>Profile Status</span>
                </div>
                <strong className="metric-value" style={{ color: "#34d399", fontSize: 18 }}>
                  Active
                </strong>
                <small className="metric-caption">Verified instructor</small>
              </article>
            </div>

            {/* Today's Lectures */}
            <div className="dark-card">
              <div className="card-top-bar">
                <div>
                  <span className="eyebrow-accent">CLASS SCHEDULE</span>
                  <h3 className="card-inner-title" style={{ margin: "4px 0" }}>
                    Today's Arranged Classes
                  </h3>
                </div>
                <span className="badge-counter">
                  {new Date().toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })}
                </span>
              </div>
              {dashboard.todayClasses?.length ? (
                <div className="today-entries-list">
                  {dashboard.todayClasses.map((item) => (
                    <div key={item.id} className="today-entry-item">
                      <div className="today-entry-time">
                        <strong>{String(item.starts_at).slice(0, 5)}</strong>
                        <small>{String(item.ends_at).slice(0, 5)}</small>
                      </div>
                      <div className="today-entry-info">
                        <strong>{item.subject}</strong>
                        <small>
                          {item.course?.class_code || item.class_code} · {item.course?.course_name || "Course"} ·{" "}
                          {item.batch?.batch_name || "Batch"} {item.room_label ? `· ${item.room_label}` : ""}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="action-button-primary"
                        style={{ padding: "6px 12px", fontSize: 12 }}
                        onClick={() => loadClassRoster(item)}
                      >
                        Take Attendance
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted-text">No classes assigned for today.</p>
              )}
            </div>

            {/* Announcements */}
            <div className="dark-card">
              <h3 className="card-inner-title">Faculty Announcements</h3>
              {dashboard.notifications?.length ? (
                <div className="notifications-list">
                  {dashboard.notifications.map((n) => (
                    <article key={n.id} className={`notification-item ${n.read_at ? "is-read" : "is-unread"}`}>
                      <div>
                        <strong>{n.title}</strong>
                        <p>{n.body}</p>
                        <small>{new Date(n.created_at).toLocaleString("en-IN")}</small>
                      </div>
                      {!n.read_at && (
                        <button
                          type="button"
                          className="mark-read-btn"
                          onClick={() => markTeacherNotificationRead(n.id)}
                        >
                          Mark read
                        </button>
                      )}
                    </article>
                  ))}
                </div>
              ) : (
                <p className="muted-text">No announcements found.</p>
              )}
            </div>
          </section>
        )}

        {/* Classes Tab */}
        {activeTab === "classes" && (
          <section className="dark-section-view">
            <div className="page-heading-block">
              <h1>Class Timetable & Attendance</h1>
              <p className="page-subheading">Select any scheduled lecture to record or update student attendance.</p>
            </div>
            <div className="dark-card">
              {dashboard.todayClasses?.length ? (
                <div className="timetable-day-entries">
                  {dashboard.todayClasses.map((item) => (
                    <article key={item.id} className="timetable-entry-row">
                      <div className="entry-time-col">
                        <strong>{String(item.starts_at).slice(0, 5)}</strong>
                        <small>{String(item.ends_at).slice(0, 5)}</small>
                      </div>
                      <div className="entry-details-col">
                        <strong>{item.subject}</strong>
                        <small>
                          {item.course?.course_name} · {item.batch?.batch_name}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="action-button-primary"
                        onClick={() => loadClassRoster(item)}
                      >
                        Take Attendance
                      </button>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="muted-text">No lectures scheduled today.</p>
              )}
            </div>
          </section>
        )}

        {/* Meetings Tab */}
        {activeTab === "meetings" && (
          <section className="dark-section-view">
            <div className="page-heading-block">
              <h1>Faculty Meetings</h1>
              <p className="page-subheading">Scheduled briefings and conferences organized by Admin.</p>
            </div>
            <div className="dark-card">
              {dashboard.meetings?.length ? (
                <div className="notifications-list">
                  {dashboard.meetings.map((m) => (
                    <article key={m.id} className="notification-item">
                      <div>
                        <strong>
                          {new Date(`${m.meeting_date}T00:00:00+05:30`).toLocaleDateString("en-IN", {
                            weekday: "short",
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          })}
                        </strong>
                        <small>
                          {String(m.starts_at).slice(0, 5)} – {String(m.ends_at).slice(0, 5)}
                        </small>
                        <p>{m.agenda}</p>
                      </div>
                      <span className="status-pill present">Scheduled</span>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="muted-text">No meetings currently scheduled.</p>
              )}
            </div>
          </section>
        )}

        {/* Subjects Tab */}
        {activeTab === "subjects" && (
          <section className="dark-section-view">
            <div className="page-heading-block">
              <h1>Assigned Subjects</h1>
              <p className="page-subheading">Teaching disciplines authorized for your faculty profile.</p>
            </div>
            <div className="dark-card">
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {(teacher.subjects || []).map((s) => (
                  <span
                    key={s}
                    style={{
                      background: "#181822",
                      border: "1px solid #3b3765",
                      borderRadius: 8,
                      padding: "8px 14px",
                      color: "#c7d2fe",
                      fontSize: 13,
                      fontWeight: 600,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <CheckCircle2 size={16} color="#818cf8" /> {s}
                  </span>
                ))}
              </div>
            </div>
          </section>
        )}
      </main>

      {/* Attendance Sheet Modal */}
      {selectedClass && (
        <div className="dark-modal-backdrop">
          <div className="dark-modal-card" style={{ maxWidth: 680 }}>
            <div className="modal-top-bar">
              <div>
                <span className="eyebrow-accent">ATTENDANCE REGISTER</span>
                <h2>{selectedClass.subject}</h2>
                <p className="card-subtext">
                  {selectedClass.course?.class_code || selectedClass.class_code} ·{" "}
                  {selectedClass.course?.course_name || "Course"} · {selectedClass.batch?.batch_name || "Batch"}
                </p>
              </div>
              <button
                type="button"
                className="close-modal-btn"
                onClick={() => {
                  setSelectedClass(null);
                  setRoster([]);
                  setAttendanceSessionId(null);
                  setAttendanceError("");
                }}
              >
                <X size={20} />
              </button>
            </div>

            <div className="staff-attendance-controls-grid">
              <label>
                Class Date
                <input
                  type="date"
                  value={attendanceDate}
                  onChange={(e) => {
                    setAttendanceDate(e.target.value);
                    void loadClassRoster(selectedClass, e.target.value);
                  }}
                />
              </label>
              <label>
                Topic / Lesson (Optional)
                <input
                  type="text"
                  value={attendanceTopic}
                  onChange={(e) => setAttendanceTopic(e.target.value)}
                  placeholder="e.g. Thermodynamics Part 1"
                />
              </label>
            </div>

            {attendanceSessionId && (
              <div className="previously-submitted-notice">
                Previously submitted attendance · Updating will record changes in the audit trail.
              </div>
            )}
            {attendanceError && <div className="dark-banner error-banner">{attendanceError}</div>}

            {rosterLoading ? (
              <div className="loading-state">
                <RefreshCw className="spin" /> Loading class roster…
              </div>
            ) : !roster.length ? (
              <p className="muted-text">No active students are currently enrolled in this batch.</p>
            ) : (
              <>
                {/* Attendance Summary Row */}
                <div className="attendance-summary-strip">
                  <div>
                    <small>Total Students</small>
                    <strong>{roster.length}</strong>
                  </div>
                  <div>
                    <small>Present</small>
                    <strong style={{ color: "#34d399" }}>
                      {roster.filter((s) => s.status === "present").length}
                    </strong>
                  </div>
                  <div>
                    <small>Absent</small>
                    <strong style={{ color: "#f87171" }}>
                      {roster.filter((s) => s.status === "absent").length}
                    </strong>
                  </div>
                  <div>
                    <small>Not Marked</small>
                    <strong style={{ color: "#facc15" }}>{roster.filter((s) => !s.status).length}</strong>
                  </div>
                </div>

                {/* Bulk Actions: Mark All Present & Mark All Absent */}
                <div className="staff-bulk-toolbar">
                  <span>Quick bulk actions:</span>
                  <div className="bulk-btn-group">
                    <button
                      type="button"
                      className="bulk-action-btn bulk-present"
                      onClick={() => setRoster((cur) => cur.map((item) => ({ ...item, status: "present" })))}
                    >
                      Mark All Present
                    </button>
                    <button
                      type="button"
                      className="bulk-action-btn bulk-absent"
                      onClick={() => setRoster((cur) => cur.map((item) => ({ ...item, status: "absent" })))}
                    >
                      Mark All Absent
                    </button>
                  </div>
                </div>

                {/* Student Attendance Rows */}
                <div className="roster-scroll-container">
                  {roster.map((student) => (
                    <article key={student.id} className="roster-student-row">
                      <div className="student-profile-item">
                        <span className="roster-avatar">
                          {student.fullName?.slice(0, 1)?.toUpperCase() || "S"}
                        </span>
                        <div>
                          <strong>{student.fullName}</strong>
                          <small>{student.rollNumber}</small>
                        </div>
                      </div>

                      <div className="attendance-toggle-pair">
                        <button
                          type="button"
                          className={`attendance-toggle-btn toggle-present ${
                            student.status === "present" ? "active" : ""
                          }`}
                          onClick={() =>
                            setRoster((cur) =>
                              cur.map((item) => (item.id === student.id ? { ...item, status: "present" } : item))
                            )
                          }
                        >
                          Present
                        </button>
                        <button
                          type="button"
                          className={`attendance-toggle-btn toggle-absent ${
                            student.status === "absent" ? "active" : ""
                          }`}
                          onClick={() =>
                            setRoster((cur) =>
                              cur.map((item) => (item.id === student.id ? { ...item, status: "absent" } : item))
                            )
                          }
                        >
                          Absent
                        </button>
                      </div>
                    </article>
                  ))}
                </div>

                <div className="modal-actions-bar">
                  <span className="roster-footer-stats">
                    {roster.filter((s) => s.status === "present").length} Present ·{" "}
                    {roster.filter((s) => s.status === "absent").length} Absent ·{" "}
                    {roster.filter((s) => !s.status).length} Unmarked
                  </span>
                  <button
                    type="button"
                    className="action-button-primary"
                    disabled={attendanceSaving || rosterLoading || roster.some((s) => !s.status)}
                    onClick={saveAttendance}
                  >
                    {attendanceSaving ? (
                      <RefreshCw className="spin" size={15} />
                    ) : (
                      <CheckCircle2 size={15} />
                    )}
                    {attendanceSessionId ? "Save Changes" : "Submit Attendance"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
