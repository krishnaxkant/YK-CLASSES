import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  GraduationCap,
  Search,
  ShieldCheck,
  WalletCards,
  CreditCard,
  RefreshCw,
  Copy,
  Check,
  ExternalLink,
  Sparkles,
  Mail,
  X
} from "lucide-react";

const BACKEND = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const rupees = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

async function request(path, accessToken, options = {}) {
  const response = await fetch(`${BACKEND}${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}`, ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success !== true) throw new Error(data.message || "The request could not be completed.");
  return data;
}

function loadRazorpay() {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve();
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = resolve;
    script.onerror = () => reject(new Error("Razorpay Checkout could not be loaded."));
    document.body.appendChild(script);
  });
}

const emptyStudent = {
  studentName: "", studentEmail: "", studentPhone: "", dateOfBirth: "",
  guardianName: "", guardianPhone: "", schoolName: "",
};

export default function AdmissionsDesk({ accessToken }) {
  const [tab, setTab] = useState("acst");
  const [catalog, setCatalog] = useState({ courses: [], batches: [], feePlans: [], academicYears: [] });
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState("");
  const [applicationNumber, setApplicationNumber] = useState("");
  const [applicant, setApplicant] = useState(null);
  const [loadingApplicant, setLoadingApplicant] = useState(false);
  const [lookupError, setLookupError] = useState("");
  const [directStudent, setDirectStudent] = useState(emptyStudent);
  const [directCourseId, setDirectCourseId] = useState("");
  const [directBatchId, setDirectBatchId] = useState("");
  const [directFeePlanId, setDirectFeePlanId] = useState("");
  const [grantScholarship, setGrantScholarship] = useState(false);
  const [scholarshipPercentage, setScholarshipPercentage] = useState("0");
  const [intent, setIntent] = useState(null);
  const [paymentMethod, setPaymentMethod] = useState("online");
  const [onlineOrderStarted, setOnlineOrderStarted] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(null);
  const [copiedCredentials, setCopiedCredentials] = useState(false);
  const [cashModalOpen, setCashModalOpen] = useState(false);
  const [cashFullPayment, setCashFullPayment] = useState(true);
  const [customCashRupees, setCustomCashRupees] = useState("");
  const [cashReceiptNote, setCashReceiptNote] = useState("");

  const copyCredentials = () => {
    if (!success) return;
    const creds = success.credentials || {};
    const portalLink = creds.portalUrl || "https://portal.ykclasses.in";
    const text = `🎓 Y.K. CLASSES STUDENT PORTAL CREDENTIALS
Student Name: ${creds.studentName || applicant?.studentName || directStudent.studentName || "Student"}
Roll Number: ${success.rollNumber || creds.rollNumber}
Password / DOB PIN: ${creds.dobFormatted || "Student Date of Birth (DDMMYYYY)"}
Registered Email: ${creds.studentEmail || applicant?.studentEmail || directStudent.studentEmail || "Registered Email"}
Course: ${creds.courseName || applicant?.courseName || "Classroom Program"}
Student Portal URL: ${portalLink}

Login Instructions:
1. Open the Student Portal: ${portalLink}
2. Choose "Student" login tab.
3. Enter Roll Number and Date of Birth (format: DDMMYYYY).
4. Click Sign in to access your dashboard.`;
    navigator.clipboard.writeText(text);
    setCopiedCredentials(true);
    setTimeout(() => setCopiedCredentials(false), 2500);
  };

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true); setCatalogError("");
    try { setCatalog(await request("/api/admin/admissions/catalog", accessToken)); }
    catch (e) { setCatalogError(e.message); }
    finally { setCatalogLoading(false); }
  }, [accessToken]);
  useEffect(() => { loadCatalog(); }, [loadCatalog]);

  const selectedDirectBatch = catalog.batches.find((item) => item.id === directBatchId);
  const directBatches = useMemo(() => catalog.batches.filter((item) => item.course_id === directCourseId), [catalog.batches, directCourseId]);
  const directFeePlans = useMemo(() => catalog.feePlans.filter((item) => item.course_id === directCourseId && item.academic_year_id === selectedDirectBatch?.academic_year_id && item.batch_type === selectedDirectBatch?.batch_type), [catalog.feePlans, directCourseId, selectedDirectBatch]);
  const selectedDirectFeePlan = directFeePlans.find((item) => item.id === directFeePlanId);

  const lookupAcst = async () => {
    setLoadingApplicant(true); setApplicant(null); setLookupError(""); setIntent(null); setSuccess(null);
    try {
      const data = await request(`/api/admin/admissions/acst/${encodeURIComponent(applicationNumber.trim())}`, accessToken);
      if (!data.found || !data.applicant) throw new Error("No published ACST result with a matching target batch and active fee plan was found.");
      setApplicant(data.applicant);
    } catch (e) { setLookupError(e.message); }
    finally { setLoadingApplicant(false); }
  };

  const prepareAdmission = async (source) => {
    setProcessing(true); setError(""); setSuccess(null); setIntent(null); setOnlineOrderStarted(false);
    try {
      const body = source === "acst" ? {
        source: "acst", applicationNumber: applicationNumber.trim(), batchId: applicant.batchId, feePlanId: applicant.feePlanId,
      } : {
        source: "direct", batchId: directBatchId, feePlanId: directFeePlanId,
        scholarshipPercentage: grantScholarship ? Number(scholarshipPercentage) : 0,
        student: directStudent,
      };
      const data = await request("/api/admin/admissions/prepare", accessToken, { method: "POST", body: JSON.stringify(body) });
      setIntent(data);
      setOnlineOrderStarted(Boolean(data.existingOrder));
      setPaymentMethod("online");
    } catch (e) { setError(e.message); }
    finally { setProcessing(false); }
  };

  const discardIntent = async () => {
    if (!intent || onlineOrderStarted) return;
    if (!window.confirm("Discard this admission draft? No student or admission record has been created yet.")) return;
    setProcessing(true); setError("");
    try {
      await request(`/api/admin/admissions/${intent.intentId}/cancel`, accessToken, { method: "POST", body: JSON.stringify({}) });
      setIntent(null);
    } catch (e) { setError(e.message); }
    finally { setProcessing(false); }
  };

  const openCashModal = () => {
    if (!intent) return;
    setCashFullPayment(true);
    setCustomCashRupees("");
    setCashReceiptNote("");
    setCashModalOpen(true);
  };

  const handleCashAdmissionSubmit = async () => {
    if (!intent) return;
    const totalRequiredPaise = intent.expectedFirstPaymentPaise;
    let amountRupees = totalRequiredPaise / 100;

    if (!cashFullPayment) {
      const val = Number(customCashRupees);
      if (!Number.isFinite(val) || val <= 0) {
        setError("Please enter a valid cash amount in rupees greater than 0.");
        return;
      }
      if (val > totalRequiredPaise / 100) {
        setError(`Entered cash amount cannot exceed the total expected amount (${rupees(totalRequiredPaise)}).`);
        return;
      }
      amountRupees = val;
    }

    setProcessing(true);
    setError("");
    try {
      const result = await request(`/api/admin/admissions/${intent.intentId}/confirm-cash`, accessToken, {
        method: "POST",
        body: JSON.stringify({
          cashReceived: true,
          isFullPayment: cashFullPayment,
          receivedAmountRupees: amountRupees,
          receiptNote: cashReceiptNote,
        }),
      });
      setSuccess(result);
      setIntent(null);
      setCashModalOpen(false);
    } catch (e) {
      setError(e.message);
    } finally {
      setProcessing(false);
    }
  };

  const completeOnlineAdmission = async () => {
    if (!intent) return;
    setProcessing(true); setError("");
    try {
      const order = await request(`/api/admin/admissions/${intent.intentId}/create-order`, accessToken, { method: "POST", body: JSON.stringify({}) });
      if (order.completed) {
        setSuccess(order.result);
        setIntent(null);
        setProcessing(false);
        return;
      }
      setOnlineOrderStarted(true);
      await loadRazorpay();
      const checkout = new window.Razorpay({
        key: order.keyId, amount: order.amountPaise, currency: order.currency,
        name: "Y.K. Classes", description: "Registration fee + first tuition installment",
        order_id: order.orderId, prefill: { name: order.studentName }, theme: { color: "#16a77d" },
        handler: async (payment) => {
          setProcessing(true); setError("");
          try {
            const result = await request(`/api/admin/admissions/${intent.intentId}/verify-payment`, accessToken, {
              method: "POST", body: JSON.stringify(payment),
            });
            setSuccess(result); setIntent(null);
          } catch (e) { setError(e.message); }
          finally { setProcessing(false); }
        },
        modal: { ondismiss: () => setProcessing(false) },
      });
      checkout.on("payment.failed", (failure) => { setError(failure.error?.description || "Payment failed. Admission was not created."); setProcessing(false); });
      setProcessing(false);
      checkout.open();
    } catch (e) { setError(e.message); setProcessing(false); }
  };

  const renderIntent = () => intent ? <div className="admission-intent-preview">
    {intent.reusedExisting ? <div className="notice notice-warning">{intent.requestMatchesExisting === false ? "An earlier prepared draft for this student has been resumed, but its batch, fee plan, scholarship or admission source differs from the current selection. Review the details below. Discard this draft before preparing a different admission." : "An earlier prepared draft for this student has been resumed. Review the details below; no duplicate draft has been created."}{intent.existingOrder ? " A Razorpay order is already attached, so continue only with the displayed original terms." : ""}</div> : null}
    <div className="admission-intent-heading"><div><span className="overline">ADMISSION FEE PREVIEW</span><h3>{intent.studentName}</h3><p>{intent.classCode} · {intent.batchName} · {intent.batchType} batch</p><p>{intent.studentEmail} · {intent.studentPhone}</p><p>Guardian: {intent.guardianName || "—"} · {intent.guardianPhone || "—"}</p></div><span className="status-pill status-pending">Awaiting payment</span></div>
    <div className="admin-result-stats">
      <div><small>Registration fee</small><strong>{rupees(intent.registrationFeePaise)}</strong></div>
      <div><small>Tuition after scholarship</small><strong>{rupees(intent.finalTuitionPaise)}</strong></div>
      <div><small>Scholarship</small><strong>{Number(intent.scholarshipPercentage || 0)}%</strong></div>
    </div>
    <div className="fee-report-installment-table-wrap"><table className="fee-report-installment-table"><thead><tr><th>Installment</th><th>Tuition amount</th><th>Due date</th></tr></thead><tbody>{(intent.installments || []).map((item) => <tr key={item.installmentNumber}><td>{item.installmentNumber}. {item.label}</td><td>{rupees(item.amountPaise)}</td><td>{item.dueDate}</td></tr>)}</tbody></table></div>
    <div className="admission-first-payment"><span>Pay now to complete admission</span><strong>{rupees(intent.expectedFirstPaymentPaise)}</strong><small>Registration fee + first tuition installment</small></div>
    <div className="admission-payment-choice"><label><input type="radio" checked={paymentMethod === "online"} onChange={() => setPaymentMethod("online")} disabled={onlineOrderStarted}/> Online · Razorpay Test Mode</label><label><input type="radio" checked={paymentMethod === "cash"} onChange={() => setPaymentMethod("cash")} disabled={onlineOrderStarted}/> Cash received at institute</label></div>
    <div className="admission-intent-actions"><button type="button" className="primary-button" disabled={processing || (intent.requestMatchesExisting === false && !onlineOrderStarted)} onClick={paymentMethod === "cash" ? openCashModal : completeOnlineAdmission}>{processing ? <RefreshCw size={15} className="spin"/> : paymentMethod === "cash" ? <WalletCards size={15}/> : <CreditCard size={15}/>} {processing ? "Processing..." : paymentMethod === "cash" ? "Confirm cash and take admission" : "Pay online and take admission"}</button>{!onlineOrderStarted ? <button type="button" className="secondary-button" disabled={processing} onClick={discardIntent}>Discard draft</button> : null}</div>
    {onlineOrderStarted ? <p className="muted">An online payment order has been created for this intent. Complete or retry Razorpay checkout; cash conversion is disabled for this order.</p> : null}
  </div> : null;

  return <section className="admin-feature-page">
    <div className="section-heading-row"><div><span className="overline">STUDENT ENROLMENT WORKSPACE</span><h2>Admissions Desk</h2><p>Complete ACST and direct admissions using the configured course, batch and fee plans.</p></div><span className="status-pill status-active"><ShieldCheck size={14}/> Admin only</span></div>
    <div className="admissions-tabs">
      <button className={tab === "acst" ? "active" : ""} onClick={() => { setTab("acst"); setIntent(null); setSuccess(null); }}><GraduationCap size={16}/> Admission through ACST</button>
      <button className={tab === "yksat" ? "active" : ""} onClick={() => { setTab("yksat"); setIntent(null); setSuccess(null); }}><Search size={16}/> Admission through YKSAT</button>
      <button className={tab === "direct" ? "active" : ""} onClick={() => { setTab("direct"); setIntent(null); setSuccess(null); }}><WalletCards size={16}/> Direct Admission</button>
    </div>
    {catalogError ? <div className="notice notice-warning"><AlertCircle size={16}/>{catalogError}</div> : null}
    {error ? <div className="notice notice-warning"><AlertCircle size={16}/>{error}</div> : null}
    {success ? (
      <div className="admission-complete-card" role="status" aria-live="polite">
        <div className="admission-complete-header">
          <div className="admission-complete-icon">
            <CheckCircle2 size={32} />
          </div>
          <div className="admission-complete-title-area">
            <div className="admission-badge-row">
              <span className="admission-success-badge">
                <Sparkles size={13} /> ADMISSION CONFIRMED
              </span>
              <span className="admission-notified-badge">
                <Mail size={13} /> Email, SMS &amp; WhatsApp Dispatched
              </span>
            </div>
            <h3>Roll No: {success.rollNumber}</h3>
            <p className="admission-success-summary">
              {success.message || "Student account created and admission completed successfully."}
            </p>
          </div>
        </div>

        <div className="admission-credentials-box">
          <div className="admission-credentials-grid">
            <div className="admission-cred-item">
              <span className="cred-label">Student Name</span>
              <strong className="cred-val">{success.credentials?.studentName || applicant?.studentName || directStudent.studentName || "Student"}</strong>
            </div>

            <div className="admission-cred-item">
              <span className="cred-label">Allocated Roll Number</span>
              <strong className="cred-val font-mono highlight-blue">{success.rollNumber}</strong>
            </div>

            <div className="admission-cred-item">
              <span className="cred-label">Portal Password / DOB PIN</span>
              <strong className="cred-val font-mono highlight-green">
                {success.credentials?.dobFormatted || "DDMMYYYY"}
              </strong>
              <small className="cred-hint">(Date of Birth in DDMMYYYY format)</small>
            </div>

            <div className="admission-cred-item">
              <span className="cred-label">Registered Student Email</span>
              <span className="cred-val font-mono">{success.credentials?.studentEmail || applicant?.studentEmail || directStudent.studentEmail || "—"}</span>
            </div>

            <div className="admission-cred-item">
              <span className="cred-label">Enrolled Course / Program</span>
              <span className="cred-val">{success.credentials?.courseName || applicant?.courseName || "Classroom Program"}</span>
            </div>

            <div className="admission-cred-item">
              <span className="cred-label">Portal Sign-in URL</span>
              <a
                href={success.credentials?.portalUrl || "https://portal.ykclasses.in"}
                target="_blank"
                rel="noreferrer"
                className="cred-link"
              >
                <span>{(success.credentials?.portalUrl || "https://portal.ykclasses.in").replace(/^https?:\/\//, "")}</span>
                <ExternalLink size={13} />
              </a>
            </div>
          </div>

          <div className="admission-credentials-actions">
            <button
              type="button"
              className="copy-creds-btn"
              onClick={copyCredentials}
            >
              {copiedCredentials ? <Check size={16} /> : <Copy size={16} />}
              <span>{copiedCredentials ? "Copied to Clipboard!" : "Copy Student Credentials"}</span>
            </button>

            <button
              type="button"
              className="dismiss-creds-btn"
              onClick={() => {
                setSuccess(null);
                setApplicant(null);
                setApplicationNumber("");
                setDirectStudent(emptyStudent);
                setDirectCourseId("");
                setDirectBatchId("");
                setDirectFeePlanId("");
              }}
            >
              Admit Another Student
            </button>
          </div>
        </div>

        <div className="admission-dispatch-notice">
          <ShieldCheck size={16} />
          <span>
            Login credentials and confirmation slip have been automatically delivered to student &amp; parent email, SMS, and WhatsApp.
          </span>
        </div>
      </div>
    ) : null}

    <article className="panel admissions-workspace-card">
      {tab === "acst" ? <>
        <span className="overline">ACST APPLICATION VERIFICATION</span><h3>Find an ACST applicant</h3>
        <p>The original target batch and published scholarship award are used. Admin cannot change the ACST student's target batch here.</p>
        <label>ACST application number<input value={applicationNumber} onChange={(e) => setApplicationNumber(e.target.value.toUpperCase())} placeholder="ACST26-XXXXXXXXXXXX" /></label>
        <button type="button" className="primary-button" onClick={lookupAcst} disabled={!applicationNumber.trim() || loadingApplicant}>{loadingApplicant ? <RefreshCw size={15} className="spin"/> : <Search size={15}/>} Verify ACST application</button>
        {lookupError ? <div className="notice notice-warning">{lookupError}</div> : null}
        {applicant ? <div className="admin-result-card"><span className="overline">VERIFIED ACST APPLICANT</span><h3>{applicant.studentName}</h3><p>{applicant.className} · {applicant.courseName} · {applicant.batchName}</p><div className="admin-result-stats"><div><small>Scholarship</small><strong>{Number(applicant.scholarshipPercentage || 0)}%</strong></div><div><small>Registration fee</small><strong>{rupees(applicant.registrationFeePaise)}</strong></div><div><small>Tuition after scholarship</small><strong>{rupees(applicant.finalTuitionPaise)}</strong></div></div><p><strong>Student email:</strong> {applicant.studentEmail} · <strong>Student mobile:</strong> {applicant.studentPhone}</p><p><strong>Guardian:</strong> {applicant.guardianName || "—"} · <strong>Guardian mobile:</strong> {applicant.guardianPhone} · <strong>Guardian email:</strong> {applicant.guardianEmail || "—"}</p><p><strong>Original target batch:</strong> {applicant.batchName} · Starts {applicant.batchStartDate || "Not announced"}</p><button type="button" className="primary-button" onClick={() => prepareAdmission("acst")} disabled={processing || Boolean(intent)}>{processing ? "Preparing..." : "Prepare ACST admission"}</button></div> : null}
      </> : null}

      {tab === "yksat" ? <><span className="overline">YKSAT APPLICATION</span><h3>Admission through YKSAT</h3><label>YKSAT application number<input placeholder="Enter YKSAT application number" /></label><div className="notice notice-warning">YKSAT application number entry is available. The uploaded project does not contain YKSAT applicant records or a verification API, so no admission can be created from this number yet.</div></> : null}

      {tab === "direct" ? <>
        <span className="overline">DIRECT ADMISSION</span><h3>New direct admission</h3>
        {catalogLoading ? <p className="muted">Loading configured courses, batches and fee plans...</p> : <>
          <div className="direct-admission-grid">
            <label>Course<select value={directCourseId} onChange={(e) => { setDirectCourseId(e.target.value); setDirectBatchId(""); setDirectFeePlanId(""); }}><option value="">Select course</option>{catalog.courses.map((course) => <option key={course.id} value={course.id}>{course.class_code} · {course.course_name}</option>)}</select></label>
            <label>Batch<select value={directBatchId} onChange={(e) => { setDirectBatchId(e.target.value); setDirectFeePlanId(""); }} disabled={!directCourseId}><option value="">Select batch</option>{directBatches.map((batch) => <option key={batch.id} value={batch.id}>{batch.batch_name} · {batch.batch_type || "Custom"} · {catalog.academicYears.find((year) => year.id === batch.academic_year_id)?.label || "Academic year"}</option>)}</select></label>
            <label>Fee plan<select value={directFeePlanId} onChange={(e) => setDirectFeePlanId(e.target.value)} disabled={!directBatchId}><option value="">Select exact batch fee plan</option>{directFeePlans.map((plan) => <option key={plan.id} value={plan.id}>Registration {rupees(plan.registration_fee_paise)} · Tuition {rupees(plan.tuition_fee_paise)}</option>)}</select></label>
          </div>
          {selectedDirectBatch ? <p className="muted">Selected batch starts: {selectedDirectBatch.starts_on || "Not announced"}</p> : null}
          {selectedDirectFeePlan ? <div className="direct-fee-preview"><span>Configured registration fee <strong>{rupees(selectedDirectFeePlan.registration_fee_paise)}</strong></span><span>Configured tuition <strong>{rupees(selectedDirectFeePlan.tuition_fee_paise)}</strong></span></div> : null}
          <div className="direct-admission-grid">
            <label>Student full name<input value={directStudent.studentName} onChange={(e) => setDirectStudent((s) => ({ ...s, studentName: e.target.value }))} /></label>
            <label>Student email<input type="email" value={directStudent.studentEmail} onChange={(e) => setDirectStudent((s) => ({ ...s, studentEmail: e.target.value }))} /></label>
            <label>Student mobile<input value={directStudent.studentPhone} onChange={(e) => setDirectStudent((s) => ({ ...s, studentPhone: e.target.value }))} /></label>
            <label>Date of birth<input type="date" value={directStudent.dateOfBirth} onChange={(e) => setDirectStudent((s) => ({ ...s, dateOfBirth: e.target.value }))} /></label>
            <label>Father / guardian name<input value={directStudent.guardianName} onChange={(e) => setDirectStudent((s) => ({ ...s, guardianName: e.target.value }))} /></label>
            <label>Guardian mobile<input value={directStudent.guardianPhone} onChange={(e) => setDirectStudent((s) => ({ ...s, guardianPhone: e.target.value }))} /></label>
            <label>School name (optional)<input value={directStudent.schoolName} onChange={(e) => setDirectStudent((s) => ({ ...s, schoolName: e.target.value }))} /></label>
          </div>
          <div className="scholarship-admin-choice"><label><input type="checkbox" checked={grantScholarship} onChange={(e) => setGrantScholarship(e.target.checked)} /> Grant a manual scholarship</label>{grantScholarship ? <label>Scholarship percentage<input type="number" min="0.01" max="100" step="0.01" value={scholarshipPercentage} onChange={(e) => setScholarshipPercentage(e.target.value)} /></label> : null}</div>
          <button type="button" className="primary-button" onClick={() => prepareAdmission("direct")} disabled={processing || !directCourseId || !directBatchId || !directFeePlanId || !directStudent.studentName.trim() || !directStudent.studentEmail.trim() || !directStudent.studentPhone.trim() || !directStudent.dateOfBirth || !directStudent.guardianName.trim() || !directStudent.guardianPhone.trim() || (grantScholarship && (Number(scholarshipPercentage) <= 0 || Number(scholarshipPercentage) > 100))}>{processing ? "Preparing admission..." : "Prepare direct admission"}</button>
        </>}
      </> : null}
    </article>
    {renderIntent()}

    {cashModalOpen && intent ? (
      <div className="modal-backdrop" style={{ position: "fixed", inset: 0, backgroundColor: "rgba(15, 23, 42, 0.7)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999, padding: "16px", backdropFilter: "blur(4px)" }}>
        <div className="modal-card" style={{ background: "#ffffff", borderRadius: "16px", maxWidth: "540px", width: "100%", padding: "26px", boxShadow: "0 20px 45px rgba(0,0,0,0.25)", border: "1px solid #e2e8f0" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "16px" }}>
            <div>
              <span style={{ fontSize: "11px", fontWeight: "800", color: "#16a77d", textTransform: "uppercase", letterSpacing: "0.08em" }}>CASH PAYMENT CONFIRMATION</span>
              <h3 style={{ margin: "4px 0 0", color: "#0f172a", fontSize: "20px", fontWeight: "800" }}>Admission Cash Payment</h3>
              <p style={{ margin: "4px 0 0", color: "#64748b", fontSize: "13px" }}>Student: <strong>{intent.studentName}</strong> ({intent.classCode} · {intent.batchName})</p>
            </div>
            <button type="button" onClick={() => setCashModalOpen(false)} style={{ background: "none", border: "none", fontSize: "20px", cursor: "pointer", color: "#64748b", padding: "4px" }} aria-label="Close">
              <X size={20} />
            </button>
          </div>

          <div style={{ background: "#f8fafc", borderRadius: "12px", padding: "14px 18px", border: "1px solid #e2e8f0", marginBottom: "18px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "13px", color: "#475569", marginBottom: "6px" }}>
              <span>Registration Fee:</span>
              <strong>{rupees(intent.registrationFeePaise)}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "13px", color: "#475569", marginBottom: "6px" }}>
              <span>1st Tuition Installment:</span>
              <strong>{rupees(intent.firstInstallmentPaise)}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "15px", color: "#0f172a", borderTop: "1px solid #cbd5e1", paddingTop: "8px", marginTop: "4px" }}>
              <strong>Total Initial Due:</strong>
              <strong style={{ color: "#16a77d", fontSize: "17px" }}>{rupees(intent.expectedFirstPaymentPaise)}</strong>
            </div>
          </div>

          <div style={{ marginBottom: "18px" }}>
            <label style={{ display: "block", fontSize: "13px", fontWeight: "700", color: "#1e293b", marginBottom: "8px" }}>
              Kya poori fees mili hai ya poori nahi?
            </label>
            <div style={{ display: "grid", gap: "10px" }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "10px", padding: "12px 14px", borderRadius: "10px", border: cashFullPayment ? "2px solid #16a77d" : "1px solid #cbd5e1", background: cashFullPayment ? "#f0fdf4" : "#ffffff", cursor: "pointer" }}>
                <input type="radio" name="cashOption" checked={cashFullPayment} onChange={() => setCashFullPayment(true)} style={{ marginTop: "3px" }} />
                <div>
                  <strong style={{ display: "block", color: "#0f172a", fontSize: "14px" }}>Poori Fees Mili Hai ({rupees(intent.expectedFirstPaymentPaise)})</strong>
                  <span style={{ color: "#64748b", fontSize: "12px" }}>Registration fee aur 1st installment dono student portal par PAID show hongi.</span>
                </div>
              </label>

              <label style={{ display: "flex", alignItems: "flex-start", gap: "10px", padding: "12px 14px", borderRadius: "10px", border: !cashFullPayment ? "2px solid #f59e0b" : "1px solid #cbd5e1", background: !cashFullPayment ? "#fffbeb" : "#ffffff", cursor: "pointer" }}>
                <input type="radio" name="cashOption" checked={!cashFullPayment} onChange={() => setCashFullPayment(false)} style={{ marginTop: "3px" }} />
                <div>
                  <strong style={{ display: "block", color: "#0f172a", fontSize: "14px" }}>Poora Cash Nahi Mila / Partial Fees Mili Hai</strong>
                  <span style={{ color: "#64748b", fontSize: "12px" }}>Jitna cash milega utna jama hoga. Registration fee due aur Installment-1 dono alag-alag pending show honge.</span>
                </div>
              </label>
            </div>
          </div>

          {!cashFullPayment && (
            <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "12px", padding: "16px", marginBottom: "18px" }}>
              <label style={{ display: "block", fontSize: "13px", fontWeight: "700", color: "#92400e", marginBottom: "6px" }}>
                Jitna Cash Abhi Diya Hai (₹ me likhein):
              </label>
              <div style={{ position: "relative" }}>
                <span style={{ position: "absolute", left: "12px", top: "50%", transform: "translateY(-50%)", fontWeight: "700", color: "#64748b" }}>₹</span>
                <input
                  type="number"
                  min="1"
                  max={(intent.expectedFirstPaymentPaise || 0) / 100}
                  placeholder={`e.g. 5000 (Max: ${(intent.expectedFirstPaymentPaise || 0) / 100})`}
                  value={customCashRupees}
                  onChange={(e) => setCustomCashRupees(e.target.value)}
                  style={{ width: "100%", padding: "10px 12px 10px 28px", borderRadius: "8px", border: "1.5px solid #f59e0b", fontSize: "15px", fontWeight: "700", color: "#0f172a" }}
                  autoFocus
                />
              </div>

              {customCashRupees && Number(customCashRupees) > 0 ? (
                <div style={{ marginTop: "12px", paddingTop: "10px", borderTop: "1px dashed #fcd34d", fontSize: "12.5px", color: "#78350f", display: "grid", gap: "4px" }}>
                  <div>• Received Cash: <strong>₹{Number(customCashRupees).toLocaleString("en-IN")}</strong></div>
                  <div>• Registration Fee Covered: <strong style={{ color: "#16a77d" }}>₹{Math.min(Number(customCashRupees), (intent.registrationFeePaise || 0) / 100).toLocaleString("en-IN")}</strong> of ₹{((intent.registrationFeePaise || 0) / 100).toLocaleString("en-IN")}</div>
                  {Math.max(0, ((intent.registrationFeePaise || 0) / 100) - Number(customCashRupees)) > 0 && (
                    <div>• Registration Fee Due: <strong style={{ color: "#dc2626" }}>₹{Math.max(0, ((intent.registrationFeePaise || 0) / 100) - Number(customCashRupees)).toLocaleString("en-IN")}</strong></div>
                  )}
                  <div>• 1st Tuition Installment: <strong>₹{((intent.firstInstallmentPaise || 0) / 100).toLocaleString("en-IN")}</strong> (Paid: ₹{Math.max(0, Number(customCashRupees) - ((intent.registrationFeePaise || 0) / 100)).toLocaleString("en-IN")}, Due: ₹{Math.max(0, ((intent.firstInstallmentPaise || 0) / 100) - Math.max(0, Number(customCashRupees) - ((intent.registrationFeePaise || 0) / 100))).toLocaleString("en-IN")})</div>
                  <div style={{ color: "#b45309", fontWeight: "800", fontSize: "13px", background: "#fef3c7", padding: "8px 10px", borderRadius: "6px", marginTop: "4px" }}>
                    ➔ Student Portal par: Registration Due <strong>₹{Math.max(0, ((intent.registrationFeePaise || 0) / 100) - Number(customCashRupees)).toLocaleString("en-IN")}</strong> aur Installment 1 <strong>₹{Math.max(0, ((intent.firstInstallmentPaise || 0) / 100) - Math.max(0, Number(customCashRupees) - ((intent.registrationFeePaise || 0) / 100))).toLocaleString("en-IN")}</strong> alag-alag show hoga.
                  </div>
                </div>
              ) : null}
            </div>
          )}

          <div style={{ marginBottom: "20px" }}>
            <label style={{ display: "block", fontSize: "12px", fontWeight: "600", color: "#64748b", marginBottom: "4px" }}>Optional Cash Receipt Note:</label>
            <input
              type="text"
              placeholder="e.g. Received by Director / Cashier desk"
              value={cashReceiptNote}
              onChange={(e) => setCashReceiptNote(e.target.value)}
              style={{ width: "100%", padding: "8px 12px", borderRadius: "8px", border: "1px solid #cbd5e1", fontSize: "13px" }}
            />
          </div>

          <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end" }}>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setCashModalOpen(false)}
              disabled={processing}
              style={{ padding: "10px 18px", borderRadius: "8px", cursor: "pointer" }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={handleCashAdmissionSubmit}
              disabled={processing || (!cashFullPayment && (!customCashRupees || Number(customCashRupees) <= 0 || Number(customCashRupees) > (intent.expectedFirstPaymentPaise || 0) / 100))}
              style={{ padding: "10px 22px", borderRadius: "8px", cursor: "pointer", background: "#16a77d", color: "#ffffff", fontWeight: "700" }}
            >
              {processing ? <RefreshCw size={14} className="spin" /> : <WalletCards size={14} />} {processing ? "Processing..." : "Confirm & Take Admission"}
            </button>
          </div>
        </div>
      </div>
    ) : null}
  </section>;
}
