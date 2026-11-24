import { useCallback, useEffect, useState } from "react";
import { Activity, ArrowRight, BookOpen, CalendarDays, CheckCircle2, CircleUserRound, Clock3, CreditCard, GraduationCap, LogOut, RefreshCw, ShieldCheck, Wallet } from "lucide-react";
import { studentSupabase } from "./lib/studentSupabase";

const BACKEND = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const rupees = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const dateText = (value) => value ? new Date(`${String(value).slice(0, 10)}T00:00:00`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—";

async function api(path, token, options = {}) {
  const response = await fetch(`${BACKEND}${path}`, { ...options, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success !== true) throw new Error(data.message || "Request failed.");
  return data;
}

function loadRazorpay() {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve(true);
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve(true);
    script.onerror = () => reject(new Error("Razorpay Checkout could not be loaded."));
    document.body.appendChild(script);
  });
}

export default function StudentPortal({ embeddedLogin = false, initialSession = null, onAuthenticated, onExit }) {
  const [session, setSession] = useState(initialSession);
  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busyInstallment, setBusyInstallment] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [rollNumber, setRollNumber] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const [maskedEmail, setMaskedEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [otpStep, setOtpStep] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);

  const loadDashboard = useCallback(async (activeSession) => {
    if (!activeSession?.access_token) { setDashboard(null); setLoading(false); return; }
    setLoading(true); setError("");
    try { setDashboard(await api("/api/student/dashboard", activeSession.access_token)); }
    catch (e) { setError(e.message); setDashboard(null); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => {
    if (!studentSupabase) { setLoading(false); setError("Student Portal Supabase settings are missing. Configure its .env file."); return; }
    studentSupabase.auth.getSession().then(({ data }) => { const activeSession = initialSession || data.session || null; setSession(activeSession); loadDashboard(activeSession); });
    const { data: listener } = studentSupabase.auth.onAuthStateChange((_event, nextSession) => { setSession(nextSession); loadDashboard(nextSession); });
    return () => listener.subscription.unsubscribe();
  }, [loadDashboard, initialSession]);

  const requestLogin = async (event) => {
    event.preventDefault(); setAuthBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(`${BACKEND}/api/student/login/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rollNumber, dateOfBirth }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success !== true) throw new Error(data.message || "Unable to verify login details.");
      setChallengeId(data.challengeId); setMaskedEmail(data.maskedEmail); setOtpStep(true); setNotice(data.message);
    } catch (e) { setError(e.message); }
    finally { setAuthBusy(false); }
  };

  const verifyLogin = async (event) => {
    event.preventDefault(); setAuthBusy(true); setError("");
    try {
      const response = await fetch(`${BACKEND}/api/student/login/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ challengeId, otp }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success !== true || !data.tokenHash) throw new Error(data.message || "Verification failed.");
      const { data: authData, error: authError } = await studentSupabase.auth.verifyOtp({ token_hash: data.tokenHash, type: "magiclink" });
      if (authError) throw authError;
      if (embeddedLogin && onAuthenticated) {
        onAuthenticated(authData.session);
        return;
      }
      setSession(authData.session);
      await loadDashboard(authData.session);
    } catch (e) { setError(e.message || "Could not sign in. Please request a new code."); }
    finally { setAuthBusy(false); }
  };

  const logout = async () => { await studentSupabase?.auth.signOut(); setDashboard(null); setOtpStep(false); setOtp(""); setChallengeId(""); };

  const payInstallment = async (installment) => {
    if (!session?.access_token) return;
    setBusyInstallment(installment.id); setError(""); setNotice("");
    try {
      const order = await api(`/api/student/installments/${installment.id}/create-order`, session.access_token, { method: "POST", body: JSON.stringify({}) });
      if (order.alreadyPaid) {
        setNotice(order.message || "Payment verified and recorded.");
        await loadDashboard(session);
        setBusyInstallment("");
        return;
      }
      await loadRazorpay();
      const checkout = new window.Razorpay({ key: order.keyId, amount: order.amountPaise, currency: order.currency, name: "Y.K. Classes", description: order.description || "Tuition fee installment", order_id: order.orderId, prefill: { name: order.studentName }, theme: { color: "#18b889" }, handler: async (payment) => {
        try {
          await api("/api/student/installments/verify-payment", session.access_token, { method: "POST", body: JSON.stringify(payment) });
          setNotice("Payment verified. Your fee record has been updated.");
          await loadDashboard(session);
        } catch (e) { setError(e.message); }
        finally { setBusyInstallment(""); }
      }, modal: { ondismiss: () => setBusyInstallment("") } });
      checkout.on("payment.failed", (failure) => { setError(failure.error?.description || "Payment failed. Your fee status was not changed."); setBusyInstallment(""); });
      checkout.open();
    } catch (e) { setError(e.message); setBusyInstallment(""); }
  };

  if (!session && embeddedLogin) return <div className="student-login-embedded">
    {!otpStep ? <form onSubmit={requestLogin} className="login-form">
      <label>Student roll number<input value={rollNumber} onChange={(e) => setRollNumber(e.target.value.toUpperCase())} placeholder="YK26-11-0043" autoComplete="username" required /></label>
      <label>Date of birth<input type="date" value={dateOfBirth} onChange={(e) => setDateOfBirth(e.target.value)} required /></label>
      <button className="primary-button login-button" disabled={authBusy || !studentSupabase}>{authBusy ? "Verifying..." : "Continue securely"}<ArrowRight size={17} /></button>
      <small className="security-note"><ShieldCheck size={14} /> Date of birth is used only to verify your identity. An OTP is sent to your registered email.</small>
    </form> : <form onSubmit={verifyLogin} className="login-form">
      <div className="otp-message">Verification code sent to <strong>{maskedEmail}</strong></div>
      <label>6-digit verification code<input inputMode="numeric" maxLength={6} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))} placeholder="000000" required /></label>
      <button className="primary-button login-button" disabled={authBusy || !studentSupabase || otp.length !== 6}>{authBusy ? "Signing in..." : "Verify and sign in"}<ArrowRight size={17} /></button>
      <button className="text-button" type="button" onClick={() => { setOtpStep(false); setOtp(""); setChallengeId(""); }}>Use different details</button>
    </form>}
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    {notice ? <p className="success-message">{notice}</p> : null}
    <button className="student-back-link" type="button" onClick={onExit}>← Back to portal selection</button>
  </div>;

  if (!session) return <div className="student-portal-root"><div className="login-shell"><div className="login-glow"/><section className="login-card"><div className="brand-lockup"><div className="brand-symbol">YK</div><div><strong>Y.K. CLASSES</strong><small>STUDENT PORTAL</small></div></div>{onExit ? <button className="student-back-link standalone-back" type="button" onClick={onExit}>← Back to portal selection</button> : null}<div className="login-intro"><span className="eyebrow">YOUR ACADEMIC SPACE</span><h1>Welcome<br/><em>back.</em></h1><p>Access your learning profile, fee schedule and payment history in one secure place.</p></div>{!otpStep ? <form onSubmit={requestLogin} className="login-form"><label>Student roll number<input value={rollNumber} onChange={(e) => setRollNumber(e.target.value.toUpperCase())} placeholder="YK26-11-0043" autoComplete="username" required/></label><label>Date of birth<input type="date" value={dateOfBirth} onChange={(e) => setDateOfBirth(e.target.value)} required/></label><button disabled={authBusy}>{authBusy ? "Verifying..." : "Continue securely"}<ArrowRight size={17}/></button><small className="security-note"><ShieldCheck size={14}/> Date of birth is used only to verify your identity. An OTP is sent to your registered email.</small></form> : <form onSubmit={verifyLogin} className="login-form"><div className="otp-message">Verification code sent to <strong>{maskedEmail}</strong></div><label>6-digit verification code<input inputMode="numeric" maxLength={6} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))} placeholder="000000" required/></label><button disabled={authBusy || otp.length !== 6}>{authBusy ? "Signing in..." : "Verify and sign in"}<ArrowRight size={17}/></button><button className="text-button" type="button" onClick={() => { setOtpStep(false); setOtp(""); }}>Use different details</button></form>}{error ? <p className="error-message">{error}</p> : null}{notice ? <p className="success-message">{notice}</p> : null}<div className="login-foot">Secure access · Y.K. Classes</div></section></div></div>;

  const enrollments = dashboard?.enrollments || [];
  const totalPending = enrollments.reduce((sum, enrollment) => sum + enrollment.installments.reduce((inner, item) => inner + item.pendingPaise, 0), 0);
  return <div className="student-portal-root"><div className="portal-shell"><aside className="portal-sidebar"><div className="brand-lockup"><div className="brand-symbol">YK</div><div><strong>Y.K. CLASSES</strong><small>STUDENT PORTAL</small></div></div><div className="sidebar-caption">STUDENT WORKSPACE</div><div className="sidebar-link active"><Activity size={17}/> Overview</div><div className="sidebar-note"><ShieldCheck size={16}/><span>Your account and fee records are protected.</span></div><button className="logout-button" onClick={logout}><LogOut size={17}/> Sign out</button></aside><main className="portal-main"><header className="portal-header"><div><span className="eyebrow">STUDENT DASHBOARD</span><h1>Good to see you, {dashboard?.student?.fullName || "Student"}.</h1><p>Your academic progress and fee status at a glance.</p></div><div className="roll-chip"><CircleUserRound size={17}/>{dashboard?.student?.rollNumber || "Student"}</div></header>{error ? <div className="banner error-banner">{error}</div> : null}{notice ? <div className="banner success-banner"><CheckCircle2 size={17}/>{notice}</div> : null}{loading ? <div className="loading-state"><RefreshCw className="spin"/> Loading your records...</div> : <><section className="overview-grid"><article className="overview-card"><span><GraduationCap size={16}/> Active enrolments</span><strong>{enrollments.length}</strong><small>Current academic records</small></article><article className="overview-card"><span><Wallet size={16}/> Tuition balance</span><strong>{rupees(totalPending)}</strong><small>Remaining across all installments</small></article><article className="overview-card"><span><CheckCircle2 size={16}/> Paid installments</span><strong>{enrollments.reduce((n, e) => n + e.installments.filter((i) => i.status === "paid").length, 0)}</strong><small>Updated after verified payments</small></article></section>{enrollments.map((enrollment) => <section className="enrollment-card" key={enrollment.id}><div className="enrollment-heading"><div className="course-icon"><BookOpen size={20}/></div><div><span className="eyebrow">{enrollment.course?.category || "ACADEMIC PROGRAM"}</span><h2>{enrollment.course?.course_name || "Course"}</h2><p>{enrollment.course?.class_code || dashboard?.student?.classCode} · {enrollment.batch?.batch_name || "Batch"} {enrollment.batch?.starts_on ? `· Starts ${dateText(enrollment.batch.starts_on)}` : ""}</p></div><span className="active-pill">{enrollment.status}</span></div><div className="fee-summary-grid"><div><small>Registration fee</small><strong>{rupees(enrollment.feeSummary?.registration_fee_paise)}</strong></div><div><small>Registration paid</small><strong>{rupees(enrollment.registrationFeePaidPaise)}</strong></div><div><small>Registration pending</small><strong>{rupees(enrollment.registrationFeePendingPaise)}</strong></div><div><small>Tuition before scholarship</small><strong>{rupees(enrollment.feeSummary?.base_tuition_paise)}</strong></div><div><small>Scholarship</small><strong>{Number(enrollment.feeSummary?.discount_percentage || 0)}%</strong></div><div><small>Tuition after scholarship</small><strong>{rupees(enrollment.feeSummary?.final_tuition_paise)}</strong></div></div><div className="installment-heading"><div><h3>Tuition installments</h3><p>Pay online securely. Cash payments recorded by the institute appear here automatically.</p></div><CalendarDays size={19}/></div><div className="installment-list">{enrollment.installments.map((item) => <article className="installment-row" key={item.id}><div className="installment-number">{String(item.installmentNumber).padStart(2, "0")}</div><div className="installment-main"><strong>{item.label}</strong><small>Due {dateText(item.dueDate)}</small></div><div className="installment-amount"><strong>{rupees(item.amountPaise)}</strong><small>{rupees(item.pendingPaise)} remaining</small></div><span className={`fee-status ${item.status}`}>{item.status.replaceAll("_", " ")}</span>{item.pendingPaise > 0 ? <button className="pay-button" onClick={() => payInstallment(item)} disabled={busyInstallment === item.id}>{busyInstallment === item.id ? <RefreshCw className="spin" size={15}/> : <CreditCard size={15}/>} {item.status === "upcoming" ? "Pay early" : "Pay now"}</button> : <span className="paid-label"><CheckCircle2 size={15}/> Paid</span>}</article>)}</div></section>)}{!enrollments.length ? <div className="empty-state"><GraduationCap size={30}/><h2>No active enrolment found</h2><p>Your admission and course details will appear here after the institute activates your student account.</p></div> : null}<section className="history-card"><div className="installment-heading"><div><h3>Payment history</h3><p>Verified online payments for your tuition installments.</p></div><Clock3 size={18}/></div>{dashboard?.payments?.length ? <div className="history-list">{dashboard.payments.map((payment) => <div className="history-row" key={payment.id}><span>{payment.gateway === "cash" ? "Institute cash collection" : "Online payment"}</span><strong>{rupees(payment.amount_paise)}</strong><small>{payment.status} · {dateText(payment.captured_at || payment.created_at)}</small></div>)}</div> : <p className="muted">No tuition payment transactions are available yet.</p>}</section></>}</main></div></div>;
}
