import { useCallback, useEffect, useState } from "react";
import { FileClock, RefreshCw, ShieldCheck } from "lucide-react";
import "./FeeAudit.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const rupees = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
async function api(path, token) {
  const response = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Request failed.");
  return result;
}

export default function FeeAudit({ accessToken, showNotice }) {
  const [events, setEvents] = useState([]);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [eventType, setEventType] = useState("");
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      if (eventType) params.set("eventType", eventType);
      const result = await api(`/api/admin/fee-audit${params.size ? `?${params}` : ""}`, accessToken);
      setEvents(result.events || []);
    } catch (e) { showNotice(e.message, "error"); }
    finally { setLoading(false); }
  }, [accessToken, from, to, eventType, showNotice]);
  useEffect(() => { refresh(); }, [refresh]);

  const amountFor = (event) => {
    const state = event.after_state || {};
    const amount = state.amount_paise ?? state.amount_paid_paise ?? state.registration_component_paise;
    return amount == null ? "—" : rupees(amount);
  };
  return <section className="fee-audit-page"><div className="fee-audit-heading"><div><span className="fee-audit-kicker">FINANCE / AUDIT TRAIL</span><h2>Fee Audit Log</h2><p>Append-only record of payment, installment and enrollment financial changes.</p></div><button type="button" onClick={refresh} disabled={loading}><RefreshCw size={15} /> Refresh</button></div><section className="fee-audit-filters"><label>From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label><label>To<input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label><label>Event type<select value={eventType} onChange={(e) => setEventType(e.target.value)}><option value="">All financial events</option><option value="payment_created">Payment created</option><option value="payment_captured">Payment captured</option><option value="payment_status_changed">Payment status changed</option><option value="fee_installment_created">Installment created</option><option value="fee_installment_updated">Installment updated</option><option value="enrollment_status_changed">Enrollment status changed</option></select></label><span>{events.length} event(s)</span></section>{loading ? <div className="fee-audit-empty">Loading audit events…</div> : !events.length ? <div className="fee-audit-empty">No financial audit events match these filters.</div> : <div className="fee-audit-list">{events.map((event) => <article key={event.id}><div className="fee-audit-event-icon"><FileClock size={17} /></div><div className="fee-audit-event-main"><header><strong>{event.event_type.replaceAll("_", " ")}</strong><span>{new Date(event.created_at).toLocaleString("en-IN")}</span></header><p>{event.studentName} · {event.rollNumber} · {event.entity_type.replaceAll("_", " ")}</p><small>Entity: {event.entity_id}{event.payment_id ? ` · Payment: ${event.payment_id}` : ""}</small><details><summary>View before / after snapshot</summary><div><strong>Before</strong><pre>{event.before_state ? JSON.stringify(event.before_state, null, 2) : "—"}</pre><strong>After</strong><pre>{JSON.stringify(event.after_state, null, 2)}</pre></div></details></div><strong className="fee-audit-amount">{amountFor(event)}</strong></article>)}</div>}<p className="fee-audit-note"><ShieldCheck size={15} /> This log is append-only from database triggers. Historical fee and payment rows are not deleted by this audit feature.</p></section>;
}
