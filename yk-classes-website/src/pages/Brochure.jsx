import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  Download,
  FileText,
  GraduationCap,
  Phone,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import "./Brochure.css";

const BACKEND = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");

const CLASS_OPTIONS = [
  "Class 8th",
  "Class 9th",
  "Class 10th",
  "Class 11th",
  "Class 12th",
  "Dropper",
];

const EXAM_OPTIONS = [
  { value: "JEE", label: "IIT-JEE (Engineering)" },
  { value: "NEET", label: "NEET (Medical)" },
];

const BROCHURE_UNLOCK_KEY = "yk_brochure_unlocked";

function readSavedBrochureUnlock() {
  try {
    const raw = localStorage.getItem(BROCHURE_UNLOCK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.fullName) return parsed;
  } catch {
    // ignore storage errors
  }
  return null;
}

export default function Brochure() {
  const [searchParams] = useSearchParams();
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [classLevel, setClassLevel] = useState("");
  const [targetExam, setTargetExam] = useState("");
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [pdfAvailable, setPdfAvailable] = useState(true);

  const triggerPdfDownload = async () => {
    try {
      const check = await fetch("/brochure.pdf", { method: "HEAD" });
      const contentType = String(check.headers.get("content-type") || "").toLowerCase();
      if (!check.ok || !contentType.includes("pdf")) {
        setPdfAvailable(false);
        return false;
      }
      setPdfAvailable(true);
      const link = document.createElement("a");
      link.href = "/brochure.pdf";
      link.download = "YK-Classes-Palwal-Brochure.pdf";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return true;
    } catch {
      setPdfAvailable(false);
      return false;
    }
  };

  // Auto-unlock if the user already submitted an enquiry or opened the direct link from WhatsApp
  useEffect(() => {
    const unlockedViaLink = searchParams.get("unlocked") === "1";
    const nameFromLink = (searchParams.get("name") || "").trim();
    const saved = readSavedBrochureUnlock();

    if (unlockedViaLink) {
      const resolvedName = nameFromLink || saved?.fullName || "Student";
      setFullName(resolvedName);
      setUnlocked(true);
      try {
        localStorage.setItem(
          BROCHURE_UNLOCK_KEY,
          JSON.stringify({ fullName: resolvedName, source: "enquiry_link", unlockedAt: Date.now() })
        );
      } catch {
        // ignore storage errors
      }
      void triggerPdfDownload();
    } else if (saved) {
      setFullName(saved.fullName);
      setUnlocked(true);
    }
  }, [searchParams]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError("");

    if (!consentAccepted) {
      setError("Please tick the WhatsApp consent checkbox to download the brochure.");
      return;
    }

    const digits = phone.replace(/\D/g, "");
    const phone10 = digits.length === 12 && digits.startsWith("91")
      ? digits.slice(2)
      : digits.length === 11 && digits.startsWith("0")
        ? digits.slice(1)
        : digits;

    if (!/^[6-9]\d{9}$/.test(phone10)) {
      setError("Please enter a valid 10-digit WhatsApp mobile number.");
      return;
    }

    setSubmitting(true);
    // Start local PDF download immediately on click while saving lead & sending WhatsApp
    const downloadPromise = triggerPdfDownload();
    try {
      const response = await fetch(`${BACKEND}/api/public/leads/capture`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fullName: fullName.trim(),
          phone: phone10,
          classLevel,
          targetExam,
          source: "brochure_download",
          consentAccepted: true,
          sendWhatsApp: true,
        }),
      });

      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success !== true) {
        throw new Error(result.message || "Could not unlock brochure right now. Please try again.");
      }

      try {
        localStorage.setItem(
          BROCHURE_UNLOCK_KEY,
          JSON.stringify({ fullName: fullName.trim(), phone: phone10, source: "brochure_download", unlockedAt: Date.now() })
        );
      } catch {
        // ignore storage errors
      }

      await downloadPromise;
      setUnlocked(true);
    } catch (submitErr) {
      setError(submitErr.message || "Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="brochure-page">
      <div className="container">
        <div className="brochure-top-nav">
          <Link to="/" className="back-link">
            <ArrowLeft size={16} /> Back to Home
          </Link>
        </div>

        <div className="brochure-grid">
          <section className="brochure-info">
            <span className="eyebrow">
              <Sparkles size={14} /> OFFICIAL PROSPECTUS 2026–27
            </span>
            <h1>
              Download <span className="accent">Y.K. Classes</span> Official Brochure.
            </h1>
            <p className="brochure-lead">
              Get complete details of our IIT-JEE, NEET, and Foundation classroom programs in Palwal — including batch structure, teaching methodology, scholarship criteria, and achiever results.
            </p>

            <div className="brochure-highlights">
              <div className="brochure-highlight-item">
                <span><GraduationCap size={19} /></span>
                <div>
                  <strong>IIT-JEE, NEET &amp; Foundation</strong>
                  <small>Structured classroom batches for Class 8th to 12th &amp; Droppers</small>
                </div>
              </div>
              <div className="brochure-highlight-item">
                <span><BookOpen size={19} /></span>
                <div>
                  <strong>ACST &amp; YKSAT Scholarship Details</strong>
                  <small>Up to 100% tuition fee waiver slabs &amp; syllabus overview</small>
                </div>
              </div>
              <div className="brochure-highlight-item">
                <span><FileText size={19} /></span>
                <div>
                  <strong>Instant Copy + WhatsApp Updates</strong>
                  <small>Download instantly and receive official updates on WhatsApp</small>
                </div>
              </div>
            </div>

            <div className="brochure-helpline">
              <Phone size={17} />
              <span>Need direct counseling? Call <strong>+91 9518641228</strong></span>
            </div>
          </section>

          <section className="brochure-card-wrap">
            {unlocked ? (
              <div className="brochure-success-card">
                <div className="brochure-success-icon">
                  <CheckCircle2 size={38} />
                </div>
                <h2>Brochure Unlocked!</h2>
                <p>
                  Thank you, <strong>{fullName}</strong>! Your details have been saved and our team will share official admission &amp; scholarship updates on your WhatsApp.
                </p>

                {pdfAvailable ? (
                  <button
                    type="button"
                    className="button button-red brochure-submit-btn"
                    onClick={triggerPdfDownload}
                  >
                    <Download size={18} /> Download Brochure PDF
                  </button>
                ) : (
                  <div className="brochure-pdf-soon">
                    <strong>Official 2026–27 Brochure PDF is being finalized!</strong>
                    <p>
                      As soon as the updated brochure PDF is uploaded, you will receive it directly on your WhatsApp number. Meanwhile, explore our <Link to="/fees">Courses &amp; ACST</Link> or <Link to="/yksat">YKSAT 2026</Link>.
                    </p>
                  </div>
                )}

                <div className="brochure-success-links">
                  <Link to="/fees" className="button button-outline">Explore Courses</Link>
                  <Link to="/yksat" className="button button-outline">YKSAT 2026</Link>
                </div>
              </div>
            ) : (
              <form className="brochure-form-card" onSubmit={handleSubmit}>
                <h3>Unlock &amp; Download Brochure</h3>

                <div className="form-fields">
                  <label>
                    Student / Parent Name
                    <input
                      type="text"
                      required
                      minLength={2}
                      maxLength={120}
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Enter full name"
                      autoComplete="name"
                    />
                  </label>

                  <label>
                    WhatsApp Mobile Number
                    <input
                      type="tel"
                      required
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="10-digit WhatsApp number"
                      autoComplete="tel"
                    />
                  </label>

                  <div className="brochure-two-col">
                    <label>
                      Class
                      <select
                        required
                        value={classLevel}
                        onChange={(e) => setClassLevel(e.target.value)}
                      >
                        <option value="">Select class</option>
                        {CLASS_OPTIONS.map((cls) => (
                          <option key={cls} value={cls}>{cls}</option>
                        ))}
                      </select>
                    </label>

                    <label>
                      Target Exam
                      <select
                        required
                        value={targetExam}
                        onChange={(e) => setTargetExam(e.target.value)}
                      >
                        <option value="">Select exam</option>
                        {EXAM_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <label className="consent-checkbox-label">
                    <input
                      type="checkbox"
                      checked={consentAccepted}
                      onChange={(e) => setConsentAccepted(e.target.checked)}
                      required
                    />
                    <span>
                      I agree to receive the Y.K. Classes brochure, course details, scholarship dates, and admission updates on WhatsApp.
                    </span>
                  </label>
                </div>

                <button
                  type="submit"
                  className="button button-red brochure-submit-btn"
                  disabled={!consentAccepted || submitting}
                >
                  <Download size={17} />
                  {submitting ? "Unlocking Brochure..." : "Download Brochure"}
                </button>

                {!consentAccepted && (
                  <p className="consent-hint-note">
                    <ShieldCheck size={14} /> Tick the consent box above to enable brochure download.
                  </p>
                )}

                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
              </form>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
