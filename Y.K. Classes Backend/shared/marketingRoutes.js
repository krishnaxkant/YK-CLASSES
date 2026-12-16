import crypto from "node:crypto";
import express from "express";

const OPT_OUT_KEYWORDS = new Set([
    "stop",
    "unsubscribe",
    "cancel",
    "end",
    "quit",
    "optout",
    "opt out",
    "opt-out",
    "band karo",
    "stop promotions",
    "no more messages"
]);

const OPT_IN_KEYWORDS = new Set([
    "start",
    "subscribe",
    "resume",
    "unstop"
]);

const leadCaptureAttempts = new Map();

function normalizeIndiaPhone10(rawPhone) {
    const digits = String(rawPhone || "").replace(/\D/g, "");
    if (digits.length === 10) return digits;
    if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
    if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
    return "";
}

function escapeXml(value) {
    return String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function buildTwimlMessage(text) {
    if (!text) return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(text)}</Message></Response>`;
}

function verifyTwilioWebhookSignature(req) {
    if (process.env.TWILIO_SKIP_SIGNATURE_CHECK === "true") return true;
    const authToken = (process.env.TWILIO_AUTH_TOKEN || "").trim();
    if (!authToken) return true;

    const receivedSig = String(req.get("X-Twilio-Signature") || "").trim();
    if (!receivedSig) return false;

    const protocol = (req.get("X-Forwarded-Proto") || req.protocol || "https").split(",")[0].trim();
    const host = req.get("X-Forwarded-Host") || req.get("host");
    const fullUrl = `${protocol}://${host}${req.originalUrl}`;

    const params = req.body && typeof req.body === "object" ? req.body : {};
    const sortedKeys = Object.keys(params).sort();
    let payload = fullUrl;
    for (const key of sortedKeys) {
        payload += key + String(params[key] ?? "");
    }

    const expectedSig = crypto
        .createHmac("sha1", authToken)
        .update(payload, "utf8")
        .digest("base64");

    const expectedBuf = Buffer.from(expectedSig, "utf8");
    const receivedBuf = Buffer.from(receivedSig, "utf8");
    if (expectedBuf.length !== receivedBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

export function registerMarketingAndWhatsAppRoutes({
    app,
    adminRouter,
    getSupabaseAdmin,
    sendTwilioTextMessage,
    formatIndiaIntlPhone,
    checkRateLimit,
    twilioTemplates
}) {
    // Manual broadcast templates shown in Admin Portal -> Send Campaign.
    // All event-triggered messages (Enquiry, Brochure, ACST/YKSAT Registration,
    // ACST/YKSAT Registrations Opened) run automatically in the background.
    const MARKETING_TEMPLATE_CATALOG = [
        {
            key: "yk_custom_update",
            name: "Custom Update / Announcement",
            category: "MARKETING",
            sid: twilioTemplates.customUpdate,
            bodyPreview: "Dear {{1}}, update from Y.K. Classes, Palwal: {{2}} — {{3}} Visit https://ykclasses.in or call +91 9518641228 for details. Reply STOP to opt out.",
            variables: [
                { slot: "1", label: "Student Name (auto-filled per lead)", auto: true },
                { slot: "2", label: "Update Headline", defaultValue: "New IIT-JEE & NEET Batch Update" },
                { slot: "3", label: "Your Custom Message", multiline: true, defaultValue: "Free demo classes start this Monday at 4 PM at Palwal Center. Limited seats available." }
            ],
            estimatedCostInr: 1.0
        }
    ];

    async function allowLeadCapture(req) {
        const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
        const key = `lead-capture:${ip}`;
        const windowSeconds = 10 * 60;
        const limit = 10;

        return checkRateLimit(key, limit, windowSeconds, () => {
            const now = Date.now();
            const current = leadCaptureAttempts.get(key) || { count: 0, resetAt: now + windowSeconds * 1000 };
            if (current.resetAt <= now) {
                current.count = 0;
                current.resetAt = now + windowSeconds * 1000;
            }
            current.count += 1;
            leadCaptureAttempts.set(key, current);
            if (leadCaptureAttempts.size > 5000) {
                for (const [k, v] of leadCaptureAttempts) {
                    if (v.resetAt <= now) leadCaptureAttempts.delete(k);
                }
            }
            return current.count <= limit;
        });
    }

    // =====================================================
    // 1. PUBLIC LEAD CAPTURE (Brochure Download & Enquiry)
    // Strictly requires explicit consentAccepted === true
    // =====================================================
    app.post("/api/public/leads/capture", async (req, res) => {
        try {
            if (!(await allowLeadCapture(req))) {
                return res.status(429).json({
                    success: false,
                    message: "Too many requests. Please try again after a few minutes."
                });
            }

            const body = req.body || {};
            const fullName = String(body.fullName || body.name || "").trim().slice(0, 120);
            const rawPhone = String(body.phone || "").trim();
            const classLevel = String(body.classLevel || "").trim().slice(0, 40) || null;
            const targetExam = String(body.targetExam || body.course || "").trim().slice(0, 60) || null;
            const source = ["brochure_download", "website_enquiry"].includes(body.source)
                ? body.source
                : "website_enquiry";
            const notes = String(body.message || body.notes || "").trim().slice(0, 500) || null;
            const consentAccepted = body.consentAccepted === true;

            if (!consentAccepted) {
                return res.status(400).json({
                    success: false,
                    message: "Please tick the WhatsApp & admission updates consent checkbox to continue."
                });
            }

            if (fullName.length < 2) {
                return res.status(400).json({
                    success: false,
                    message: "Please enter a valid student or parent name."
                });
            }

            const phone10 = normalizeIndiaPhone10(rawPhone);
            if (!/^[6-9]\d{9}$/.test(phone10)) {
                return res.status(400).json({
                    success: false,
                    message: "Please enter a valid 10-digit Indian mobile number."
                });
            }

            const phoneIntl = `+91${phone10}`;
            const nowIso = new Date().toISOString();
            const supabase = getSupabaseAdmin();

            const { data: lead, error: upsertError } = await supabase
                .from("marketing_leads")
                .upsert(
                    {
                        phone_normalized: phone10,
                        phone_intl: phoneIntl,
                        full_name: fullName,
                        class_level: classLevel,
                        target_exam: targetExam,
                        source,
                        consent_given: true,
                        consent_source: source,
                        consent_given_at: nowIso,
                        notes,
                        opted_out: false,
                        opted_out_at: null,
                        updated_at: nowIso
                    },
                    { onConflict: "phone_normalized" }
                )
                .select("id, phone_intl, full_name, source")
                .single();

            if (upsertError) throw upsertError;

            const brochureBaseUrl = (process.env.BROCHURE_PUBLIC_URL || "https://ykclasses.in/brochure").trim();
            const unlockedBrochureUrl = brochureBaseUrl.includes("?")
                ? `${brochureBaseUrl}&unlocked=1`
                : `${brochureBaseUrl}?unlocked=1`;

            // Send automatic WhatsApp message based on source (non-blocking)
            if (body.sendWhatsApp !== false) {
                if (source === "brochure_download") {
                    void sendTwilioTextMessage(phoneIntl, "", "whatsapp", {
                        contentSid: twilioTemplates.brochureDownloaded,
                        contentVariables: {
                            "1": fullName
                        }
                    }).catch((waErr) => {
                        console.warn(`Brochure download WhatsApp notice (${phoneIntl}):`, waErr.message);
                    });
                } else {
                    void sendTwilioTextMessage(phoneIntl, "", "whatsapp", {
                        contentSid: twilioTemplates.enquirySubmitted,
                        contentVariables: {
                            "1": fullName,
                            "2": unlockedBrochureUrl
                        }
                    }).catch((waErr) => {
                        console.warn(`Enquiry confirmation WhatsApp notice (${phoneIntl}):`, waErr.message);
                    });
                }
            }

            return res.status(200).json({
                success: true,
                leadId: lead?.id || null,
                brochureUrl: unlockedBrochureUrl,
                message: source === "brochure_download"
                    ? "Thank you! Your brochure is downloading and confirmation has been sent on WhatsApp."
                    : "Thank you! Your enquiry has been recorded."
            });
        } catch (error) {
            console.error("Public lead capture error:", error.message);
            return res.status(500).json({
                success: false,
                message: "Could not save your details right now. Please try again."
            });
        }
    });

    // =====================================================
    // 2. TWILIO 2-WAY INCOMING WHATSAPP WEBHOOK
    // Configure Twilio Sender Incoming URL:
    // POST https://api.ykclasses.in/api/webhooks/twilio-whatsapp
    // =====================================================
    app.post(
        "/api/webhooks/twilio-whatsapp",
        express.urlencoded({ extended: false }),
        async (req, res) => {
            try {
                if (!verifyTwilioWebhookSignature(req)) {
                    console.warn("[Twilio Webhook] Rejected request with invalid X-Twilio-Signature.");
                    return res.status(403).type("text/plain").send("Invalid Twilio signature");
                }

                const fromRaw = String(req.body?.From || "").replace(/^whatsapp:/i, "").trim();
                const bodyText = String(req.body?.Body || "").trim();
                const profileName = String(req.body?.ProfileName || "").trim().slice(0, 120) || null;
                const twilioSid = String(req.body?.MessageSid || req.body?.SmsMessageSid || "").trim() || null;

                const phone10 = normalizeIndiaPhone10(fromRaw);
                const phoneIntl = phone10 ? `+91${phone10}` : formatIndiaIntlPhone(fromRaw);
                const phoneKey = phone10 || phoneIntl.replace(/\D/g, "");

                if (!phoneKey || !bodyText) {
                    return res.status(200).type("text/xml").send(buildTwimlMessage(""));
                }

                const supabase = getSupabaseAdmin();
                const nowIso = new Date().toISOString();

                // 1. Save inbound message to 2-way WhatsApp Inbox
                await supabase.from("whatsapp_messages").insert({
                    phone_normalized: phoneKey,
                    phone_intl: phoneIntl,
                    profile_name: profileName,
                    direction: "inbound",
                    body: bodyText.slice(0, 4000),
                    twilio_sid: twilioSid,
                    is_auto_reply: false,
                    read_by_admin: false
                });

                const normalizedCmd = bodyText.toLowerCase().replace(/[^\w\s-]/g, "").trim();

                // 2. Handle Auto-STOP opt-out
                if (OPT_OUT_KEYWORDS.has(normalizedCmd)) {
                    await supabase.from("marketing_leads").upsert(
                        {
                            phone_normalized: phoneKey,
                            phone_intl: phoneIntl,
                            full_name: profileName || "WhatsApp Contact",
                            source: "whatsapp_inbound",
                            consent_given: false,
                            consent_source: "whatsapp_opt_out",
                            opted_out: true,
                            opted_out_at: nowIso,
                            updated_at: nowIso
                        },
                        { onConflict: "phone_normalized" }
                    );

                    const stopReply = "You have been unsubscribed from Y.K. Classes promotional WhatsApp updates. You will still receive important academic alerts if you are an enrolled student. Reply START anytime to re-subscribe.";
                    await supabase.from("whatsapp_messages").insert({
                        phone_normalized: phoneKey,
                        phone_intl: phoneIntl,
                        profile_name: profileName,
                        direction: "outbound",
                        body: stopReply,
                        is_auto_reply: true,
                        read_by_admin: true
                    });

                    return res.status(200).type("text/xml").send(buildTwimlMessage(stopReply));
                }

                // 3. Handle Re-subscribe (START)
                if (OPT_IN_KEYWORDS.has(normalizedCmd)) {
                    await supabase.from("marketing_leads").upsert(
                        {
                            phone_normalized: phoneKey,
                            phone_intl: phoneIntl,
                            full_name: profileName || "WhatsApp Contact",
                            source: "whatsapp_inbound",
                            consent_given: true,
                            consent_source: "whatsapp_inbound_chat",
                            consent_given_at: nowIso,
                            opted_out: false,
                            opted_out_at: null,
                            updated_at: nowIso
                        },
                        { onConflict: "phone_normalized" }
                    );

                    const startReply = "Welcome back! You are now subscribed to Y.K. Classes updates (IIT-JEE, NEET, Foundation & Scholarship Tests). Helpline: +91 9518641228.";
                    await supabase.from("whatsapp_messages").insert({
                        phone_normalized: phoneKey,
                        phone_intl: phoneIntl,
                        profile_name: profileName,
                        direction: "outbound",
                        body: startReply,
                        is_auto_reply: true,
                        read_by_admin: true
                    });

                    return res.status(200).type("text/xml").send(buildTwimlMessage(startReply));
                }

                // 4. Normal incoming enquiry/message: auto-capture opt-in lead if not yet in CRM
                if (phone10.length === 10) {
                    const { data: existingLead } = await supabase
                        .from("marketing_leads")
                        .select("id")
                        .eq("phone_normalized", phone10)
                        .maybeSingle();

                    if (!existingLead) {
                        await supabase.from("marketing_leads").insert({
                            phone_normalized: phone10,
                            phone_intl: phoneIntl,
                            full_name: profileName || "WhatsApp Enquirer",
                            source: "whatsapp_inbound",
                            consent_given: true,
                            consent_source: "whatsapp_inbound_chat",
                            consent_given_at: nowIso,
                            notes: `First WhatsApp message: ${bodyText.slice(0, 200)}`
                        });
                    }
                }

                // 5. Send 1 helpful auto-reply per 12 hours (avoid annoying repeat auto-replies in active chats)
                const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
                const { data: recentAuto } = await supabase
                    .from("whatsapp_messages")
                    .select("id")
                    .eq("phone_normalized", phoneKey)
                    .eq("direction", "outbound")
                    .eq("is_auto_reply", true)
                    .gte("created_at", twelveHoursAgo)
                    .limit(1);

                if (recentAuto && recentAuto.length > 0) {
                    return res.status(200).type("text/xml").send(buildTwimlMessage(""));
                }

                const autoReply = "Namaste! Thank you for messaging Y.K. Classes, Palwal. Our academic counselor has received your message and will reply shortly. For immediate assistance, call +91 9518641228 or visit https://ykclasses.in.";
                await supabase.from("whatsapp_messages").insert({
                    phone_normalized: phoneKey,
                    phone_intl: phoneIntl,
                    profile_name: profileName,
                    direction: "outbound",
                    body: autoReply,
                    is_auto_reply: true,
                    read_by_admin: true
                });

                return res.status(200).type("text/xml").send(buildTwimlMessage(autoReply));
            } catch (error) {
                console.error("[Twilio Webhook] Processing error:", error.message);
                return res.status(200).type("text/xml").send(buildTwimlMessage(""));
            }
        }
    );

    // =====================================================
    // 3. ADMIN MARKETING CRM & CAMPAIGNS (requireAdmin)
    // =====================================================
    adminRouter.get("/marketing/leads", async (req, res) => {
        try {
            const exam = String(req.query?.exam || "").trim() || null;
            const classLevel = String(req.query?.classLevel || "").trim() || null;
            const source = String(req.query?.source || "").trim() || null;
            const onlyEligible = String(req.query?.onlyEligible || "") === "true";
            const cooldownDays = Math.max(0, Math.min(Number(req.query?.cooldownDays || 0) || 0, 90));
            const search = String(req.query?.search || "").trim().toLowerCase();
            const limit = Math.max(1, Math.min(Number(req.query?.limit || 500) || 500, 2000));

            const { data, error } = await getSupabaseAdmin().rpc("service_list_marketing_leads", {
                p_exam: exam,
                p_class: classLevel,
                p_source: source,
                p_only_eligible: onlyEligible,
                p_cooldown_days: cooldownDays,
                p_limit: limit
            });

            if (error) throw error;

            let rows = data || [];
            if (search) {
                rows = rows.filter((r) =>
                    String(r.full_name || "").toLowerCase().includes(search) ||
                    String(r.phone_normalized || "").includes(search) ||
                    String(r.notes || "").toLowerCase().includes(search)
                );
            }

            const summary = {
                total: rows.length,
                eligible: rows.filter((r) => r.is_eligible).length,
                admittedExcluded: rows.filter((r) => r.is_admitted).length,
                optedOut: rows.filter((r) => r.opted_out).length,
                manualExcluded: rows.filter((r) => r.manual_excluded).length,
                inCooldown: rows.filter((r) => r.in_cooldown).length
            };

            return res.json({ success: true, summary, leads: rows });
        } catch (error) {
            console.error("Admin marketing leads error:", error.message);
            return res.status(500).json({ success: false, message: error.message || "Could not load marketing leads." });
        }
    });

    adminRouter.post("/marketing/leads", async (req, res) => {
        try {
            const body = req.body || {};
            const fullName = String(body.fullName || "").trim().slice(0, 120);
            const phone10 = normalizeIndiaPhone10(body.phone);
            const classLevel = String(body.classLevel || "").trim().slice(0, 40) || null;
            const targetExam = String(body.targetExam || "").trim().slice(0, 60) || null;
            const source = ["offline_form", "phone_call", "brochure_download", "website_enquiry", "yksat_registration", "csv_import"].includes(body.source)
                ? body.source
                : "offline_form";
            const consentSource = String(body.consentSource || source).trim().slice(0, 80);
            const notes = String(body.notes || "").trim().slice(0, 500) || null;

            if (body.consentAccepted !== true) {
                return res.status(400).json({ success: false, message: "Please confirm that WhatsApp consent was obtained from this lead." });
            }
            if (fullName.length < 2 || !/^[6-9]\d{9}$/.test(phone10)) {
                return res.status(400).json({ success: false, message: "Enter a valid name and 10-digit Indian mobile number." });
            }

            const nowIso = new Date().toISOString();
            const { data, error } = await getSupabaseAdmin()
                .from("marketing_leads")
                .upsert(
                    {
                        phone_normalized: phone10,
                        phone_intl: `+91${phone10}`,
                        full_name: fullName,
                        class_level: classLevel,
                        target_exam: targetExam,
                        source,
                        consent_given: true,
                        consent_source: consentSource,
                        consent_given_at: nowIso,
                        notes,
                        opted_out: false,
                        opted_out_at: null,
                        updated_at: nowIso
                    },
                    { onConflict: "phone_normalized" }
                )
                .select("*")
                .single();

            if (error) throw error;
            return res.status(201).json({ success: true, lead: data, message: "Offline lead saved with consent record." });
        } catch (error) {
            console.error("Admin add marketing lead error:", error.message);
            return res.status(400).json({ success: false, message: error.message || "Could not save lead." });
        }
    });

    adminRouter.post("/marketing/leads/bulk", async (req, res) => {
        try {
            const body = req.body || {};
            if (body.consentConfirmed !== true) {
                return res.status(400).json({ success: false, message: "Please confirm all imported contacts provided WhatsApp opt-in consent." });
            }
            const rawList = Array.isArray(body.leads) ? body.leads.slice(0, 1000) : [];
            if (!rawList.length) {
                return res.status(400).json({ success: false, message: "No leads provided for import." });
            }

            const defaultSource = String(body.source || "csv_import").trim().slice(0, 40);
            const defaultConsentSource = String(body.consentSource || "offline_csv_import").trim().slice(0, 80);
            const nowIso = new Date().toISOString();

            const deduped = new Map();
            let skippedInvalid = 0;

            for (const item of rawList) {
                const phone10 = normalizeIndiaPhone10(item?.phone);
                const fullName = String(item?.fullName || item?.name || "").trim().slice(0, 120);
                if (!/^[6-9]\d{9}$/.test(phone10) || fullName.length < 2) {
                    skippedInvalid++;
                    continue;
                }
                deduped.set(phone10, {
                    phone_normalized: phone10,
                    phone_intl: `+91${phone10}`,
                    full_name: fullName,
                    class_level: String(item?.classLevel || item?.class || "").trim().slice(0, 40) || null,
                    target_exam: String(item?.targetExam || item?.exam || "").trim().slice(0, 60) || null,
                    source: defaultSource,
                    consent_given: true,
                    consent_source: defaultConsentSource,
                    consent_given_at: nowIso,
                    notes: String(item?.notes || "").trim().slice(0, 500) || null,
                    updated_at: nowIso
                });
            }

            const rowsToUpsert = [...deduped.values()];
            if (!rowsToUpsert.length) {
                return res.status(400).json({ success: false, message: "No valid 10-digit Indian phone entries found." });
            }

            const { error } = await getSupabaseAdmin()
                .from("marketing_leads")
                .upsert(rowsToUpsert, { onConflict: "phone_normalized" });

            if (error) throw error;

            return res.status(201).json({
                success: true,
                imported: rowsToUpsert.length,
                skippedInvalid,
                message: `Imported ${rowsToUpsert.length} lead(s)${skippedInvalid ? ` (${skippedInvalid} invalid skipped)` : ""}. Already-admitted students are automatically excluded during broadcasts.`
            });
        } catch (error) {
            console.error("Admin bulk import leads error:", error.message);
            return res.status(400).json({ success: false, message: error.message || "Bulk import failed." });
        }
    });

    adminRouter.patch("/marketing/leads/:phoneOrId", async (req, res) => {
        try {
            const param = String(req.params.phoneOrId || "").trim();
            const body = req.body || {};
            const supabase = getSupabaseAdmin();
            const nowIso = new Date().toISOString();

            const isPhone = /^\d{10}$/.test(param);
            const updates = { updated_at: nowIso };
            if (typeof body.optedOut === "boolean") {
                updates.opted_out = body.optedOut;
                updates.opted_out_at = body.optedOut ? nowIso : null;
            }
            if (typeof body.manualExcluded === "boolean") {
                updates.manual_excluded = body.manualExcluded;
            }
            if (typeof body.classLevel === "string") updates.class_level = body.classLevel.trim().slice(0, 40) || null;
            if (typeof body.targetExam === "string") updates.target_exam = body.targetExam.trim().slice(0, 60) || null;
            if (typeof body.notes === "string") updates.notes = body.notes.trim().slice(0, 500) || null;

            let result;
            if (isPhone) {
                const { data: existing } = await supabase
                    .from("marketing_leads")
                    .select("id")
                    .eq("phone_normalized", param)
                    .maybeSingle();

                if (existing) {
                    result = await supabase.from("marketing_leads").update(updates).eq("id", existing.id).select("*").single();
                } else {
                    result = await supabase.from("marketing_leads").insert({
                        phone_normalized: param,
                        phone_intl: `+91${param}`,
                        full_name: String(body.fullName || "Lead").trim().slice(0, 120),
                        source: String(body.source || "acst_registration").slice(0, 40),
                        consent_given: true,
                        consent_source: "admin_update",
                        ...updates
                    }).select("*").single();
                }
            } else {
                result = await supabase.from("marketing_leads").update(updates).eq("id", param).select("*").single();
            }

            if (result.error) throw result.error;
            return res.json({ success: true, lead: result.data });
        } catch (error) {
            console.error("Admin update marketing lead error:", error.message);
            return res.status(400).json({ success: false, message: error.message || "Could not update lead." });
        }
    });

    adminRouter.get("/marketing/templates", (req, res) => {
        return res.json({ success: true, templates: MARKETING_TEMPLATE_CATALOG });
    });

    adminRouter.get("/marketing/campaigns", async (req, res) => {
        try {
            const { data, error } = await getSupabaseAdmin()
                .from("marketing_campaigns")
                .select("*")
                .order("created_at", { ascending: false })
                .limit(50);
            if (error) throw error;
            return res.json({ success: true, campaigns: data || [] });
        } catch (error) {
            console.error("Admin marketing campaigns list error:", error.message);
            return res.status(500).json({ success: false, message: "Could not load campaign history." });
        }
    });

    adminRouter.post("/marketing/campaigns/send", async (req, res) => {
        try {
            const body = req.body || {};
            const dryRun = body.dryRun !== false;
            const title = String(body.title || "Custom WhatsApp Update").trim().slice(0, 140);
            const templateKey = String(body.templateKey || "yk_custom_update").trim();
            const templateMeta = MARKETING_TEMPLATE_CATALOG.find((t) => t.key === templateKey);
            if (!templateMeta) {
                return res.status(400).json({ success: false, message: "Invalid marketing template selected." });
            }

            const filters = body.filters || {};
            const exam = String(filters.exam || "").trim() || null;
            const classLevel = String(filters.classLevel || "").trim() || null;
            const source = String(filters.source || "").trim() || null;
            const audience = ["leads_only", "all_including_admitted", "admitted_only"].includes(body.audience)
                ? body.audience
                : "leads_only";
            const cooldownDays = Math.max(0, Math.min(Number(body.cooldownDays ?? 3) || 0, 90));
            const limit = Math.max(1, Math.min(Number(body.limit ?? 200) || 200, 500));

            const supabase = getSupabaseAdmin();

            // Fetch opted-out phones so STOP users are NEVER messaged in any audience mode
            const { data: optedOutRows } = await supabase
                .from("marketing_leads")
                .select("phone_normalized")
                .eq("opted_out", true);
            const optedOutSet = new Set((optedOutRows || []).map((r) => r.phone_normalized).filter(Boolean));

            let eligible = [];
            const seenPhones = new Set();

            if (audience === "leads_only" || audience === "all_including_admitted") {
                const [leadsRes, admittedRes] = await Promise.all([
                    supabase.rpc("service_list_marketing_leads", {
                        p_exam: exam,
                        p_class: classLevel,
                        p_source: source,
                        p_only_eligible: true,
                        p_cooldown_days: cooldownDays,
                        p_limit: limit
                    }),
                    supabase.rpc("service_get_admitted_normalized_phones")
                ]);

                if (leadsRes.error) throw leadsRes.error;
                if (admittedRes.error) throw admittedRes.error;

                const admittedSet = new Set((admittedRes.data || []).map((r) => r.phone_normalized));
                for (const l of leadsRes.data || []) {
                    if (admittedSet.has(l.phone_normalized) || l.is_admitted || l.opted_out || l.manual_excluded || optedOutSet.has(l.phone_normalized)) {
                        continue;
                    }
                    if (!seenPhones.has(l.phone_normalized)) {
                        seenPhones.add(l.phone_normalized);
                        eligible.push(l);
                    }
                }
            }

            if (audience === "all_including_admitted" || audience === "admitted_only") {
                const admittedRecipients = await getActiveAdmittedRecipients(supabase, optedOutSet);
                for (const adm of admittedRecipients) {
                    if (classLevel && adm.class_level && !adm.class_level.toLowerCase().includes(classLevel.toLowerCase())) {
                        continue;
                    }
                    if (exam && adm.target_exam && !adm.target_exam.toLowerCase().includes(exam.toLowerCase())) {
                        continue;
                    }
                    if (!seenPhones.has(adm.phone_normalized)) {
                        seenPhones.add(adm.phone_normalized);
                        eligible.push(adm);
                    }
                }
            }

            eligible = eligible.slice(0, limit);
            const estimatedCostInr = Number((eligible.length * templateMeta.estimatedCostInr).toFixed(2));
            const audienceLabel = audience === "admitted_only"
                ? "admitted student/guardian contact(s)"
                : audience === "all_including_admitted"
                    ? "recipient(s) (leads + admitted students)"
                    : "eligible non-admitted lead(s)";

            if (dryRun) {
                return res.json({
                    success: true,
                    dryRun: true,
                    audience,
                    template: templateMeta,
                    eligibleCount: eligible.length,
                    estimatedCostInr,
                    cooldownDays,
                    preview: eligible.slice(0, 25).map((l) => ({
                        fullName: l.full_name,
                        phone: l.phone_intl,
                        classLevel: l.class_level,
                        targetExam: l.target_exam,
                        source: l.source
                    })),
                    message: `Audience ready: ${eligible.length} ${audienceLabel} (~₹${estimatedCostInr}). STOP contacts are automatically excluded.`
                });
            }

            if (!eligible.length) {
                return res.status(400).json({
                    success: false,
                    message: "No eligible recipients match these filters right now."
                });
            }

            const params = body.templateParams || {};

            const { data: campaign, error: campError } = await supabase
                .from("marketing_campaigns")
                .insert({
                    title,
                    template_key: templateMeta.key,
                    template_sid: templateMeta.sid,
                    template_params: params,
                    filters: { audience, exam, classLevel, source, cooldownDays },
                    total_targeted: eligible.length,
                    created_by: req.adminUser?.id || null
                })
                .select("*")
                .single();

            if (campError) throw campError;

            let sentCount = 0;
            let failedCount = 0;
            let skippedCount = 0;
            const sampleErrors = [];
            const nowIso = new Date().toISOString();

            for (const lead of eligible) {
                const vars = { "1": lead.full_name || "Student" };
                for (const v of templateMeta.variables) {
                    if (v.auto) continue;
                    const userVal = String(params[v.slot] ?? "").trim();
                    vars[v.slot] = userVal || v.defaultValue || "Y.K. Classes";
                }

                try {
                    const waRes = await sendTwilioTextMessage(lead.phone_intl, "", "whatsapp", {
                        contentSid: templateMeta.sid,
                        contentVariables: vars
                    });

                    if (waRes?.sent) {
                        sentCount++;
                        await supabase.from("marketing_campaign_logs").insert({
                            campaign_id: campaign.id,
                            lead_id: lead.lead_id || null,
                            phone_normalized: lead.phone_normalized,
                            phone_intl: lead.phone_intl,
                            recipient_name: lead.full_name,
                            status: "sent",
                            twilio_sid: waRes.sid || null
                        });

                        // Record last_campaigned_at so cooldown applies even for ACST-sourced leads
                        await supabase.from("marketing_leads").upsert(
                            {
                                phone_normalized: lead.phone_normalized,
                                phone_intl: lead.phone_intl,
                                full_name: lead.full_name || "Student",
                                class_level: lead.class_level,
                                target_exam: lead.target_exam,
                                source: lead.source || "acst_registration",
                                consent_given: true,
                                consent_source: lead.consent_source || "acst_registration",
                                last_campaigned_at: nowIso,
                                updated_at: nowIso
                            },
                            { onConflict: "phone_normalized" }
                        );
                    } else {
                        skippedCount++;
                        await supabase.from("marketing_campaign_logs").insert({
                            campaign_id: campaign.id,
                            lead_id: lead.lead_id || null,
                            phone_normalized: lead.phone_normalized,
                            phone_intl: lead.phone_intl,
                            recipient_name: lead.full_name,
                            status: "skipped",
                            error_message: waRes?.reason || "Skipped by provider"
                        });
                    }
                } catch (sendErr) {
                    failedCount++;
                    if (sampleErrors.length < 10) {
                        sampleErrors.push({ phone: lead.phone_intl, error: sendErr.message });
                    }
                    await supabase.from("marketing_campaign_logs").insert({
                        campaign_id: campaign.id,
                        lead_id: lead.lead_id || null,
                        phone_normalized: lead.phone_normalized,
                        phone_intl: lead.phone_intl,
                        recipient_name: lead.full_name,
                        status: "failed",
                        error_message: String(sendErr.message || "Delivery failed").slice(0, 500)
                    });
                }

                // Gentle throughput pacing (~6.5 msgs/sec)
                await new Promise((resolve) => setTimeout(resolve, 150));
            }

            await supabase
                .from("marketing_campaigns")
                .update({
                    sent_count: sentCount,
                    failed_count: failedCount,
                    skipped_count: skippedCount,
                    completed_at: new Date().toISOString()
                })
                .eq("id", campaign.id);

            return res.json({
                success: true,
                dryRun: false,
                campaignId: campaign.id,
                total: eligible.length,
                sent: sentCount,
                failed: failedCount,
                skipped: skippedCount,
                errors: sampleErrors
            });
        } catch (error) {
            console.error("Admin marketing campaign send error:", error.message);
            return res.status(500).json({ success: false, message: error.message || "Campaign broadcast failed." });
        }
    });

    // =====================================================
    // 4. ADMIN 2-WAY WHATSAPP INBOX (requireAdmin)
    // =====================================================
    adminRouter.get("/whatsapp/inbox", async (req, res) => {
        try {
            const { data, error } = await getSupabaseAdmin()
                .from("whatsapp_messages")
                .select("id, phone_normalized, phone_intl, profile_name, direction, body, is_auto_reply, read_by_admin, created_at")
                .order("created_at", { ascending: false })
                .limit(1000);

            if (error) throw error;

            const threadMap = new Map();
            const nowMs = Date.now();
            const dayMs = 24 * 60 * 60 * 1000;

            for (const msg of data || []) {
                const key = msg.phone_normalized;
                if (!threadMap.has(key)) {
                    threadMap.set(key, {
                        phoneNormalized: key,
                        phoneIntl: msg.phone_intl,
                        profileName: msg.profile_name || msg.phone_intl,
                        lastMessage: msg.body,
                        lastDirection: msg.direction,
                        lastMessageAt: msg.created_at,
                        lastInboundAt: msg.direction === "inbound" ? msg.created_at : null,
                        unreadCount: msg.direction === "inbound" && !msg.read_by_admin ? 1 : 0,
                        totalMessages: 1
                    });
                } else {
                    const thread = threadMap.get(key);
                    thread.totalMessages += 1;
                    if (!thread.profileName && msg.profile_name) thread.profileName = msg.profile_name;
                    if (!thread.lastInboundAt && msg.direction === "inbound") thread.lastInboundAt = msg.created_at;
                    if (msg.direction === "inbound" && !msg.read_by_admin) thread.unreadCount += 1;
                }
            }

            const threads = [...threadMap.values()].map((t) => {
                const lastInboundMs = t.lastInboundAt ? new Date(t.lastInboundAt).getTime() : 0;
                const canFreeReply = lastInboundMs > 0 && (nowMs - lastInboundMs) < dayMs;
                return {
                    ...t,
                    canFreeReply,
                    freeReplyExpiresAt: canFreeReply ? new Date(lastInboundMs + dayMs).toISOString() : null
                };
            });

            const totalUnread = threads.reduce((acc, t) => acc + t.unreadCount, 0);
            return res.json({ success: true, totalUnread, threads });
        } catch (error) {
            console.error("Admin WhatsApp inbox list error:", error.message);
            return res.status(500).json({ success: false, message: "Could not load WhatsApp inbox." });
        }
    });

    adminRouter.get("/whatsapp/inbox/:phone", async (req, res) => {
        try {
            const phoneKey = normalizeIndiaPhone10(req.params.phone) || String(req.params.phone || "").replace(/\D/g, "");
            if (!phoneKey) return res.status(400).json({ success: false, message: "Invalid phone number." });

            const supabase = getSupabaseAdmin();
            const { data: messages, error } = await supabase
                .from("whatsapp_messages")
                .select("*")
                .eq("phone_normalized", phoneKey)
                .order("created_at", { ascending: true })
                .limit(200);

            if (error) throw error;

            // Mark inbound messages in this thread as read
            await supabase
                .from("whatsapp_messages")
                .update({ read_by_admin: true })
                .eq("phone_normalized", phoneKey)
                .eq("direction", "inbound")
                .eq("read_by_admin", false);

            const lastInbound = [...(messages || [])].reverse().find((m) => m.direction === "inbound");
            const lastInboundMs = lastInbound ? new Date(lastInbound.created_at).getTime() : 0;
            const dayMs = 24 * 60 * 60 * 1000;
            const canFreeReply = lastInboundMs > 0 && (Date.now() - lastInboundMs) < dayMs;

            return res.json({
                success: true,
                phoneNormalized: phoneKey,
                canFreeReply,
                freeReplyExpiresAt: canFreeReply ? new Date(lastInboundMs + dayMs).toISOString() : null,
                messages: messages || []
            });
        } catch (error) {
            console.error("Admin WhatsApp thread load error:", error.message);
            return res.status(500).json({ success: false, message: "Could not load conversation." });
        }
    });

    adminRouter.post("/whatsapp/inbox/:phone/reply", async (req, res) => {
        try {
            const phoneKey = normalizeIndiaPhone10(req.params.phone) || String(req.params.phone || "").replace(/\D/g, "");
            const replyText = String(req.body?.message || "").trim();
            if (!phoneKey || !replyText || replyText.length > 1500) {
                return res.status(400).json({ success: false, message: "Enter a valid reply message (max 1500 characters)." });
            }

            const supabase = getSupabaseAdmin();
            const { data: lastInbound } = await supabase
                .from("whatsapp_messages")
                .select("phone_intl, profile_name, created_at")
                .eq("phone_normalized", phoneKey)
                .eq("direction", "inbound")
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();

            const lastInboundMs = lastInbound ? new Date(lastInbound.created_at).getTime() : 0;
            const within24h = lastInboundMs > 0 && (Date.now() - lastInboundMs) < 24 * 60 * 60 * 1000;

            if (!within24h) {
                return res.status(400).json({
                    success: false,
                    message: "24-hour free reply window has expired for this contact. Send an approved WhatsApp Template from Campaigns instead."
                });
            }

            const phoneIntl = lastInbound?.phone_intl || (phoneKey.length === 10 ? `+91${phoneKey}` : `+${phoneKey}`);
            const waRes = await sendTwilioTextMessage(phoneIntl, replyText, "whatsapp");

            const { data: savedMsg, error: saveError } = await supabase
                .from("whatsapp_messages")
                .insert({
                    phone_normalized: phoneKey,
                    phone_intl: phoneIntl,
                    profile_name: lastInbound?.profile_name || null,
                    direction: "outbound",
                    body: replyText,
                    twilio_sid: waRes?.sid || null,
                    is_auto_reply: false,
                    read_by_admin: true
                })
                .select("*")
                .single();

            if (saveError) throw saveError;

            return res.status(201).json({
                success: true,
                message: savedMsg
            });
        } catch (error) {
            console.error("Admin WhatsApp reply error:", error.message);
            return res.status(500).json({ success: false, message: error.message || "Could not send WhatsApp reply." });
        }
    });

    // Helper: fetch deduplicated phone list for all currently active admitted students & guardians
    async function getActiveAdmittedRecipients(supabase, optedOutSet = new Set()) {
        const recipients = [];
        const seen = new Set();
        try {
            const { data: enrollments, error: enrollErr } = await supabase
                .from("enrollments")
                .select("student_id, course_id")
                .eq("status", "active");
            if (enrollErr || !enrollments?.length) return recipients;

            const studentCourseMap = new Map();
            for (const row of enrollments) {
                if (row.student_id && !studentCourseMap.has(row.student_id)) {
                    studentCourseMap.set(row.student_id, row.course_id);
                }
            }

            const studentIds = [...studentCourseMap.keys()];
            const courseIds = [...new Set([...studentCourseMap.values()].filter(Boolean))];

            const [profilesRes, coursesRes, detailsRes] = await Promise.all([
                supabase.from("profiles").select("id, full_name").in("id", studentIds),
                courseIds.length
                    ? supabase.from("courses").select("id, class_code, course_name").in("id", courseIds)
                    : { data: [], error: null },
                supabase.rpc("admin_get_student_private_details", { p_student_ids: studentIds })
            ]);

            if (detailsRes.error) return recipients;

            const profileMap = new Map((profilesRes.data || []).map((p) => [p.id, p]));
            const courseMap = new Map((coursesRes.data || []).map((c) => [c.id, c]));

            for (const detail of detailsRes.data || []) {
                const profile = profileMap.get(detail.student_id);
                const course = courseMap.get(studentCourseMap.get(detail.student_id));
                const fullName = profile?.full_name || "Student";
                const classLabel = course?.class_code === "DR"
                    ? "Dropper"
                    : course?.class_code
                        ? `Class ${course.class_code}`
                        : null;
                const examLabel = course?.course_name || null;

                for (const rawPhone of [detail.student_phone, detail.guardian_phone]) {
                    const phone10 = normalizeIndiaPhone10(rawPhone);
                    if (!/^[6-9]\d{9}$/.test(phone10)) continue;
                    if (optedOutSet.has(phone10) || seen.has(phone10)) continue;
                    seen.add(phone10);
                    recipients.push({
                        lead_id: null,
                        phone_normalized: phone10,
                        phone_intl: `+91${phone10}`,
                        full_name: fullName,
                        class_level: classLabel,
                        target_exam: examLabel,
                        source: "admitted_student",
                        is_admitted: true
                    });
                }
            }
        } catch (err) {
            console.warn("getActiveAdmittedRecipients warning:", err.message);
        }
        return recipients;
    }

    // =====================================================
    // 5. AUTOMATIC REGISTRATION-OPEN BROADCASTS (ACST & YKSAT)
    // Triggered automatically when Admin flips ACST or YKSAT
    // registrations from Closed -> Open.
    // Sent to ALL eligible leads + ALL active admitted students/guardians
    // (so siblings & friends also stay informed). Respects STOP opt-outs.
    // =====================================================
    async function triggerAutoRegistrationOpenBroadcast(examType, adminUserId = null) {
        const isAcst = examType === "acst";
        const campaignTitle = isAcst
            ? "[Auto] ACST Registrations Opened"
            : "[Auto] YKSAT Registrations Opened";
        const templateKey = isAcst
            ? "yk_acst_registrations_open"
            : "yk_marketing_batch_invite";
        const templateSid = isAcst
            ? twilioTemplates.acstRegistrationsOpen
            : twilioTemplates.marketingBatchInvite;

        try {
            const supabase = getSupabaseAdmin();
            const [leadsRes, optedOutRes] = await Promise.all([
                supabase.rpc("service_list_marketing_leads", {
                    p_exam: null,
                    p_class: null,
                    p_source: null,
                    p_only_eligible: true,
                    p_cooldown_days: 0,
                    p_limit: 500
                }),
                supabase.from("marketing_leads").select("phone_normalized").eq("opted_out", true)
            ]);

            if (leadsRes.error) throw leadsRes.error;

            const optedOutSet = new Set((optedOutRes.data || []).map((r) => r.phone_normalized).filter(Boolean));
            const admittedRecipients = await getActiveAdmittedRecipients(supabase, optedOutSet);

            // Merge eligible leads + ALL active admitted students/guardians (deduplicated by 10-digit phone)
            const seenPhones = new Set();
            const eligible = [];
            for (const l of leadsRes.data || []) {
                if (l.opted_out || l.manual_excluded || optedOutSet.has(l.phone_normalized)) continue;
                if (!seenPhones.has(l.phone_normalized)) {
                    seenPhones.add(l.phone_normalized);
                    eligible.push(l);
                }
            }
            for (const adm of admittedRecipients) {
                if (!seenPhones.has(adm.phone_normalized)) {
                    seenPhones.add(adm.phone_normalized);
                    eligible.push(adm);
                }
            }

            if (!eligible.length) {
                console.log(`[Auto Broadcast] ${campaignTitle}: 0 eligible recipients — skipped.`);
                return { sent: 0, failed: 0, skipped: 0 };
            }

            const { data: campaign, error: campError } = await supabase
                .from("marketing_campaigns")
                .insert({
                    title: campaignTitle,
                    template_key: templateKey,
                    template_sid: templateSid,
                    template_params: { trigger: `${examType}_opened` },
                    filters: { autoTrigger: true, examType },
                    total_targeted: eligible.length,
                    created_by: adminUserId || null
                })
                .select("*")
                .single();

            if (campError) throw campError;

            let sentCount = 0;
            let failedCount = 0;
            let skippedCount = 0;
            const nowIso = new Date().toISOString();

            for (const lead of eligible) {
                const vars = isAcst
                    ? { "1": lead.full_name || "Student" }
                    : {
                        "1": lead.full_name || "Student",
                        "2": "IIT-JEE, NEET & Foundation 2026-27 Batches",
                        "3": "Register for YKSAT 2026 to win up to 100% tuition scholarship.",
                        "4": "https://ykclasses.in/yksat"
                    };

                try {
                    const waRes = await sendTwilioTextMessage(lead.phone_intl, "", "whatsapp", {
                        contentSid: templateSid,
                        contentVariables: vars
                    });

                    if (waRes?.sent) {
                        sentCount++;
                        await supabase.from("marketing_campaign_logs").insert({
                            campaign_id: campaign.id,
                            lead_id: lead.lead_id || null,
                            phone_normalized: lead.phone_normalized,
                            phone_intl: lead.phone_intl,
                            recipient_name: lead.full_name,
                            status: "sent",
                            twilio_sid: waRes.sid || null
                        });
                    } else {
                        skippedCount++;
                    }
                } catch (sendErr) {
                    failedCount++;
                    await supabase.from("marketing_campaign_logs").insert({
                        campaign_id: campaign.id,
                        lead_id: lead.lead_id || null,
                        phone_normalized: lead.phone_normalized,
                        phone_intl: lead.phone_intl,
                        recipient_name: lead.full_name,
                        status: "failed",
                        error_message: String(sendErr.message || "Send failed").slice(0, 500)
                    });
                }
            }

            await supabase
                .from("marketing_campaigns")
                .update({
                    sent_count: sentCount,
                    failed_count: failedCount,
                    skipped_count: skippedCount,
                    completed_at: nowIso
                })
                .eq("id", campaign.id);

            console.log(`[Auto Broadcast] ${campaignTitle}: sent=${sentCount}, failed=${failedCount}, skipped=${skippedCount}`);
            return { sent: sentCount, failed: failedCount, skipped: skippedCount };
        } catch (err) {
            console.error(`[Auto Broadcast] ${campaignTitle} error:`, err.message);
            return { sent: 0, failed: 0, skipped: 0, error: err.message };
        }
    }

    return {
        triggerAutoRegistrationOpenBroadcast
    };
}
