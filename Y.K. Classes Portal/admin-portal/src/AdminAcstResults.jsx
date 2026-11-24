import { useCallback, useEffect, useState } from "react";
import { AlertCircle, RefreshCw, Search, ShieldCheck } from "lucide-react";

const BACKEND = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const rupees = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const examDate = (value) => value ? new Date(`${String(value).slice(0, 10)}T00:00:00`).toLocaleDateString("en-IN", { dateStyle: "long" }) : "Date to be announced";
const batchLabel = (value) => value === "regular" ? "Regular Batch" : value === "weekend" ? "Weekend Batch" : value || "Course Fee";

function getSubjectMax(subKey, scheme, result, totalCount = 5) {
  if (scheme && scheme[subKey] != null && scheme[subKey] !== "") {
    return Number(scheme[subKey]);
  }
  const total = Number(result?.totalMarks || 0);
  const className = String(result?.className || "").toLowerCase();
  const courseName = String(result?.courseName || "").toLowerCase();
  const isNeet = courseName.includes("neet") || courseName.includes("medical") || className.includes("neet");
  const isJee = courseName.includes("jee") || courseName.includes("engineering") || className.includes("jee");

  if (isNeet) {
    if (total === 100) return subKey === "biology" ? 50 : 25;
    return subKey === "biology" ? Math.round(total * 0.5) : Math.round(total * 0.25);
  }
  if (isJee) {
    return Math.round((total / 3) * 10) / 10;
  }
  if (total === 80) {
    if (subKey === "physics" || subKey === "chemistry") return 10;
    return 20;
  }
  if (total === 100) return 20;
  if (total > 0 && totalCount > 0) return Math.round(total / totalCount);
  return 20;
}

