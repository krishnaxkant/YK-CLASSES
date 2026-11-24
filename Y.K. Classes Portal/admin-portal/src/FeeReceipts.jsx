import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarDays, Mail, Printer, RefreshCw, Search, Wallet } from "lucide-react";
import "./FeeReceipts.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const money = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const dateKey = (value) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(value));
const dateLabel = (value) => new Intl.DateTimeFormat("en-IN", { dateStyle: "full", timeZone: "Asia/Kolkata" }).format(new Date(value));

async function loadReceipts(token, from, to) {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const response = await fetch(`${API_BASE}/api/admin/fee-receipts${params.toString() ? `?${params.toString()}` : ""}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(result.message || "Could not load receipts.");
  return result.receipts || [];
}

export default function FeeReceipts({ accessToken, showNotice }) {
  const [receipts, setReceipts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(null);

  const refresh = useCallback(async () => {
    setLoading(true); setError("");
    try { setReceipts(await loadReceipts(accessToken, from, to)); }
    catch (e) { setError(e.message); showNotice(e.message, "error"); }
    finally { setLoading(false); }
  }, [accessToken, from, to, showNotice]);

  useEffect(() => { refresh(); }, [refresh]);

  const filtered = useMemo(() => receipts.filter((receipt) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [receipt.receipt_number, receipt.student_name, receipt.roll_number, receipt.course_name, receipt.batch_name, receipt.gateway_order_id].some((v) => String(v || "").toLowerCase().includes(q));
  }), [receipts, search]);

  const grouped = useMemo(() => {
    const map = new Map();
    for (const receipt of filtered) {
      const key = dateKey(receipt.receipt_date);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(receipt);
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [filtered]);

  return (
    <section className="fee-receipts-page">
      <div className="fee-receipts-heading"><div><span className="overline">ACADEMIC FINANCE / TRANSACTIONS</span><h2>Fee Receipts</h2><p>One receipt for every captured online or cash payment, grouped by payment date.</p></div><button type="button" className="secondary-button" onClick={refresh} disabled={loading}><RefreshCw size={15} className={loading ? "spin" : ""} /> Refresh</button></div>
      <div className="fee-receipts-toolbar"><label><span>From</span><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label><label><span>To</span><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label><label className="receipt-search"><Search size={15} /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search receipt, student, roll no. or course" /></label><button type="button" onClick={refresh} disabled={loading}><CalendarDays size={15} /> Apply</button></div>
      {error ? <div className="fee-receipts-error">{error}</div> : null}
      <div className="fee-receipts-count">{filtered.length} receipt transaction(s)</div>
      {loading ? <div className="fee-receipts-empty"><RefreshCw className="spin" /> Loading receipts…</div> : !grouped.length ? <div className="fee-receipts-empty">No receipts found for this date range.</div> : grouped.map(([day, dayReceipts]) => (
        <section className="fee-receipt-day" key={day}><header><div><span>PAYMENT DATE</span><h3>{dateLabel(dayReceipts[0].receipt_date)}</h3></div><strong>{dayReceipts.length} receipt(s)</strong></header>
          <div className="fee-receipt-list">{dayReceipts.map((receipt) => <article className="fee-receipt-row" key={receipt.id}><div className="fee-receipt-icon"><Wallet size={18} /></div><div className="fee-receipt-main"><strong>{receipt.receipt_number}</strong><span>{receipt.student_name} · {receipt.roll_number}</span><small>{receipt.original_class_name} · {receipt.course_name} · {receipt.batch_name || "Batch not assigned"}</small><small>{Number(receipt.registration_component_paise) > 0 && Number(receipt.installment_component_paise) === 0 ? "Registration Fee" : Number(receipt.registration_component_paise) > 0 && Number(receipt.installment_component_paise) > 0 ? "Registration Fee + 1st Installment" : receipt.installment_label || "Tuition Fee"} · {receipt.payment_method === "cash" ? "Cash" : "Online"}</small></div><div className="fee-receipt-amount"><strong>{money(receipt.amount_paise)}</strong><span className={`receipt-email-state email-${receipt.emailDelivery?.status || "not-queued"}`}><Mail size={12} />{receipt.emailDelivery?.status || "No email queued"}</span></div><button type="button" className="fee-receipt-open" onClick={() => setSelected(receipt)}>View receipt</button></article>)}</div>
        </section>
      ))}
      {selected ? <div className="receipt-print-modal" role="presentation"><article className="receipt-paper"><header><div><strong>Y.K. CLASSES</strong><span>{Number(selected.registration_component_paise) > 0 && Number(selected.installment_component_paise) === 0 ? "OFFICIAL REGISTRATION FEE RECEIPT" : Number(selected.registration_component_paise) > 0 && Number(selected.installment_component_paise) > 0 ? "ADMISSION & REGISTRATION FEE RECEIPT" : "OFFICIAL TUITION FEE RECEIPT"}</span></div><div><small>Receipt No.</small><strong>{selected.receipt_number}</strong></div></header><div className="receipt-paper-meta"><span>Payment date<strong>{new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(selected.receipt_date))}</strong></span><span>Payment mode<strong>{selected.payment_method === "cash" ? "Cash at institute" : "Online payment"}</strong></span></div><div className="receipt-paper-student"><h3>Student details</h3><p><span>Name</span><strong>{selected.student_name}</strong></p><p><span>Roll number</span><strong>{selected.roll_number}</strong></p><p><span>Class / Course</span><strong>{selected.original_class_name} · {selected.course_name}</strong></p><p><span>Batch / Session</span><strong>{selected.batch_name || "—"} · {selected.academic_year_label || "—"}</strong></p></div><div className="receipt-paper-student"><h3>Payment details</h3><p><span>Fee component</span><strong>{Number(selected.registration_component_paise) > 0 && Number(selected.installment_component_paise) === 0 ? "Registration Fee" : Number(selected.registration_component_paise) > 0 && Number(selected.installment_component_paise) > 0 ? "Registration Fee + First Installment" : selected.installment_label || "Tuition Installment"}</strong></p>{Number(selected.registration_component_paise) > 0 ? <p><span>Registration fee</span><strong>{money(selected.registration_component_paise)}</strong></p> : null}{Number(selected.installment_component_paise) > 0 ? <p><span>Installment amount</span><strong>{money(selected.installment_component_paise)}</strong></p> : null}<p><span>Transaction reference</span><strong>{selected.gateway_payment_id || selected.gateway_order_id}</strong></p><p className="receipt-total"><span>Total received</span><strong>{money(selected.amount_paise)}</strong></p></div><p className="receipt-paper-note">This receipt records the original class and academic session for this payment. Keep it for your records. For any discrepancy, contact Y.K. Classes.</p><footer><span>Student email: {selected.student_email || "—"}</span><span>Guardian email: {selected.guardian_email || "—"}</span></footer><div className="receipt-paper-actions"><button type="button" onClick={() => setSelected(null)}>Close</button><button type="button" onClick={() => window.print()}><Printer size={15} /> Print / Save PDF</button></div></article></div> : null}
    </section>
  );
}
