import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Ban,
  CheckCircle2,
  Eye,
  Film,
  Image as ImageIcon,
  Inbox,
  Megaphone,
  MessageCircle,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Upload,
  Users,
  X,
} from "lucide-react";
import "./MarketingWhatsAppManagement.css";

const API_BASE = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");

async function api(path, token, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) {
    throw new Error(result.message || "Request failed.");
  }
  return result;
}

function formatDateTime(iso) {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("en-IN", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Asia/Kolkata",
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

function formatSourceLabel(source) {
  const labels = {
    brochure_download: "Brochure",
    website_enquiry: "Website Enquiry",
    acst_registration: "ACST Form",
    yksat_registration: "YKSAT Form",
    whatsapp_inbound: "WhatsApp Chat",
    offline_form: "Offline Form",
    phone_call: "Phone Call",
    csv_import: "CSV Import",
    admitted_student: "Admitted Student",
  };
  return labels[source] || source || "Lead";
}

export default function MarketingWhatsAppManagement({ accessToken, showNotice }) {
  const [subTab, setSubTab] = useState("leads");

  // Leads CRM state
  const [leads, setLeads] = useState([]);
  const [summary, setSummary] = useState({ total: 0, eligible: 0, admittedExcluded: 0, optedOut: 0, manualExcluded: 0, inCooldown: 0 });
  const [leadsLoading, setLeadsLoading] = useState(true);
  const [filterExam, setFilterExam] = useState("");
  const [filterSource, setFilterSource] = useState("");
  const [onlyEligible, setOnlyEligible] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  // Add single offline lead
  const [showAddForm, setShowAddForm] = useState(false);
  const [newLead, setNewLead] = useState({
    fullName: "",
    phone: "",
    classLevel: "",
    targetExam: "JEE",
    source: "offline_form",
    notes: "",
    consentAccepted: false,
  });
  const [savingLead, setSavingLead] = useState(false);

  // Bulk CSV import
  const [showBulkForm, setShowBulkForm] = useState(false);
  const [csvText, setCsvText] = useState("");
  const [bulkConsent, setBulkConsent] = useState(false);
  const [importingBulk, setImportingBulk] = useState(false);

  // Campaigns state
  const [templates, setTemplates] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [campTitle, setCampTitle] = useState("");
  const [selectedTemplateKey, setSelectedTemplateKey] = useState("yk_custom_update");
  const [templateParams, setTemplateParams] = useState({});
  const [campExam, setCampExam] = useState("");
  const [campClass, setCampClass] = useState("");
  const [campSource, setCampSource] = useState("");
  const [campAudience, setCampAudience] = useState("leads_only");
  const [cooldownDays, setCooldownDays] = useState(3);
  const [dryRunResult, setDryRunResult] = useState(null);
  const [campaignBusy, setCampaignBusy] = useState(false);
  const [uploadedMedia, setUploadedMedia] = useState(null);
  const [uploadingMedia, setUploadingMedia] = useState(false);

  // Inbox state
  const [threads, setThreads] = useState([]);
  const [totalUnread, setTotalUnread] = useState(0);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [activePhone, setActivePhone] = useState("");
  const [activeThread, setActiveThread] = useState(null);
  const [replyText, setReplyText] = useState("");
  const [replyMedia, setReplyMedia] = useState(null);
  const [uploadingReplyMedia, setUploadingReplyMedia] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);

  const loadLeads = useCallback(async () => {
    setLeadsLoading(true);
    try {
      const qs = new URLSearchParams();
      if (filterExam) qs.set("exam", filterExam);
      if (filterSource) qs.set("source", filterSource);
      if (onlyEligible) qs.set("onlyEligible", "true");
      if (searchQuery.trim()) qs.set("search", searchQuery.trim());
      const res = await api(`/api/admin/marketing/leads?${qs.toString()}`, accessToken);
      setLeads(res.leads || []);
      setSummary(res.summary || { total: 0, eligible: 0, admittedExcluded: 0, optedOut: 0, manualExcluded: 0, inCooldown: 0 });
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setLeadsLoading(false);
    }
  }, [accessToken, filterExam, filterSource, onlyEligible, searchQuery, showNotice]);

  const loadCampaignData = useCallback(async () => {
    try {
      const [tplRes, campRes] = await Promise.all([
        api("/api/admin/marketing/templates", accessToken),
        api("/api/admin/marketing/campaigns", accessToken),
      ]);
      const tplList = tplRes.templates || [];
      setTemplates(tplList);
      setCampaigns(campRes.campaigns || []);
      if (tplList.length) {
        const chosen = tplList.find((t) => t.key === selectedTemplateKey) || tplList[0];
        if (chosen.key !== selectedTemplateKey) {
          setSelectedTemplateKey(chosen.key);
        }
        const defaults = {};
        for (const v of chosen.variables || []) {
          if (!v.auto) defaults[v.slot] = v.defaultValue || "";
        }
        setTemplateParams((prev) => (Object.keys(prev).length ? prev : defaults));
      }
    } catch (err) {
      showNotice(err.message, "error");
    }
  }, [accessToken, selectedTemplateKey, showNotice]);

  const loadInbox = useCallback(async () => {
    setInboxLoading(true);
    try {
      const res = await api("/api/admin/whatsapp/inbox", accessToken);
      setThreads(res.threads || []);
      setTotalUnread(res.totalUnread || 0);
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setInboxLoading(false);
    }
  }, [accessToken, showNotice]);

  const openThread = useCallback(async (phoneNormalized) => {
    setActivePhone(phoneNormalized);
    try {
      const res = await api(`/api/admin/whatsapp/inbox/${phoneNormalized}`, accessToken);
      setActiveThread(res);
      setThreads((prev) =>
        prev.map((t) => (t.phoneNormalized === phoneNormalized ? { ...t, unreadCount: 0 } : t))
      );
      setTotalUnread((prev) => {
        const currentThread = threads.find((t) => t.phoneNormalized === phoneNormalized);
        return Math.max(0, prev - (currentThread?.unreadCount || 0));
      });
    } catch (err) {
      showNotice(err.message, "error");
    }
  }, [accessToken, showNotice, threads]);

  useEffect(() => {
    void loadLeads();
  }, [loadLeads]);

  useEffect(() => {
    void loadCampaignData();
    void loadInbox();
  }, [loadCampaignData, loadInbox]);

  const activeTemplate = useMemo(
    () => templates.find((t) => t.key === selectedTemplateKey) || templates[0] || null,
    [templates, selectedTemplateKey]
  );

  const renderedPreview = useMemo(() => {
    if (!activeTemplate) return "";
    let text = activeTemplate.bodyPreview || "";
    for (const v of activeTemplate.variables || []) {
      if (v.auto) {
        text = text.replace(new RegExp(`\\{\\{${v.slot}\\}\\}`, "g"), "[Student Name]");
        continue;
      }
      if (v.media) continue;
      const val = String(templateParams[v.slot] ?? "").trim() || v.defaultValue || `{{${v.slot}}}`;
      text = text.replace(new RegExp(`\\{\\{${v.slot}\\}\\}`, "g"), val);
    }
    return text;
  }, [activeTemplate, templateParams]);

  const handleSelectTemplate = (key) => {
    setSelectedTemplateKey(key);
    setDryRunResult(null);
    setUploadedMedia(null);
    const chosen = templates.find((t) => t.key === key);
    if (chosen) {
      const nextParams = {};
      for (const v of chosen.variables || []) {
        if (!v.auto) nextParams[v.slot] = v.defaultValue || "";
      }
      setTemplateParams(nextParams);
    }
  };

  const uploadMediaFile = async (file) => {
    const response = await fetch(
      `${API_BASE}/api/admin/marketing/media/upload?fileName=${encodeURIComponent(file.name)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": file.type || "application/octet-stream",
          "X-File-Name": encodeURIComponent(file.name),
        },
        body: file,
      }
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success !== true) {
      throw new Error(result.message || "Media upload failed.");
    }
    return result;
  };

  const handleCampaignMediaUpload = async (event, slot, expectedType) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    if (expectedType === "image" && !file.type.startsWith("image/")) {
      showNotice("Please select a JPG, PNG, or WEBP image file.", "error");
      return;
    }
    if (expectedType === "video" && file.type !== "video/mp4" && !file.name.toLowerCase().endsWith(".mp4")) {
      showNotice("WhatsApp videos must be in MP4 format (max 16 MB).", "error");
      return;
    }

    setUploadingMedia(true);
    try {
      const uploaded = await uploadMediaFile(file);
      setUploadedMedia(uploaded);
      setTemplateParams((prev) => ({ ...prev, [slot]: uploaded.storagePath }));
      setDryRunResult(null);
      showNotice(`${uploaded.mediaKind === "video" ? "Video" : "Image"} uploaded and ready to broadcast!`, "success");
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setUploadingMedia(false);
    }
  };

  const handleInboxMediaUpload = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadingReplyMedia(true);
    try {
      const uploaded = await uploadMediaFile(file);
      setReplyMedia(uploaded);
      showNotice(`${uploaded.mediaKind === "video" ? "Video" : "Image"} attached. Click Send to deliver.`, "success");
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setUploadingReplyMedia(false);
    }
  };

  const handleAddLead = async (e) => {
    e.preventDefault();
    if (!newLead.consentAccepted) {
      showNotice("Please confirm WhatsApp consent before saving an offline lead.", "error");
      return;
    }
    setSavingLead(true);
    try {
      const res = await api("/api/admin/marketing/leads", accessToken, {
        method: "POST",
        body: newLead,
      });
      showNotice(res.message || "Lead added.", "success");
      setNewLead({ fullName: "", phone: "", classLevel: "", targetExam: "JEE", source: "offline_form", notes: "", consentAccepted: false });
      setShowAddForm(false);
      await loadLeads();
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setSavingLead(false);
    }
  };

  const handleCsvFileUpload = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setCsvText(String(reader.result || ""));
    reader.readAsText(file);
  };

  const handleBulkImport = async (e) => {
    e.preventDefault();
    if (!bulkConsent) {
      showNotice("Please confirm all imported contacts gave WhatsApp opt-in consent.", "error");
      return;
    }
    const lines = csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parsed = [];
    for (const line of lines) {
      const parts = line.split(",").map((p) => p.trim().replace(/^"|"$/g, ""));
      if (parts.length < 2) continue;
      if (/^name$/i.test(parts[0]) && /phone|mobile/i.test(parts[1])) continue;
      parsed.push({
        fullName: parts[0],
        phone: parts[1],
        classLevel: parts[2] || "",
        targetExam: parts[3] || "",
      });
    }

    if (!parsed.length) {
      showNotice("No valid rows found. Format: Name, 10-digit Phone, Class, Exam", "error");
      return;
    }

    setImportingBulk(true);
    try {
      const res = await api("/api/admin/marketing/leads/bulk", accessToken, {
        method: "POST",
        body: { leads: parsed, consentConfirmed: true, source: "csv_import", consentSource: "offline_csv_import" },
      });
      showNotice(res.message, "success");
      setCsvText("");
      setBulkConsent(false);
      setShowBulkForm(false);
      await loadLeads();
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setImportingBulk(false);
    }
  };

  const toggleLeadFlag = async (lead, field) => {
    try {
      const nextVal = field === "manualExcluded" ? !lead.manual_excluded : !lead.opted_out;
      await api(`/api/admin/marketing/leads/${lead.lead_id || lead.phone_normalized}`, accessToken, {
        method: "PATCH",
        body: {
          [field]: nextVal,
          fullName: lead.full_name,
          source: lead.source,
        },
      });
      showNotice("Lead status updated.", "success");
      await loadLeads();
    } catch (err) {
      showNotice(err.message, "error");
    }
  };

  const runCampaign = async (dryRun) => {
    if (!dryRun) {
      const count = dryRunResult?.eligibleCount ?? 0;
      const cost = dryRunResult?.estimatedCostInr ?? 0;
      if (!window.confirm(`Send WhatsApp update to ${count} eligible recipient(s)?\nEstimated Meta/Twilio cost: ~₹${cost}`)) {
        return;
      }
    }

    setCampaignBusy(true);
    try {
      const res = await api("/api/admin/marketing/campaigns/send", accessToken, {
        method: "POST",
        body: {
          title: campTitle.trim() || activeTemplate?.name || "Custom WhatsApp Update",
          templateKey: selectedTemplateKey,
          templateParams,
          audience: campAudience,
          filters: { exam: campExam, classLevel: campClass, source: campSource },
          cooldownDays: Number(cooldownDays) || 0,
          dryRun,
        },
      });
      if (dryRun) {
        setDryRunResult(res);
        showNotice(res.message, "success");
      } else {
        showNotice(`Campaign sent! Delivered: ${res.sent}, Failed: ${res.failed}, Skipped: ${res.skipped}`, "success");
        setDryRunResult(null);
        setCampTitle("");
        await Promise.all([loadCampaignData(), loadLeads()]);
      }
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setCampaignBusy(false);
    }
  };

  const handleSendReply = async (e) => {
    e.preventDefault();
    if (!activePhone || (!replyText.trim() && !replyMedia)) return;
    setSendingReply(true);
    try {
      const res = await api(`/api/admin/whatsapp/inbox/${activePhone}/reply`, accessToken, {
        method: "POST",
        body: {
          message: replyText.trim(),
          ...(replyMedia ? { mediaUrl: replyMedia.publicUrl, mediaKind: replyMedia.mediaKind } : {}),
        },
      });
      setReplyText("");
      setReplyMedia(null);
      setActiveThread((prev) =>
        prev ? { ...prev, messages: [...(prev.messages || []), res.message] } : prev
      );
      await loadInbox();
    } catch (err) {
      showNotice(err.message, "error");
    } finally {
      setSendingReply(false);
    }
  };

  return (
    <section className="mkt-admin">
      <div className="mkt-topbar">
        <div className="mkt-subtabs" role="tablist">
          <button
            type="button"
            className={subTab === "leads" ? "active" : ""}
            onClick={() => setSubTab("leads")}
          >
            <Users size={15} /> Leads ({summary.total})
          </button>
          <button
            type="button"
            className={subTab === "campaigns" ? "active" : ""}
            onClick={() => setSubTab("campaigns")}
          >
            <Megaphone size={15} /> Send Campaign
          </button>
          <button
            type="button"
            className={subTab === "inbox" ? "active" : ""}
            onClick={() => setSubTab("inbox")}
          >
            <Inbox size={15} /> WhatsApp Inbox
            {totalUnread > 0 && <span className="mkt-badge-red">{totalUnread}</span>}
          </button>
        </div>

        <button
          type="button"
          className="mkt-refresh-btn"
          onClick={() => {
            void loadLeads();
            void loadCampaignData();
            void loadInbox();
          }}
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      <p className="mkt-safety-note">
        <ShieldCheck size={14} /> Admitted students and STOP contacts are automatically excluded from all marketing broadcasts.
      </p>

      {subTab === "leads" && (
        <div className="mkt-panel">
          <div className="mkt-kpi-grid">
            <div className="mkt-kpi-card">
              <small>Total Leads</small>
              <strong>{summary.total}</strong>
            </div>
            <div className="mkt-kpi-card kpi-green">
              <small>Eligible to Message</small>
              <strong>{summary.eligible}</strong>
            </div>
            <div className="mkt-kpi-card kpi-blue">
              <small>Admitted (Auto-Excluded)</small>
              <strong>{summary.admittedExcluded}</strong>
            </div>
            <div className="mkt-kpi-card kpi-red">
              <small>Opted Out (STOP)</small>
              <strong>{summary.optedOut}</strong>
            </div>
          </div>

          <div className="mkt-toolbar">
            <div className="mkt-search-wrap">
              <Search size={15} />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by name, phone or note..."
              />
            </div>

            <select value={filterExam} onChange={(e) => setFilterExam(e.target.value)}>
              <option value="">All Exams</option>
              <option value="JEE">JEE</option>
              <option value="NEET">NEET</option>
              <option value="Foundation">Foundation</option>
              <option value="YKSAT">YKSAT</option>
              <option value="ACST">ACST</option>
            </select>

            <select value={filterSource} onChange={(e) => setFilterSource(e.target.value)}>
              <option value="">All Sources</option>
              <option value="brochure_download">Brochure Download</option>
              <option value="website_enquiry">Website Enquiry</option>
              <option value="acst_registration">ACST Registration</option>
              <option value="yksat_registration">YKSAT Registration</option>
              <option value="whatsapp_inbound">WhatsApp Chat</option>
              <option value="offline_form">Offline Form</option>
              <option value="csv_import">CSV Import</option>
            </select>

            <label className="mkt-inline-check">
              <input
                type="checkbox"
                checked={onlyEligible}
                onChange={(e) => setOnlyEligible(e.target.checked)}
              />
              Eligible only
            </label>

            <div className="mkt-toolbar-actions">
              <button
                type="button"
                className="mkt-btn-primary"
                onClick={() => { setShowAddForm((v) => !v); setShowBulkForm(false); }}
              >
                <Plus size={15} /> Add Offline Lead
              </button>
              <button
                type="button"
                className="mkt-btn-secondary"
                onClick={() => { setShowBulkForm((v) => !v); setShowAddForm(false); }}
              >
                <Upload size={15} /> Bulk CSV
              </button>
            </div>
          </div>

          {showAddForm && (
            <form className="mkt-drawer-form" onSubmit={handleAddLead}>
              <h4>Add Offline / Walk-in Lead</h4>
              <div className="mkt-form-grid">
                <input
                  required
                  placeholder="Student / Parent Name"
                  value={newLead.fullName}
                  onChange={(e) => setNewLead({ ...newLead, fullName: e.target.value })}
                />
                <input
                  required
                  placeholder="10-digit Mobile Number"
                  value={newLead.phone}
                  onChange={(e) => setNewLead({ ...newLead, phone: e.target.value })}
                />
                <input
                  placeholder="Class (e.g. Class 11th)"
                  value={newLead.classLevel}
                  onChange={(e) => setNewLead({ ...newLead, classLevel: e.target.value })}
                />
                <select
                  value={newLead.targetExam}
                  onChange={(e) => setNewLead({ ...newLead, targetExam: e.target.value })}
                >
                  <option value="JEE">JEE</option>
                  <option value="NEET">NEET</option>
                  <option value="Foundation">Foundation</option>
                  <option value="YKSAT">YKSAT</option>
                  <option value="Other">Other</option>
                </select>
                <select
                  value={newLead.source}
                  onChange={(e) => setNewLead({ ...newLead, source: e.target.value })}
                >
                  <option value="offline_form">Offline Enquiry Form</option>
                  <option value="phone_call">Phone Call Enquiry</option>
                </select>
                <input
                  placeholder="Optional note (e.g. School camp / Walk-in)"
                  value={newLead.notes}
                  onChange={(e) => setNewLead({ ...newLead, notes: e.target.value })}
                />
              </div>
              <label className="mkt-consent-box">
                <input
                  type="checkbox"
                  checked={newLead.consentAccepted}
                  onChange={(e) => setNewLead({ ...newLead, consentAccepted: e.target.checked })}
                  required
                />
                <span>I confirm this parent/student explicitly consented to receive Y.K. Classes admission &amp; scholarship updates on WhatsApp.</span>
              </label>
              <div className="mkt-drawer-actions">
                <button type="submit" className="mkt-btn-primary" disabled={!newLead.consentAccepted || savingLead}>
                  {savingLead ? "Saving..." : "Save Lead"}
                </button>
                <button type="button" className="mkt-btn-secondary" onClick={() => setShowAddForm(false)}>
                  Cancel
                </button>
              </div>
            </form>
          )}

          {showBulkForm && (
            <form className="mkt-drawer-form" onSubmit={handleBulkImport}>
              <h4>Bulk CSV Import (Opted-in Offline Leads)</h4>
              <p className="mkt-muted-note">Format per line: <code>Name, 10-digit Phone, Class, Exam</code> (e.g. <code>Rohan Sharma, 9876543210, Class 11th, JEE</code>)</p>
              <input type="file" accept=".csv,.txt" onChange={handleCsvFileUpload} />
              <textarea
                rows={5}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                placeholder={"Rohan Sharma, 9876543210, Class 11th, JEE\nAnanya Verma, 9812345678, Class 12th, NEET"}
              />
              <label className="mkt-consent-box">
                <input
                  type="checkbox"
                  checked={bulkConsent}
                  onChange={(e) => setBulkConsent(e.target.checked)}
                  required
                />
                <span>I confirm every contact in this CSV gave WhatsApp opt-in consent via Y.K. Classes offline forms / enquiries.</span>
              </label>
              <div className="mkt-drawer-actions">
                <button type="submit" className="mkt-btn-primary" disabled={!bulkConsent || importingBulk}>
                  {importingBulk ? "Importing..." : "Import Leads"}
                </button>
                <button type="button" className="mkt-btn-secondary" onClick={() => setShowBulkForm(false)}>
                  Cancel
                </button>
              </div>
            </form>
          )}

          {leadsLoading ? (
            <div className="mkt-empty">Loading marketing leads…</div>
          ) : !leads.length ? (
            <div className="mkt-empty">No leads match the current filters yet.</div>
          ) : (
            <div className="mkt-table-wrap">
              <table className="mkt-table">
                <thead>
                  <tr>
                    <th>Student / Contact</th>
                    <th>Phone</th>
                    <th>Class / Exam</th>
                    <th>Source &amp; Consent</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {leads.map((lead) => (
                    <tr key={lead.phone_normalized}>
                      <td>
                        <strong>{lead.full_name}</strong>
                        {lead.notes && <small className="mkt-subtext">{lead.notes}</small>}
                      </td>
                      <td><code>{lead.phone_intl}</code></td>
                      <td>
                        <span>{lead.class_level || "—"}</span>
                        {lead.target_exam && <small className="mkt-subtext">{lead.target_exam}</small>}
                      </td>
                      <td>
                        <span className="mkt-source-tag">{formatSourceLabel(lead.source)}</span>
                        <small className="mkt-subtext">{formatDateTime(lead.consent_given_at)}</small>
                      </td>
                      <td>
                        {lead.is_admitted ? (
                          <span className="mkt-pill pill-blue"><ShieldCheck size={13} /> Admitted · Excluded</span>
                        ) : lead.opted_out ? (
                          <span className="mkt-pill pill-red"><Ban size={13} /> Opted Out (STOP)</span>
                        ) : lead.manual_excluded ? (
                          <span className="mkt-pill pill-gray">Muted by Admin</span>
                        ) : (
                          <span className="mkt-pill pill-green"><CheckCircle2 size={13} /> Eligible</span>
                        )}
                      </td>
                      <td>
                        {!lead.is_admitted && (
                          <button
                            type="button"
                            className="mkt-mini-btn"
                            onClick={() => toggleLeadFlag(lead, "manualExcluded")}
                          >
                            {lead.manual_excluded ? "Unmute" : "Exclude"}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {subTab === "campaigns" && (
        <div className="mkt-panel">
          <div className="mkt-campaign-grid">
            <div className="mkt-campaign-builder">
              <h3>Send Custom Update</h3>
              <p className="mkt-muted-note">
                Type any custom announcement below, filter your target leads, check how many leads will receive it, and send on WhatsApp.
              </p>

              <div className="mkt-field">
                <label>Campaign Name (optional)</label>
                <input
                  value={campTitle}
                  onChange={(e) => setCampTitle(e.target.value)}
                  placeholder="e.g. New IIT-JEE Demo Classes Update"
                />
              </div>

              {templates.length > 1 && (
                <div className="mkt-field">
                  <label>Broadcast Type</label>
                  <select
                    value={selectedTemplateKey}
                    onChange={(e) => handleSelectTemplate(e.target.value)}
                  >
                    {templates.map((tpl) => (
                      <option key={tpl.key} value={tpl.key}>
                        {tpl.name} (~₹{tpl.estimatedCostInr}/msg)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {activeTemplate && (
                <>
                  <div className="mkt-vars-box">
                    {(activeTemplate.variables || [])
                      .filter((v) => !v.auto)
                      .map((v) => (
                        <div className="mkt-field" key={v.slot}>
                          <label>{v.label}</label>
                          {v.media ? (
                            <div className="mkt-media-upload-box">
                              <label className="mkt-media-upload-btn">
                                {v.media === "video" ? <Film size={16} /> : <ImageIcon size={16} />}
                                <span>
                                  {uploadingMedia
                                    ? "Uploading..."
                                    : uploadedMedia
                                      ? `Change ${v.media === "video" ? "Video" : "Image"} (${uploadedMedia.fileName})`
                                      : v.media === "video"
                                        ? "Upload MP4 Video (max 16 MB)"
                                        : "Upload Image / Poster (JPG, PNG, max 5 MB)"}
                                </span>
                                <input
                                  type="file"
                                  accept={v.media === "video" ? "video/mp4,.mp4" : "image/jpeg,image/png,image/webp"}
                                  onChange={(e) => handleCampaignMediaUpload(e, v.slot, v.media)}
                                  disabled={uploadingMedia}
                                  hidden
                                />
                              </label>
                              {uploadedMedia?.publicUrl && (
                                <div className="mkt-media-preview-wrap">
                                  {uploadedMedia.mediaKind === "video" ? (
                                    <video src={uploadedMedia.publicUrl} controls className="mkt-media-preview" />
                                  ) : (
                                    <img src={uploadedMedia.publicUrl} alt="Uploaded poster preview" className="mkt-media-preview" />
                                  )}
                                  <small>{(uploadedMedia.sizeBytes / (1024 * 1024)).toFixed(2)} MB · Ready to send</small>
                                </div>
                              )}
                            </div>
                          ) : v.multiline ? (
                            <textarea
                              rows={3}
                              value={templateParams[v.slot] ?? ""}
                              onChange={(e) => {
                                setDryRunResult(null);
                                setTemplateParams((prev) => ({ ...prev, [v.slot]: e.target.value }));
                              }}
                              placeholder={v.defaultValue}
                            />
                          ) : (
                            <input
                              value={templateParams[v.slot] ?? ""}
                              onChange={(e) => {
                                setDryRunResult(null);
                                setTemplateParams((prev) => ({ ...prev, [v.slot]: e.target.value }));
                              }}
                              placeholder={v.defaultValue}
                            />
                          )}
                        </div>
                      ))}
                  </div>

                  <div className="mkt-wa-preview">
                    <span>LIVE WHATSAPP MESSAGE PREVIEW</span>
                    <p>{renderedPreview}</p>
                  </div>
                </>
              )}

              <div className="mkt-field">
                <label>Who Should Receive This Update?</label>
                <select
                  value={campAudience}
                  onChange={(e) => { setCampAudience(e.target.value); setDryRunResult(null); }}
                >
                  <option value="leads_only">Leads Only (Non-Admitted — Admission Marketing)</option>
                  <option value="all_including_admitted">Leads + All Admitted Students (Result Updates / General Notice)</option>
                  <option value="admitted_only">Admitted Students &amp; Parents Only (Internal Updates / Results)</option>
                </select>
              </div>

              <div className="mkt-form-grid">
                <div className="mkt-field">
                  <label>Filter Exam</label>
                  <select value={campExam} onChange={(e) => { setCampExam(e.target.value); setDryRunResult(null); }}>
                    <option value="">All Exams</option>
                    <option value="JEE">JEE</option>
                    <option value="NEET">NEET</option>
                    <option value="Foundation">Foundation</option>
                    <option value="YKSAT">YKSAT</option>
                    <option value="ACST">ACST</option>
                  </select>
                </div>
                <div className="mkt-field">
                  <label>Filter Source</label>
                  <select value={campSource} onChange={(e) => { setCampSource(e.target.value); setDryRunResult(null); }}>
                    <option value="">All Sources</option>
                    <option value="brochure_download">Brochure Download</option>
                    <option value="website_enquiry">Website Enquiry</option>
                    <option value="acst_registration">ACST Registration</option>
                    <option value="yksat_registration">YKSAT Registration</option>
                    <option value="whatsapp_inbound">WhatsApp Chat</option>
                    <option value="offline_form">Offline Form</option>
                    <option value="csv_import">CSV Import</option>
                  </select>
                </div>
                <div className="mkt-field">
                  <label>Filter Class (optional)</label>
                  <input
                    value={campClass}
                    onChange={(e) => { setCampClass(e.target.value); setDryRunResult(null); }}
                    placeholder="e.g. Class 11th"
                  />
                </div>
                <div className="mkt-field">
                  <label>Min. Gap Between Messages (days)</label>
                  <input
                    type="number"
                    min={0}
                    max={90}
                    value={cooldownDays}
                    onChange={(e) => { setCooldownDays(e.target.value); setDryRunResult(null); }}
                  />
                </div>
              </div>

              <div className="mkt-campaign-actions">
                <button
                  type="button"
                  className="mkt-btn-secondary"
                  disabled={campaignBusy}
                  onClick={() => runCampaign(true)}
                >
                  <Eye size={15} /> {campaignBusy ? "Checking..." : "1. Check Audience & Cost"}
                </button>
                <button
                  type="button"
                  className="mkt-btn-danger"
                  disabled={campaignBusy || !dryRunResult || dryRunResult.eligibleCount === 0}
                  onClick={() => runCampaign(false)}
                >
                  <Send size={15} /> 2. Send Now ({dryRunResult?.eligibleCount ?? 0})
                </button>
              </div>

              {dryRunResult && (
                <div className="mkt-dryrun-box">
                  <strong>
                    Audience Check: {dryRunResult.eligibleCount} eligible lead(s) · Est. Cost: ~₹{dryRunResult.estimatedCostInr}
                  </strong>
                  {dryRunResult.eligibleCount === 0 ? (
                    <p className="mkt-dryrun-empty">
                      No non-admitted leads matched these filters right now (admitted students and STOP contacts are automatically excluded).
                    </p>
                  ) : dryRunResult.preview?.length > 0 && (
                    <ul>
                      {dryRunResult.preview.slice(0, 8).map((p) => (
                        <li key={p.phone}>{p.fullName} ({p.phone}) — {p.targetExam || formatSourceLabel(p.source)}</li>
                      ))}
                      {dryRunResult.eligibleCount > 8 && (
                        <li>…and {dryRunResult.eligibleCount - 8} more eligible lead(s)</li>
                      )}
                    </ul>
                  )}
                </div>
              )}
            </div>

            <div className="mkt-campaign-history">
              <h3>Automatic WhatsApp Triggers</h3>
              <ul className="mkt-auto-list">
                <li><strong>Website Enquiry</strong> — Confirmation + direct brochure link sent automatically</li>
                <li><strong>Brochure Download</strong> — Instant thank-you message sent automatically</li>
                <li><strong>ACST / YKSAT Registered</strong> — Confirmation sent automatically (+ offer to non-admitted)</li>
                <li><strong>ACST / YKSAT Opened</strong> — Auto-sent to all eligible leads + all admitted students when you open registrations</li>
              </ul>

              <h3 style={{ marginTop: "20px" }}>Recent Broadcasts</h3>
              {!campaigns.length ? (
                <div className="mkt-empty">No campaigns sent yet.</div>
              ) : (
                <div className="mkt-history-list">
                  {campaigns.map((c) => (
                    <article key={c.id} className="mkt-history-card">
                      <strong>{c.title}</strong>
                      <small>{c.template_key} · {formatDateTime(c.created_at)}</small>
                      <div className="mkt-history-stats">
                        <span className="pill-green">Sent: {c.sent_count}</span>
                        <span className="pill-red">Failed: {c.failed_count}</span>
                        <span className="pill-gray">Skipped: {c.skipped_count}</span>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {subTab === "inbox" && (
        <div className="mkt-panel mkt-inbox-layout">
          <aside className="mkt-thread-list">
            <div className="mkt-thread-list-head">
              <strong>Conversations ({threads.length})</strong>
              <button type="button" className="mkt-mini-btn" onClick={loadInbox} disabled={inboxLoading}>
                <RefreshCw size={13} />
              </button>
            </div>
            {!threads.length ? (
              <div className="mkt-empty">
                No incoming WhatsApp messages yet. Replies to +1 (555) 803-5597 will appear here automatically.
              </div>
            ) : (
              threads.map((t) => (
                <button
                  key={t.phoneNormalized}
                  type="button"
                  className={`mkt-thread-item ${activePhone === t.phoneNormalized ? "active" : ""}`}
                  onClick={() => openThread(t.phoneNormalized)}
                >
                  <div className="mkt-thread-top">
                    <strong>{t.profileName}</strong>
                    {t.unreadCount > 0 && <span className="mkt-badge-red">{t.unreadCount}</span>}
                  </div>
                  <small className="mkt-thread-phone">{t.phoneIntl}</small>
                  <p className="mkt-thread-snippet">{t.lastMessage}</p>
                  <div className="mkt-thread-foot">
                    <span>{formatDateTime(t.lastMessageAt)}</span>
                    {t.canFreeReply && <span className="mkt-free-pill">24h Free Reply</span>}
                  </div>
                </button>
              ))
            )}
          </aside>

          <div className="mkt-chat-pane">
            {!activeThread ? (
              <div className="mkt-empty mkt-chat-empty">
                <MessageCircle size={36} />
                <p>Select a conversation on the left to view messages and reply directly (FREE within 24 hours of user reply).</p>
              </div>
            ) : (
              <>
                <header className="mkt-chat-head">
                  <div>
                    <strong>{threads.find((t) => t.phoneNormalized === activePhone)?.profileName || activePhone}</strong>
                    <small>
                      {activeThread.canFreeReply
                        ? `24h Free Reply Window active until ${formatDateTime(activeThread.freeReplyExpiresAt)}`
                        : "24h Free Reply Window expired — send a Template from Campaigns to re-engage"}
                    </small>
                  </div>
                  <button type="button" className="mkt-mini-btn" onClick={() => openThread(activePhone)}>
                    <RefreshCw size={13} /> Refresh
                  </button>
                </header>

                <div className="mkt-chat-messages">
                  {(activeThread.messages || []).map((m) => (
                    <div key={m.id} className={`mkt-bubble ${m.direction}`}>
                      <p>{m.body}</p>
                      <small>
                        {m.is_auto_reply ? "Auto-reply · " : ""}
                        {formatDateTime(m.created_at)}
                      </small>
                    </div>
                  ))}
                </div>

                {replyMedia && (
                  <div className="mkt-reply-media-bar">
                    <span>
                      {replyMedia.mediaKind === "video" ? <Film size={14} /> : <ImageIcon size={14} />}
                      Attached: <strong>{replyMedia.fileName}</strong>
                    </span>
                    <button type="button" className="mkt-mini-btn" onClick={() => setReplyMedia(null)}>
                      <X size={13} /> Remove
                    </button>
                  </div>
                )}

                <form className="mkt-chat-composer" onSubmit={handleSendReply}>
                  <label
                    className={`mkt-attach-btn ${!activeThread.canFreeReply || uploadingReplyMedia ? "disabled" : ""}`}
                    title="Attach image (JPG/PNG) or video (MP4)"
                  >
                    <Paperclip size={16} />
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp,video/mp4,.mp4"
                      onChange={handleInboxMediaUpload}
                      disabled={!activeThread.canFreeReply || uploadingReplyMedia || sendingReply}
                      hidden
                    />
                  </label>
                  <input
                    type="text"
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    disabled={!activeThread.canFreeReply || sendingReply}
                    placeholder={
                      activeThread.canFreeReply
                        ? "Type reply or attach image/video (24h window)..."
                        : "24h reply window expired — use Send Campaign instead"
                    }
                  />
                  <button
                    type="submit"
                    className="mkt-btn-primary"
                    disabled={!activeThread.canFreeReply || (!replyText.trim() && !replyMedia) || sendingReply || uploadingReplyMedia}
                  >
                    <Send size={15} /> {sendingReply ? "Sending..." : "Send"}
                  </button>
                </form>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