async function request(path, token) {
  const response = await fetch(`${BACKEND}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success !== true) throw new Error(data.message || "Unable to complete this request.");
  return data;
}

export default function AdminAcstResults({ accessToken }) {
  const [sessions, setSessions] = useState([]);
  const [sessionId, setSessionId] = useState("");
  const [applicationNumber, setApplicationNumber] = useState("");
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const data = await request("/api/admin/acst-results/sessions", accessToken);
      setSessions(data.sessions || []);
      setSessionId((old) => (data.sessions || []).some((item) => item.id === old) ? old : data.sessions?.[0]?.id || "");
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, [accessToken]);
  useEffect(() => { load(); }, [load]);

  const check = async (event) => {
    event.preventDefault(); setChecking(true); setError(""); setResult(null);
    try {
      const data = await request(`/api/admin/acst-results/sessions/${sessionId}/check/${encodeURIComponent(applicationNumber.trim())}`, accessToken);
      if (!data.found) throw new Error("No published result was found for this application number and selected session.");
      setResult(data.result);
    } catch (e) { setError(e.message); }
    finally { setChecking(false); }
  };

  return <section className="admin-feature-page">
    <div className="section-heading-row"><div><span className="overline">ADMIN-ONLY RESULT DESK</span><h2>Check ACST Results</h2><p>Use this section when a student or guardian visits the institute. Results are not available on the public website.</p></div><button className="secondary-button" onClick={load} disabled={loading}><RefreshCw size={15} className={loading ? "spin" : ""}/> Refresh</button></div>
    <div className="panel"><div className="panel-heading"><ShieldCheck size={20}/><div><h3>Secure result lookup</h3><p>Only published results can be viewed here.</p></div></div>
      <form className="admin-result-lookup-form" onSubmit={check}>
        <label>ACST exam session<select value={sessionId} onChange={(e) => setSessionId(e.target.value)} disabled={loading || !sessions.length}><option value="">Select published session</option>{sessions.map((s) => { const count = Number(s.publishedResultCount || 0); return <option key={s.id} value={s.id} disabled={count === 0}>{s.sessionName} · {s.examDate} {count > 0 ? `(${count} published)` : "— (Results pending)"}</option>; })}</select></label>
        <label>ACST application number<input value={applicationNumber} onChange={(e) => setApplicationNumber(e.target.value.toUpperCase())} placeholder="ACST26-XXXXXXXXXXXX" required /></label>
        <button className="primary-button" type="submit" disabled={!sessionId || !applicationNumber.trim() || checking}>{checking ? <RefreshCw size={15} className="spin"/> : <Search size={15}/>} Check result</button>
      </form>
      {error ? <div className="notice notice-warning"><AlertCircle size={16}/>{error}</div> : null}
      {result ? <div className="admin-result-card"><span className="overline">PUBLISHED ACST RESULT</span><h3>{result.fullName}</h3><p>{result.applicationNumber} · {result.className} · {result.courseName}</p><div className="admin-result-stats"><div><small>Marks obtained</small><strong>{result.marksObtained} / {result.totalMarks}</strong></div><div><small>Percentage</small><strong>{Number(result.percentage).toFixed(2)}%</strong></div><div><small>Scholarship discount</small><strong>{Number(result.scholarshipDiscountPercentage ?? result.scholarshipPercentage ?? 0).toFixed(2)}%</strong></div></div>{(() => {
        let subScores = result.subjectScores || null;
        if (!subScores) {
          try {
            const raw = localStorage.getItem(`acst_sub_marks_${sessionId}_${result.applicationId}`) ||
                        localStorage.getItem(`acst_sub_marks_${sessionId}_${result.applicationNumber}`) ||
                        localStorage.getItem(`acst_sub_marks_${result.applicationNumber}`) ||
                        (result.applicationId ? localStorage.getItem(`acst_sub_marks_${result.applicationId}`) : null);
            if (raw) subScores = JSON.parse(raw);

            // Fallback: search localStorage keys matching this session
            if (!subScores) {
              for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && (k.startsWith(`acst_sub_marks_${sessionId}_`) || k.startsWith("acst_sub_marks_"))) {
                  const item = localStorage.getItem(k);
                  if (item) {
                    const parsed = JSON.parse(item);
                    if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
                      subScores = parsed;
                      break;
                    }
                  }
                }
              }
            }
          } catch {}
        }

        const subjectMeta = {
          physics: { label: "Physics", icon: "⚡" },
          chemistry: { label: "Chemistry", icon: "🧪" },
          biology: { label: "Biology", icon: "🌿" },
          mathematics: { label: "Mathematics", icon: "📐" },
          mental_ability: { label: "Mental Ability", icon: "🧠" },
        };

        let scheme = result.subjectScheme || null;
        if (!scheme) {
          try {
            const raw = (result.classCode && result.courseId ? localStorage.getItem(`acst_scheme_${sessionId}_${result.classCode}_${result.courseId}`) : null) ||
                        (result.classCode ? localStorage.getItem(`acst_scheme_${sessionId}_${result.classCode}`) : null) ||
                        (result.classCode ? localStorage.getItem(`acst_scheme_${result.classCode}`) : null);
            if (raw) scheme = JSON.parse(raw);

            if (!scheme) {
              for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && (k.startsWith(`acst_scheme_${sessionId}`) || k.startsWith("acst_scheme_"))) {
                  const val = localStorage.getItem(k);
                  if (val) {
                    const parsed = JSON.parse(val);
                    if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
                      scheme = parsed;
                      break;
                    }
                  }
                }
              }
            }
          } catch {}
        }

        if (subScores && Object.keys(subScores).length) {
          const totalSubs = Object.keys(subScores).length;
          return (
            <div className="admin-result-subjects-box">
              <span className="overline" style={{ color: "#047857" }}>SUBJECT-WISE MARKS</span>
              <div className="admin-result-subjects-grid">
                {Object.entries(subScores).map(([subKey, score]) => {
                  const meta = subjectMeta[subKey] || { label: subKey.replace(/_/g, " "), icon: "📝" };
                  const maxVal = getSubjectMax(subKey, scheme, result, totalSubs);
                  return (
                    <div key={subKey} className="sub-score-item">
                      <span style={{ textTransform: "capitalize" }}>{meta.icon} {meta.label}:</span>
                      <strong>
                        {score} <span style={{ opacity: 0.85, fontSize: "12px", fontWeight: 700, color: "#047857" }}>/ {maxVal}</span>
                      </strong>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }

        return (
          <div className="admin-result-subjects-box" style={{ background: "#f8fafc", borderColor: "#e2e8f0" }}>
            <span className="overline" style={{ color: "#64748b" }}>SUBJECT-WISE BREAKDOWN</span>
            <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#64748b" }}>
              Overall total marks recorded: <strong>{result.marksObtained} / {result.totalMarks}</strong>. Detailed subject marks will appear here when saved via the subject scheme.
            </p>
          </div>
        );
      })()}<p><strong>Guardian:</strong> {result.guardianName || "—"} · <strong>Student mobile:</strong> {result.studentPhone || "—"} · <strong>Guardian mobile:</strong> {result.guardianPhone || "—"}</p><p><strong>Exam:</strong> {result.sessionName} · {examDate(result.examDate)}</p>{Number(result.percentage) < 80 ? <div className="admin-result-encouragement"><strong>Encouragement:</strong> This score is one step in the student's learning journey. Discuss a suitable study plan and guidance with the family.</div> : null}<div className="admin-result-fees"><span className="overline">SCHOLARSHIP BENEFIT</span><h3>Course Fee Breakdown</h3>{(result.feeOptions || []).length ? <div className="admin-result-fee-grid">{result.feeOptions.map((fee) => <article key={fee.batchType}><h4>{batchLabel(fee.batchType)}</h4><p>Original tuition <strong>{rupees(fee.baseTuitionPaise)}</strong></p><p>Scholarship ({Number(fee.discountPercentage || 0).toFixed(2)}%) <strong>−{rupees(fee.discountAmountPaise)}</strong></p><p>Tuition after scholarship <strong>{rupees(fee.finalTuitionPaise)}</strong></p><p>Registration fee <strong>{rupees(fee.registrationFeePaise)}</strong></p><p className="admin-result-fee-total">Total course fee <strong>{rupees(fee.totalPayablePaise)}</strong></p></article>)}</div> : <p>Course fee details are not available. Please contact the admin finance team.</p>}<small>Scholarship discount applies to tuition fees only; registration fee is not discounted. Final batch and fee plan are confirmed during admission.</small></div></div> : null}
    </div>
  </section>;
}
