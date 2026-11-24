import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, MessageSquareQuote, RefreshCw, ShieldCheck, XCircle } from "lucide-react";
import "./StudentReviewsManagement.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
async function api(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, { ...options, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(options.headers || {}) }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Request failed.");
  return result;
}

export default function StudentReviewsManagement({ accessToken, showNotice }) {
  const [reviews, setReviews] = useState([]);
  const [status, setStatus] = useState("pending");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const refresh = useCallback(async () => {
    setLoading(true);
    try { const result = await api(`/api/admin/reviews?status=${status}`, accessToken); setReviews(result.reviews || []); }
    catch (e) { showNotice(e.message, "error"); }
    finally { setLoading(false); }
  }, [accessToken, status, showNotice]);
  useEffect(() => { refresh(); }, [refresh]);

  const moderate = async (review, nextStatus) => {
    const adminNote = nextStatus === "rejected" ? (window.prompt("Optional reason for rejecting this review:", "") || "") : "";
    if (!window.confirm(nextStatus === "approved" ? `Publish ${review.studentName}'s review on the public website?` : `Reject ${review.studentName}'s review? It will not appear on the website.`)) return;
    setBusyId(review.id);
    try { const result = await api(`/api/admin/reviews/${review.id}`, accessToken, { method: "PATCH", body: { status: nextStatus, adminNote } }); showNotice(result.message, "success"); await refresh(); }
    catch (e) { showNotice(e.message, "error"); }
    finally { setBusyId(""); }
  };

  return <section className="student-reviews-admin"><div className="student-reviews-heading"><div><span className="admin-inbox-kicker">STUDENT VOICES / MODERATION</span><h2>Student Reviews</h2><p>Only approved reviews are visible on the public Y.K. Classes website.</p></div><button type="button" onClick={refresh} disabled={loading}><RefreshCw size={15} /> Refresh</button></div><div className="student-review-filter"><label>Review status<select value={status} onChange={(e) => setStatus(e.target.value)}><option value="pending">Pending approval</option><option value="approved">Published</option><option value="rejected">Rejected</option></select></label><span>{reviews.length} review(s)</span></div>{loading ? <div className="student-review-admin-empty">Loading reviews…</div> : !reviews.length ? <div className="student-review-admin-empty">No reviews in this status.</div> : <div className="student-review-admin-list">{reviews.map((review) => <article key={review.id}><header><div className="review-admin-avatar">{review.studentName?.slice(0,1) || "S"}</div><div><strong>{review.studentName}</strong><small>{review.rollNumber} · {review.course_label}</small></div><span className={`review-admin-status ${review.status}`}>{review.status}</span></header><div className="review-admin-stars">{"★".repeat(review.rating)}{"☆".repeat(5-review.rating)} <small>{review.rating}/5</small></div><blockquote><MessageSquareQuote size={17} /> {review.review_text}</blockquote>{review.admin_note ? <p className="review-admin-note">Admin note: {review.admin_note}</p> : null}<footer><small>Submitted {new Date(review.created_at).toLocaleString("en-IN")}</small>{review.status === "pending" ? <div><button type="button" className="review-reject" disabled={busyId === review.id} onClick={() => moderate(review,"rejected")}><XCircle size={14} /> Reject</button><button type="button" className="review-approve" disabled={busyId === review.id} onClick={() => moderate(review,"approved")}><CheckCircle2 size={14} /> Publish on website</button></div> : review.status === "approved" ? <span><ShieldCheck size={14} /> Publicly published</span> : null}</footer></article>)}</div>}</section>;
}
