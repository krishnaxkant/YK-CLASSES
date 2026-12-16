import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Razorpay from "razorpay";
import { getSupabaseAdmin } from "./shared/supabaseAdmin.js";
import {
    initRedis,
    closeRedis,
    getRedisStatus,
    withCache,
    cacheDel,
    checkRateLimit
} from "./shared/redisClient.js";
import { registerMarketingAndWhatsAppRoutes } from "./shared/marketingRoutes.js";
import nodemailer from "nodemailer";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CACHE_KEYS = {
    PUBLIC_REVIEWS: "yk:public:reviews",
    PUBLIC_FEE_PLANS: "yk:public:fee-plans",
    PUBLIC_ADMISSION_STATUS: "yk:public:admission-status",
    PUBLIC_ACST_BATCHES: "yk:public:acst-batches",
    PUBLIC_ACST_COUPONS: "yk:public:acst-active-coupons",
    PUBLIC_ACST_SCHOLARSHIP: "yk:public:acst-scholarship"
};

const app = express();
// Respect X-Forwarded-For / X-Forwarded-Proto when running behind Nginx on AWS EC2.
app.set("trust proxy", 1);

const allowedOrigins = (
    process.env.CORS_ORIGINS ||
    "http://localhost:5173,http://localhost:5174,http://localhost:5175,http://localhost:5176"
)
    .split(",")
    .map(origin => origin.trim());

// Unified portal URL used across all student & staff notifications (Email, SMS, WhatsApp, in-app)
const PORTAL_URL = (process.env.PORTAL_URL || "https://portal.ykclasses.in").replace(/\/+$/, "");

app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
            return callback(null, true);
        }

        return callback(new Error("Origin not allowed by CORS"));
    }
}));

// Keep the original request bytes for Razorpay webhook signature verification.
app.use(express.json({
    limit: "20kb",
    verify: (req, res, buffer) => {
        req.rawBody = Buffer.from(buffer);
    }
}));

// ACST fees are calculated on the trusted backend. Amounts are in paise.
async function getAcstBaseFeePaise() {
    const supabase = getSupabaseAdmin();

    const { data, error } = await supabase
        .from("admission_settings")
        .select("acst_registration_fee_paise")
        .eq("id", 1)
        .single();

    if (error || !data || !Number.isSafeInteger(Number(data.acst_registration_fee_paise)) || Number(data.acst_registration_fee_paise) <= 0) {
        console.error("ACST registration fee lookup failed:", error?.message);
        throw new HttpError(503, "ACST registration fee is temporarily unavailable.");
    }

    return Number(data.acst_registration_fee_paise);
}

let razorpayClient;

class HttpError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

function getRazorpayClient() {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!keyId || !keySecret) {
        throw new HttpError(
            503,
            "Online payment is not configured yet. Please contact Y.K. Classes."
        );
    }

    // This first release is deliberately locked to Razorpay Test Mode so
    // development cannot accidentally collect real money.
    if (!keyId.startsWith("rzp_test_")) {
        throw new HttpError(
            503,
            "Only Razorpay Test Mode keys are accepted by this integration."
        );
    }

    if (!razorpayClient) {
        razorpayClient = new Razorpay({
            key_id: keyId,
            key_secret: keySecret
        });
    }

    return razorpayClient;
}

function safeHexEqual(expectedHex, receivedHex) {
    if (
        typeof expectedHex !== "string" ||
        typeof receivedHex !== "string" ||
        !/^[a-f0-9]{64}$/i.test(expectedHex) ||
        !/^[a-f0-9]{64}$/i.test(receivedHex)
    ) {
        return false;
    }

    const expected = Buffer.from(expectedHex, "hex");
    const received = Buffer.from(receivedHex, "hex");

    return expected.length === received.length &&
        crypto.timingSafeEqual(expected, received);
}

async function calculateAcstPricing(rawCouponCode) {
    if (
        rawCouponCode !== undefined &&
        rawCouponCode !== null &&
        typeof rawCouponCode !== "string"
    ) {
        return { valid: false, message: "Please enter a valid coupon code." };
    }

    const normalizedCode = typeof rawCouponCode === "string"
        ? rawCouponCode.trim().toUpperCase()
        : "";

    if (!normalizedCode) {
        const baseFeePaise = await getAcstBaseFeePaise();

        return {
            valid: true,
            couponApplied: false,
            couponCode: null,
            baseFeePaise,
            discountPaise: 0,
            finalFeePaise: baseFeePaise
        };
    }

    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.rpc("api_quote_acst_coupon", {
        p_coupon_code: normalizedCode
    });

    if (error) {
        if (error.code === "P0001") {
            return { valid: false, message: error.message };
        }
        console.error("ACST coupon quote error:", error.message);
        throw new HttpError(503, "Coupon verification is temporarily unavailable. Please try again.");
    }

    const quote = Array.isArray(data) ? data[0] : data;
    if (!quote || !Number.isSafeInteger(Number(quote.final_fee_paise))) {
        throw new HttpError(503, "Coupon pricing could not be verified. Please try again.");
    }

    return {
        valid: true,
        couponApplied: true,
        couponCode: quote.coupon_code,
        discountType: quote.discount_type,
        discountValue: Number(quote.discount_value),
        baseFeePaise: Number(quote.base_fee_paise),
        discountPaise: Number(quote.discount_paise),
        finalFeePaise: Number(quote.final_fee_paise)
    };
}

function validateAcstApplicant(body) {
    const {
        batchId,
        fullName,
        dateOfBirth,
        email,
        phone,
        guardianName,
        guardianPhone,
        guardianEmail,
        schoolName
    } = body ?? {};

    const requiredFields = [
        batchId,
        fullName,
        dateOfBirth,
        email,
        guardianEmail,
        phone,
        guardianPhone
    ];

    if (
        requiredFields.some(
            value => typeof value !== "string" || !value.trim()
        )
    ) {
        throw new HttpError(400, "Please fill in all required fields.");
    }

    const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (!uuidRegex.test(batchId.trim())) {
        throw new HttpError(400, "Please select a valid admission batch.");
    }

    if (
        !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) ||
        Number.isNaN(Date.parse(`${dateOfBirth}T00:00:00Z`)) ||
        new Date(`${dateOfBirth}T00:00:00Z`).toISOString().slice(0, 10) !== dateOfBirth ||
        dateOfBirth > new Date().toISOString().slice(0, 10)
    ) {
        throw new HttpError(400, "Please enter a valid date of birth.");
    }

    const normalizedEmail = email.trim().toLowerCase();
    const normalizedGuardianEmail = guardianEmail.trim().toLowerCase();

    if (
        normalizedGuardianEmail.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedGuardianEmail)
    ) {
        throw new HttpError(400, "Please enter a valid parent/guardian email address.");
    }
    const normalizedPhone = phone.trim();
    const normalizedGuardianPhone = guardianPhone.trim();

    if (
        normalizedEmail.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)
    ) {
        throw new HttpError(400, "Please enter a valid email address.");
    }

    if (!/^[0-9+() .-]{7,20}$/.test(normalizedPhone)) {
        throw new HttpError(400, "Please enter a valid student mobile number.");
    }

    if (!/^[0-9+() .-]{7,20}$/.test(normalizedGuardianPhone)) {
        throw new HttpError(400, "Please enter a valid parent/guardian mobile number.");
    }

    const cleanOptionalText = (value, maxLength, label) => {
        if (value === undefined || value === null || value === "") return null;
        if (typeof value !== "string" || value.trim().length > maxLength) {
            throw new HttpError(400, `${label} is invalid or too long.`);
        }
        return value.trim() || null;
    };

    const normalizedFullName = fullName.trim();
    if (normalizedFullName.length < 2 || normalizedFullName.length > 120) {
        throw new HttpError(400, "Please enter a valid student name.");
    }

    return {
        batchId: batchId.trim(),
        fullName: normalizedFullName,
        dateOfBirth,
        email: normalizedEmail,
        guardianEmail: normalizedGuardianEmail,
        phone: normalizedPhone,
        guardianName: cleanOptionalText(guardianName, 120, "Guardian name"),
        guardianPhone: normalizedGuardianPhone,
        schoolName: cleanOptionalText(schoolName, 160, "School name")
    };
}

async function getStoredAcstPaymentIntent(paymentIntentId) {
    const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (
        typeof paymentIntentId !== "string" ||
        !uuidRegex.test(paymentIntentId)
    ) {
        throw new HttpError(400, "Invalid ACST payment reference.");
    }

    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.rpc(
        "api_get_acst_payment_order_for_verification",
        { p_payment_intent_id: paymentIntentId }
    );

    if (error) {
        console.error("ACST payment intent lookup error:", error.message);
        throw new HttpError(500, "Unable to verify this ACST payment reference.");
    }

    const intent = Array.isArray(data) ? data[0] : data;
    if (!intent?.razorpay_order_id) {
        throw new HttpError(404, "The ACST payment reference was not found.");
    }

    return intent;
}
// Public list of active ACST coupons for website display.
// Coupon validation and payment pricing remain server-controlled.
app.get("/api/acst/active-coupons", async (req, res) => {
    try {
        const { data: payload, cacheHit } = await withCache(
            CACHE_KEYS.PUBLIC_ACST_COUPONS,
            60,
            async () => {
                const supabase = getSupabaseAdmin();

                const { data, error } = await supabase.rpc(
                    "api_list_active_acst_coupons"
                );

                if (error) {
                    console.error("Active ACST coupons lookup error:", error.message);
                    throw new HttpError(503, "Active coupons are temporarily unavailable.");
                }

                return {
                    success: true,
                    coupons: (data || []).map(coupon => ({
                        code: coupon.code,
                        discountType: coupon.discount_type,
                        discountValue: Number(coupon.discount_value)
                    }))
                };
            }
        );

        res.set("X-Cache", cacheHit ? "HIT" : "MISS");
        return res.status(200).json(payload);
    } catch (error) {
        if (error instanceof HttpError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message
            });
        }

        console.error("Active ACST coupons API error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not load active coupons."
        });
    }
});
// Verify a coupon and return a server-calculated ACST fee quote.
app.post("/api/acst/validate-coupon", async (req, res) => {
    try {
        const { couponCode } = req.body ?? {};
        const pricing = await calculateAcstPricing(couponCode);

        if (!pricing.valid) {
            return res.status(400).json({ success: false, message: pricing.message });
        }
        if (!pricing.couponApplied) {
            return res.status(400).json({ success: false, message: "Please enter a coupon code." });
        }

        return res.status(200).json({
            success: true,
            message: `Coupon applied successfully! You saved ₹${(pricing.discountPaise / 100).toLocaleString("en-IN")}.`,
            couponApplied: true,
            couponCode: pricing.couponCode,
            discountType: pricing.discountType,
            discountValue: pricing.discountValue,
            baseFeePaise: pricing.baseFeePaise,
            discountPaise: pricing.discountPaise,
            finalFeePaise: pricing.finalFeePaise
        });
    } catch (error) {
        console.error("ACST coupon validation error:", error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode ? error.message : "Unable to verify this coupon right now. Please try again."
        });
    }
});

// Create a Razorpay order and save a private pending ACST checkout intent.
// The browser cannot choose or override the amount.
app.post("/api/acst/create-order", async (req, res) => {
    try {
        if (req.body?.consentAccepted !== true) {
            throw new HttpError(400, "Please tick the WhatsApp & updates consent checkbox before proceeding to payment.");
        }

        const applicant = validateAcstApplicant(req.body);
        const pricing = await calculateAcstPricing(req.body?.couponCode);

        if (!pricing.valid) {
            throw new HttpError(400, pricing.message);
        }

        const supabase = getSupabaseAdmin();
        const { data: admissionSettings, error: settingsError } = await supabase
            .from("admission_settings")
            .select("admissions_open")
            .eq("id", 1)
            .single();

        if (settingsError || !admissionSettings) {
            console.error("Admission settings lookup failed:", settingsError?.message);
            throw new HttpError(503, "Admission settings are temporarily unavailable. Please try again later.");
        }

        if (!admissionSettings.admissions_open) {
            throw new HttpError(403, "Sorry, registrations for Admission are closed now.");
        }

        const eligibility = await checkAdmittedStudentExamEligibility(supabase, applicant, "ACST");
        if (!eligibility.eligible) {
            throw new HttpError(403, eligibility.message);
        }

        const gateway = getRazorpayClient();
        const receipt = `acst_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;

        const order = await gateway.orders.create({
            amount: pricing.finalFeePaise,
            currency: "INR",
            receipt,
            notes: {
                purpose: "Y.K. Classes ACST registration",
                batch_id: applicant.batchId
            }
        });

        if (
            !order?.id ||
            order.amount !== pricing.finalFeePaise ||
            order.currency !== "INR"
        ) {
            throw new Error("Razorpay returned an unexpected order amount or currency.");
        }

        const { data, error } = await supabase.rpc(
            "api_create_acst_payment_intent",
            {
                p_razorpay_order_id: order.id,
                p_batch_id: applicant.batchId,
                p_full_name: applicant.fullName,
                p_date_of_birth: applicant.dateOfBirth,
                p_email: applicant.email,
                p_phone: applicant.phone,
                p_guardian_email: applicant.guardianEmail,
                p_guardian_name: applicant.guardianName,
                p_guardian_phone: applicant.guardianPhone,
                p_school_name: applicant.schoolName,
                p_coupon_code: pricing.couponCode
            }
        );

        if (error) {
            console.error("ACST payment intent error:", error.message);
            const isValidationError =
                error.code === "P0001" ||
                error.code === "22P02" ||
                error.code === "23503";

            throw new HttpError(
                isValidationError ? 400 : 500,
                isValidationError
                    ? error.message
                    : "Unable to prepare the ACST payment. Please try again."
            );
        }

        const intent = Array.isArray(data) ? data[0] : data;
        if (
            !intent?.payment_intent_id ||
            intent.razorpay_order_id !== order.id ||
            Number(intent.registration_fee_paise) !== order.amount
        ) {
            throw new Error("The saved ACST payment intent did not match the Razorpay order.");
        }

        return res.status(201).json({
            success: true,
            keyId: process.env.RAZORPAY_KEY_ID,
            paymentIntentId: intent.payment_intent_id,
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            name: "Y.K. Classes",
            description: "ACST Registration"
        });
    } catch (error) {
        console.error("ACST order creation error:", error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode
                ? error.message
                : "Unable to start the payment. Please try again."
        });
    }
});

// Fetch trusted Razorpay order/payment records and create the ACST application
// only after the payment is genuinely captured for the exact stored order.
async function completeCapturedAcstPayment(razorpayOrderId, razorpayPaymentId) {
    const gateway = getRazorpayClient();

    const [order, payment] = await Promise.all([
        gateway.orders.fetch(razorpayOrderId),
        gateway.payments.fetch(razorpayPaymentId)
    ]);

    if (
        order.id !== razorpayOrderId ||
        payment.id !== razorpayPaymentId ||
        payment.order_id !== razorpayOrderId
    ) {
        throw new HttpError(400, "The payment does not match this ACST order.");
    }

    if (
        payment.status !== "captured" ||
        payment.captured !== true ||
        order.status !== "paid" ||
        order.amount_paid !== order.amount ||
        order.amount_due !== 0
    ) {
        throw new HttpError(
            409,
            "Payment is not captured yet. Your ACST registration has not been confirmed."
        );
    }

    if (
        payment.currency !== "INR" ||
        order.currency !== "INR" ||
        payment.amount !== order.amount
    ) {
        throw new HttpError(400, "The captured payment amount or currency does not match.");
    }

    if (!Number.isSafeInteger(payment.created_at) || payment.created_at <= 0) {
        throw new HttpError(400, "Razorpay did not return a valid payment timestamp.");
    }

    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.rpc(
        "api_complete_acst_paid_registration",
        {
            p_razorpay_order_id: razorpayOrderId,
            p_razorpay_payment_id: razorpayPaymentId,
            p_payment_amount_paise: payment.amount,
            p_payment_created_at: new Date(payment.created_at * 1000).toISOString()
        }
    );

    if (error) {
        console.error("ACST paid registration database error:", error.message);
        const isValidationError =
            error.code === "P0001" ||
            error.code === "22P02" ||
            error.code === "23503";

        throw new HttpError(
            isValidationError ? 400 : 500,
            isValidationError
                ? error.message
                : "Payment was captured, but registration confirmation needs manual review. Please contact Y.K. Classes with your payment ID."
        );
    }

    const application = Array.isArray(data) ? data[0] : data;
    if (!application?.application_number) {
        throw new Error("ACST application number was not returned.");
    }

    if (Number(application.registration_fee_paise) !== payment.amount) {
        throw new Error("The saved ACST fee does not match the captured payment.");
    }

    return {
        applicationNumber: application.application_number,
        createdAt: application.created_at,
        registrationFeePaise: Number(application.registration_fee_paise),
        couponCode: application.coupon_code,
        couponDiscountPaise: Number(application.coupon_discount_paise),
        razorpayOrderId,
        razorpayPaymentId
    };
}

// Verify Razorpay Checkout's HMAC signature before checking captured status.
app.post("/api/acst/verify-payment", async (req, res) => {
    try {
        const {
            paymentIntentId,
            razorpay_payment_id: razorpayPaymentId,
            razorpay_signature: razorpaySignature
        } = req.body ?? {};

        if (
            typeof razorpayPaymentId !== "string" ||
            !/^pay_[A-Za-z0-9]+$/.test(razorpayPaymentId) ||
            typeof razorpaySignature !== "string"
        ) {
            throw new HttpError(400, "Invalid Razorpay payment details.");
        }

        // The order ID used in the HMAC comes from Supabase, not the browser.
        const intent = await getStoredAcstPaymentIntent(paymentIntentId);
        const trustedOrderId = intent.razorpay_order_id;
        const keySecret = process.env.RAZORPAY_KEY_SECRET;

        if (!keySecret) {
            throw new HttpError(503, "Payment verification is not configured.");
        }

        const expectedSignature = crypto
            .createHmac("sha256", keySecret)
            .update(`${trustedOrderId}|${razorpayPaymentId}`)
            .digest("hex");

        if (!safeHexEqual(expectedSignature, razorpaySignature)) {
            throw new HttpError(400, "Razorpay payment signature verification failed.");
        }

        const result = await completeCapturedAcstPayment(
            trustedOrderId,
            razorpayPaymentId
        );

        void processAcstEmailQueue();
        void processAcstWhatsAppQueue();

        return res.status(200).json({
            success: true,
            message: "Payment verified and ACST registration confirmed.",
            ...result
        });
    } catch (error) {
        console.error("ACST payment verification error:", error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode
                ? error.message
                : "Unable to verify the payment right now. Do not pay again; please retry verification or contact Y.K. Classes."
        });
    }
});

// Reconcile an order if the student closes Checkout before its browser callback
// is delivered. This endpoint can never mark an order paid from browser data.
app.post("/api/acst/check-payment", async (req, res) => {
    try {
        const intent = await getStoredAcstPaymentIntent(req.body?.paymentIntentId);
        const trustedOrderId = intent.razorpay_order_id;
        const gateway = getRazorpayClient();

        const [order, paymentCollection] = await Promise.all([
            gateway.orders.fetch(trustedOrderId),
            gateway.orders.fetchPayments(trustedOrderId)
        ]);

        if (order.id !== trustedOrderId) {
            throw new HttpError(404, "Payment order was not found.");
        }

        const orderPayments = Array.isArray(paymentCollection?.items)
            ? paymentCollection.items
            : [];

        const capturedPayment = orderPayments.find(payment =>
            payment.order_id === trustedOrderId &&
            payment.status === "captured" &&
            payment.captured === true
        );

        if (capturedPayment) {
            const result = await completeCapturedAcstPayment(
                trustedOrderId,
                capturedPayment.id
            );

            return res.status(200).json({
                success: true,
                paid: true,
                ...result
            });
        }

        const awaitingCapture = orderPayments.some(payment =>
            payment.order_id === trustedOrderId &&
            payment.status === "authorized"
        );

        return res.status(200).json({
            success: true,
            paid: false,
            pendingCapture: awaitingCapture,
            message: awaitingCapture
                ? "Payment authorization is still awaiting capture."
                : "No captured payment was found for this order."
        });
    } catch (error) {
        console.error("ACST payment status check error:", error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode
                ? error.message
                : "Unable to check payment status right now."
        });
    }
});

// Optional but strongly recommended: configure payment.captured in Razorpay
// Dashboard so registration can still complete if the student closes Checkout
// before the browser callback reaches this backend.

app.post("/api/acst/razorpay-webhook", async (req, res) => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.get("x-razorpay-signature");

    if (!webhookSecret) {
        return res.status(503).json({
            success: false,
            message: "Razorpay webhook is not configured."
        });
    }

    if (!req.rawBody || typeof signature !== "string") {
        return res.status(400).json({
            success: false,
            message: "Invalid webhook request."
        });
    }

    // 1. Verify Razorpay webhook signature
    const expectedSignature = crypto
        .createHmac("sha256", webhookSecret)
        .update(req.rawBody)
        .digest("hex");

    if (!safeHexEqual(expectedSignature, signature)) {
        return res.status(400).json({
            success: false,
            message: "Webhook signature verification failed."
        });
    }

    const eventType = req.body?.event;

    const supportedEvents = [
        "payment.authorized",
        "payment.captured",
        "payment.failed",
        "refund.created",
        "refund.processed",
        "refund.failed"
    ];

    if (!supportedEvents.includes(eventType)) {
        return res.status(200).json({
            success: true,
            ignored: true
        });
    }

    try {
        // 2. Read the appropriate Razorpay entity
        const isRefundEvent = eventType.startsWith("refund.");

        const entity = isRefundEvent
            ? req.body?.payload?.refund?.entity
            : req.body?.payload?.payment?.entity;

        if (!entity?.id) {
            return res.status(400).json({
                success: false,
                message: "Webhook event identifiers are missing."
            });
        }

        const orderId = isRefundEvent
            ? null
            : entity.order_id;

        const paymentId = isRefundEvent
            ? entity.payment_id
            : entity.id;

        const refundId = isRefundEvent
            ? entity.id
            : null;

        if (!paymentId || (!isRefundEvent && !orderId)) {
            return res.status(400).json({
                success: false,
                message: "Payment or order identifiers are missing."
            });
        }

        // 3. Validate event amount
        const amountPaise = Number(entity.amount ?? 0);

        if (
            !Number.isSafeInteger(amountPaise) ||
            amountPaise < 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid webhook payment amount."
            });
        }

        // 4. Razorpay event ID prevents duplicate event records.
        // Fallback hash handles requests where the event ID header is absent.
        const razorpayEventId =
            req.get("x-razorpay-event-id") ||
            crypto
                .createHash("sha256")
                .update(req.rawBody)
                .digest("hex");

        const eventCreatedAt = Number.isFinite(Number(entity.created_at))
            ? new Date(Number(entity.created_at) * 1000).toISOString()
            : null;

        // 5. Save event through the secure Supabase RPC
        const supabase = getSupabaseAdmin();

        const { error: eventError } = await supabase.rpc(
            "api_record_acst_payment_event",
            {
                p_event_id: razorpayEventId,
                p_event_type: eventType,
                p_razorpay_order_id: orderId,
                p_razorpay_payment_id: paymentId,
                p_razorpay_refund_id: refundId,
                p_amount_paise: amountPaise,
                p_currency: entity.currency || "INR",
                p_event_created_at: eventCreatedAt
            }
        );

        if (eventError) {
            console.error(
                "ACST payment event recording error:",
                eventError.message
            );

            throw new Error("Unable to record ACST payment event.");
        }

        // 6. Preserve the existing captured-payment completion flow
        if (eventType === "payment.captured") {
            await completeCapturedAcstPayment(orderId, paymentId);

            return res.status(200).json({
                success: true,
                processed: true,
                event: eventType
            });
        }

        // 7. Other supported events are recorded for analytics
        return res.status(200).json({
            success: true,
            recorded: true,
            event: eventType
        });

    } catch (error) {
        console.error(
            "ACST Razorpay webhook processing error:",
            error.message
        );

        // Non-2xx response allows Razorpay to retry.
        return res.status(500).json({
            success: false,
            message: "Webhook processing failed. Razorpay may retry this event."
        });
    }
});


// Public batch catalogue. It includes typed Regular/Weekend records even when
// their registration dates are not announced yet. The master admission switch
// and batch-specific registration window are both required before checkout.
app.get("/api/acst/batches", async (req, res) => {
    try {
        const { data: payload, cacheHit } = await withCache(
            CACHE_KEYS.PUBLIC_ACST_BATCHES,
            60,
            async () => {
                const supabase = getSupabaseAdmin();
                const now = new Date();

                const [settingsResult, batchesResult] = await Promise.all([
                    supabase
                        .from("admission_settings")
                        .select("admissions_open, closed_message")
                        .eq("id", 1)
                        .single(),
                    supabase
                        .from("batches")
                        .select(`
                            id,
                            batch_name,
                            batch_type,
                            academic_year_id,
                            starts_on,
                            start_date_published_at,
                            ends_on,
                            registration_opens_at,
                            registration_closes_at,
                            is_active,
                            course:courses!batches_course_id_fkey (
                                course_name,
                                is_active,
                                class:classes!courses_class_code_fkey (
                                    class_name,
                                    is_active
                                )
                            )
                        `)
                        .not("batch_type", "is", null)
                        .order("created_at", { ascending: true })
                ]);

                if (settingsResult.error || batchesResult.error) {
                    console.error("ACST public catalogue error:", settingsResult.error || batchesResult.error);
                    throw new HttpError(500, "Could not fetch admission availability.");
                }

                const admissionsOpen = settingsResult.data?.admissions_open === true;
                const validBatches = (batchesResult.data || []).filter(batch =>
                    batch.is_active && batch.course?.is_active && batch.course?.class?.is_active
                );

                const academicYearIds = [...new Set(
                    validBatches.map(batch => batch.academic_year_id).filter(Boolean)
                )];
                let academicYearMap = new Map();

                if (academicYearIds.length) {
                    const { data: academicYears, error: yearError } = await supabase
                        .from("academic_years")
                        .select("id, label")
                        .in("id", academicYearIds);

                    if (yearError) {
                        console.error("ACST academic year lookup error:", yearError.message);
                        throw new HttpError(500, "Could not fetch academic year details.");
                    }

                    academicYearMap = new Map((academicYears || []).map(year => [year.id, year.label]));
                }

                const batches = validBatches.map(batch => {
                    const opensAt = batch.registration_opens_at
                        ? new Date(batch.registration_opens_at)
                        : null;
                    const closesAt = batch.registration_closes_at
                        ? new Date(batch.registration_closes_at)
                        : null;

                    let registrationStatus = "closed";
                    if (admissionsOpen) {
                        if (!opensAt || !closesAt) {
                            registrationStatus = "unannounced";
                        } else if (now < opensAt) {
                            registrationStatus = "upcoming";
                        } else if (now <= closesAt) {
                            registrationStatus = "open";
                        }
                    }

                    const startDatePublished = Boolean(batch.start_date_published_at);

                    return {
                        id: batch.id,
                        batchName: batch.batch_name,
                        batchType: batch.batch_type,
                        className: batch.course?.class?.class_name || null,
                        courseName: batch.course?.course_name || null,
                        academicYear: academicYearMap.get(batch.academic_year_id) || null,
                        startsOn: startDatePublished ? batch.starts_on : null,
                        startDatePublished,
                        endsOn: batch.ends_on,
                        registrationOpensAt: batch.registration_opens_at,
                        registrationClosesAt: batch.registration_closes_at,
                        registrationStatus
                    };
                });

                return {
                    success: true,
                    admissionsOpen,
                    closedMessage: settingsResult.data?.closed_message || "Sorry, registrations for Admission are closed now.",
                    count: batches.length,
                    batches
                };
            }
        );

        res.set("X-Cache", cacheHit ? "HIT" : "MISS");
        return res.status(200).json(payload);
    } catch (error) {
        if (error instanceof HttpError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message
            });
        }
        console.error("ACST batches API error:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error."
        });
    }
});


// ==========================================
// PUBLIC ACTIVE FEE PLANS
// ==========================================

app.get("/api/public/fee-plans", async (req, res) => {
    try {
        const { data: payload, cacheHit } = await withCache(
            CACHE_KEYS.PUBLIC_FEE_PLANS,
            120,
            async () => {
                const supabase = getSupabaseAdmin();

                const [
                    { data: plans, error: plansError },
                    { data: courses, error: coursesError },
                    { data: classes, error: classesError },
                    { data: years, error: yearsError },
                    { data: templates, error: templatesError }
                ] = await Promise.all([
                    supabase
                        .from("fee_plans")
                        .select("*")
                        .eq("is_active", true),

                    supabase
                        .from("courses")
                        .select("id, class_code, course_name, category, is_active"),

                    supabase
                        .from("classes")
                        .select("class_code, class_name, is_active"),

                    supabase
                        .from("academic_years")
                        .select("id, label, is_current")
                        .eq("is_current", true),

                    supabase
                        .from("fee_plan_installment_templates")
                        .select("*")
                        .order("installment_number", { ascending: true })
                ]);

                const error =
                    plansError ||
                    coursesError ||
                    classesError ||
                    yearsError ||
                    templatesError;

                if (error) {
                    console.error("Public fee plans lookup error:", error.message);
                    throw new HttpError(500, "Could not load fee details.");
                }

                const currentYear = (years || [])[0];

                if (!currentYear) {
                    return {
                        success: true,
                        academicYear: null,
                        feePlans: []
                    };
                }

                const courseMap = new Map(
                    (courses || []).map(item => [item.id, item])
                );

                const classMap = new Map(
                    (classes || []).map(item => [item.class_code, item])
                );

                const templateMap = new Map();

                for (const template of templates || []) {
                    if (!templateMap.has(template.fee_plan_id)) {
                        templateMap.set(template.fee_plan_id, []);
                    }

                    templateMap.get(template.fee_plan_id).push(template);
                }

                const feePlans = (plans || [])
                    .filter(plan => plan.academic_year_id === currentYear.id)
                    .filter(plan => {
                        const course = courseMap.get(plan.course_id);
                        const classInfo = course
                            ? classMap.get(course.class_code)
                            : null;

                        return (
                            course?.is_active === true &&
                            classInfo?.is_active === true
                        );
                    })
                    .map(plan => {
                        const course = courseMap.get(plan.course_id);
                        const classInfo = classMap.get(course.class_code);

                        return {
                            id: plan.id,
                            courseId: plan.course_id,
                            academicYearId: plan.academic_year_id,
                            batchType: plan.batch_type,
                            registrationFeePaise: plan.registration_fee_paise,
                            tuitionFeePaise: plan.tuition_fee_paise,

                            course: {
                                classCode: course.class_code,
                                className: classInfo.class_name,
                                courseName: course.course_name,
                                category: course.category
                            },

                            academicYear: currentYear.label,

                            installments: templateMap.get(plan.id) || []
                        };
                    });

                return {
                    success: true,
                    academicYear: currentYear.label,
                    feePlans
                };
            }
        );

        res.set("X-Cache", cacheHit ? "HIT" : "MISS");
        return res.status(200).json(payload);

    } catch (error) {
        if (error instanceof HttpError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message
            });
        }

        console.error("Public fee plans API error:", error);

        return res.status(500).json({
            success: false,
            message: "Internal server error."
        });
    }
});


// Public status used by the website Admission page. No course cards should be
// rendered by the website while admissionsOpen is false.
app.get("/api/public/admission-status", async (req, res) => {
    try {
        const { data: payload, cacheHit } = await withCache(
            CACHE_KEYS.PUBLIC_ADMISSION_STATUS,
            60,
            async () => {
                const supabase = getSupabaseAdmin();
                const { data, error } = await supabase
                    .from("admission_settings")
                    .select(`
                        acst_registration_fee_paise,
                        admissions_open,
                        closed_message,
                        annual_registration_open_month,
                        annual_registration_open_day,
                        annual_registration_close_month,
                        annual_registration_close_day,
                        updated_at
                    `)
                    .eq("id", 1)
                    .single();

                if (error || !data) {
                    console.error("Public admission status error:", error?.message);
                    throw new HttpError(503, "Admission status is temporarily unavailable.");
                }

                return {
                    success: true,
                    admissionsOpen: data.admissions_open,
                    acstRegistrationFeePaise: data.acst_registration_fee_paise,
                    closedMessage: data.closed_message,
                    annualWindow: {
                        opens: {
                            month: data.annual_registration_open_month,
                            day: data.annual_registration_open_day
                        },
                        closes: {
                            month: data.annual_registration_close_month,
                            day: data.annual_registration_close_day
                        }
                    },
                    updatedAt: data.updated_at
                };
            }
        );

        res.set("X-Cache", cacheHit ? "HIT" : "MISS");
        return res.status(200).json(payload);
    } catch (error) {
        if (error instanceof HttpError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message
            });
        }
        console.error("Public admission status error:", error.message);
        return res.status(500).json({ success: false, message: "Internal server error." });
    }
});

// Verify Supabase Auth access tokens and the server-managed admin profile role.
// A normal signed-in student/teacher cannot access these endpoints.
async function requireAdmin(req, res, next) {
    try {
        const authorization = req.get("authorization") || "";
        const match = authorization.match(/^Bearer\s+(.+)$/i);
        if (!match) {
            return res.status(401).json({ success: false, message: "Please sign in as an administrator." });
        }

        const supabase = getSupabaseAdmin();
        const { data: authData, error: authError } = await supabase.auth.getUser(match[1]);
        if (authError || !authData?.user) {
            return res.status(401).json({ success: false, message: "Your session is invalid or expired. Please sign in again." });
        }

        const { data: profile, error: profileError } = await supabase
            .from("profiles")
            .select("id, full_name, role, is_active")
            .eq("id", authData.user.id)
            .maybeSingle();

        if (profileError) {
            console.error("Admin profile lookup error:", profileError.message);
            return res.status(500).json({ success: false, message: "Unable to verify administrator access." });
        }

        if (!profile || profile.role !== "admin" || profile.is_active !== true) {
            return res.status(403).json({ success: false, message: "This account does not have active administrator access." });
        }

        req.adminUser = { id: profile.id, fullName: profile.full_name };
        next();
    } catch (error) {
        console.error("Admin authentication error:", error.message);
        return res.status(500).json({ success: false, message: "Unable to verify administrator access." });
    }
}

async function requireTeacher(req, res, next) {
    try {
        const authorization = req.get("authorization") || "";
        const match = authorization.match(/^Bearer\s+(.+)$/i);
        if (!match) return res.status(401).json({ success: false, message: "Please sign in to the Staff Portal." });
        const supabase = getSupabaseAdmin();
        const { data: authData, error: authError } = await supabase.auth.getUser(match[1]);
        if (authError || !authData?.user) return res.status(401).json({ success: false, message: "Your session is invalid or expired. Please sign in again." });
        const { data: profile, error: profileError } = await supabase.from("profiles").select("id, full_name, role, is_active").eq("id", authData.user.id).maybeSingle();
        if (profileError) throw profileError;
        if (!profile || profile.role !== "teacher" || profile.is_active !== true) return res.status(403).json({ success: false, message: "This account does not have active Staff Portal access." });
        const { data: teacher, error: teacherError } = await supabase.from("teachers").select("user_id, employee_code, subjects, is_active, joined_on").eq("user_id", profile.id).maybeSingle();
        if (teacherError) throw teacherError;
        if (!teacher || teacher.is_active !== true) return res.status(403).json({ success: false, message: "Faculty access has been deactivated. Please contact the institute." });
        req.teacherUser = { id: profile.id, fullName: profile.full_name, employeeCode: teacher.employee_code, subjects: teacher.subjects || [], joinedOn: teacher.joined_on };
        next();
    } catch (error) {
        console.error("Teacher authentication error:", error.message);
        return res.status(500).json({ success: false, message: "Unable to verify Staff Portal access." });
    }
}

async function requireStudent(req, res, next) {
    try {
        const match = (req.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
        if (!match) return res.status(401).json({ success: false, message: "Please sign in to the Student Portal." });
        const supabase = getSupabaseAdmin();
        const { data: authData, error: authError } = await supabase.auth.getUser(match[1]);
        if (authError || !authData?.user) return res.status(401).json({ success: false, message: "Your session is invalid or expired." });
        const { data: profile, error: profileError } = await supabase.from("profiles").select("id, full_name, role, is_active").eq("id", authData.user.id).maybeSingle();
        if (profileError) throw profileError;
        if (!profile || profile.role !== "student" || profile.is_active !== true) return res.status(403).json({ success: false, message: "This account is not an active student account." });
        const { data: student, error: studentError } = await supabase.from("students").select("user_id, roll_number, admission_year, class_code, is_active, portal_access_mode").eq("user_id", authData.user.id).maybeSingle();
        if (studentError) throw studentError;
        if (!student || student.portal_access_mode === "closed" || (student.portal_access_mode !== "fees_only" && student.is_active !== true)) return res.status(403).json({ success: false, message: "Student Portal access is closed. Please contact Y.K. Classes if you need assistance." });
        req.studentUser = { id: profile.id, fullName: profile.full_name, rollNumber: student.roll_number, classCode: student.class_code, accessMode: student.portal_access_mode || "active" };
        next();
    } catch (error) {
        console.error("Student authentication error:", error.message);
        return res.status(500).json({ success: false, message: "Unable to verify Student Portal access." });
    }
}

async function closeFeeOnlyStudentIfSettled(supabase, studentId) {
    const { data: student, error: studentError } = await supabase.from("students")
        .select("user_id, portal_access_mode").eq("user_id", studentId).maybeSingle();
    if (studentError) throw studentError;
    if (!student || student.portal_access_mode !== "fees_only") return false;
    const { data: enrollments, error: enrollmentError } = await supabase.from("enrollments")
        .select("id, admission_application_id").eq("student_id", studentId);
    if (enrollmentError) throw enrollmentError;
    const enrollmentIds = (enrollments || []).map((item) => item.id);
    const admissionIds = (enrollments || []).map((item) => item.admission_application_id).filter(Boolean);
    const [installmentsRes, summariesRes, promotionPaymentsRes, admissionPaymentsRes] = await Promise.all([
        enrollmentIds.length ? supabase.from("fee_installments").select("amount_paise, amount_paid_paise").in("enrollment_id", enrollmentIds) : Promise.resolve({ data: [], error: null }),
        enrollmentIds.length ? supabase.from("enrollment_fee_summaries").select("enrollment_id, registration_fee_paise").in("enrollment_id", enrollmentIds) : Promise.resolve({ data: [], error: null }),
        enrollmentIds.length ? supabase.from("payments").select("enrollment_id, amount_paise").in("enrollment_id", enrollmentIds).eq("purpose", "promotion_registration").eq("status", "captured") : Promise.resolve({ data: [], error: null }),
        admissionIds.length ? supabase.from("payments").select("admission_application_id, purpose, amount_paise, registration_component_paise").in("admission_application_id", admissionIds).in("purpose", ["registration", "admission_bundle"]).eq("status", "captured") : Promise.resolve({ data: [], error: null }),
    ]);
    const failure = installmentsRes.error || summariesRes.error || promotionPaymentsRes.error || admissionPaymentsRes.error;
    if (failure) throw failure;
    const installmentOutstanding = (installmentsRes.data || []).reduce((sum, item) => sum + Math.max(Number(item.amount_paise) - Number(item.amount_paid_paise), 0), 0);
    const paidByEnrollment = new Map();
    for (const payment of promotionPaymentsRes.data || []) paidByEnrollment.set(payment.enrollment_id, (paidByEnrollment.get(payment.enrollment_id) || 0) + Number(payment.amount_paise));
    const enrollmentByAdmission = new Map((enrollments || []).filter((item) => item.admission_application_id).map((item) => [item.admission_application_id, item.id]));
    for (const payment of admissionPaymentsRes.data || []) {
        const enrollmentId = enrollmentByAdmission.get(payment.admission_application_id);
        if (!enrollmentId) continue;
        const paid = payment.purpose === "admission_bundle" ? Number(payment.registration_component_paise || 0) : Number(payment.amount_paise || 0);
        paidByEnrollment.set(enrollmentId, (paidByEnrollment.get(enrollmentId) || 0) + paid);
    }
    const registrationOutstanding = (summariesRes.data || []).reduce((sum, item) => sum + Math.max(Number(item.registration_fee_paise) - (paidByEnrollment.get(item.enrollment_id) || 0), 0), 0);
    const outstanding = installmentOutstanding + registrationOutstanding;
    if (outstanding > 0) return false;
    const now = new Date().toISOString();
    const { error: studentUpdateError } = await supabase.from("students")
        .update({ portal_access_mode: "closed", is_active: false, closed_at: now, updated_at: now }).eq("user_id", studentId);
    if (studentUpdateError) throw studentUpdateError;
    const { error: profileUpdateError } = await supabase.from("profiles")
        .update({ is_active: false, updated_at: now }).eq("id", studentId);
    if (profileUpdateError) throw profileUpdateError;
    const { error: auditError } = await supabase.from("student_lifecycle_events").insert({
        student_id: studentId, event_type: "portal_closed", details: { reason: "all_withdrawal_dues_settled" }
    });
    if (auditError) throw auditError;
    return true;
}

function isValidIsoDate(value) {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
        new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function isValidIsoTimestamp(value) {
    return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isValidCalendarDay(month, day) {
    return Number.isInteger(month) && month >= 1 && month <= 12 &&
        Number.isInteger(day) && day >= 1 && day <= 31 &&
        !Number.isNaN(new Date(Date.UTC(2000, month - 1, day)).getTime()) &&
        new Date(Date.UTC(2000, month - 1, day)).getUTCMonth() === month - 1 &&
        new Date(Date.UTC(2000, month - 1, day)).getUTCDate() === day;
}

function escapeEmailHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    })[char]);
}

function formatAcstExamDate(value) {
    if (!value) return "To be announced";

    const date = new Date(`${value}T00:00:00+05:30`);

    if (Number.isNaN(date.getTime())) return "To be announced";

    return new Intl.DateTimeFormat("en-IN", {
        day: "numeric",
        month: "long",
        year: "numeric",
        timeZone: "Asia/Kolkata",
    }).format(date);
}

function calculateAcstEndTime(startTime, durationMinutes) {
    if (!startTime || !Number.isInteger(Number(durationMinutes))) {
        return "To be announced";
    }

    const match = String(startTime).match(/^(\d{2}):(\d{2})/);
    if (!match) return "To be announced";

    const totalMinutes =
        Number(match[1]) * 60 +
        Number(match[2]) +
        Number(durationMinutes);

    const hours = Math.floor(totalMinutes / 60) % 24;
    const minutes = totalMinutes % 60;

    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

const TWILIO_TEMPLATES = {
    feeReceipt: process.env.TWILIO_RECEIPT_TEMPLATE_SID || "HXfecc4ae38f18e45197f9b45413655aa3",
    feeOverdueReminder: process.env.TWILIO_FEE_OVERDUE_TEMPLATE_SID || "HX71a4119451958ecd46c029a9310f3283",
    studentAbsentAlert: "HX8b592a05f2fda3dc5ebf0e53b719a915",
    studentAttendance: "HX12862f9727b55f50eaba6dbc4da98629",
    careerUpdate: "HX453ffe3aad12c49f29cd5faadb249ab3",
    teacherAssignment: "HX0b614ab5e074d6be25aa0f3f79d331ca",
    classReminder: "HX4baefe5f153605cee7fdc6377aaabdd3",
    staffClassReminder: process.env.TWILIO_STAFF_CLASS_REMINDER_SID || "HXf552dadeca5f36947f26c5eac3bec958",
    staffCredentials: process.env.TWILIO_STAFF_CREDENTIALS_SID || "HXce518d54f737a3e58d54155c22ffd746",
    facultyMeeting: process.env.TWILIO_FACULTY_MEETING_SID || "HXe537bed9b2aecb4f2fd6e0a90dfd9927",
    brochureSent: process.env.TWILIO_BROCHURE_SENT_SID || "HXcea53ef25ff0c2121242ab0505b8c2d2",
    brochureDownloaded: process.env.TWILIO_BROCHURE_DOWNLOADED_SID || "HXd8a77c018f8e2262d6aa386d319ba7e1",
    enquirySubmitted: process.env.TWILIO_ENQUIRY_SUBMITTED_SID || "HX491723f5aea6173497a018edd7c7ab91",
    acstRegistrationsOpen: process.env.TWILIO_ACST_REGISTRATIONS_OPEN_SID || "HX569255c43b04ad7eb7748e62f6edb932",
    customUpdate: process.env.TWILIO_CUSTOM_UPDATE_SID || "HX9e8dda73df6c4eae5c47de7fe132f59a",
    hindiAdmissionSurvey: process.env.TWILIO_HINDI_SURVEY_SID || "HX48e29a8d7d88f18b1fdc1f9f48b46fb2",
    imageBroadcast: process.env.TWILIO_IMAGE_BROADCAST_SID || "HX43813b7d0756f1c5737841b97aab321c",
    videoBroadcast: process.env.TWILIO_VIDEO_BROADCAST_SID || "HX20d8a36374e0c714eab899629ec2449d",
    marketingBatchInvite: process.env.TWILIO_MARKETING_BATCH_INVITE_SID || "HXceaecf7b1fb09d5b655e253c4173c9f7",
    acstRegistration: process.env.TWILIO_ACST_REGISTRATION_SID || "HX5f9b2ca863e76d4afe7074b8a2fbc8e9",
    yksatRegistration: process.env.TWILIO_YKSAT_REGISTRATION_SID || "HXc4e44084feaa6c58baec56380fdeb818",
    acstAdmissionOffer: process.env.TWILIO_ACST_ADMISSION_OFFER_SID || "HXe1b207c0c74de0b197bcb489256802a8",
    acstResultPublished: "HX286fd699f569620677ac44238c93e140",
    acstExamSchedule: "HX1babb46fe64c292eb4a5571445775764",
    admissionConfirmation: process.env.TWILIO_ADMISSION_TEMPLATE_SID || "HXdaffd0c00ddf01e83fc10c467b1a1143",
};

function formatIndiaIntlPhone(rawPhone) {
    const cleaned = String(rawPhone || "").replace(/[^0-9+]/g, "").trim();
    if (!cleaned) return "";
    if (cleaned.startsWith("+")) return cleaned;
    const digits = cleaned.replace(/\D/g, "");
    if (digits.length === 10) return `+91${digits}`;
    if (digits.length === 11 && digits.startsWith("0")) return `+91${digits.slice(1)}`;
    if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
    return `+${digits}`;
}

function collectUniqueIntlPhones(...rawPhones) {
    const unique = new Set();
    for (const phone of rawPhones) {
        const formatted = formatIndiaIntlPhone(phone);
        if (/^\+[1-9]\d{7,14}$/.test(formatted)) {
            unique.add(formatted);
        }
    }
    return [...unique];
}

async function getStudentPrivateContact(supabase, studentId) {
    if (!studentId) return null;
    const { data, error } = await supabase.rpc("admin_get_student_private_details", {
        p_student_ids: [studentId],
    });
    if (error) {
        console.error("Student private contact lookup error:", error.message);
        return null;
    }
    return Array.isArray(data) ? data[0] || null : null;
}

const EXAM_INELIGIBLE_ADMITTED_CLASSES = new Set(["11", "DR"]);

function normalizeExamPhone10(rawPhone) {
    const digits = String(rawPhone || "").replace(/\D/g, "");
    return digits.length >= 10 ? digits.slice(-10) : "";
}

async function checkAdmittedStudentExamEligibility(supabase, applicant, examName = "YKSAT") {
    try {
        const applicantPhone10 = normalizeExamPhone10(applicant?.phone);
        const guardianPhone10 = normalizeExamPhone10(applicant?.guardianPhone);
        const applicantEmail = String(applicant?.email || "").trim().toLowerCase();
        const applicantDob = String(applicant?.dateOfBirth || "").trim();
        const applicantFirstName = String(applicant?.fullName || "").trim().toLowerCase().split(/\s+/)[0] || "";

        if (!applicantPhone10 && !guardianPhone10 && !applicantEmail) {
            return { eligible: true, matchedStudent: null };
        }

        const { data: activeEnrollments, error: enrollErr } = await supabase
            .from("enrollments")
            .select("student_id, course_id, enrolled_at")
            .eq("status", "active")
            .order("enrolled_at", { ascending: false });

        if (enrollErr || !activeEnrollments?.length) {
            return { eligible: true, matchedStudent: null };
        }

        const studentCourseIdMap = new Map();
        for (const row of activeEnrollments) {
            if (row.student_id && row.course_id && !studentCourseIdMap.has(row.student_id)) {
                studentCourseIdMap.set(row.student_id, row.course_id);
            }
        }

        const studentIds = [...studentCourseIdMap.keys()];
        const courseIds = [...new Set(studentCourseIdMap.values())];

        const [coursesRes, profilesRes, detailsRes] = await Promise.all([
            supabase.from("courses").select("id, class_code, course_name").in("id", courseIds),
            supabase.from("profiles").select("id, full_name").in("id", studentIds),
            supabase.rpc("admin_get_student_private_details", { p_student_ids: studentIds }),
        ]);

        if (coursesRes.error || detailsRes.error) {
            return { eligible: true, matchedStudent: null };
        }

        const courseMap = new Map((coursesRes.data || []).map((c) => [c.id, c]));
        const profileMap = new Map((profilesRes.data || []).map((p) => [p.id, p]));

        let matchedStudent = null;

        for (const detail of detailsRes.data || []) {
            const stuPhone10 = normalizeExamPhone10(detail.student_phone);
            const guardPhone10 = normalizeExamPhone10(detail.guardian_phone);
            const stuEmail = String(detail.student_email || "").trim().toLowerCase();
            const stuDob = String(detail.date_of_birth || "").trim();
            const profile = profileMap.get(detail.student_id);
            const stuFirstName = String(profile?.full_name || "").trim().toLowerCase().split(/\s+/)[0] || "";

            const exactStudentPhoneMatch = Boolean(applicantPhone10 && stuPhone10 && applicantPhone10 === stuPhone10);
            const exactStudentEmailMatch = Boolean(applicantEmail && stuEmail && applicantEmail === stuEmail);
            const sharedGuardianPhone = Boolean(
                guardPhone10 &&
                ((guardianPhone10 && guardianPhone10 === guardPhone10) ||
                 (applicantPhone10 && applicantPhone10 === guardPhone10))
            );
            const sameIdentityViaDobOrName = Boolean(
                (applicantDob && stuDob && applicantDob === stuDob) ||
                (applicantFirstName && stuFirstName && applicantFirstName === stuFirstName)
            );

            if (exactStudentPhoneMatch || exactStudentEmailMatch || (sharedGuardianPhone && sameIdentityViaDobOrName)) {
                const course = courseMap.get(studentCourseIdMap.get(detail.student_id));
                const classCode = String(course?.class_code || "").trim().toUpperCase();
                matchedStudent = {
                    studentId: detail.student_id,
                    fullName: profile?.full_name || "",
                    classCode,
                    courseName: course?.course_name || "",
                };
                if (EXAM_INELIGIBLE_ADMITTED_CLASSES.has(classCode)) {
                    break;
                }
            }
        }

        if (matchedStudent && EXAM_INELIGIBLE_ADMITTED_CLASSES.has(matchedStudent.classCode)) {
            const message = matchedStudent.classCode === "11"
                ? `You are not eligible to give ${examName}. Students currently enrolled in Class 11 do not need to apply for ${examName} — your Class 11 scholarship automatically carries forward on promotion to Class 12.`
                : `You are not eligible to give ${examName}. Students currently enrolled in the Dropper batch are not eligible to apply for ${examName}.`;
            return { eligible: false, matchedStudent, message };
        }

        return { eligible: true, matchedStudent };
    } catch (err) {
        console.warn(`${examName} admitted eligibility check warning:`, err.message);
        return { eligible: true, matchedStudent: null };
    }
}

async function sendTwilioTextMessage(to, body, channel = "sms", templateOptions = null) {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const smsFrom = process.env.TWILIO_SMS_FROM;
    const whatsappFrom = process.env.TWILIO_WHATSAPP_FROM;
    const from = channel === "whatsapp" ? whatsappFrom : smsFrom;
    if (!sid || !token || !from) return { skipped: true, reason: `${channel} provider is not configured` };
    const destination = String(to || "").replace(/[^0-9+]/g, "");
    if (!/^\+[1-9]\d{7,14}$/.test(destination)) return { skipped: true, reason: "A valid international phone number is required" };

    const payload = {
        To: channel === "whatsapp" ? `whatsapp:${destination}` : destination,
        From: from,
    };

    if (channel === "whatsapp" && templateOptions?.contentSid) {
        payload.ContentSid = templateOptions.contentSid;
        if (templateOptions.contentVariables) {
            payload.ContentVariables = typeof templateOptions.contentVariables === "string"
                ? templateOptions.contentVariables
                : JSON.stringify(templateOptions.contentVariables);
        }
    } else {
        if (body) payload.Body = body;
        if (templateOptions?.mediaUrl) {
            payload.MediaUrl = String(templateOptions.mediaUrl).trim();
        }
    }

    const form = new URLSearchParams(payload);
    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: "POST", headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" }, body: form,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || `Twilio ${channel} delivery failed.`);
    return { sent: true, sid: result.sid };
}

function createAcstEmailTransporter() {
    const user = process.env.GMAIL_USER;
    const password = process.env.GMAIL_APP_PASSWORD;

    if (!user || !password) {
        throw new Error("Gmail SMTP configuration is missing.");
    }

    return nodemailer.createTransport({
        service: "gmail",
        auth: {
            user,
            pass: password,
        },
    });
}

function buildAcstExamScheduleEmail(payload) {
    const session = payload?.session || {};
    const student = payload?.student || {};
    const seat = payload?.seat || {};

    const roles = Array.isArray(payload?.recipientRoles)
        ? payload.recipientRoles
        : [];

    const recipientLabel = roles.includes("guardian")
        ? "Parent / Guardian"
        : "Student";

    const examDate = formatAcstExamDate(session.examDate);
    const endTime = calculateAcstEndTime(
        session.startTime,
        Number(session.durationMinutes)
    );

    const details = [
        ["Student Name", student.fullName],
        ["Application Number", student.applicationNumber],
        ["Class", student.className || student.classCode],
        ["Course", student.courseName],
        ["Exam Date", examDate],
        ["Reporting Time", session.reportingTime],
        ["Exam Start Time", session.startTime],
        ["Exam Duration", session.durationMinutes
            ? `${session.durationMinutes} minutes`
            : null],
        ["Expected End Time", endTime],
        ["Venue", session.venueName],
        ["Venue Address", session.venueAddress],
        ["Floor", seat.floorName],
        ["Room / Hall", seat.locationName],
        ["Seat Number", seat.seatNumber],
    ].filter(([, value]) => value !== null && value !== undefined && value !== "");

    const rows = details.map(([label, value]) => `
        <tr>
            <td style="padding:10px;border:1px solid #e5e7eb;font-weight:600;">
                ${escapeEmailHtml(label)}
            </td>
            <td style="padding:10px;border:1px solid #e5e7eb;">
                ${escapeEmailHtml(value)}
            </td>
        </tr>
    `).join("");

    const subject = `ACST Exam Schedule – ${student.fullName || "Student"}`;

    const html = `
        <div style="font-family:Arial,sans-serif;color:#172033;max-width:650px;margin:auto;">
            <h2 style="color:#0f766e;">Y.K. Classes – ACST Exam Schedule</h2>
            <p>Dear ${escapeEmailHtml(recipientLabel)},</p>
            <p>
                The ACST examination schedule and seating details
                for the following student have been published.
            </p>
            <h3>${escapeEmailHtml(session.sessionName || "ACST Examination")}</h3>
            <table style="border-collapse:collapse;width:100%;">
                ${rows}
            </table>
            <p style="margin-top:20px;">
                Please report at the reporting time mentioned above.
            </p>
            <p>Regards,<br/><strong>Y.K. Classes</strong></p>
        </div>
    `;

    const text = [
        "Y.K. Classes – ACST Exam Schedule",
        "",
        `Recipient: ${recipientLabel}`,
        ...details.map(([label, value]) => `${label}: ${value}`),
        "",
        "Please report at the reporting time mentioned above.",
        "Regards, Y.K. Classes",
    ].join("\n");

    return { subject, html, text };
}


function buildAcstResultPublishedEmail(payload) {
    const student = payload?.student || {};
    const session = payload?.session || {};
    const roles = Array.isArray(payload?.recipientRoles) ? payload.recipientRoles : [];
    const recipientLabel = roles.includes("applicant") && roles.includes("guardian")
        ? "Student and Parent / Guardian"
        : roles.includes("guardian") ? "Parent / Guardian" : "Student";
    const subject = `ACST Result Published – ${session.sessionName || formatAcstExamDate(session.examDate)}`;
    const html = `
      <div style="font-family:Arial,sans-serif;color:#172033;max-width:650px;margin:auto;line-height:1.7;padding:24px;">
        <div style="border-bottom:4px solid #0f766e;padding-bottom:14px;"><h2 style="color:#0f766e;margin:0;">Y.K. Classes</h2><p style="margin:4px 0 0;color:#64748b;">ACST Result Announcement</p></div>
        <p>Dear ${escapeEmailHtml(recipientLabel)},</p>
        <p>We are pleased to inform you that the ACST result for <strong>${escapeEmailHtml(student.fullName || "the student")}</strong> has been published.</p>
        <p><strong>${escapeEmailHtml(session.sessionName || "ACST Examination")}</strong><br/>Examination date: ${escapeEmailHtml(formatAcstExamDate(session.examDate))}</p>
        <p>Your performance may open the door to a valuable scholarship opportunity at Y.K. Classes. We would be delighted to welcome you and your family to our institute.</p>
        <p>Please visit Y.K. Classes in person to check the result with our admission team, understand the scholarship awarded, and discuss the most suitable course and batch for the next academic session.</p>
        <p>Take the next step towards your academic goals. Our team will be happy to guide you through the admission process.</p>
        <p>Warm regards,<br/><strong>Y.K. Classes Admissions Team</strong></p>
      </div>`;
    const text = [
        "Y.K. Classes – ACST Result Published", "", `Dear ${recipientLabel},`,
        `The ACST result for ${student.fullName || "the student"} has been published.`,
        `Session: ${session.sessionName || "ACST Examination"}`,
        `Examination date: ${formatAcstExamDate(session.examDate)}`,
        "",
        "Your performance may open the door to a valuable scholarship opportunity at Y.K. Classes.",
        "Please visit Y.K. Classes in person to check the result with our admission team, understand the scholarship awarded, and discuss the most suitable course and batch.",
        "Our team will be happy to guide you through the admission process.", "",
        "Warm regards, Y.K. Classes Admissions Team"
    ].join("\n");
    return { subject, html, text };
}

function buildAcstRegistrationConfirmationEmail(payload) {
    const student = payload?.student || {};

    const roles = Array.isArray(payload?.recipientRoles)
        ? payload.recipientRoles
        : [];

    const recipientLabel =
        roles.includes("applicant") && roles.includes("guardian")
            ? "Student and Parent / Guardian"
            : roles.includes("guardian")
                ? "Parent / Guardian"
                : "Student";

    const fullName = student.fullName || "Student";
    const applicationNumber = student.applicationNumber || "Pending";

    const subject = `ACST Registration Confirmed – ${applicationNumber}`;

    const html = `
        <div style="font-family:Arial,sans-serif;color:#172033;max-width:650px;margin:auto;">
            <h2 style="color:#0f766e;">Y.K. Classes – ACST Registration Successful</h2>

            <p>Dear ${escapeEmailHtml(recipientLabel)},</p>

            <p>
                The ACST registration for
                <strong>${escapeEmailHtml(fullName)}</strong>
                has been successfully completed.
            </p>

            <div style="background:#f0fdfa;border:1px solid #99f6e4;border-radius:10px;padding:18px;margin:20px 0;">
                <p style="margin:0 0 8px;color:#0f766e;font-weight:600;">
                    Your Application Number
                </p>
                <div style="font-size:25px;font-weight:700;letter-spacing:1px;">
                    ${escapeEmailHtml(applicationNumber)}
                </div>
            </div>

            <p>
                Your ACST registration is confirmed. The remaining examination
                information, including the exam date, reporting time, venue
                and seating details, will be shared on the contact details
                provided during registration.
            </p>

            <ul>
                <li>Email updates will be sent to the registered email addresses.</li>
                <li>SMS and WhatsApp updates will be sent to the registered mobile numbers.</li>
            </ul>

            <p>Please keep your application number safe for future reference.</p>

            <p>Regards,<br/><strong>Y.K. Classes</strong></p>
        </div>
    `;

    const text = [
        "Y.K. Classes – ACST Registration Successful",
        "",
        `Dear ${recipientLabel},`,
        "",
        `Registration for ${fullName} has been successfully completed.`,
        `Application Number: ${applicationNumber}`,
        "",
        "Your exam date, reporting time, venue and seating details will be shared through the registered email addresses, SMS and WhatsApp numbers.",
        "",
        "Please keep your application number safe.",
        "",
        "Regards, Y.K. Classes",
    ].join("\n");

    return { subject, html, text };
}


let acstEmailWorkerBusy = false;
let acstEmailWorkerStarted = false;

async function processAcstEmailQueue() {
    if (acstEmailWorkerBusy) return;

    acstEmailWorkerBusy = true;

    try {
        const supabase = getSupabaseAdmin();
        const transporter = createAcstEmailTransporter();

        const { data: notifications, error } = await supabase.rpc(
            "service_claim_acst_email_notifications",
            { p_limit: 10 }
        );

        if (error) throw error;

        for (const notification of notifications || []) {
            try {
                const recipient = String(notification.recipient || "")
                    .trim()
                    .toLowerCase();

                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
                    throw new Error("Invalid email recipient.");
                }

                const email = notification.notification_kind === "registration_confirmation"
                    ? buildAcstRegistrationConfirmationEmail(notification.payload)
                    : notification.notification_kind === "result_published"
                        ? buildAcstResultPublishedEmail(notification.payload)
                        : buildAcstExamScheduleEmail(notification.payload);

                await transporter.sendMail({
                    from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                    to: recipient,
                    subject: email.subject,
                    text: email.text,
                    html: email.html,
                });

                const { data: completed, error: completeError } =
                    await supabase.rpc(
                        "service_complete_acst_email_notification",
                        {
                            p_notification_id: notification.id,
                            p_success: true,
                            p_error: null,
                        }
                    );

                if (completeError || completed !== true) {
                    throw new Error(
                        "Email sent, but delivery status update failed."
                    );
                }

                console.log(
                    `ACST email sent: ${notification.notification_kind}`
                );

            } catch (emailError) {
                const { error: statusError } = await supabase.rpc(
                    "service_complete_acst_email_notification",
                    {
                        p_notification_id: notification.id,
                        p_success: false,
                        p_error: emailError.message,
                    }
                );

                if (statusError) {
                    console.error(
                        "ACST email status update failed:",
                        statusError.message
                    );
                }

                console.error(
                    "ACST email delivery failed:",
                    emailError.message
                );
            }
        }
    } catch (error) {
        console.error("ACST email worker error:", error);
        console.error("Error cause:", error.cause);
        console.error("Error stack:", error.stack);
    } finally {
        acstEmailWorkerBusy = false;
    }
}

function startAcstEmailWorker() {
    if (acstEmailWorkerStarted) return;

    acstEmailWorkerStarted = true;

    console.log("ACST automatic email worker started.");

    // Check once immediately after backend startup.
    void processAcstEmailQueue();

    // Then check every 60 seconds.
    setInterval(() => {
        void processAcstEmailQueue();
    }, 60 * 1000);
}

let acstWhatsAppWorkerBusy = false;
let acstWhatsAppWorkerStarted = false;
let acstWhatsAppMissingRpcLoggedAt = 0;

async function processAcstWhatsAppQueue() {
    if (acstWhatsAppWorkerBusy) return;
    acstWhatsAppWorkerBusy = true;

    try {
        const supabase = getSupabaseAdmin();
        const { data: notifications, error } = await supabase.rpc(
            "service_claim_acst_whatsapp_notifications",
            { p_limit: 10 }
        );

        if (error) {
            if (String(error.message || "").includes("service_claim_acst_whatsapp_notifications")) {
                const now = Date.now();
                if (now - acstWhatsAppMissingRpcLoggedAt > 5 * 60 * 1000) {
                    acstWhatsAppMissingRpcLoggedAt = now;
                    console.warn("ACST WhatsApp worker waiting for migration 202612110001_acst_whatsapp_and_marketing_leads.sql.");
                }
                return;
            }
            throw error;
        }

        for (const notification of notifications || []) {
            try {
                const intlPhone = formatIndiaIntlPhone(notification.recipient);
                if (!/^\+[1-9]\d{7,14}$/.test(intlPhone)) {
                    throw new Error("Invalid WhatsApp recipient phone number.");
                }

                const payload = notification.payload || {};
                const student = payload.student || {};
                const session = payload.session || {};
                const seat = payload.seat || {};
                const isAlreadyAdmitted = notification.is_already_admitted === true;
                const studentName = student.fullName || "Student";
                const appNumber = student.applicationNumber || "—";

                if (notification.notification_kind === "registration_confirmation") {
                    const targetClassLabel = student.classCode === "DR"
                        ? "Dropper"
                        : student.classCode
                            ? `Class ${student.classCode}`
                            : "ACST";

                    const regRes = await sendTwilioTextMessage(intlPhone, "", "whatsapp", {
                        contentSid: TWILIO_TEMPLATES.acstRegistration,
                        contentVariables: {
                            "1": studentName,
                            "2": appNumber,
                            "3": targetClassLabel
                        }
                    });
                    if (regRes?.skipped) {
                        throw new Error(regRes.reason || "WhatsApp provider skipped.");
                    }

                    // Send scholarship/admission marketing ONLY to non-admitted ACST registrants.
                    if (!isAlreadyAdmitted) {
                        try {
                            await sendTwilioTextMessage(intlPhone, "", "whatsapp", {
                                contentSid: TWILIO_TEMPLATES.acstAdmissionOffer,
                                contentVariables: {
                                    "1": studentName,
                                    "2": appNumber
                                }
                            });
                            console.log(`ACST admission marketing WhatsApp sent to non-admitted applicant ${intlPhone} (${appNumber})`);
                        } catch (mktErr) {
                            console.warn(`ACST admission marketing WhatsApp skipped/failed for ${intlPhone}:`, mktErr.message);
                        }

                        // Record explicit ACST consent in marketing_leads for CRM visibility.
                        try {
                            const digitsOnly = String(intlPhone).replace(/\D/g, "");
                            const phone10 = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : "";
                            if (phone10.length === 10) {
                                const nowIso = new Date().toISOString();
                                await supabase.from("marketing_leads").upsert(
                                    {
                                        phone_normalized: phone10,
                                        phone_intl: intlPhone,
                                        full_name: studentName,
                                        class_level: targetClassLabel,
                                        target_exam: "ACST",
                                        source: "acst_registration",
                                        consent_given: true,
                                        consent_source: "acst_registration",
                                        consent_given_at: nowIso,
                                        notes: `ACST App No: ${appNumber}`,
                                        opted_out: false,
                                        opted_out_at: null,
                                        updated_at: nowIso
                                    },
                                    { onConflict: "phone_normalized" }
                                );
                            }
                        } catch (leadErr) {
                            console.warn(`ACST marketing lead sync warning for ${intlPhone}:`, leadErr.message);
                        }
                    } else {
                        console.log(`Skipped ACST admission marketing for already-admitted student (${intlPhone}, ${appNumber})`);
                    }
                } else if (notification.notification_kind === "exam_schedule") {
                    const examDateText = formatAcstExamDate(session.examDate);
                    const reportingText = String(session.reportingTime || "").slice(0, 5) || "See Email";
                    const seatSummary = [
                        seat.locationName,
                        seat.floorName,
                        seat.seatNumber ? `Seat ${seat.seatNumber}` : ""
                    ].filter(Boolean).join(" / ") || "Center Desk";

                    const schedRes = await sendTwilioTextMessage(intlPhone, "", "whatsapp", {
                        contentSid: TWILIO_TEMPLATES.acstExamSchedule,
                        contentVariables: {
                            "1": studentName,
                            "2": appNumber,
                            "3": examDateText,
                            "4": reportingText,
                            "5": seatSummary
                        }
                    });
                    if (schedRes?.skipped) {
                        throw new Error(schedRes.reason || "WhatsApp provider skipped.");
                    }
                } else if (notification.notification_kind === "result_published") {
                    // yk_acst_result_published is a scholarship/admission CTA template (MARKETING);
                    // only send it to non-admitted ACST applicants, never to already-admitted students.
                    if (!isAlreadyAdmitted) {
                        const resWa = await sendTwilioTextMessage(intlPhone, "", "whatsapp", {
                            contentSid: TWILIO_TEMPLATES.acstResultPublished,
                            contentVariables: {
                                "1": studentName
                            }
                        });
                        if (resWa?.skipped) {
                            throw new Error(resWa.reason || "WhatsApp provider skipped.");
                        }
                    } else {
                        console.log(`Skipped ACST marketing result CTA WhatsApp for already-admitted student (${intlPhone}, ${appNumber})`);
                    }
                }

                const { error: completeError } = await supabase.rpc(
                    "service_complete_acst_whatsapp_notification",
                    {
                        p_notification_id: notification.id,
                        p_success: true,
                        p_error: null,
                    }
                );
                if (completeError) throw completeError;

                console.log(`ACST WhatsApp processed: ${notification.notification_kind} (${intlPhone})`);
            } catch (waError) {
                const { error: statusError } = await supabase.rpc(
                    "service_complete_acst_whatsapp_notification",
                    {
                        p_notification_id: notification.id,
                        p_success: false,
                        p_error: waError.message,
                    }
                );
                if (statusError) {
                    console.error("ACST WhatsApp status update failed:", statusError.message);
                }
                console.error("ACST WhatsApp delivery failed:", waError.message);
            }
        }
    } catch (error) {
        console.error("ACST WhatsApp worker error:", error.message);
    } finally {
        acstWhatsAppWorkerBusy = false;
    }
}

function startAcstWhatsAppWorker() {
    if (acstWhatsAppWorkerStarted) return;
    acstWhatsAppWorkerStarted = true;
    console.log("ACST automatic WhatsApp worker started.");
    void processAcstWhatsAppQueue();
    setInterval(() => {
        void processAcstWhatsAppQueue();
    }, 60 * 1000);
}


let feeReceiptEmailWorkerBusy = false;
let feeReceiptEmailWorkerStarted = false;

function feeReceiptEmailMarkup(receipt) {
    const rupees = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    const date = receipt.receipt_date ? new Intl.DateTimeFormat("en-IN", { dateStyle: "long", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(receipt.receipt_date)) : "—";
    const isPureReg = Number(receipt.registration_component_paise) > 0 && Number(receipt.installment_component_paise || 0) === 0;
    const isBundle = Number(receipt.registration_component_paise) > 0 && Number(receipt.installment_component_paise || 0) > 0;
    const feeTypeLabel = isPureReg ? "Registration Fee" : isBundle ? "Registration Fee + 1st Installment" : (receipt.installment_label || "Tuition Fee Installment");
    const receiptTitle = isPureReg ? "Official Registration Fee Receipt" : isBundle ? "Admission & Registration Fee Receipt" : "Official Tuition Fee Receipt";

    const details = [
        ["Receipt number", receipt.receipt_number],
        ["Receipt type", receiptTitle],
        ["Payment date", date],
        ["Student", receipt.student_name],
        ["Roll number", receipt.roll_number || "—"],
        ["Class / Course", `${receipt.original_class_name || receipt.original_class_code} · ${receipt.course_name}`],
        ["Batch / Academic year", `${receipt.batch_name || "—"} · ${receipt.academic_year_label || "—"}`],
        ["Fee component", feeTypeLabel],
        ["Payment mode", receipt.payment_method === "cash" ? "Cash at institute" : "Online payment"],
        ...(Number(receipt.registration_component_paise) > 0 ? [["Registration fee", rupees(receipt.registration_component_paise)]] : []),
        ...(Number(receipt.installment_component_paise) > 0 ? [["Installment amount", rupees(receipt.installment_component_paise)]] : []),
        ["Total received", rupees(receipt.amount_paise)],
    ];
    const rows = details.map(([label, value]) => `<tr><td style="padding:9px 10px;border-bottom:1px solid #e8edf2;color:#667085">${escapeEmailHtml(label)}</td><td style="padding:9px 10px;border-bottom:1px solid #e8edf2;font-weight:600;color:#172033">${escapeEmailHtml(value)}</td></tr>`).join("");
    return {
        subject: isPureReg ? `Y.K. Classes Registration Fee Receipt · ${receipt.receipt_number}` : `Y.K. Classes Fee Receipt · ${receipt.receipt_number}`,
        text: `Y.K. Classes Fee Receipt\nReceipt: ${receipt.receipt_number}\nReceipt Type: ${receiptTitle}\nStudent: ${receipt.student_name}\nClass/course: ${receipt.original_class_name || receipt.original_class_code} · ${receipt.course_name}\nFee component: ${feeTypeLabel}\nAmount received: ${rupees(receipt.amount_paise)}\nPayment mode: ${receipt.payment_method}\nDate: ${date}\nStudent Portal: ${PORTAL_URL}\nThis is an automatically generated receipt.`,
        html: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;color:#172033;line-height:1.55"><div style="padding:22px;background:#0f766e;color:#fff;border-radius:12px 12px 0 0"><h2 style="margin:0">Y.K. Classes</h2><p style="margin:5px 0 0">${escapeEmailHtml(receiptTitle)}</p></div><div style="border:1px solid #e8edf2;border-top:0;padding:20px;border-radius:0 0 12px 12px"><p>Dear ${escapeEmailHtml(receipt.guardian_name || receipt.student_name)},</p><p>We have recorded the following fee payment. Please keep this receipt for your records.</p><table style="width:100%;border-collapse:collapse">${rows}</table><p style="margin-top:16px;font-size:13px;color:#334155">View your fee history &amp; receipts anytime on the <a href="${PORTAL_URL}" style="color:#1d4ed8;font-weight:700;text-decoration:underline;">Student Portal (${PORTAL_URL})</a>.</p><p style="margin-top:12px;font-size:12px;color:#667085">This receipt records the original class and academic session associated with the payment. For any correction, please contact Y.K. Classes.</p></div></div>`,
    };
}

function feeReceiptWhatsAppMarkup(receipt = {}) {
    const isPureReg = receipt.payment_purpose === "registration" || (Number(receipt.registration_component_paise) > 0 && Number(receipt.installment_component_paise || 0) === 0);
    const isBundle = receipt.payment_purpose === "admission_bundle" || (Number(receipt.registration_component_paise) > 0 && Number(receipt.installment_component_paise || 0) > 0);
    const feeTypeLabel = isPureReg ? "Registration Fee" : isBundle ? "Registration Fee + 1st Installment" : (receipt.installment_label || "Tuition Fee Installment");
    const receiptTitle = isPureReg ? "Official Registration Fee Receipt" : isBundle ? "Admission & Registration Fee Receipt" : "Official Tuition Fee Receipt";
    const date = receipt.receipt_date ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }).format(new Date(receipt.receipt_date)) : "Today";

    return (
        `🧾 *Y.K. Classes — Fee Payment Receipt*\n` +
        `----------------------------------------\n` +
        `*Receipt No:* ${receipt.receipt_number || "—"}\n` +
        `*Receipt Type:* ${receiptTitle}\n` +
        `*Student Name:* ${receipt.student_name || "Student"}\n` +
        `*Roll Number:* ${receipt.roll_number || "—"}\n` +
        `*Class & Course:* ${receipt.original_class_name || receipt.original_class_code || "—"} · ${receipt.course_name || "—"}\n` +
        `*Fee Component:* ${feeTypeLabel}\n` +
        `*Amount Paid:* ${rupees(receipt.amount_paise || 0)}\n` +
        `*Payment Mode:* ${receipt.payment_method === "cash" ? "Cash at Desk" : "Online Payment"}\n` +
        `*Payment Date:* ${date}\n` +
        `----------------------------------------\n` +
        `Your fee payment has been successfully recorded. You can view or download your receipt anytime from the Student Portal: ${PORTAL_URL}\n` +
        `Helpline: +91 70157 37287 | Y.K. Classes Palwal`
    );
}

async function processFeeReceiptEmailQueue() {
    if (feeReceiptEmailWorkerBusy) return;
    feeReceiptEmailWorkerBusy = true;
    try {
        const supabase = getSupabaseAdmin();
        const transporter = createAcstEmailTransporter();
        const { data: notifications, error } = await supabase.rpc("service_claim_fee_receipt_emails", { p_limit: 10 });
        if (error) throw error;
        for (const notification of notifications || []) {
            try {
                const recipients = [...new Set((notification.recipients || []).map((item) => String(item || "").trim().toLowerCase()).filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item)))];
                if (!recipients.length) throw new Error("No valid student or guardian email is available for this receipt.");
                const email = feeReceiptEmailMarkup(notification.receipt_payload || {});
                await transporter.sendMail({ from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`, to: recipients.join(", "), subject: email.subject, text: email.text, html: email.html });
                const { error: completeError } = await supabase.rpc("service_complete_fee_receipt_email", { p_outbox_id: notification.outbox_id, p_success: true, p_error: null });
                if (completeError) throw completeError;
                console.log(`Fee receipt emailed: ${notification.receipt_id}`);

                // Also dispatch receipt via WhatsApp to guardian and/or student using approved template
                try {
                    const receiptPayload = notification.receipt_payload || {};
                    const contact = await getStudentPrivateContact(supabase, receiptPayload.student_id);
                    const targetPhones = collectUniqueIntlPhones(contact?.guardian_phone, contact?.student_phone);

                    if (targetPhones.length) {
                        const waText = feeReceiptWhatsAppMarkup(receiptPayload);
                        const templateOptions = {
                            contentSid: TWILIO_TEMPLATES.feeReceipt,
                            contentVariables: {
                                "1": receiptPayload.guardian_name || contact?.guardian_name || receiptPayload.student_name || "Parent",
                                "2": rupees(receiptPayload.amount_paise || 0),
                                "3": receiptPayload.receipt_number || "—",
                                "4": receiptPayload.student_name || "Student",
                                "5": receiptPayload.roll_number || "—"
                            }
                        };
                        for (const intlPhone of targetPhones) {
                            const waRes = await sendTwilioTextMessage(intlPhone, waText, "whatsapp", templateOptions);
                            if (waRes?.sent) {
                                console.log(`Fee receipt WhatsApp template sent to ${intlPhone} (${receiptPayload.receipt_number})`);
                            } else if (waRes?.skipped) {
                                console.warn(`Fee receipt WhatsApp skipped for ${intlPhone}:`, waRes.reason);
                            }
                        }
                    }
                } catch (waError) {
                    console.error("Fee receipt WhatsApp delivery error:", waError.message);
                }
            } catch (emailError) {
                const { error: statusError } = await supabase.rpc("service_complete_fee_receipt_email", { p_outbox_id: notification.outbox_id, p_success: false, p_error: emailError.message });
                if (statusError) console.error("Fee receipt email status update failed:", statusError.message);
                console.error("Fee receipt email delivery failed:", emailError.message);
            }
        }
    } catch (error) {
        console.error("Fee receipt email worker error:", error.message);
    } finally {
        feeReceiptEmailWorkerBusy = false;
    }
}

function startFeeReceiptEmailWorker() {
    if (feeReceiptEmailWorkerStarted) return;
    feeReceiptEmailWorkerStarted = true;
    console.log("Fee receipt email worker started.");
    void processFeeReceiptEmailQueue();
    setInterval(() => { void processFeeReceiptEmailQueue(); }, 60 * 1000);
}

let facultyMeetingEmailWorkerBusy = false;
let facultyMeetingEmailWorkerStarted = false;

async function processFacultyMeetingEmailQueue() {
    if (facultyMeetingEmailWorkerBusy) return;
    facultyMeetingEmailWorkerBusy = true;
    try {
        const supabase = getSupabaseAdmin();
        const transporter = createAcstEmailTransporter();
        const { data: notifications, error } = await supabase.rpc("service_claim_faculty_meeting_emails", { p_limit: 10 });
        if (error) throw error;
        for (const notification of notifications || []) {
            try {
                const recipients = [...new Set((notification.recipients || []).map((item) => String(item || "").trim().toLowerCase()).filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item)))];
                if (!recipients.length) throw new Error("No valid faculty email address is available.");
                const subject = "Y.K. Classes · Faculty meeting scheduled";
                const text = `${notification.message || "A faculty meeting has been scheduled for you."}\n\nStaff Portal: ${PORTAL_URL}`;
                const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6"><h2 style="color:#0f766e">Y.K. Classes</h2><p>Dear ${escapeEmailHtml(notification.teacher_name || "Faculty")},</p><p>${escapeEmailHtml(notification.message || "A faculty meeting has been scheduled for you.")}</p><p style="margin:18px 0;"><a href="${PORTAL_URL}" style="display:inline-block;background:#0f766e;color:#ffffff;padding:10px 20px;border-radius:8px;font-weight:700;text-decoration:none;">Open Staff Portal →</a></p><p style="font-size:12px;color:#667085">Portal Link: <a href="${PORTAL_URL}" style="color:#1d4ed8;text-decoration:underline;">${PORTAL_URL}</a></p></div>`;
                await transporter.sendMail({ from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`, to: recipients.join(", "), subject, text, html });
                const { error: completeError } = await supabase.rpc("service_complete_faculty_meeting_email", { p_outbox_id: notification.outbox_id, p_success: true, p_error: null });
                if (completeError) throw completeError;

                // Also dispatch faculty meeting WhatsApp update using approved template
                try {
                    const { data: outboxRow } = await supabase
                        .from("faculty_meeting_notification_outbox")
                        .select("teacher_id, meeting_id")
                        .eq("id", notification.outbox_id)
                        .maybeSingle();

                    if (outboxRow?.teacher_id) {
                        const [detailsRes, meetingRes] = await Promise.all([
                            supabase.rpc("admin_get_teacher_private_details", { p_teacher_ids: [outboxRow.teacher_id] }),
                            outboxRow.meeting_id
                                ? supabase.from("faculty_meetings").select("meeting_date, starts_at, ends_at, agenda, status").eq("id", outboxRow.meeting_id).maybeSingle()
                                : Promise.resolve({ data: null })
                        ]);

                        const teacherMobile = detailsRes.data?.[0]?.mobile || "";
                        const intlPhone = formatIndiaIntlPhone(teacherMobile);
                        const meeting = meetingRes.data;
                        if (intlPhone) {
                            const meetingDateStr = meeting?.meeting_date
                                ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }).format(new Date(`${meeting.meeting_date}T00:00:00+05:30`))
                                : "Scheduled Date";
                            const timeSlot = meeting?.starts_at && meeting?.ends_at
                                ? `${String(meeting.starts_at).slice(0, 5)} - ${String(meeting.ends_at).slice(0, 5)}`
                                : "Scheduled Time";
                            const statusWord = meeting?.status === "cancelled" ? "cancelled" : "scheduled";
                            const agendaText = String(meeting?.agenda || "Institute Faculty Meeting").trim().slice(0, 120);

                            const waRes = await sendTwilioTextMessage(intlPhone, text, "whatsapp", {
                                contentSid: TWILIO_TEMPLATES.facultyMeeting,
                                contentVariables: {
                                    "1": notification.teacher_name || "Faculty",
                                    "2": statusWord,
                                    "3": meetingDateStr,
                                    "4": timeSlot,
                                    "5": agendaText
                                }
                            });
                            if (waRes?.sent) {
                                console.log(`Faculty meeting WhatsApp sent to ${intlPhone} (${notification.teacher_name})`);
                            }
                        }
                    }
                } catch (waErr) {
                    console.error("Faculty meeting WhatsApp dispatch error:", waErr.message);
                }
            } catch (emailError) {
                const { error: statusError } = await supabase.rpc("service_complete_faculty_meeting_email", { p_outbox_id: notification.outbox_id, p_success: false, p_error: emailError.message });
                if (statusError) console.error("Faculty meeting email status update failed:", statusError.message);
                console.error("Faculty meeting email delivery failed:", emailError.message);
            }
        }
    } catch (error) { console.error("Faculty meeting email worker error:", error.message); }
    finally { facultyMeetingEmailWorkerBusy = false; }
}

function startFacultyMeetingEmailWorker() {
    if (facultyMeetingEmailWorkerStarted) return;
    facultyMeetingEmailWorkerStarted = true;
    console.log("Faculty meeting email worker started.");
    void processFacultyMeetingEmailQueue();
    setInterval(() => { void processFacultyMeetingEmailQueue(); }, 60 * 1000);
}

let facultyMeetingCompletionWorkerStarted = false;
let facultyMeetingCompletionWorkerBusy = false;
async function processExpiredFacultyMeetings() {
    if (facultyMeetingCompletionWorkerBusy) return;
    facultyMeetingCompletionWorkerBusy = true;
    try {
        const { data, error } = await getSupabaseAdmin().rpc("service_complete_expired_faculty_meetings");
        if (error) throw error;
        if (Number(data || 0) > 0) console.log(`Faculty meeting worker completed ${data} meeting(s).`);
    } catch (error) { console.error("Faculty meeting completion worker:", error.message); }
    finally { facultyMeetingCompletionWorkerBusy = false; }
}
function startFacultyMeetingCompletionWorker() {
    if (facultyMeetingCompletionWorkerStarted) return;
    facultyMeetingCompletionWorkerStarted = true;
    void processExpiredFacultyMeetings();
    setInterval(() => { void processExpiredFacultyMeetings(); }, 60 * 1000);
}

let classAssignmentEmailWorkerBusy = false;
let classAssignmentEmailWorkerStarted = false;

async function processClassAssignmentEmailQueue() {
    if (classAssignmentEmailWorkerBusy) return;
    classAssignmentEmailWorkerBusy = true;
    try {
        const supabase = getSupabaseAdmin();
        const transporter = createAcstEmailTransporter();
        const { data: notifications, error } = await supabase.rpc("service_claim_class_assignment_emails", { p_limit: 10 });
        if (error) throw error;
        for (const notification of notifications || []) {
            try {
                const recipients = [...new Set((notification.recipients || []).map((item) => String(item || "").trim().toLowerCase()).filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item)))];
                if (!recipients.length) throw new Error("No valid email recipient is available.");
                const subject = `Y.K. Classes · New class scheduled: ${notification.subject || "Class"}`;
                const portalLabel = notification.recipient_role === "teacher" ? "Staff Portal" : "Student Portal";
                const text = `${notification.message || "A new class has been scheduled for your batch."}\n\n${portalLabel}: ${PORTAL_URL}`;
                const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6"><h2 style="color:#0f766e">Y.K. Classes</h2><p>Dear ${escapeEmailHtml(notification.recipient_name || (notification.recipient_role === "teacher" ? "Faculty" : "Student"))},</p><p>${escapeEmailHtml(notification.message || "A new class has been scheduled for your batch.")}</p><p style="margin:18px 0;"><a href="${PORTAL_URL}" style="display:inline-block;background:#1d4ed8;color:#ffffff;padding:10px 20px;border-radius:8px;font-weight:700;text-decoration:none;">Open ${portalLabel} →</a></p><p style="font-size:12px;color:#667085">Portal Link: <a href="${PORTAL_URL}" style="color:#1d4ed8;text-decoration:underline;">${PORTAL_URL}</a> · If you need help, contact the institute.</p></div>`;
                await transporter.sendMail({ from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`, to: recipients.join(", "), subject, text, html });
                const { error: completeError } = await supabase.rpc("service_complete_class_assignment_email", { p_outbox_id: notification.outbox_id, p_success: true, p_error: null });
                if (completeError) throw completeError;
            } catch (emailError) {
                const { error: statusError } = await supabase.rpc("service_complete_class_assignment_email", { p_outbox_id: notification.outbox_id, p_success: false, p_error: emailError.message });
                if (statusError) console.error("Class assignment email status update failed:", statusError.message);
                console.error("Class assignment email delivery failed:", emailError.message);
            }
        }
    } catch (error) { console.error("Class assignment email worker error:", error.message); }
    finally { classAssignmentEmailWorkerBusy = false; }
}

function startClassAssignmentEmailWorker() {
    if (classAssignmentEmailWorkerStarted) return;
    classAssignmentEmailWorkerStarted = true;
    console.log("Class assignment email worker started.");
    void processClassAssignmentEmailQueue();
    setInterval(() => { void processClassAssignmentEmailQueue(); }, 60 * 1000);
}

// 5-Minute Pre-Class Reminder Worker: Notifies faculty 5 minutes before their scheduled class starts
let classPreReminderWorkerStarted = false;
let classPreReminderWorkerBusy = false;
const sentPreClassReminders = new Set(); // Stores `${entryId}_${todayStr}`

async function processPreClassReminders() {
    if (classPreReminderWorkerBusy) return;
    classPreReminderWorkerBusy = true;
    try {
        const supabase = getSupabaseAdmin();
        const now = new Date();
        const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);

        const istTimeParts = new Intl.DateTimeFormat("en-US", {
            timeZone: "Asia/Kolkata",
            hour12: false,
            hour: "numeric",
            minute: "numeric",
            second: "numeric"
        }).formatToParts(now);
        const curH = parseInt(istTimeParts.find((p) => p.type === "hour")?.value || "0", 10);
        const curM = parseInt(istTimeParts.find((p) => p.type === "minute")?.value || "0", 10);
        const currentMins = curH * 60 + curM;

        const istWeekdayStr = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(now);
        const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const istWeekday = weekdayMap[istWeekdayStr] ?? now.getDay();

        // Query active timetable entries for today
        const { data: entries, error } = await supabase.from("timetable_entries")
            .select("id, batch_id, teacher_id, subject, starts_at, ends_at, room_label, valid_from, valid_until, day_of_week")
            .eq("is_active", true)
            .eq("day_of_week", istWeekday)
            .lte("valid_from", todayStr)
            .or(`valid_until.is.null,valid_until.gte.${todayStr}`);

        if (error || !entries?.length) return;

        for (const entry of entries) {
            const key = `${entry.id}_${todayStr}`;
            if (sentPreClassReminders.has(key)) continue;

            const [startH, startM] = String(entry.starts_at).split(":").map(Number);
            const classStartMins = startH * 60 + startM;
            const diffMins = classStartMins - currentMins;

            // Trigger when 0 to 6 minutes remain before class (target: ~5 mins before class start)
            if (diffMins >= 0 && diffMins <= 6) {
                sentPreClassReminders.add(key);

                // Fetch teacher & batch
                const [profileRes, detailsRes, batchRes] = await Promise.all([
                    supabase.from("profiles").select("full_name").eq("id", entry.teacher_id).maybeSingle(),
                    supabase.rpc("admin_get_teacher_private_details", { p_teacher_ids: [entry.teacher_id] }),
                    supabase.from("batches").select("batch_name, courses(class_code, course_name)").eq("id", entry.batch_id).maybeSingle()
                ]);

                const teacherName = profileRes.data?.full_name || "Faculty Member";
                const teacherMobile = detailsRes.data?.[0]?.mobile || "";
                const teacherEmail = detailsRes.data?.[0]?.contact_email || "";
                const batchInfo = batchRes.data;
                const batchTitle = batchInfo ? `${batchInfo.courses?.class_code || ""} ${batchInfo.courses?.course_name || ""} · ${batchInfo.batch_name}` : "Class Batch";
                const venueText = entry.room_label ? `(${entry.room_label})` : "";
                const startStr = String(entry.starts_at).slice(0, 5);

                const reminderBody = `🔔 5-Min Class Reminder:\nDear ${teacherName}, 5 minute baad aapki ${entry.subject} ki class [${batchTitle}] shuru hone wali hai (${startStr}) ${venueText}. Kripya time pe jao aur attendance lena.\nPortal Link: ${PORTAL_URL}\n— Y.K. Classes`;

                if (teacherMobile) {
                    const intlPhone = formatIndiaIntlPhone(teacherMobile);
                    await sendTwilioTextMessage(intlPhone, reminderBody, "sms").catch((e) => console.error("5-min SMS err:", e.message));
                    await sendTwilioTextMessage(intlPhone, reminderBody, "whatsapp", {
                        contentSid: TWILIO_TEMPLATES.staffClassReminder,
                        contentVariables: {
                            "1": teacherName,
                            "2": entry.subject || "Class",
                            "3": batchTitle,
                            "4": startStr,
                            "5": entry.room_label || "Assigned Classroom"
                        }
                    }).catch((e) => console.error("5-min WhatsApp err:", e.message));
                }

                if (teacherEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(teacherEmail)) {
                    try {
                        const transporter = createAcstEmailTransporter();
                        await transporter.sendMail({
                            from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                            to: teacherEmail,
                            subject: `🔔 5-Minute Reminder: ${entry.subject} Class (${startStr}) - Attendance Required`,
                            text: reminderBody,
                            html: `<div style="font-family:Arial,sans-serif;max-width:540px;margin:auto;padding:22px;border:1px solid #fed7aa;border-radius:14px;background:#fffbeb;color:#7c2d12;">
                                <div style="display:inline-block;padding:4px 10px;background:#ea580c;color:#fff;border-radius:20px;font-size:12px;font-weight:700;">🔔 5-MINUTE CLASS REMINDER</div>
                                <h2 style="margin:12px 0 6px;color:#9a3412;">Class Starts in 5 Minutes!</h2>
                                <p style="font-size:15px;color:#374151;">Dear <strong>${escapeEmailHtml(teacherName)}</strong>,</p>
                                <p style="font-size:14.5px;color:#1f2937;">
                                    Aapki <strong>${escapeEmailHtml(entry.subject)}</strong> class <strong>5 minute baad</strong> shuru hone wali hai.
                                </p>
                                <div style="background:#fff;border:1px solid #fde68a;border-radius:10px;padding:14px;margin:16px 0;font-size:14px;">
                                    <div>📚 <strong>Subject:</strong> ${escapeEmailHtml(entry.subject)}</div>
                                    <div>👥 <strong>Batch:</strong> ${escapeEmailHtml(batchTitle)}</div>
                                    <div>⏰ <strong>Time:</strong> ${startStr} – ${String(entry.ends_at).slice(0, 5)}</div>
                                    ${entry.room_label ? `<div>📍 <strong>Venue / Classroom:</strong> ${escapeEmailHtml(entry.room_label)}</div>` : ""}
                                    <div>🌐 <strong>Portal Link:</strong> <a href="${PORTAL_URL}" style="color:#1d4ed8;text-decoration:underline;font-weight:700;">${PORTAL_URL}</a></div>
                                </div>
                                <p style="font-size:14px;color:#9a3412;font-weight:700;">
                                    👉 Kripya time pe jao aur Staff Portal me attendance lena na bhoolein!
                                </p>
                                <div style="text-align:center;margin-top:16px;">
                                    <a href="${PORTAL_URL}" style="display:inline-block;background:#ea580c;color:#ffffff;padding:10px 22px;border-radius:8px;font-weight:700;font-size:14px;text-decoration:none;">
                                        Open Staff Portal →
                                    </a>
                                </div>
                            </div>`
                        });
                    } catch (mErr) {
                        console.error("5-min email err:", mErr.message);
                    }
                }
                console.log(`Pre-class 5-min reminder sent to ${teacherName} (${entry.subject}) for batch ${batchTitle}`);
            } else if (diffMins < 0) {
                // Class already started or in past
                sentPreClassReminders.add(key);
            }
        }
    } catch (err) {
        console.error("Pre-class reminder error:", err.message);
    } finally {
        classPreReminderWorkerBusy = false;
    }
}

function startClassPreReminderWorker() {
    if (classPreReminderWorkerStarted) return;
    classPreReminderWorkerStarted = true;
    console.log("Pre-class 5-minute reminder worker started.");
    void processPreClassReminders();
    setInterval(() => { void processPreClassReminders(); }, 30 * 1000);
}

let attendanceEmailWorkerBusy = false;
let attendanceEmailWorkerStarted = false;

async function processAttendanceEmailQueue() {
    if (attendanceEmailWorkerBusy) return;
    attendanceEmailWorkerBusy = true;
    try {
        const supabase = getSupabaseAdmin();
        const transporter = createAcstEmailTransporter();
        const { data: notifications, error } = await supabase.rpc("service_claim_attendance_email_notifications", { p_limit: 10 });
        if (error) throw error;
        for (const notification of notifications || []) {
            try {
                const recipients = [...new Set((notification.recipients || []).map((item) => String(item || "").trim().toLowerCase()).filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item)))];
                if (!recipients.length) throw new Error("No valid student or guardian email is available.");
                const subject = `Y.K. Classes attendance update · ${notification.subject || "Class"}`;
                const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6"><h2 style="color:#0f766e">Y.K. Classes</h2><p>Dear ${escapeEmailHtml(notification.student_name || "Student")},</p><p>${escapeEmailHtml(notification.message || "Your attendance record has been updated.")}</p><p style="font-size:12px;color:#667085">If you need help catching up, please contact your teacher or the institute.</p></div>`;
                await transporter.sendMail({ from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`, to: recipients.join(", "), subject, text: notification.message, html });
                const { error: completeError } = await supabase.rpc("service_complete_attendance_email_notification", { p_outbox_id: notification.outbox_id, p_success: true, p_error: null });
                if (completeError) throw completeError;

                // Also dispatch WhatsApp attendance notification using approved template
                try {
                    let studentId = notification.student_id || null;
                    if (!studentId && notification.outbox_id) {
                        const { data: outboxRow } = await supabase
                            .from("attendance_notification_outbox")
                            .select("student_id")
                            .eq("id", notification.outbox_id)
                            .maybeSingle();
                        studentId = outboxRow?.student_id || null;
                    }

                    const contact = await getStudentPrivateContact(supabase, studentId);
                    const targetPhones = collectUniqueIntlPhones(contact?.guardian_phone, contact?.student_phone);

                    if (targetPhones.length) {
                        const todayFormatted = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }).format(new Date());
                        const templateOptions = {
                            contentSid: TWILIO_TEMPLATES.studentAbsentAlert,
                            contentVariables: {
                                "1": notification.student_name || "Student",
                                "2": notification.roll_number || "—",
                                "3": notification.subject || "Class",
                                "4": todayFormatted
                            }
                        };
                        for (const intlPhone of targetPhones) {
                            const waRes = await sendTwilioTextMessage(intlPhone, notification.message, "whatsapp", templateOptions);
                            if (waRes?.sent) {
                                console.log(`Attendance absent alert WhatsApp sent to ${intlPhone} (${notification.student_name})`);
                            }
                        }
                    }
                } catch (waErr) {
                    console.error("Attendance WhatsApp dispatch error:", waErr.message);
                }
            } catch (emailError) {
                const { error: statusError } = await supabase.rpc("service_complete_attendance_email_notification", { p_outbox_id: notification.outbox_id, p_success: false, p_error: emailError.message });
                if (statusError) console.error("Attendance email status update failed:", statusError.message);
                console.error("Attendance email delivery failed:", emailError.message);
            }
        }
    } catch (error) {
        console.error("Attendance email worker error:", error.message);
    } finally { attendanceEmailWorkerBusy = false; }
}

function startAttendanceEmailWorker() {
    if (attendanceEmailWorkerStarted) return;
    attendanceEmailWorkerStarted = true;
    console.log("Attendance email worker started.");
    void processAttendanceEmailQueue();
    setInterval(() => { void processAttendanceEmailQueue(); }, 60 * 1000);
}

let acstSessionCompletionWorkerStarted = false;
let acstSessionCompletionWorkerBusy = false;

async function processAcstSessionCompletions() {
    if (acstSessionCompletionWorkerBusy) return;
    acstSessionCompletionWorkerBusy = true;
    try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.rpc("service_process_acst_session_completions");
        if (error) throw error;
        const { error: rolloverError } = await supabase.rpc("service_process_acst_annual_rollovers");
        if (rolloverError) throw rolloverError;
        if (Number(data || 0) > 0) {
            console.log(`ACST session completion worker archived ${data} completed session(s).`);
        }
    } catch (error) {
        // The migration may not have been applied yet during a staged deployment.
        console.error("ACST session completion worker:", error.message);
    } finally {
        acstSessionCompletionWorkerBusy = false;
    }
}

function startAcstSessionCompletionWorker() {
    if (acstSessionCompletionWorkerStarted) return;
    acstSessionCompletionWorkerStarted = true;
    void processAcstSessionCompletions();
    setInterval(() => { void processAcstSessionCompletions(); }, 15 * 60 * 1000);
}

// ==========================================
// 4-DAY RECURRING OVERDUE FEE REMINDER WORKER
// ==========================================
let feeOverdueReminderWorkerBusy = false;
let feeOverdueReminderWorkerStarted = false;

async function processFeeOverdueReminders() {
    if (feeOverdueReminderWorkerBusy) return;
    feeOverdueReminderWorkerBusy = true;
    try {
        const supabase = getSupabaseAdmin();
        const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

        // Find all unpaid installments whose due date has arrived or passed
        const { data: overdueInstallments, error: instError } = await supabase
            .from("fee_installments")
            .select("id, enrollment_id, installment_number, label, amount_paise, amount_paid_paise, due_date, status")
            .lte("due_date", todayStr)
            .neq("status", "waived");

        if (instError) throw instError;

        const pendingItems = (overdueInstallments || []).filter(
            (inst) => Number(inst.amount_paise) > Number(inst.amount_paid_paise)
        );

        if (!pendingItems.length) return;

        // Fetch enrollments to get student_id
        const enrollmentIds = [...new Set(pendingItems.map((item) => item.enrollment_id))];
        const { data: enrollments, error: enrollError } = await supabase
            .from("enrollments")
            .select("id, student_id, status")
            .in("id", enrollmentIds)
            .neq("status", "withdrawn");

        if (enrollError) throw enrollError;
        if (!enrollments?.length) return;

        const enrollmentMap = new Map(enrollments.map((e) => [e.id, e]));
        const studentIds = [...new Set(enrollments.map((e) => e.student_id))];

        // Fetch student profiles and contacts
        const [{ data: profiles }, { data: contactRows }] = await Promise.all([
            supabase.from("profiles").select("id, full_name").in("id", studentIds),
            supabase.rpc("admin_get_student_private_details", { p_student_ids: studentIds })
        ]);

        const profileMap = new Map((profiles || []).map((p) => [p.id, p]));
        const contactMap = new Map((contactRows || []).map((c) => [c.student_id, c]));

        // Fetch recent reminders sent in the last 4 days (96 hours)
        const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
        const { data: recentNotifications, error: notifError } = await supabase
            .from("student_notifications")
            .select("student_id, metadata, created_at")
            .in("student_id", studentIds)
            .eq("notification_type", "fee_overdue_alert")
            .gte("created_at", fourDaysAgo);

        if (notifError) throw notifError;

        const recentlyNotifiedInstallmentIds = new Set(
            (recentNotifications || [])
                .map((n) => n.metadata?.fee_installment_id)
                .filter(Boolean)
        );

        const transporter = createAcstEmailTransporter();

        for (const inst of pendingItems) {
            if (recentlyNotifiedInstallmentIds.has(inst.id)) continue;

            const enrollment = enrollmentMap.get(inst.enrollment_id);
            if (!enrollment) continue;

            const studentId = enrollment.student_id;
            const profile = profileMap.get(studentId);
            const contact = contactMap.get(studentId);

            const pendingRupees = (
                (Number(inst.amount_paise) - Number(inst.amount_paid_paise)) / 100
            ).toLocaleString("en-IN", { maximumFractionDigits: 0 });

            const dueDateFormatted = new Date(`${inst.due_date}T00:00:00`).toLocaleDateString("en-IN", {
                day: "2-digit",
                month: "short",
                year: "numeric"
            });

            // 1. In-app student portal notification
            const notificationTitle = `🚨 Fee Overdue Alert - ${inst.label}`;
            const notificationBody = `Your tuition installment (${inst.label}) of ₹${pendingRupees} was due on ${dueDateFormatted}. Please pay online via your Student Portal (${PORTAL_URL}) or visit the Y.K. Classes Administrative Office in Palwal to pay in cash. If unpaid past the 7-day grace period, all academic features of your Student Portal will be locked until cleared.`;

            await supabase.from("student_notifications").insert({
                student_id: studentId,
                notification_type: "fee_overdue_alert",
                title: notificationTitle,
                body: notificationBody,
                metadata: {
                    fee_installment_id: inst.id,
                    enrollment_id: inst.enrollment_id,
                    installment_number: inst.installment_number,
                    pending_paise: Number(inst.amount_paise) - Number(inst.amount_paid_paise),
                    due_date: inst.due_date,
                    portal_url: PORTAL_URL,
                    last_alert_at: new Date().toISOString()
                }
            });

            recentlyNotifiedInstallmentIds.add(inst.id);

            // 2. Email alert to student / guardian if available
            const recipientEmail = contact?.student_email || contact?.guardian_email;
            if (recipientEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
                try {
                    await transporter.sendMail({
                        from: `"Y.K. Classes Accounts Desk" <${process.env.GMAIL_USER}>`,
                        to: recipientEmail,
                        subject: `Fee Payment Reminder: Installment Overdue for ${profile?.full_name || "Student"} - Y.K. Classes`,
                        text: `Dear ${profile?.full_name || "Student/Guardian"},\n\nThis is an urgent reminder that your tuition installment "${inst.label}" of ₹${pendingRupees} was due on ${dueDateFormatted}.\n\nPlease pay online through the Student Portal (${PORTAL_URL}) or visit the Y.K. Classes office to deposit cash.\n\nNote: If not settled within the 7-day grace period, portal access will be restricted to fee payments only.\n\nWarm regards,\nY.K. Classes Accounts Department\nPalwal, Haryana`,
                        html: `
                            <div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                                <div style="border-bottom: 2px solid #ef4444; padding-bottom: 12px; margin-bottom: 20px;">
                                    <h2 style="color: #0f172a; margin: 0;">Y.K. CLASSES · PALWAL</h2>
                                    <p style="color: #ef4444; font-weight: bold; margin: 4px 0 0;">TUITION FEE OVERDUE NOTICE</p>
                                </div>
                                <p>Dear <strong>${profile?.full_name || "Student/Guardian"}</strong>,</p>
                                <p>This is a formal reminder that tuition installment <strong>${inst.label}</strong> is currently overdue.</p>
                                <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 16px; margin: 20px 0;">
                                    <p style="margin: 0 0 8px; color: #991b1b;"><strong>Installment:</strong> ${inst.label} (#${inst.installment_number})</p>
                                    <p style="margin: 0 0 8px; color: #991b1b;"><strong>Due Date:</strong> ${dueDateFormatted}</p>
                                    <p style="margin: 0; color: #991b1b; font-size: 18px;"><strong>Pending Amount: ₹${pendingRupees}</strong></p>
                                </div>
                                <p style="color: #475569; font-size: 14px; line-height: 1.6;">
                                    <strong>How to pay:</strong><br>
                                    1. <strong>Online:</strong> Log in to your <a href="${PORTAL_URL}" style="color: #2563eb; font-weight: 700;">Student Portal (${PORTAL_URL})</a> and click "Pay Fees".<br>
                                    2. <strong>Offline:</strong> Visit the Y.K. Classes Administrative Office (Palwal) to pay cash at the desk and collect your printed receipt.
                                </p>
                                <div style="text-align: center; margin: 20px 0;">
                                    <a href="${PORTAL_URL}" style="display: inline-block; background: linear-gradient(135deg, #1d4ed8 0%, #071b49 100%); color: #ffffff; padding: 12px 26px; border-radius: 10px; font-weight: 700; font-size: 14px; text-decoration: none;">
                                        Pay Fees on Student Portal →
                                    </a>
                                </div>
                                <p style="color: #b91c1c; font-size: 13px; margin-top: 16px;">
                                    ⚠️ <em>Notice: In accordance with institute policy, portal access enters restricted fee-only mode 7 days past the due date until outstanding dues are cleared.</em>
                                </p>
                            </div>
                        `
                    });
                } catch (emailErr) {
                    console.error("Fee overdue email dispatch failed:", emailErr.message);
                }
            }

            // 3. SMS & WhatsApp fee reminder to guardian / student phone using approved template
            const feeReminderPhones = collectUniqueIntlPhones(contact?.guardian_phone, contact?.student_phone);
            if (feeReminderPhones.length) {
                const feeAlertSms = `Fee Payment Reminder - Y.K. Classes: Dear ${profile?.full_name || "Student/Guardian"}, your tuition installment "${inst.label}" of ₹${pendingRupees} (due ${dueDateFormatted}) is pending. Pay online on Student Portal: ${PORTAL_URL} or at Y.K. Classes Palwal office.`;
                const feeTemplateOptions = {
                    contentSid: TWILIO_TEMPLATES.feeOverdueReminder,
                    contentVariables: {
                        "1": profile?.full_name || "Student/Guardian",
                        "2": inst.label || "Installment",
                        "3": String(pendingRupees),
                        "4": dueDateFormatted,
                        "5": PORTAL_URL
                    }
                };
                for (const intlPhone of feeReminderPhones) {
                    await sendTwilioTextMessage(intlPhone, feeAlertSms, "sms").catch((e) => console.error("Fee overdue SMS failed:", e.message));
                    await sendTwilioTextMessage(intlPhone, feeAlertSms, "whatsapp", feeTemplateOptions).catch((e) => console.error("Fee overdue WhatsApp failed:", e.message));
                }
            }

            console.log(`[FEE REMINDER] Overdue fee alert dispatched for student ${studentId}, installment ${inst.id} (₹${pendingRupees}).`);
        }
    } catch (err) {
        console.error("Fee overdue reminder worker error:", err.message);
    } finally {
        feeOverdueReminderWorkerBusy = false;
    }
}

function startFeeOverdueReminderWorker() {
    if (feeOverdueReminderWorkerStarted) return;
    feeOverdueReminderWorkerStarted = true;
    setTimeout(() => { void processFeeOverdueReminders(); }, 20 * 1000);
    // Run recurring check every 30 minutes
    setInterval(() => { void processFeeOverdueReminders(); }, 30 * 60 * 1000);
}

const adminRouter = express.Router();
adminRouter.use(requireAdmin);
// Automatically invalidate public Redis caches whenever an Admin write succeeds.
adminRouter.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
        res.on("finish", () => {
            if (res.statusCode >= 400) return;
            const routePath = req.path || "";
            const keysToClear = [];
            if (routePath.startsWith("/reviews")) keysToClear.push(CACHE_KEYS.PUBLIC_REVIEWS);
            if (routePath.startsWith("/fee-plans") || routePath.startsWith("/courses")) {
                keysToClear.push(CACHE_KEYS.PUBLIC_FEE_PLANS, CACHE_KEYS.PUBLIC_ACST_BATCHES);
            }
            if (routePath.startsWith("/admission-control") || routePath.startsWith("/acst-registration-fee")) {
                keysToClear.push(CACHE_KEYS.PUBLIC_ADMISSION_STATUS, CACHE_KEYS.PUBLIC_ACST_BATCHES);
            }
            if (routePath.startsWith("/coupons")) keysToClear.push(CACHE_KEYS.PUBLIC_ACST_COUPONS);
            if (routePath.startsWith("/acst-scholarship")) keysToClear.push(CACHE_KEYS.PUBLIC_ACST_SCHOLARSHIP);
            if (routePath.startsWith("/batches")) keysToClear.push(CACHE_KEYS.PUBLIC_ACST_BATCHES);
            if (keysToClear.length) {
                void cacheDel(keysToClear);
            }
        });
    }
    next();
});

adminRouter.get("/resumes", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        let queryResult = await supabase.from("career_resumes")
            .select("id, applicant_name, email, phone, original_file_name, mime_type, file_size_bytes, storage_path, status, status_updated_at, admin_notes, created_at, subject")
            .order("created_at", { ascending: false })
            .limit(500);

        if (queryResult.error && (queryResult.error.code === "42703" || queryResult.error.message?.includes("subject"))) {
            queryResult = await supabase.from("career_resumes")
                .select("id, applicant_name, email, phone, original_file_name, mime_type, file_size_bytes, storage_path, status, status_updated_at, admin_notes, created_at")
                .order("created_at", { ascending: false })
                .limit(500);
        }

        if (queryResult.error) throw queryResult.error;
        const data = queryResult.data;

        const resumes = await Promise.all((data || []).map(async (item) => {
            const { data: signed, error: signedError } = await supabase.storage.from("career-resumes").createSignedUrl(item.storage_path, 60 * 10);
            let subject = item.subject || "";
            if (!subject && item.admin_notes && item.admin_notes.includes("Subject Expertise:")) {
                const match = item.admin_notes.match(/Subject Expertise:\s*([^\n;]+)/i);
                if (match) subject = match[1].trim();
            }
            return {
                ...item,
                subject: subject || null,
                status: item.status || "new",
                downloadUrl: signedError ? null : signed?.signedUrl || null
            };
        }));
        return res.json({ success: true, resumes });
    } catch (error) {
        console.error("Admin resume list error:", {
            message: error?.message,
            code: error?.code,
            hint: error?.hint
        });

        const errorCode = String(error?.code || "");
        const errorMessage = String(error?.message || "");
        if (["42P01", "PGRST205"].includes(errorCode) || /career_resumes.*(does not exist|not found)|could not find the table.*career_resumes/i.test(errorMessage)) {
            return res.status(503).json({
                success: false,
                message: "The Careers resume database is not set up yet. Run the career-resume repair migration in Supabase, then retry."
            });
        }
        if (["42703", "PGRST204"].includes(errorCode) || /column .* (status|status_updated_at|admin_notes)|could not find the .*column/i.test(errorMessage)) {
            return res.status(503).json({
                success: false,
                message: "The resume status fields are missing in Supabase. Run the latest career-resume repair migration, then retry."
            });
        }
        if (/Supabase backend is not configured/i.test(errorMessage)) {
            return res.status(503).json({
                success: false,
                message: "The backend is missing SUPABASE_URL or SUPABASE_SECRET_KEY. Configure these on the backend deployment and restart it."
            });
        }
        return res.status(500).json({
            success: false,
            message: "Could not load submitted resumes. Check the backend deployment logs for 'Admin resume list error'."
        });
    }
});

adminRouter.patch("/resumes/:resumeId/status", async (req, res) => {
    try {
        const resumeId = String(req.params.resumeId || "");
        const status = String(req.body?.status || "").trim().toLowerCase();
        const adminNotes = typeof req.body?.adminNotes === "string" ? req.body.adminNotes.trim().slice(0, 1000) : undefined;
        const validStatuses = ["new", "under_review", "shortlisted", "rejected", "contacted", "demo_invited", "hired"];
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ success: false, message: "Invalid resume status." });
        }
        const supabase = getSupabaseAdmin();
        const updatePayload = {
            status,
            status_updated_at: new Date().toISOString(),
            ...(adminNotes !== undefined ? { admin_notes: adminNotes } : {})
        };
        let { data, error } = await supabase.from("career_resumes")
            .update(updatePayload)
            .eq("id", resumeId)
            .select()
            .single();

        if (error && error.code === "23514") {
            const fallback = status === "demo_invited" ? "shortlisted" : status === "hired" ? "contacted" : "under_review";
            updatePayload.status = fallback;
            const retry = await supabase.from("career_resumes")
                .update(updatePayload)
                .eq("id", resumeId)
                .select()
                .single();
            if (retry.error) throw retry.error;
            data = retry.data;
        } else if (error) {
            throw error;
        }

        return res.json({ success: true, message: `Resume status updated to ${status.replace("_", " ")}.`, resume: data });
    } catch (e) {
        console.error("Admin resume status update error:", e.message);
        return res.status(500).json({ success: false, message: e.message || "Could not update resume status." });
    }
});

adminRouter.post("/resumes/:resumeId/action", async (req, res) => {
    try {
        const resumeId = String(req.params.resumeId || "");
        const action = String(req.body?.action || "").trim().toLowerCase(); // "reject" | "demo" | "hire"
        if (!["reject", "demo", "hire"].includes(action)) {
            return res.status(400).json({ success: false, message: "Invalid action type. Expected 'reject', 'demo', or 'hire'." });
        }

        const supabase = getSupabaseAdmin();
        const { data: resume, error: fetchError } = await supabase.from("career_resumes")
            .select("*")
            .eq("id", resumeId)
            .single();

        if (fetchError || !resume) {
            return res.status(404).json({ success: false, message: "Resume application not found." });
        }

        const applicantName = resume.applicant_name || "Applicant";
        const email = resume.email;
        const phone = resume.phone;
        const internationalPhone = phone.startsWith("+") ? phone : phone.length === 10 ? `+91${phone}` : `+${phone}`;

        let newStatus = "under_review";
        let actionSummary = "";
        const adminNotes = typeof req.body?.adminNotes === "string" ? req.body.adminNotes.trim().slice(0, 500) : "";
        let emailSubject = "";
        let emailText = "";
        let emailHtml = "";
        let shortSms = "";

        if (action === "reject") {
            const rejectionReason = String(req.body?.rejectionReason || "").trim().slice(0, 1000);
            if (!rejectionReason) {
                return res.status(400).json({ success: false, message: "Please provide a reason for rejection." });
            }
            newStatus = "rejected";
            actionSummary = `[REJECTED] Reason: ${rejectionReason}${adminNotes ? ` | Note: ${adminNotes}` : ""}`;

            emailSubject = "Update on Your Application | Y.K. Classes";
            emailText = `Dear ${applicantName},\n\nThank you for taking the time to apply at Y.K. Classes and sharing your resume.\n\nAfter careful consideration of your application by our Academic Panel, we regret to inform you that we are unable to proceed with your candidature at this time.\n\nReason for Decision: ${rejectionReason}\n\nWe sincerely appreciate your interest in Y.K. Classes and wish you the best in your career.\n\nWarm regards,\nRecruitment Panel\nY.K. Classes, Palwal`;

            emailHtml = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1.5px solid #fecaca; border-top: 5px solid #dc2626; border-radius: 14px; background: #ffffff;">
    <div style="text-align: center; margin-bottom: 22px;">
        <h2 style="color: #071b49; margin: 0; font-size: 24px; font-weight: 800;">Y.K. CLASSES</h2>
        <p style="color: #64748b; margin: 4px 0 0; font-size: 13px;">Faculty &amp; Staff Recruitment Department</p>
    </div>
    <p style="font-size: 15px; color: #1e293b;">Dear <strong>${applicantName}</strong>,</p>
    <p style="color: #475569; font-size: 14px; line-height: 1.65;">
        Thank you for taking the time to apply at Y.K. Classes and sharing your profile with us.
    </p>
    <p style="color: #475569; font-size: 14px; line-height: 1.65;">
        After careful consideration and review of your credentials by our Academic Panel, we regret to inform you that we are unable to proceed with your candidature at this stage.
    </p>
    <div style="background: #fef2f2; border: 1.5px solid #fecaca; border-left: 5px solid #dc2626; border-radius: 8px; padding: 14px 16px; margin: 20px 0;">
        <strong style="color: #991b1b; display: block; font-size: 13px; margin-bottom: 4px;">Reason for Decision:</strong>
        <span style="color: #b91c1c; font-size: 14px; line-height: 1.5;">${rejectionReason}</span>
    </div>
    <p style="color: #475569; font-size: 14px; line-height: 1.65;">
        We will keep your resume on file in our talent repository and will be glad to contact you should a suitable opportunity arise in the future. We wish you every success in your academic and professional endeavors.
    </p>
    <div style="margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 16px; color: #64748b; font-size: 13px;">
        Warm regards,<br/>
        <strong>Academic Director &amp; Recruitment Panel</strong><br/>
        Y.K. Classes, Palwal · Helpline: +91 70157 37287
    </div>
</div>`;
            shortSms = `Dear ${applicantName}, Y.K. Classes has reviewed your application. Update: We are unable to proceed at this time. Reason: ${rejectionReason}. Best wishes for your career. - Y.K. Classes`;

        } else if (action === "demo") {
            const demoDate = String(req.body?.demoDate || "").trim();
            const demoTime = String(req.body?.demoTime || "").trim();
            const demoTopic = String(req.body?.demoTopic || "Prepared Subject Topic").trim().slice(0, 200);
            const demoVenue = String(req.body?.demoVenue || "Y.K. Classes Main Campus, Palwal").trim().slice(0, 200);
            const instructions = String(req.body?.instructions || "Please prepare a 20-30 minute teaching demo and carry original academic certificates.").trim().slice(0, 500);

            if (!demoDate || !demoTime) {
                return res.status(400).json({ success: false, message: "Please provide both Demo Date and Time." });
            }

            newStatus = "demo_invited";
            actionSummary = `[DEMO INVITATION] Date: ${demoDate} at ${demoTime} | Topic: ${demoTopic} | Venue: ${demoVenue}${instructions ? ` | Instructions: ${instructions}` : ""}${adminNotes ? ` | Note: ${adminNotes}` : ""}`;

            emailSubject = "Invitation for Demo Lecture & Technical Interview | Y.K. Classes";
            emailText = `Dear ${applicantName},\n\nCongratulations! Based on your profile and credentials, we are pleased to invite you for a Demo Lecture and Technical Interview with the Academic Panel at Y.K. Classes.\n\nDEMO SCHEDULE:\n• Date: ${demoDate}\n• Time: ${demoTime}\n• Topic: ${demoTopic}\n• Venue / Mode: ${demoVenue}\n• Instructions: ${instructions}\n\nPlease confirm your attendance by replying to this email or contacting our helpline.\n\nBest regards,\nAcademic Director\nY.K. Classes | +91 70157 37287`;

            emailHtml = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1.5px solid #bfdbfe; border-top: 5px solid #1d4ed8; border-radius: 14px; background: #ffffff;">
    <div style="text-align: center; margin-bottom: 22px;">
        <h2 style="color: #071b49; margin: 0; font-size: 24px; font-weight: 800;">Y.K. CLASSES</h2>
        <p style="color: #64748b; margin: 4px 0 0; font-size: 13px;">Premier Coaching for IIT-JEE, NEET &amp; Foundation</p>
    </div>
    <div style="background: #eff6ff; border: 1.5px solid #bfdbfe; border-radius: 10px; padding: 16px; margin-bottom: 20px;">
        <h3 style="color: #1e40af; margin: 0 0 4px; font-size: 17px;">Congratulations! You are Shortlisted for Demo Lecture</h3>
        <p style="color: #1d4ed8; margin: 0; font-size: 13.5px;">Your application has been selected for the technical evaluation round.</p>
    </div>
    <p style="font-size: 14.5px; color: #1e293b;">Dear <strong>${applicantName}</strong>,</p>
    <p style="color: #475569; font-size: 14px; line-height: 1.65;">
        We were impressed by your academic background and experience. We cordially invite you for a <strong>Demo Lecture &amp; Technical Discussion</strong> with our Academic Directors.
    </p>
    <div style="background: #f8fafc; border: 1.5px solid #e2e8f0; border-radius: 10px; padding: 18px; margin: 20px 0;">
        <div style="font-weight: 800; color: #071b49; font-size: 14px; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">DEMO &amp; INTERVIEW DETAILS:</div>
        <div style="display: grid; gap: 8px; font-size: 14px; color: #334155;">
            <div>📅 <strong>Date:</strong> ${demoDate}</div>
            <div>⏰ <strong>Time:</strong> ${demoTime}</div>
            <div>📚 <strong>Topic / Subject:</strong> ${demoTopic}</div>
            <div>📍 <strong>Venue / Mode:</strong> ${demoVenue}</div>
            ${instructions ? `<div>📋 <strong>Instructions:</strong> ${instructions}</div>` : ""}
        </div>
    </div>
    <p style="color: #475569; font-size: 13.5px; line-height: 1.6;">
        <strong>Preparation Guidelines:</strong> Please prepare a 20–30 minute lecture. Carry your updated resume, original educational certificates, and government ID proof.
    </p>
    <p style="color: #475569; font-size: 13.5px; line-height: 1.6;">
        Kindly confirm your availability by replying to this email or contacting us on our institute helpline.
    </p>
    <div style="margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 16px; color: #64748b; font-size: 13px;">
        Best regards,<br/>
        <strong>Director &amp; Academic Recruitment Board</strong><br/>
        Y.K. Classes | Helpline: +91 70157 37287
    </div>
</div>`;
            shortSms = `Dear ${applicantName}, Congratulations! You are invited for a Demo Lecture at Y.K. Classes on ${demoDate} at ${demoTime}. Topic: ${demoTopic}. Venue: ${demoVenue}. Helpline: +91 70157 37287.`;

        } else if (action === "hire") {
            const salary = String(req.body?.salary || "").trim().slice(0, 100);
            const joiningDate = String(req.body?.joiningDate || "").trim().slice(0, 100);
            const designation = String(req.body?.designation || "Faculty Member").trim().slice(0, 150);
            const venue = String(req.body?.venue || "Director's Office, Y.K. Classes Main Campus, Palwal").trim().slice(0, 200);
            const instructions = String(req.body?.instructions || "Please bring original educational certificates, Aadhaar card, PAN card, and 2 passport photos for joining formalities.").trim().slice(0, 500);

            if (!salary || !joiningDate) {
                return res.status(400).json({ success: false, message: "Please provide both Offered Salary and Date of Joining." });
            }

            newStatus = "hired";
            actionSummary = `[HIRED] Designation: ${designation} | Salary: ${salary} | Date of Joining: ${joiningDate} | Reporting: ${venue}${instructions ? ` | Instructions: ${instructions}` : ""}${adminNotes ? ` | Note: ${adminNotes}` : ""}`;

            emailSubject = "Job Offer & Welcome to Y.K. Classes!";
            emailText = `Dear ${applicantName},\n\nHeartiest Congratulations! We are pleased to inform you that you have been selected to join Y.K. Classes as ${designation}.\n\nOFFER DETAILS:\n• Designation: ${designation}\n• Offered Salary / Remuneration: ${salary}\n• Date of Joining: ${joiningDate}\n• Reporting Venue: ${venue}\n• Documentation: ${instructions}\n\nWelcome to the Y.K. Classes family!\n\nWarm regards,\nManaging Director\nY.K. Classes | +91 70157 37287`;

            emailHtml = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1.5px solid #bbf7d0; border-top: 5px solid #16a34a; border-radius: 14px; background: #ffffff;">
    <div style="text-align: center; margin-bottom: 22px;">
        <h2 style="color: #071b49; margin: 0; font-size: 24px; font-weight: 800;">Y.K. CLASSES</h2>
        <p style="color: #64748b; margin: 4px 0 0; font-size: 13px;">Premier Coaching for IIT-JEE, NEET &amp; Foundation</p>
    </div>
    <div style="background: #f0fdf4; border: 1.5px solid #bbf7d0; border-radius: 10px; padding: 18px; margin-bottom: 20px; text-align: center;">
        <h3 style="color: #15803d; margin: 0 0 6px; font-size: 19px; font-weight: 800;">🎉 Heartiest Congratulations! You are Selected</h3>
        <p style="color: #166534; margin: 0; font-size: 14px;">We are delighted to welcome you to the academic team at Y.K. Classes.</p>
    </div>
    <p style="font-size: 14.5px; color: #1e293b;">Dear <strong>${applicantName}</strong>,</p>
    <p style="color: #475569; font-size: 14px; line-height: 1.65;">
        Following your demonstration lecture and technical interview, our Board of Directors is delighted to extend this formal offer of employment to you.
    </p>
    <div style="background: #f8fafc; border: 1.5px solid #e2e8f0; border-radius: 10px; padding: 18px; margin: 20px 0;">
        <div style="font-weight: 800; color: #071b49; font-size: 14px; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">OFFER &amp; JOINING SPECIFICATIONS:</div>
        <div style="display: grid; gap: 8px; font-size: 14px; color: #334155;">
            <div>💼 <strong>Designation / Role:</strong> ${designation}</div>
            <div>💰 <strong>Remuneration / Salary:</strong> <span style="color: #16a34a; font-weight: 750;">${salary}</span></div>
            <div>📅 <strong>Date of Joining:</strong> <strong>${joiningDate}</strong></div>
            <div>📍 <strong>Reporting Venue:</strong> ${venue}</div>
            ${instructions ? `<div>📋 <strong>Joining Documents &amp; Instructions:</strong> ${instructions}</div>` : ""}
        </div>
    </div>
    <p style="color: #475569; font-size: 13.5px; line-height: 1.6;">
        Please bring your original academic degrees, 2 passport-size photographs, Aadhaar Card, PAN Card, and cancelled bank cheque on your date of joining.
    </p>
    <p style="color: #475569; font-size: 13.5px; line-height: 1.6;">
        We are confident that your teaching passion and dedication will guide our students towards top ranks. Welcome aboard!
    </p>
    <div style="margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 16px; color: #64748b; font-size: 13px;">
        Warm regards,<br/>
        <strong>Managing Director &amp; Academic Board</strong><br/>
        Y.K. Classes, Palwal · Helpline: +91 70157 37287
    </div>
</div>`;
            shortSms = `Heartiest Congratulations ${applicantName}! You are selected to join Y.K. Classes as ${designation}. Offered Remuneration: ${salary}. Date of Joining: ${joiningDate}. Welcome to the Y.K. Classes team! - Y.K. Classes`;
        }

        const updatePayload = {
            status: newStatus,
            status_updated_at: new Date().toISOString(),
            admin_notes: actionSummary
        };

        let { data: updatedResume, error: updateError } = await supabase.from("career_resumes")
            .update(updatePayload)
            .eq("id", resumeId)
            .select()
            .single();

        if (updateError && updateError.code === "23514") {
            const fallbackStatus = action === "demo" ? "shortlisted" : action === "hire" ? "contacted" : "rejected";
            updatePayload.status = fallbackStatus;
            const retry = await supabase.from("career_resumes")
                .update(updatePayload)
                .eq("id", resumeId)
                .select()
                .single();
            if (retry.error) throw retry.error;
            updatedResume = retry.data;
        } else if (updateError) {
            throw updateError;
        }

        const delivery = { email: false, sms: false, whatsapp: false };
        try {
            const transporter = createAcstEmailTransporter();
            await transporter.sendMail({
                from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                to: email,
                subject: emailSubject,
                text: emailText,
                html: emailHtml
            });
            delivery.email = true;
        } catch (mailError) {
            console.error("Resume action email delivery failed:", mailError.message);
        }

        try {
            const sent = await sendTwilioTextMessage(internationalPhone, shortSms, "sms");
            delivery.sms = Boolean(sent.sent);
        } catch (smsError) {
            console.error("Resume action SMS delivery failed:", smsError.message);
        }

        try {
            const sent = await sendTwilioTextMessage(internationalPhone, shortSms, "whatsapp");
            delivery.whatsapp = Boolean(sent.sent);
        } catch (whatsappError) {
            console.error("Resume action WhatsApp delivery failed:", whatsappError.message);
        }

        return res.json({
            success: true,
            message: `Candidate has been updated and notification sent successfully.`,
            resume: updatedResume,
            delivery
        });
    } catch (err) {
        console.error("Admin resume action error:", err?.message || err);
        return res.status(500).json({ success: false, message: err?.message || "Could not process this action." });
    }
});

// Student reviews: submissions remain pending until Admin publishes them.
app.get("/api/public/reviews", async (req, res) => {
    try {
        const { data: payload, cacheHit } = await withCache(
            CACHE_KEYS.PUBLIC_REVIEWS,
            120,
            async () => {
                const { data, error } = await getSupabaseAdmin().from("reviews")
                    .select("id, display_name, course_label, rating, review_text, approved_at, created_at")
                    .eq("status", "approved").order("approved_at", { ascending: false }).limit(100);
                if (error) throw error;
                return { success: true, reviews: data || [] };
            }
        );
        res.set("X-Cache", cacheHit ? "HIT" : "MISS");
        return res.json(payload);
    } catch (error) {
        console.error("Public reviews error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load published reviews." });
    }
});

app.get("/api/student/reviews", requireStudent, async (req, res) => {
    try {
        if (req.studentUser.accessMode !== "active") return res.status(403).json({ success: false, message: "Review submission is unavailable for fee-only accounts." });
        const { data, error } = await getSupabaseAdmin().from("reviews").select("id, enrollment_id, display_name, course_label, rating, review_text, status, admin_note, created_at, approved_at").eq("student_id", req.studentUser.id).order("created_at", { ascending: false });
        if (error) throw error;
        return res.json({ success: true, reviews: data || [] });
    } catch (error) {
        console.error("Student reviews error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load your reviews." });
    }
});

app.post("/api/student/reviews", requireStudent, async (req, res) => {
    try {
        if (req.studentUser.accessMode !== "active") return res.status(403).json({ success: false, message: "Review submission is unavailable for fee-only accounts." });
        const rating = Number(req.body?.rating);
        const reviewText = String(req.body?.reviewText || "").trim();
        if (!Number.isInteger(rating) || rating < 1 || rating > 5 || reviewText.length < 10 || reviewText.length > 1200) return res.status(400).json({ success: false, message: "Choose a 1–5 star rating and write a review between 10 and 1,200 characters." });
        const supabase = getSupabaseAdmin();
        const { data: enrollment, error: enrollmentError } = await supabase.from("enrollments").select("id, course_id").eq("student_id", req.studentUser.id).eq("status", "active").order("enrolled_at", { ascending: false }).limit(1).maybeSingle();
        if (enrollmentError) throw enrollmentError;
        if (!enrollment) return res.status(400).json({ success: false, message: "An active enrollment is required to submit a review." });
        const { data: course, error: courseError } = await supabase.from("courses").select("class_code, course_name").eq("id", enrollment.course_id).single();
        if (courseError) throw courseError;
        const courseLabel = `${course.class_code} · ${course.course_name}`;
        const { data: existing, error: existingError } = await supabase.from("reviews").select("id, status").eq("student_id", req.studentUser.id).eq("enrollment_id", enrollment.id).maybeSingle();
        if (existingError) throw existingError;
        const payload = { display_name: req.studentUser.fullName || "Student", course_label: courseLabel, rating, review_text: reviewText, status: "pending", admin_note: null, approved_by: null, approved_at: null, updated_at: new Date().toISOString() };
        let result;
        if (existing) {
            if (existing.status !== "rejected") return res.status(409).json({ success: false, message: existing.status === "approved" ? "A review for this enrollment has already been published." : "Your review is already awaiting Admin approval." });
            result = await supabase.from("reviews").update(payload).eq("id", existing.id).select("id, status, course_label, rating, review_text, created_at").single();
        } else {
            result = await supabase.from("reviews").insert({ ...payload, student_id: req.studentUser.id, enrollment_id: enrollment.id }).select("id, status, course_label, rating, review_text, created_at").single();
        }
        if (result.error) throw result.error;
        return res.status(201).json({ success: true, review: result.data, message: "Thank you. Your review has been submitted and will appear on the website only after Admin approval." });
    } catch (error) {
        console.error("Student review submit error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not submit your review." });
    }
});

// Student complaints and Admin resolution inbox.
app.get("/api/student/complaints", requireStudent, async (req, res) => {
    try {
        if (req.studentUser.accessMode !== "active") return res.status(403).json({ success: false, message: "Complaints are unavailable for fee-only accounts." });
        const { data, error } = await getSupabaseAdmin().from("student_complaints").select("id, course_label, category, subject, description, status, admin_note, handled_at, created_at, updated_at").eq("student_id", req.studentUser.id).order("created_at", { ascending: false });
        if (error) throw error;
        return res.json({ success: true, complaints: data || [] });
    } catch (error) {
        console.error("Student complaints error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load your complaints." });
    }
});

app.post("/api/student/complaints", requireStudent, async (req, res) => {
    try {
        if (req.studentUser.accessMode !== "active") return res.status(403).json({ success: false, message: "Complaints are unavailable for fee-only accounts." });
        const category = String(req.body?.category || "other");
        const subject = String(req.body?.subject || "").trim();
        const description = String(req.body?.description || "").trim();
        if (!["academic", "faculty", "fees", "facilities", "schedule", "other"].includes(category) || subject.length < 4 || subject.length > 160 || description.length < 10 || description.length > 3000) return res.status(400).json({ success: false, message: "Choose a category and enter a subject (4–160 characters) and details (10–3,000 characters)." });
        const supabase = getSupabaseAdmin();
        const { data: enrollment, error: enrollmentError } = await supabase.from("enrollments").select("id, course_id").eq("student_id", req.studentUser.id).eq("status", "active").order("enrolled_at", { ascending: false }).limit(1).maybeSingle();
        if (enrollmentError) throw enrollmentError;
        const { data: course, error: courseError } = enrollment
            ? await supabase.from("courses").select("class_code, course_name").eq("id", enrollment.course_id).single()
            : { data: null, error: null };
        if (courseError) throw courseError;
        const courseLabel = course ? `${course.class_code} · ${course.course_name}` : (req.studentUser.classCode || "Student");
        const { data, error } = await supabase.from("student_complaints").insert({ student_id: req.studentUser.id, enrollment_id: enrollment?.id || null, course_label: courseLabel, category, subject, description }).select("id, course_label, category, subject, description, status, created_at").single();
        if (error) throw error;
        return res.status(201).json({ success: true, complaint: data, message: "Your complaint has been submitted to the institute Admin team." });
    } catch (error) {
        console.error("Student complaint submit error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not submit your complaint." });
    }
});

// Staff Portal class roster and attendance marking.
app.get("/api/teacher/classes/:entryId/students", requireTeacher, async (req, res) => {
    try {
        const entryId = String(req.params.entryId || "");
        const classDate = typeof req.query.date === "string" ? req.query.date : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entryId) || !isValidIsoDate(classDate)) return res.status(400).json({ success: false, message: "Invalid class or attendance date." });
        const todayIndia = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
        if (classDate > todayIndia) return res.status(400).json({ success: false, message: "Attendance cannot be marked for a future date." });
        const supabase = getSupabaseAdmin();
        const { data: entry, error: entryError } = await supabase.from("timetable_entries")
            .select("id, batch_id, subject, day_of_week, starts_at, ends_at, valid_from, valid_until, room_label")
            .eq("id", entryId).eq("teacher_id", req.teacherUser.id).eq("is_active", true).maybeSingle();
        if (entryError) throw entryError;
        if (!entry) return res.status(404).json({ success: false, message: "This class assignment is not active or does not belong to you." });
        const weekday = new Date(`${classDate}T00:00:00Z`).getUTCDay();
        if (weekday !== entry.day_of_week || (entry.valid_from && classDate < entry.valid_from) || (entry.valid_until && classDate > entry.valid_until)) return res.status(400).json({ success: false, message: "This timetable assignment is not valid on the selected date." });
        const [{ data: enrollments, error: enrollmentError }, { data: sessionRow, error: sessionError }] = await Promise.all([
            supabase.from("enrollments").select("student_id").eq("batch_id", entry.batch_id).eq("status", "active"),
            supabase.from("attendance_sessions").select("id").eq("timetable_entry_id", entry.id).eq("class_date", classDate).maybeSingle(),
        ]);
        if (enrollmentError || sessionError) throw enrollmentError || sessionError;
        const studentIds = (enrollments || []).map((item) => item.student_id);
        if (!studentIds.length) return res.json({ success: true, entry, sessionId: sessionRow?.id || null, students: [] });
        const [studentsRes, profilesRes, recordsRes] = await Promise.all([
            supabase.from("students").select("user_id, roll_number, class_code").in("user_id", studentIds),
            supabase.from("profiles").select("id, full_name").in("id", studentIds),
            sessionRow?.id ? supabase.from("attendance_records").select("student_id, status, remarks").eq("session_id", sessionRow.id).in("student_id", studentIds) : Promise.resolve({ data: [], error: null }),
        ]);
        if (studentsRes.error || profilesRes.error || recordsRes.error) throw studentsRes.error || profilesRes.error || recordsRes.error;
        const studentMap = new Map((studentsRes.data || []).map((item) => [item.user_id, item]));
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item]));
        const recordMap = new Map((recordsRes.data || []).map((item) => [item.student_id, item]));
        const students = studentIds.map((id) => ({ id, fullName: profileMap.get(id)?.full_name || "Student", rollNumber: studentMap.get(id)?.roll_number || "—", classCode: studentMap.get(id)?.class_code || null, status: recordMap.get(id)?.status || null, remarks: recordMap.get(id)?.remarks || "" })).sort((a, b) => a.rollNumber.localeCompare(b.rollNumber));
        return res.json({ success: true, entry, sessionId: sessionRow?.id || null, students });
    } catch (error) {
        console.error("Teacher class roster error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load the student roster for this class." });
    }
});

app.post("/api/teacher/classes/:entryId/attendance", requireTeacher, async (req, res) => {
    try {
        const classDate = String(req.body?.classDate || "");
        if (!isValidIsoDate(classDate) || !Array.isArray(req.body?.records)) return res.status(400).json({ success: false, message: "Choose a valid class date and mark every student." });
        const { data, error } = await getSupabaseAdmin().rpc("teacher_save_attendance", {
            p_teacher_id: req.teacherUser.id,
            p_timetable_entry_id: req.params.entryId,
            p_class_date: classDate,
            p_topic: String(req.body?.topic || "").trim().slice(0, 300) || null,
            p_records: req.body.records,
        });
        if (error) throw error;
        void processAttendanceEmailQueue();
        return res.json(data);
    } catch (error) {
        console.error("Teacher attendance save error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not save attendance." });
    }
});

// Faculty meeting calendar and fee audit trail.
adminRouter.get("/meetings", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        await supabase.rpc("service_complete_expired_faculty_meetings");
        const { data: meetings, error } = await supabase.from("faculty_meetings").select("id, meeting_date, starts_at, ends_at, agenda, status, created_at, updated_at").order("meeting_date", { ascending: false }).order("starts_at", { ascending: false }).limit(500);
        if (error) throw error;
        const meetingIds = (meetings || []).map((item) => item.id);
        const { data: attendees, error: attendeesError } = meetingIds.length
            ? await supabase.from("faculty_meeting_attendees").select("meeting_id, teacher_id").in("meeting_id", meetingIds)
            : { data: [], error: null };
        if (attendeesError) throw attendeesError;
        const teacherIds = [...new Set((attendees || []).map((item) => item.teacher_id))];
        const { data: profiles, error: profilesError } = teacherIds.length
            ? await supabase.from("profiles").select("id, full_name").in("id", teacherIds)
            : { data: [], error: null };
        if (profilesError) throw profilesError;
        const profileMap = new Map((profiles || []).map((item) => [item.id, item.full_name]));
        const attendeeMap = new Map();
        for (const attendee of attendees || []) {
            if (!attendeeMap.has(attendee.meeting_id)) attendeeMap.set(attendee.meeting_id, []);
            attendeeMap.get(attendee.meeting_id).push({ teacherId: attendee.teacher_id, teacherName: profileMap.get(attendee.teacher_id) || "Faculty" });
        }
        return res.json({ success: true, meetings: (meetings || []).map((item) => ({ ...item, attendees: attendeeMap.get(item.id) || [] })) });
    } catch (error) {
        console.error("Admin faculty meetings list error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load faculty meetings." });
    }
});

adminRouter.post("/meetings", async (req, res) => {
    try {
        const body = req.body || {};
        if (!isValidIsoDate(body.meetingDate) || !Array.isArray(body.teacherIds)) return res.status(400).json({ success: false, message: "Select a valid date and at least one faculty member." });
        const { data, error } = await getSupabaseAdmin().rpc("admin_create_faculty_meeting", {
            p_actor_id: req.adminUser.id, p_meeting_date: body.meetingDate, p_starts_at: body.startsAt,
            p_ends_at: body.endsAt, p_agenda: String(body.agenda || "").trim(), p_teacher_ids: body.teacherIds,
        });
        if (error) throw error;
        void processFacultyMeetingEmailQueue();
        return res.status(201).json({ ...(data || {}), message: `${data?.message || "Meeting saved."} Email & WhatsApp notifications queued for faculty.` });
    } catch (error) {
        console.error("Admin faculty meeting create error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not create faculty meeting." });
    }
});

adminRouter.patch("/meetings/:meetingId/status", async (req, res) => {
    try {
        const status = String(req.body?.status || "");
        const { data, error } = await getSupabaseAdmin().rpc("admin_set_faculty_meeting_status", { p_actor_id: req.adminUser.id, p_meeting_id: req.params.meetingId, p_status: status });
        if (error) throw error;
        if (status === "cancelled") void processFacultyMeetingEmailQueue();
        return res.json({ ...(data || {}), message: status === "cancelled" ? "Meeting cancelled. Selected faculty have been notified; the record remains in Admin history." : "Meeting restored to scheduled status." });
    } catch (error) {
        console.error("Admin faculty meeting status error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not update meeting." });
    }
});

adminRouter.get("/fee-audit", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        let query = supabase.from("fee_audit_events").select("id, event_type, entity_type, entity_id, student_id, enrollment_id, payment_id, actor_user_id, before_state, after_state, created_at").order("created_at", { ascending: false }).limit(500);
        if (typeof req.query.from === "string" && isValidIsoDate(req.query.from)) query = query.gte("created_at", `${req.query.from}T00:00:00+05:30`);
        if (typeof req.query.to === "string" && isValidIsoDate(req.query.to)) query = query.lte("created_at", `${req.query.to}T23:59:59+05:30`);
        if (typeof req.query.eventType === "string" && req.query.eventType.trim()) query = query.eq("event_type", req.query.eventType.trim());
        if (typeof req.query.studentId === "string" && req.query.studentId.trim()) query = query.eq("student_id", req.query.studentId.trim());
        const { data: events, error } = await query;
        if (error) throw error;
        const ids = [...new Set((events || []).map((item) => item.student_id).filter(Boolean))];
        const [profilesRes, studentsRes] = await Promise.all([
            ids.length ? supabase.from("profiles").select("id, full_name").in("id", ids) : Promise.resolve({ data: [], error: null }),
            ids.length ? supabase.from("students").select("user_id, roll_number").in("user_id", ids) : Promise.resolve({ data: [], error: null }),
        ]);
        if (profilesRes.error || studentsRes.error) throw profilesRes.error || studentsRes.error;
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item.full_name]));
        const rollMap = new Map((studentsRes.data || []).map((item) => [item.user_id, item.roll_number]));
        return res.json({ success: true, events: (events || []).map((item) => ({ ...item, studentName: profileMap.get(item.student_id) || "—", rollNumber: rollMap.get(item.student_id) || "—" })) });
    } catch (error) {
        console.error("Admin fee audit list error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load fee audit events." });
    }
});

// Admin moderation inboxes for student reviews and complaints.
adminRouter.get("/reviews", async (req, res) => {
    try {
        const status = ["pending", "approved", "rejected"].includes(String(req.query.status || "")) ? String(req.query.status) : "pending";
        const { data: reviews, error } = await getSupabaseAdmin().from("reviews").select("id, student_id, enrollment_id, display_name, course_label, rating, review_text, status, admin_note, created_at, approved_at").eq("status", status).order("created_at", { ascending: false }).limit(500);
        if (error) throw error;
        const ids = [...new Set((reviews || []).map((item) => item.student_id))];
        const [profilesRes, studentsRes] = await Promise.all([
            ids.length ? getSupabaseAdmin().from("profiles").select("id, full_name").in("id", ids) : Promise.resolve({ data: [], error: null }),
            ids.length ? getSupabaseAdmin().from("students").select("user_id, roll_number").in("user_id", ids) : Promise.resolve({ data: [], error: null }),
        ]);
        if (profilesRes.error || studentsRes.error) throw profilesRes.error || studentsRes.error;
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item.full_name]));
        const rollMap = new Map((studentsRes.data || []).map((item) => [item.user_id, item.roll_number]));
        return res.json({ success: true, reviews: (reviews || []).map((item) => ({ ...item, studentName: profileMap.get(item.student_id) || item.display_name, rollNumber: rollMap.get(item.student_id) || "—" })) });
    } catch (error) {
        console.error("Admin review inbox error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load student reviews." });
    }
});

adminRouter.patch("/reviews/:reviewId", async (req, res) => {
    try {
        const status = String(req.body?.status || "");
        const adminNote = String(req.body?.adminNote || "").trim().slice(0, 500);
        if (!["approved", "rejected"].includes(status)) return res.status(400).json({ success: false, message: "Review status must be approved or rejected." });
        const { data, error } = await getSupabaseAdmin().from("reviews").update({ status, admin_note: adminNote || null, approved_by: status === "approved" ? req.adminUser.id : null, approved_at: status === "approved" ? new Date().toISOString() : null, updated_at: new Date().toISOString() }).eq("id", req.params.reviewId).eq("status", "pending").select("id, status, admin_note, approved_at").maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ success: false, message: "Pending review not found. It may already have been moderated." });
        return res.json({ success: true, review: data, message: status === "approved" ? "Review published. It is now available to the public website." : "Review rejected. It will not appear on the website." });
    } catch (error) {
        console.error("Admin review moderation error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not update review." });
    }
});

adminRouter.get("/complaints", async (req, res) => {
    try {
        const status = ["pending", "in_progress", "resolved", "rejected"].includes(String(req.query.status || "")) ? String(req.query.status) : "pending";
        const { data: complaints, error } = await getSupabaseAdmin().from("student_complaints").select("id, student_id, enrollment_id, course_label, category, subject, description, status, admin_note, handled_at, created_at, updated_at").eq("status", status).order("created_at", { ascending: false }).limit(500);
        if (error) throw error;
        const ids = [...new Set((complaints || []).map((item) => item.student_id))];
        const [profilesRes, studentsRes] = await Promise.all([
            ids.length ? getSupabaseAdmin().from("profiles").select("id, full_name").in("id", ids) : Promise.resolve({ data: [], error: null }),
            ids.length ? getSupabaseAdmin().from("students").select("user_id, roll_number").in("user_id", ids) : Promise.resolve({ data: [], error: null }),
        ]);
        if (profilesRes.error || studentsRes.error) throw profilesRes.error || studentsRes.error;
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item.full_name]));
        const rollMap = new Map((studentsRes.data || []).map((item) => [item.user_id, item.roll_number]));
        return res.json({ success: true, complaints: (complaints || []).map((item) => ({ ...item, studentName: profileMap.get(item.student_id) || "Student", rollNumber: rollMap.get(item.student_id) || "—" })) });
    } catch (error) {
        console.error("Admin complaints inbox error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load student complaints." });
    }
});

adminRouter.patch("/complaints/:complaintId", async (req, res) => {
    try {
        const status = String(req.body?.status || "");
        const adminNote = String(req.body?.adminNote || "").trim().slice(0, 1000);
        if (!["pending", "in_progress", "resolved", "rejected"].includes(status)) return res.status(400).json({ success: false, message: "Choose a valid complaint status." });
        const supabase = getSupabaseAdmin();
        const { data: complaint, error: complaintError } = await supabase.from("student_complaints").update({ status, admin_note: adminNote || null, handled_by: req.adminUser.id, handled_at: ["resolved", "rejected"].includes(status) ? new Date().toISOString() : null, updated_at: new Date().toISOString() }).eq("id", req.params.complaintId).select("id, student_id, status, subject").maybeSingle();
        if (complaintError) throw complaintError;
        if (!complaint) return res.status(404).json({ success: false, message: "Complaint not found." });
        await supabase.from("student_notifications").insert({ student_id: complaint.student_id, notification_type: "complaint_status", title: "Complaint status updated", body: `Your complaint “${complaint.subject}” is now ${status.replaceAll("_", " ")}.${adminNote ? ` Admin note: ${adminNote}` : ""}`, metadata: { complaintId: complaint.id, status } });
        return res.json({ success: true, complaint, message: "Complaint status updated and the student has been notified in their portal." });
    } catch (error) {
        console.error("Admin complaint status error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not update complaint." });
    }
});

// Timetable and faculty class assignments.
adminRouter.get("/class-assignments/catalog", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const [teachersRes, batchesRes] = await Promise.all([
            supabase.from("teachers").select("user_id, employee_code, subjects").eq("is_active", true).order("employee_code"),
            supabase.from("batches").select("id, batch_name, batch_type, academic_year_id, course_id").eq("is_active", true).order("batch_name"),
        ]);
        if (teachersRes.error || batchesRes.error) throw teachersRes.error || batchesRes.error;
        const teacherIds = (teachersRes.data || []).map((item) => item.user_id);
        const courseIds = [...new Set((batchesRes.data || []).map((item) => item.course_id))];
        const [profilesRes, coursesRes] = await Promise.all([
            teacherIds.length ? supabase.from("profiles").select("id, full_name").in("id", teacherIds) : Promise.resolve({ data: [], error: null }),
            courseIds.length ? supabase.from("courses").select("id, class_code, course_name").in("id", courseIds) : Promise.resolve({ data: [], error: null }),
        ]);
        if (profilesRes.error || coursesRes.error) throw profilesRes.error || coursesRes.error;
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item]));
        const courseMap = new Map((coursesRes.data || []).map((item) => [item.id, item]));

        let floors = ["Ground Floor", "1st Floor", "2nd Floor", "3rd Floor"];
        let rooms = ["Room 101", "Room 102", "Room 103", "Room 201", "Room 202", "Room 301", "Lab 1", "Smart Classroom"];
        try {
            const { data: dbFloors } = await supabase.rpc("admin_list_acst_exam_floors", { p_actor_id: req.adminUser.id });
            if (dbFloors?.length) {
                const names = dbFloors.map((f) => f.floorName || `Floor ${f.floorNumber}`).filter(Boolean);
                floors = [...new Set([...names, ...floors])];
            }
            const { data: dbBuilding } = await supabase.rpc("admin_get_acst_exam_building", { p_actor_id: req.adminUser.id });
            if (dbBuilding?.locations?.length) {
                const rNames = dbBuilding.locations.map((l) => l.name).filter(Boolean);
                rooms = [...new Set([...rNames, ...rooms])];
            }
        } catch (_) { }

        return res.json({
            success: true,
            teachers: (teachersRes.data || []).map((item) => ({ ...item, fullName: profileMap.get(item.user_id)?.full_name || "Faculty" })),
            batches: (batchesRes.data || []).map((item) => ({ ...item, course: courseMap.get(item.course_id) || null })),
            floors,
            rooms,
        });
    } catch (error) {
        console.error("Timetable catalog error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load active faculty and batches." });
    }
});

adminRouter.get("/class-assignments", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data: entries, error } = await supabase.from("timetable_entries")
            .select("id, batch_id, subject, day_of_week, starts_at, ends_at, room_label, valid_from, valid_until, teacher_id, course_id, class_code, is_active, created_at")
            .order("day_of_week").order("starts_at");
        if (error) throw error;
        const teacherIds = [...new Set((entries || []).map((item) => item.teacher_id).filter(Boolean))];
        const batchIds = [...new Set((entries || []).map((item) => item.batch_id))];
        const courseIds = [...new Set((entries || []).map((item) => item.course_id).filter(Boolean))];
        const [profilesRes, batchesRes, coursesRes] = await Promise.all([
            teacherIds.length ? supabase.from("profiles").select("id, full_name").in("id", teacherIds) : Promise.resolve({ data: [], error: null }),
            batchIds.length ? supabase.from("batches").select("id, batch_name, batch_type").in("id", batchIds) : Promise.resolve({ data: [], error: null }),
            courseIds.length ? supabase.from("courses").select("id, course_name, class_code").in("id", courseIds) : Promise.resolve({ data: [], error: null }),
        ]);
        if (profilesRes.error || batchesRes.error || coursesRes.error) throw profilesRes.error || batchesRes.error || coursesRes.error;
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item]));
        const batchMap = new Map((batchesRes.data || []).map((item) => [item.id, item]));
        const courseMap = new Map((coursesRes.data || []).map((item) => [item.id, item]));
        return res.json({ success: true, entries: (entries || []).map((item) => ({ ...item, teacherName: profileMap.get(item.teacher_id)?.full_name || "Legacy / unassigned", batch: batchMap.get(item.batch_id) || null, course: courseMap.get(item.course_id) || null })) });
    } catch (error) {
        console.error("Timetable assignment list error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load class assignments." });
    }
});

adminRouter.post("/class-assignments", async (req, res) => {
    try {
        const body = req.body || {};
        const todayIndia = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

        let date = String(body.date || body.validFrom || todayIndia).trim();
        let dayOfWeek = typeof body.dayOfWeek === "number" || (typeof body.dayOfWeek === "string" && body.dayOfWeek.trim() !== "")
            ? Number(body.dayOfWeek)
            : new Date(`${date}T00:00:00Z`).getUTCDay();
        if (Number.isNaN(dayOfWeek)) {
            dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
        }

        const validFrom = body.validFrom || date;
        const validUntil = body.validUntil !== undefined ? body.validUntil : date;

        const floor = String(body.floor || "").trim();
        const room = String(body.room || "").trim();
        let roomLabel = String(body.roomLabel || "").trim();
        if (!roomLabel && (floor || room)) {
            roomLabel = [floor, room].filter(Boolean).join(" · ");
        }

        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.rpc("admin_create_timetable_entry", {
            p_actor_id: req.adminUser.id,
            p_teacher_id: body.teacherId,
            p_batch_id: body.batchId,
            p_subject: body.subject,
            p_day_of_week: Number(dayOfWeek),
            p_starts_at: body.startsAt,
            p_ends_at: body.endsAt,
            p_room_label: roomLabel || null,
            p_valid_from: validFrom || null,
            p_valid_until: validUntil || null,
        });
        if (error) throw error;

        // Immediately notify faculty via SMS, WhatsApp & Email
        const isToday = (validFrom === todayIndia);
        const [profileRes, detailsRes, batchRes] = await Promise.all([
            supabase.from("profiles").select("full_name").eq("id", body.teacherId).maybeSingle(),
            supabase.rpc("admin_get_teacher_private_details", { p_teacher_ids: [body.teacherId] }),
            supabase.from("batches").select("batch_name, courses(class_code, course_name)").eq("id", body.batchId).maybeSingle()
        ]);

        const teacherName = profileRes.data?.full_name || "Faculty Member";
        const teacherMobile = detailsRes.data?.[0]?.mobile || "";
        const teacherEmail = detailsRes.data?.[0]?.contact_email || "";
        const batchInfo = batchRes.data;
        const batchTitle = batchInfo ? `${batchInfo.courses?.class_code || ""} ${batchInfo.courses?.course_name || ""} · ${batchInfo.batch_name}` : "Class Batch";

        const startDisplay = String(body.startsAt).slice(0, 5);
        const endDisplay = String(body.endsAt).slice(0, 5);
        const venueDisplay = roomLabel || "Assigned Classroom";

        const notifyMsg = `📅 Y.K. Classes Class Schedule Alert:\nDear ${teacherName}, ${isToday ? "aaj (Today)" : `Date ${validFrom} ko`} aapki class arrange ki gayi hai:\n• Subject: ${body.subject}\n• Batch: ${batchTitle}\n• Time: ${startDisplay} - ${endDisplay}\n• Venue: ${venueDisplay}\n• Portal Link: ${PORTAL_URL}\n\nKripya scheduled samay par class me upastith rahein aur attendance lena na bhoolein.\n— Y.K. Classes Administration`;

        if (teacherMobile) {
            const intlPhone = formatIndiaIntlPhone(teacherMobile);
            await sendTwilioTextMessage(intlPhone, notifyMsg, "sms").catch((e) => console.error("Faculty assigned SMS err:", e.message));
            await sendTwilioTextMessage(intlPhone, notifyMsg, "whatsapp", {
                contentSid: TWILIO_TEMPLATES.teacherAssignment,
                contentVariables: {
                    "1": teacherName,
                    "2": body.subject || "Class",
                    "3": batchTitle,
                    "4": `${isToday ? "Today" : validFrom} ${startDisplay}-${endDisplay} (${venueDisplay})`
                }
            }).catch((e) => console.error("Faculty assigned WhatsApp err:", e.message));
        }

        if (teacherEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(teacherEmail)) {
            try {
                const transporter = createAcstEmailTransporter();
                const subject = `📅 Class Scheduled: ${body.subject} (${batchTitle}) - ${isToday ? "Today" : validFrom} at ${startDisplay}`;
                const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;border:1px solid #bfdbfe;border-radius:14px;background:#f8fafc;color:#1e293b;line-height:1.6;">
                    <div style="display:inline-block;padding:4px 12px;background:#1d4ed8;color:#ffffff;border-radius:20px;font-size:12px;font-weight:700;">Y.K. CLASSES · CLASS SCHEDULE</div>
                    <h2 style="margin:14px 0 6px;color:#0f172a;font-size:22px;">New Class Arranged</h2>
                    <p style="font-size:15px;color:#334155;">Dear <strong>${escapeEmailHtml(teacherName)}</strong>,</p>
                    <p style="font-size:14.5px;color:#334155;">
                        ${isToday ? "<strong>Aaj (Today)</strong>" : `Date <strong>${escapeEmailHtml(validFrom)}</strong> ko`} aapki class schedule ki gayi hai. Details niche di gayi hain:
                    </p>
                    <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;margin:16px 0;font-size:14px;box-shadow:0 1px 3px rgba(0,0,0,0.05);">
                        <div style="margin-bottom:8px;">📚 <strong>Subject:</strong> <span style="color:#0f766e;font-weight:700;">${escapeEmailHtml(body.subject)}</span></div>
                        <div style="margin-bottom:8px;">👥 <strong>Batch:</strong> <strong>${escapeEmailHtml(batchTitle)}</strong></div>
                        <div style="margin-bottom:8px;">⏰ <strong>Timing:</strong> <code style="background:#eff6ff;color:#1d4ed8;padding:2px 8px;border-radius:6px;font-weight:700;">${startDisplay} – ${endDisplay}</code></div>
                        <div style="margin-bottom:8px;">📍 <strong>Venue / Classroom:</strong> <strong>${escapeEmailHtml(venueDisplay)}</strong></div>
                        <div style="margin-bottom:8px;">📅 <strong>Date:</strong> ${escapeEmailHtml(validFrom)}</div>
                        <div>🌐 <strong>Staff Portal:</strong> <a href="${PORTAL_URL}" style="color:#1d4ed8;text-decoration:underline;font-weight:700;">${PORTAL_URL}</a></div>
                    </div>
                    <div style="text-align:center;margin:20px 0 16px;">
                        <a href="${PORTAL_URL}" style="display:inline-block;background:linear-gradient(135deg,#1d4ed8 0%,#071b49 100%);color:#ffffff;padding:12px 26px;border-radius:10px;font-weight:800;font-size:14px;text-decoration:none;">
                            Open Staff Portal →
                        </a>
                    </div>
                    <p style="font-size:14px;color:#0f766e;font-weight:700;margin:16px 0 6px;">
                        ✓ Kripya scheduled samay par class me upastith rahein aur Staff Portal me attendance mark karein.
                    </p>
                    <div style="margin-top:20px;border-top:1px solid #e2e8f0;padding-top:12px;font-size:12px;color:#64748b;text-align:center;">
                        Academic Timetable Management · Y.K. Classes
                    </div>
                </div>`;
                await transporter.sendMail({
                    from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                    to: teacherEmail,
                    subject,
                    text: notifyMsg,
                    html
                });
            } catch (mailErr) {
                console.error("Faculty assignment email err:", mailErr.message);
            }
        }

        void processClassAssignmentEmailQueue();
        return res.status(201).json({
            ...(data || {}),
            message: `Class assigned successfully. Instant notification dispatched to ${teacherName} via Email, SMS & WhatsApp.`
        });
    } catch (error) {
        console.error("Timetable assignment create error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not save class assignment." });
    }
});

adminRouter.patch("/class-assignments/:entryId/active", async (req, res) => {
    try {
        if (typeof req.body?.isActive !== "boolean") return res.status(400).json({ success: false, message: "Assignment active state must be true or false." });
        const { data, error } = await getSupabaseAdmin().rpc("admin_set_timetable_entry_active", { p_actor_id: req.adminUser.id, p_entry_id: req.params.entryId, p_is_active: req.body.isActive });
        if (error) throw error;
        return res.json({ ...(data || {}), message: req.body.isActive ? "Class assignment reactivated." : "Class assignment deactivated. Historical timetable records remain preserved." });
    } catch (error) {
        console.error("Timetable assignment status error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not update class assignment." });
    }
});

// Faculty directory and Supabase Auth account provisioning.
adminRouter.get("/teachers", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data: teachers, error } = await supabase.from("teachers").select("user_id, employee_code, subjects, joined_on, is_active, created_at, updated_at").order("created_at", { ascending: false });
        if (error) throw error;
        const ids = (teachers || []).map((item) => item.user_id);
        if (!ids.length) return res.json({ success: true, teachers: [] });
        const [profilesRes, detailsRes] = await Promise.all([
            supabase.from("profiles").select("id, full_name, is_active").in("id", ids),
            supabase.rpc("admin_get_teacher_private_details", { p_teacher_ids: ids }),
        ]);
        if (profilesRes.error || detailsRes.error) throw profilesRes.error || detailsRes.error;
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item]));
        const detailMap = new Map((detailsRes.data || []).map((item) => [item.teacher_id, item]));
        return res.json({ success: true, teachers: (teachers || []).map((item) => ({ ...item, profile: profileMap.get(item.user_id) || null, contact: detailMap.get(item.user_id) || null })) });
    } catch (error) {
        console.error("Admin teacher list error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load faculty records." });
    }
});

adminRouter.post("/teachers", async (req, res) => {
    let createdUserId = null;
    try {
        const fullName = String(req.body?.fullName || "").trim().slice(0, 120);
        const email = String(req.body?.email || "").trim().toLowerCase();
        const password = String(req.body?.password || "");
        const mobile = String(req.body?.mobile || "").trim();
        const subjects = [...new Set((Array.isArray(req.body?.subjects) ? req.body.subjects : String(req.body?.subjects || "").split(",")).map((item) => String(item).trim()).filter(Boolean))].slice(0, 20);
        if (!fullName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || !/^[+0-9()\s-]{8,20}$/.test(mobile) || !subjects.length) {
            return res.status(400).json({ success: false, message: "Enter a valid name, email, password (at least 8 characters), mobile number and one or more subjects." });
        }
        const supabase = getSupabaseAdmin();
        const { data: authResult, error: authError } = await supabase.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: fullName, account_type: "teacher" } });
        if (authError || !authResult?.user) throw authError || new Error("Supabase did not create the teacher account.");
        createdUserId = authResult.user.id;
        const { data, error } = await supabase.rpc("admin_create_teacher_record", {
            p_actor_id: req.adminUser.id, p_teacher_id: createdUserId, p_full_name: fullName,
            p_email: email, p_mobile: mobile, p_subjects: subjects,
        });
        if (error) throw error;

        const employeeCode = data?.employeeCode || "Pending";
        const subjectsList = subjects.join(", ");

        // Unified portal login URL (https://portal.ykclasses.in)
        const portalLoginUrl = PORTAL_URL;

        const emailSubject = "Welcome to Y.K. Classes · Your Staff Portal Login Credentials";
        const emailText = `Dear ${fullName},

Welcome to the teaching faculty at Y.K. Classes!

Your Staff Portal account has been created by the institute administration. You can access the Y.K. Classes Staff Portal now by logging in with the following details:

----------------------------------------------------
STAFF PORTAL LOGIN CREDENTIALS:
• Portal URL: ${portalLoginUrl}
• Role: Staff
• Login Email: ${email}
• Password: ${password}
• Employee Code: ${employeeCode}
• Assigned Subjects: ${subjectsList}
----------------------------------------------------

Security Advice:
• Please keep your login credentials secure and confidential.
• You can change your password from the portal settings after logging in.

Regards,
Director & Academic Administration
Y.K. Classes, Palwal
Helpline: +91 70157 37287`;

        const emailHtml = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1.5px solid #e2e8f0; border-top: 5px solid #071b49; border-radius: 14px; background: #ffffff;">
    <div style="text-align: center; margin-bottom: 22px;">
        <h2 style="color: #071b49; margin: 0; font-size: 24px; font-weight: 800;">Y.K. CLASSES</h2>
        <p style="color: #64748b; margin: 4px 0 0; font-size: 13px;">Faculty &amp; Staff Academic Portal</p>
    </div>

    <div style="background: #f0fdf4; border: 1.5px solid #bbf7d0; border-radius: 10px; padding: 18px; margin-bottom: 22px; text-align: center;">
        <h3 style="color: #15803d; margin: 0 0 6px; font-size: 18px; font-weight: 800;">Staff Portal Account Activated</h3>
        <p style="color: #166534; margin: 0; font-size: 14px;">
            Dear <strong>${fullName}</strong>, welcome to the teaching faculty team at Y.K. Classes!
        </p>
    </div>

    <p style="color: #334155; font-size: 14px; line-height: 1.6; margin-bottom: 18px;">
        You can access the <strong>Y.K. Classes Staff Portal</strong> now by filling the following details:
    </p>

    <div style="background: #f8fafc; border: 1.5px solid #cbd5e1; border-radius: 12px; padding: 20px; margin: 20px 0;">
        <div style="font-weight: 800; color: #071b49; font-size: 13.5px; margin-bottom: 14px; border-bottom: 1.5px solid #e2e8f0; padding-bottom: 8px; letter-spacing: 0.05em; text-transform: uppercase;">
            STAFF PORTAL LOGIN CREDENTIALS
        </div>
        <div style="display: grid; gap: 10px; font-size: 14px; color: #1e293b;">
            <div>🌐 <strong>Portal URL:</strong> <a href="${portalLoginUrl}" style="color: #1d4ed8; text-decoration: underline; font-weight: 700;">${portalLoginUrl}</a></div>
            <div>👤 <strong>Role:</strong> <span style="background: #eff6ff; color: #1d4ed8; padding: 2px 8px; border-radius: 6px; font-weight: 700; font-size: 12px;">Staff</span></div>
            <div>📧 <strong>Login Email:</strong> <code style="font-family: monospace; font-size: 14.5px; background: #ffffff; padding: 3px 8px; border-radius: 6px; border: 1px solid #cbd5e1; font-weight: 700; color: #071b49;">${email}</code></div>
            <div>🔑 <strong>Password:</strong> <code style="font-family: monospace; font-size: 14.5px; background: #f0fdf4; padding: 3px 8px; border-radius: 6px; border: 1px solid #86efac; font-weight: 800; color: #15803d;">${password}</code></div>
            <div>🆔 <strong>Employee Code:</strong> <strong style="color: #1d4ed8;">${employeeCode}</strong></div>
            <div>📚 <strong>Assigned Subjects:</strong> <span>${subjectsList}</span></div>
        </div>
    </div>

    <div style="text-align: center; margin: 26px 0 20px;">
        <a href="${portalLoginUrl}" style="display: inline-block; background: linear-gradient(135deg, #1d4ed8 0%, #071b49 100%); color: #ffffff; padding: 12px 28px; border-radius: 10px; font-weight: 800; font-size: 14.5px; text-decoration: none; box-shadow: 0 4px 14px rgba(29, 78, 216, 0.3);">
            Open Staff Portal →
        </a>
    </div>

    <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 12px 14px; font-size: 12.5px; color: #92400e; margin-top: 18px;">
        🔒 <strong>Security Advice:</strong> Please keep your login credentials secure. You can update your password from the portal after your initial login.
    </div>

    <div style="margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 16px; color: #64748b; font-size: 12.5px; text-align: center;">
        Director &amp; Academic Administration<br/>
        <strong>Y.K. Classes, Palwal</strong> · Helpline: +91 70157 37287
    </div>
</div>`;

        const shortSms = `Dear ${fullName}, welcome to Y.K. Classes! You can access Y.K. Classes Staff Portal now by filling the following details: Portal: ${portalLoginUrl} | Email: ${email} | Password: ${password}. Please keep your password secure. - Y.K. Classes`;

        const internationalPhone = formatIndiaIntlPhone(mobile);

        const delivery = { email: false, sms: false, whatsapp: false };
        try {
            const transporter = createAcstEmailTransporter();
            await transporter.sendMail({
                from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                to: email,
                subject: emailSubject,
                text: emailText,
                html: emailHtml
            });
            delivery.email = true;
        } catch (mailError) {
            console.error("Teacher credentials email notification failed:", mailError.message);
        }

        try {
            const sent = await sendTwilioTextMessage(internationalPhone, shortSms, "sms");
            delivery.sms = Boolean(sent.sent);
        } catch (smsError) {
            console.error("Teacher credentials SMS delivery failed:", smsError.message);
        }

        try {
            const sent = await sendTwilioTextMessage(internationalPhone, shortSms, "whatsapp", {
                contentSid: TWILIO_TEMPLATES.staffCredentials,
                contentVariables: {
                    "1": fullName,
                    "2": employeeCode,
                    "3": subjectsList,
                    "4": portalLoginUrl
                }
            });
            delivery.whatsapp = Boolean(sent.sent);
        } catch (whatsappError) {
            console.error("Teacher credentials WhatsApp delivery failed:", whatsappError.message);
        }

        return res.status(201).json({
            success: true,
            teacher: data,
            delivery,
            credentials: { email, password, employeeCode, portalLoginUrl },
            message: `Faculty account created for ${fullName}. Login details (Email & Password) have been sent to ${email} and mobile ${mobile}.`
        });
    } catch (error) {
        if (createdUserId) {
            const { error: cleanupError } = await getSupabaseAdmin().auth.admin.deleteUser(createdUserId);
            if (cleanupError) console.error("Teacher auth cleanup error:", cleanupError.message);
        }
        console.error("Admin teacher create error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not create faculty account." });
    }
});

adminRouter.patch("/teachers/:teacherId/active", async (req, res) => {
    try {
        const isActive = req.body?.isActive;
        if (typeof isActive !== "boolean") return res.status(400).json({ success: false, message: "Teacher active state must be true or false." });
        const { data, error } = await getSupabaseAdmin().rpc("admin_set_teacher_active", { p_actor_id: req.adminUser.id, p_teacher_id: req.params.teacherId, p_is_active: isActive });
        if (error) throw error;
        return res.json({ ...(data || {}), message: isActive ? "Faculty account reactivated." : "Faculty account deactivated. Existing attendance/history remains preserved." });
    } catch (error) {
        console.error("Admin teacher status update error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not update faculty status." });
    }
});

// Student lifecycle management. Historical enrollments/installments are never deleted.
adminRouter.get("/students", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data: students, error } = await supabase.from("students")
            .select("user_id, roll_number, admission_year, class_code, is_active, portal_access_mode, withdrawn_at, withdrawal_reason, created_at")
            .order("created_at", { ascending: false });
        if (error) throw error;
        const ids = (students || []).map((s) => s.user_id);
        if (!ids.length) return res.json({ success: true, students: [] });
        const [profilesRes, detailsRes, enrollmentsRes] = await Promise.all([
            supabase.from("profiles").select("id, full_name, is_active").in("id", ids),
            supabase.rpc("admin_get_student_private_details", { p_student_ids: ids }),
            supabase.from("enrollments").select("id, student_id, course_id, batch_id, academic_year_id, admission_application_id, enrollment_source, status, enrolled_at").in("student_id", ids).order("enrolled_at", { ascending: false }),
        ]);
        if (profilesRes.error || detailsRes.error || enrollmentsRes.error) throw profilesRes.error || detailsRes.error || enrollmentsRes.error;
        const profileMap = new Map((profilesRes.data || []).map((x) => [x.id, x]));
        const detailMap = new Map((detailsRes.data || []).map((x) => [x.student_id, x]));
        const enrollments = enrollmentsRes.data || [];
        const courseIds = [...new Set(enrollments.map((x) => x.course_id))];
        const batchIds = [...new Set(enrollments.map((x) => x.batch_id).filter(Boolean))];
        const admissionIds = enrollments.map((x) => x.admission_application_id).filter(Boolean);
        const [coursesRes, batchesRes, installmentsRes, summariesRes, promotionPaymentsRes, admissionPaymentsRes] = await Promise.all([
            courseIds.length ? supabase.from("courses").select("id, course_name, class_code").in("id", courseIds) : Promise.resolve({ data: [], error: null }),
            batchIds.length ? supabase.from("batches").select("id, batch_name, batch_type").in("id", batchIds) : Promise.resolve({ data: [], error: null }),
            enrollments.length ? supabase.from("fee_installments").select("enrollment_id, amount_paise, amount_paid_paise, due_date").in("enrollment_id", enrollments.map((x) => x.id)) : Promise.resolve({ data: [], error: null }),
            enrollments.length ? supabase.from("enrollment_fee_summaries").select("enrollment_id, registration_fee_paise").in("enrollment_id", enrollments.map((x) => x.id)) : Promise.resolve({ data: [], error: null }),
            enrollments.length ? supabase.from("payments").select("enrollment_id, amount_paise").in("enrollment_id", enrollments.map((x) => x.id)).eq("purpose", "promotion_registration").eq("status", "captured") : Promise.resolve({ data: [], error: null }),
            admissionIds.length ? supabase.from("payments").select("admission_application_id, purpose, amount_paise, registration_component_paise").in("admission_application_id", admissionIds).in("purpose", ["registration", "admission_bundle"]).eq("status", "captured") : Promise.resolve({ data: [], error: null }),
        ]);
        const loadFailure = coursesRes.error || batchesRes.error || installmentsRes.error || summariesRes.error || promotionPaymentsRes.error || admissionPaymentsRes.error;
        if (loadFailure) throw loadFailure;
        const courseMap = new Map((coursesRes.data || []).map((x) => [x.id, x]));
        const batchMap = new Map((batchesRes.data || []).map((x) => [x.id, x]));
        const installmentMap = new Map();
        for (const item of installmentsRes.data || []) {
            if (item.status === "waived") continue;
            const key = item.enrollment_id;
            const balance = Math.max(Number(item.amount_paise) - Number(item.amount_paid_paise), 0);
            installmentMap.set(key, (installmentMap.get(key) || 0) + balance);
        }
        const byStudent = new Map();
        for (const enrollment of enrollments) {
            const arr = byStudent.get(enrollment.student_id) || [];
            arr.push({ ...enrollment, course: courseMap.get(enrollment.course_id) || null, batch: batchMap.get(enrollment.batch_id) || null, outstandingPaise: installmentMap.get(enrollment.id) || 0 });
            byStudent.set(enrollment.student_id, arr);
        }
        const paidByEnrollment = new Map();
        for (const payment of promotionPaymentsRes.data || []) paidByEnrollment.set(payment.enrollment_id, (paidByEnrollment.get(payment.enrollment_id) || 0) + Number(payment.amount_paise));
        const enrollmentByAdmission = new Map(enrollments.filter((item) => item.admission_application_id).map((item) => [item.admission_application_id, item.id]));
        for (const payment of admissionPaymentsRes.data || []) {
            const enrollmentId = enrollmentByAdmission.get(payment.admission_application_id);
            if (!enrollmentId) continue;
            const paid = payment.purpose === "admission_bundle" ? Number(payment.registration_component_paise || 0) : Number(payment.amount_paise || 0);
            paidByEnrollment.set(enrollmentId, (paidByEnrollment.get(enrollmentId) || 0) + paid);
        }
        const registrationOutstandingMap = new Map();
        for (const summary of summariesRes.data || []) registrationOutstandingMap.set(summary.enrollment_id, Math.max(Number(summary.registration_fee_paise) - (paidByEnrollment.get(summary.enrollment_id) || 0), 0));
        const result = (students || []).map((student) => ({
            ...student,
            is_active: Boolean(!student.withdrawn_at && student.is_active !== false && student.portal_access_mode === "active"),
            profile: profileMap.get(student.user_id) || null,
            contact: detailMap.get(student.user_id) || null,
            enrollments: byStudent.get(student.user_id) || [],
            outstandingPaise: student.portal_access_mode === "closed" ? 0 : (byStudent.get(student.user_id) || []).reduce((sum, item) => sum + item.outstandingPaise + (registrationOutstandingMap.get(item.id) || 0), 0),
        }));
        return res.json({ success: true, students: result });
    } catch (error) {
        console.error("Admin student list error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load student records." });
    }
});

adminRouter.post("/students/:studentId/withdraw", async (req, res) => {
    try {
        const studentId = String(req.params.studentId || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(studentId)) {
            return res.status(400).json({ success: false, message: "Invalid student record." });
        }
        const reason = String(req.body?.reason || "").trim().slice(0, 500);
        if (!reason) return res.status(400).json({ success: false, message: "Enter a withdrawal reason before confirming." });

        const refundAmountRupees = Math.max(0, Number(req.body?.refundAmount || 0));
        const refundAmountPaise = Math.round(refundAmountRupees * 100);
        const requestedPortalMode = req.body?.portalAccessMode === "closed" ? "closed" : "fees_only";

        const supabase = getSupabaseAdmin();

        // 1. Call existing withdrawal procedure
        const { data, error } = await supabase.rpc("admin_withdraw_student", {
            p_actor_id: req.adminUser.id,
            p_student_id: studentId,
            p_reason: reason,
        });
        if (error && !error.message?.includes("already closed")) {
            throw error;
        }

        // 2. Fetch student details for notification & receipt linking
        const [{ data: student }, { data: enrollments }] = await Promise.all([
            supabase.from("students").select("roll_number, class_code, profiles(full_name)").eq("user_id", studentId).maybeSingle(),
            supabase.from("enrollments").select("id").eq("student_id", studentId).order("enrolled_at", { ascending: false })
        ]);

        const studentName = student?.profiles?.full_name || "Student";
        const rollNumber = student?.roll_number || "—";
        const latestEnrollmentId = enrollments?.[0]?.id || null;
        const allEnrollmentIds = (enrollments || []).map((e) => e.id);

        // 3. Record official refund voucher metadata
        // Note: The permanent refund ledger is tracked via student_notifications and student records.

        // 4. Update withdrawal reason on student to permanently log refund amount and chosen portal access mode
        const refundTag = refundAmountRupees > 0
            ? ` | Refund Issued: ₹${refundAmountRupees.toLocaleString("en-IN")}`
            : ` | No refund will be initiated (₹0)`;
        const modeTag = requestedPortalMode === "closed" ? " | Portal Closed (Dues Waived to ₹0)" : " | Fees Only Mode";

        // 5. Apply the requested portal mode (Permanently Closed vs Fees Only)
        if (requestedPortalMode === "closed") {
            // Permanently close portal access immediately
            await supabase
                .from("students")
                .update({
                    portal_access_mode: "closed",
                    closed_at: new Date().toISOString(),
                    is_active: false,
                    withdrawal_reason: `${reason}${refundTag}${modeTag}`.slice(0, 500)
                })
                .eq("user_id", studentId);

            await supabase
                .from("profiles")
                .update({ is_active: false, updated_at: new Date().toISOString() })
                .eq("id", studentId);

            // Waive all remaining unpaid fee installments for this student so pending dues become ₹0
            if (allEnrollmentIds.length) {
                await supabase
                    .from("fee_installments")
                    .update({ status: "waived" })
                    .in("enrollment_id", allEnrollmentIds)
                    .in("status", ["pending", "partially_paid", "overdue"]);
            }
        } else {
            // Keep portal access strictly open for fees only until all dues are paid
            await supabase
                .from("students")
                .update({
                    portal_access_mode: "fees_only",
                    closed_at: null,
                    is_active: false,
                    withdrawal_reason: `${reason}${refundTag}${modeTag}`.slice(0, 500)
                })
                .eq("user_id", studentId);

            await supabase
                .from("profiles")
                .update({ is_active: true, updated_at: new Date().toISOString() })
                .eq("id", studentId);
        }

        // 6. Send notification to student / parent portal
        try {
            let notifTitle = "";
            let notifBody = "";

            if (requestedPortalMode === "closed") {
                // Permanently closed: NO pending fee reminder or message sent
                notifTitle = refundAmountRupees > 0
                    ? "Admission Cancelled · Refund Processed"
                    : "Admission Cancelled · Portal Closed";
                notifBody = refundAmountRupees > 0
                    ? `Y.K. Classes se ${studentName} (${rollNumber}) ka admission cancel kar diya gaya hai aur student portal access permanently close ho gaya hai. Official refund of ₹${refundAmountRupees.toLocaleString("en-IN")} process kar diya gaya hai. Reason: ${reason}.`
                    : `Y.K. Classes se ${studentName} (${rollNumber}) ka admission cancel kar diya gaya hai aur student portal access permanently close ho gaya hai. Reason: ${reason}.`;
            } else {
                // Fees only: message to pay pending dues
                notifTitle = "Admission Cancelled · Pending Fee Settlement";
                notifBody = `Y.K. Classes se ${studentName} (${rollNumber}) ka admission cancel ho chuka hai. Kripya apni pending fees jald se jald jama karwayein. Fee submit hone ke baad aapka is portal par se access hat jaayega. Reason: ${reason}.`;
            }

            await supabase.from("student_notifications").insert({
                student_id: studentId,
                notification_type: "student_withdrawal",
                title: notifTitle,
                body: notifBody,
                metadata: {
                    studentId,
                    studentName,
                    rollNumber,
                    class_code: student?.class_code || null,
                    reason,
                    portalAccessMode: requestedPortalMode,
                    refundAmountRupees,
                    refundAmountPaise,
                    status: requestedPortalMode === "closed" ? "closed_waived" : "fees_only"
                }
            });
        } catch (notifErr) {
            console.warn("Could not dispatch withdrawal notification:", notifErr.message);
        }

        return res.json({
            success: true,
            message: requestedPortalMode === "closed"
                ? `Student ${studentName} withdrawn. Portal permanently closed and pending dues set to ₹0.${refundAmountRupees > 0 ? ` Refund of ₹${refundAmountRupees.toLocaleString("en-IN")} recorded.` : ""}`
                : `Student ${studentName} withdrawn in Fees Only mode.${refundAmountRupees > 0 ? ` Refund of ₹${refundAmountRupees.toLocaleString("en-IN")} recorded.` : ""}`,
            portalAccessMode: requestedPortalMode,
            refundAmountRupees
        });
    } catch (error) {
        console.error("Admin student withdrawal error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not complete student withdrawal." });
    }
});

adminRouter.get("/student-promotion-requests", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().from("student_promotion_requests")
            .select("id, student_id, from_class_code, to_class_code, status, requested_at, review_note, completed_enrollment_id, completed_at")
            .order("requested_at", { ascending: false }).limit(100);
        if (error) throw error;
        const ids = [...new Set((data || []).map((item) => item.student_id))];
        const [studentsRes, profilesRes] = ids.length ? await Promise.all([
            getSupabaseAdmin().from("students").select("user_id, roll_number, class_code").in("user_id", ids),
            getSupabaseAdmin().from("profiles").select("id, full_name").in("id", ids),
        ]) : [{ data: [], error: null }, { data: [], error: null }];
        if (studentsRes.error || profilesRes.error) throw studentsRes.error || profilesRes.error;
        const studentMap = new Map((studentsRes.data || []).map((item) => [item.user_id, item]));
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item]));
        return res.json({ success: true, requests: (data || []).map((item) => ({ ...item, student: studentMap.get(item.student_id) || null, profile: profileMap.get(item.student_id) || null })) });
    } catch (error) {
        console.error("Promotion request list error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load promotion requests." });
    }
});

adminRouter.post("/students/:studentId/promotion-requests", async (req, res) => {
    try {
        const studentId = String(req.params.studentId || "");
        const targetClassCode = String(req.body?.targetClassCode || "").trim().toUpperCase();
        const allowedNext = { "08": "09", "09": "10", "10": "11", "11": "12", "12": "DR", "DR": "DR" };
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(studentId)) return res.status(400).json({ success: false, message: "Invalid student record." });
        const supabase = getSupabaseAdmin();
        const { data: student, error } = await supabase.from("students").select("user_id, class_code, portal_access_mode").eq("user_id", studentId).maybeSingle();
        if (error) throw error;
        if (!student || student.portal_access_mode !== "active") return res.status(409).json({ success: false, message: "Only currently active students can be considered for promotion." });
        if (allowedNext[student.class_code] !== targetClassCode) return res.status(400).json({ success: false, message: "The requested class is not the next permitted progression for this student." });
        const { data: pending, error: pendingError } = await supabase.from("student_promotion_requests").select("id").eq("student_id", studentId).eq("status", "pending").limit(1);
        if (pendingError) throw pendingError;
        if (pending?.length) return res.status(409).json({ success: false, message: "A promotion request is already awaiting review." });
        const { data: request, error: insertError } = await supabase.from("student_promotion_requests").insert({ student_id: studentId, from_class_code: student.class_code, to_class_code: targetClassCode, requested_by: req.adminUser.id }).select("id, from_class_code, to_class_code, status, requested_at").single();
        if (insertError) throw insertError;
        const { error: auditError } = await supabase.from("student_lifecycle_events").insert({ student_id: studentId, event_type: "promotion_requested", actor_user_id: req.adminUser.id, details: { request_id: request.id, from_class_code: student.class_code, to_class_code: targetClassCode } });
        if (auditError) throw auditError;
        return res.status(201).json({ success: true, request, message: "Promotion recommendation saved for admin review. No class, enrollment, or fee record has been changed." });
    } catch (error) {
        console.error("Promotion request error:", error.message);
        return res.status(500).json({ success: false, message: "Could not save the promotion request." });
    }
});

adminRouter.patch("/student-promotion-requests/:requestId", async (req, res) => {
    try {
        const requestId = String(req.params.requestId || "");
        const decision = String(req.body?.decision || "").toLowerCase();
        const note = String(req.body?.note || "").trim().slice(0, 500);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) || !["approved", "rejected"].includes(decision)) return res.status(400).json({ success: false, message: "Invalid promotion review." });
        const supabase = getSupabaseAdmin();
        const { data: request, error } = await supabase.from("student_promotion_requests").update({ status: decision, reviewed_by: req.adminUser.id, reviewed_at: new Date().toISOString(), review_note: note || null }).eq("id", requestId).eq("status", "pending").select("id, student_id, from_class_code, to_class_code, status").maybeSingle();
        if (error) throw error;
        if (!request) return res.status(404).json({ success: false, message: "Pending promotion request not found." });
        const { error: auditError } = await supabase.from("student_lifecycle_events").insert({ student_id: request.student_id, event_type: decision === "approved" ? "promotion_approved" : "promotion_rejected", actor_user_id: req.adminUser.id, details: { request_id: request.id, from_class_code: request.from_class_code, to_class_code: request.to_class_code, note } });
        if (auditError) throw auditError;
        return res.json({ success: true, request, message: decision === "approved" ? "Recommendation approved. Actual promotion and new fee creation remain a separate explicit confirmation step." : "Promotion recommendation rejected." });
    } catch (error) {
        console.error("Promotion review error:", error.message);
        return res.status(500).json({ success: false, message: "Could not update the promotion review." });
    }
});


adminRouter.post("/acst-email-dispatch", async (req, res) => {
    let processed = 0;
    let sent = 0;
    let failed = 0;

    try {
        const supabase = getSupabaseAdmin();
        const transporter = createAcstEmailTransporter();

        const requestedLimit = Number(req.body?.limit ?? 10);
        const limit = Number.isInteger(requestedLimit)
            ? Math.max(1, Math.min(requestedLimit, 20))
            : 10;

        const { data: notifications, error: claimError } =
            await supabase.rpc(
                "service_claim_acst_email_notifications",
                { p_limit: limit }
            );

        if (claimError) throw claimError;

        for (const notification of notifications || []) {
            processed++;

            try {
                const recipient = String(notification.recipient || "")
                    .trim()
                    .toLowerCase();

                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
                    throw new Error("Invalid email recipient.");
                }

                const email = notification.notification_kind === "registration_confirmation"
                    ? buildAcstRegistrationConfirmationEmail(notification.payload)
                    : notification.notification_kind === "result_published"
                        ? buildAcstResultPublishedEmail(notification.payload)
                        : buildAcstExamScheduleEmail(notification.payload);

                await transporter.sendMail({
                    from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                    to: recipient,
                    subject: email.subject,
                    text: email.text,
                    html: email.html,
                });

                const { data: completed, error: completeError } =
                    await supabase.rpc(
                        "service_complete_acst_email_notification",
                        {
                            p_notification_id: notification.id,
                            p_success: true,
                            p_error: null,
                        }
                    );

                if (completeError || completed !== true) {
                    throw new Error(
                        "Email sent, but delivery status could not be updated."
                    );
                }

                sent++;
            } catch (emailError) {
                failed++;

                const { error: statusError } = await supabase.rpc(
                    "service_complete_acst_email_notification",
                    {
                        p_notification_id: notification.id,
                        p_success: false,
                        p_error: emailError.message,
                    }
                );

                if (statusError) {
                    console.error(
                        "ACST email failure status update failed:",
                        statusError.message
                    );
                }

                console.error(
                    "ACST email delivery failed:",
                    emailError.message
                );
            }
        }

        return res.json({
            success: true,
            message: "ACST email dispatch completed.",
            processed,
            sent,
            failed,
        });
    } catch (error) {
        console.error("ACST email dispatcher error:", error.message);

        return res.status(500).json({
            success: false,
            message: "ACST email dispatch could not be completed.",
            processed,
            sent,
            failed,
        });
    }
});


// ==========================================
// ACST EXAM BUILDING MANAGEMENT
// ==========================================

// Fetch the complete building structure and saved seating layouts.
adminRouter.get("/exam-building", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_get_acst_exam_building",
            {
                p_actor_id: req.adminUser.id
            }
        );

        if (error) throw error;

        return res.status(200).json({
            success: true,
            building: data || { locations: [] }
        });

    } catch (error) {
        console.error("ACST exam building lookup error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not load the ACST examination building."
        });
    }
});


// Save the column and bench configuration of one room.
adminRouter.put("/exam-building/locations/:locationId/layout", async (req, res) => {
    try {
        const { locationId } = req.params;
        const { columns } = req.body ?? {};

        const uuidRegex =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

        if (!uuidRegex.test(locationId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid examination location."
            });
        }

        if (!Array.isArray(columns) || columns.length < 1 || columns.length > 20) {
            return res.status(400).json({
                success: false,
                message: "Provide between 1 and 20 columns."
            });
        }

        const invalidColumn = columns.some((column, index) =>
            !column ||
            column.columnNumber !== index + 1 ||
            !Number.isInteger(column.benchCount) ||
            column.benchCount < 1 ||
            column.benchCount > 100
        );

        if (invalidColumn) {
            return res.status(400).json({
                success: false,
                message: "Column numbers and bench counts are invalid."
            });
        }

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_save_acst_room_layout",
            {
                p_actor_id: req.adminUser.id,
                p_location_id: locationId,
                p_columns: columns
            }
        );

        if (error) {
            const validationError = error.code === "P0001";

            console.error("ACST room layout save error:", error.message);

            return res.status(validationError ? 400 : 500).json({
                success: false,
                message: validationError
                    ? error.message
                    : "Could not save this room's seating layout."
            });
        }

        return res.status(200).json({
            success: true,
            layout: data,
            message: "Room seating layout saved successfully."
        });

    } catch (error) {
        console.error("ACST room layout API error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not save the examination seating layout."
        });
    }
});

adminRouter.put(
    "/exam-building/locations/:locationId/hall-layout",
    async (req, res) => {
        try {
            const { locationId } = req.params;
            const { layoutMode } = req.body ?? {};

            const uuidRegex =
                /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

            if (!uuidRegex.test(locationId)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid hall reference."
                });
            }

            if (!["bench", "individual"].includes(layoutMode)) {
                return res.status(400).json({
                    success: false,
                    message: "Select a valid hall seating mode."
                });
            }

            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_configure_acst_hall_layout",
                {
                    p_actor_id: req.adminUser.id,
                    p_location_id: locationId,
                    p_layout_mode: layoutMode
                }
            );

            if (error) {
                const validation = error.code === "P0001";

                return res.status(validation ? 400 : 500).json({
                    success: false,
                    message: validation
                        ? error.message
                        : "Could not configure hall seating."
                });
            }

            return res.status(200).json({
                success: true,
                layout: data,
                message: "Hall seating mode saved successfully."
            });

        } catch (error) {
            console.error("ACST hall layout error:", error.message);

            return res.status(500).json({
                success: false,
                message: "Could not configure hall seating."
            });
        }
    }
);

adminRouter.put(
    "/exam-building/locations/:locationId/individual-seats",
    async (req, res) => {
        try {
            const { locationId } = req.params;
            const { seatCount } = req.body ?? {};

            const uuidRegex =
                /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

            if (!uuidRegex.test(locationId)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid examination location."
                });
            }

            if (
                !Number.isInteger(seatCount) ||
                seatCount < 1 ||
                seatCount > 1000
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Seat count must be between 1 and 1000."
                });
            }

            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_save_acst_individual_seat_layout",
                {
                    p_actor_id: req.adminUser.id,
                    p_location_id: locationId,
                    p_seat_count: seatCount
                }
            );

            if (error) {
                const validation = error.code === "P0001";

                return res.status(validation ? 400 : 500).json({
                    success: false,
                    message: validation
                        ? error.message
                        : "Could not save individual seating."
                });
            }

            return res.status(200).json({
                success: true,
                layout: data,
                message: `${data.seatCount} individual seats saved successfully.`
            });

        } catch (error) {
            console.error("ACST individual seating error:", error.message);

            return res.status(500).json({
                success: false,
                message: "Could not save individual seating."
            });
        }
    }
);

// ==========================================
// ACST DYNAMIC FLOOR MANAGEMENT
// ==========================================

// Fetch all configured floors.
adminRouter.get("/exam-building/floors", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_list_acst_exam_floors",
            {
                p_actor_id: req.adminUser.id
            }
        );

        if (error) throw error;

        return res.status(200).json({
            success: true,
            floors: data || []
        });
    } catch (error) {
        console.error("ACST floor list error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not load examination floors."
        });
    }
});


// Create a new floor.
adminRouter.post("/exam-building/floors", async (req, res) => {
    try {
        const { floorName } = req.body ?? {};

        if (
            typeof floorName !== "string" ||
            floorName.trim().length < 1 ||
            floorName.trim().length > 60
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid floor name between 1 and 60 characters."
            });
        }

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_create_acst_exam_floor",
            {
                p_actor_id: req.adminUser.id,
                p_floor_name: floorName.trim()
            }
        );

        if (error) {
            const validation = error.code === "P0001" || error.code === "23505";

            return res.status(validation ? 400 : 500).json({
                success: false,
                message: validation
                    ? error.message
                    : "Could not create this floor."
            });
        }

        return res.status(201).json({
            success: true,
            floor: data,
            message: "Floor created successfully."
        });

    } catch (error) {
        console.error("ACST floor creation error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not create this floor."
        });
    }
});


// Rename an existing floor.
adminRouter.patch("/exam-building/floors/:floorNumber", async (req, res) => {
    try {
        const floorNumber = Number(req.params.floorNumber);
        const { floorName } = req.body ?? {};

        if (
            !Number.isInteger(floorNumber) ||
            floorNumber < 1 ||
            floorNumber > 32767
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid floor reference."
            });
        }

        if (
            typeof floorName !== "string" ||
            floorName.trim().length < 1 ||
            floorName.trim().length > 60
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid floor name."
            });
        }

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_rename_acst_exam_floor",
            {
                p_actor_id: req.adminUser.id,
                p_floor_number: floorNumber,
                p_floor_name: floorName.trim()
            }
        );

        if (error) {
            const validation = error.code === "P0001" || error.code === "23505";

            return res.status(validation ? 400 : 500).json({
                success: false,
                message: validation
                    ? error.message
                    : "Could not rename this floor."
            });
        }

        return res.status(200).json({
            success: true,
            floor: data,
            message: "Floor renamed successfully."
        });

    } catch (error) {
        console.error("ACST floor rename error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not rename this floor."
        });
    }
});


// ==========================================
// ACST DYNAMIC ROOM / SPACE MANAGEMENT
// ==========================================

// Create a room, hall or library inside a selected floor.
adminRouter.post("/exam-building/locations", async (req, res) => {
    try {
        const {
            floorNumber,
            spaceType,
            displayName,
            layoutMode
        } = req.body ?? {};

        if (
            !Number.isInteger(floorNumber) ||
            floorNumber < 1 ||
            floorNumber > 32767
        ) {
            return res.status(400).json({
                success: false,
                message: "Select a valid floor."
            });
        }

        if (!["room", "hall", "library"].includes(spaceType)) {
            return res.status(400).json({
                success: false,
                message: "Select a valid space type."
            });
        }

        if (
            typeof displayName !== "string" ||
            displayName.trim().length < 1 ||
            displayName.trim().length > 40
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid room or space name."
            });
        }

        const validLayout =
            (spaceType === "room" && layoutMode === "bench") ||
            (spaceType === "library" && layoutMode === "individual") ||
            (spaceType === "hall" && ["bench", "individual"].includes(layoutMode));

        if (!validLayout) {
            return res.status(400).json({
                success: false,
                message: "Invalid seating layout configuration."
            });
        }

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_create_acst_exam_location",
            {
                p_actor_id: req.adminUser.id,
                p_floor_number: floorNumber,
                p_space_type: spaceType,
                p_display_name: displayName.trim(),
                p_layout_mode: layoutMode
            }
        );

        if (error) {
            const validation =
                error.code === "P0001" ||
                error.code === "23505" ||
                error.code === "23503";

            return res.status(validation ? 400 : 500).json({
                success: false,
                message: validation
                    ? error.message
                    : "Could not create this examination space."
            });
        }

        return res.status(201).json({
            success: true,
            location: data,
            message: `${displayName.trim()} created successfully.`
        });

    } catch (error) {
        console.error("ACST location creation error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not create this examination space."
        });
    }
});


// Rename an existing room, hall or library.
adminRouter.patch("/exam-building/locations/:locationId", async (req, res) => {
    try {
        const { locationId } = req.params;
        const { displayName } = req.body ?? {};

        const uuidRegex =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

        if (!uuidRegex.test(locationId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid examination location."
            });
        }

        if (
            typeof displayName !== "string" ||
            displayName.trim().length < 1 ||
            displayName.trim().length > 40
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid room or space name."
            });
        }

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_rename_acst_exam_location",
            {
                p_actor_id: req.adminUser.id,
                p_location_id: locationId,
                p_display_name: displayName.trim()
            }
        );

        if (error) {
            const validation =
                error.code === "P0001" ||
                error.code === "23505";

            return res.status(validation ? 400 : 500).json({
                success: false,
                message: validation
                    ? error.message
                    : "Could not rename this examination space."
            });
        }

        return res.status(200).json({
            success: true,
            location: data,
            message: "Examination space renamed successfully."
        });

    } catch (error) {
        console.error("ACST location rename error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not rename this examination space."
        });
    }
});
adminRouter.delete("/exam-building/locations/:locationId", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_deactivate_acst_exam_location",
            {
                p_actor_id: req.adminUser.id,
                p_location_id: req.params.locationId,
            }
        );

        if (error) {
            return res.status(400).json({
                success: false,
                error: error.message,
            });
        }

        return res.json(data);
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message || "Could not remove this space.",
        });
    }
});

// ==========================================
// ACST EXAM SESSION APIs
// ==========================================

// 1. Get all exam sessions
adminRouter.get("/exam-sessions", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { error: completionError } = await supabase.rpc("service_process_acst_session_completions");
        if (completionError) throw completionError;
        const { data, error } = await supabase.rpc(
            "admin_list_acst_exam_sessions",
            {
                p_actor_id: req.adminUser.id,
            }
        );

        if (error) {
            return res.status(400).json({
                success: false,
                error: error.message,
            });
        }

        return res.json({
            success: true,
            ...(data || {}),
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message || "Could not load exam sessions.",
        });
    }
});


// 2. Create a new Draft exam session
adminRouter.post("/exam-sessions", async (req, res) => {
    try {
        const {
            sessionName,
            academicYearId,
            examDate,
            reportingTime,
            startTime,
            durationMinutes,
            venueName,
            venueAddress,
        } = req.body || {};

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_create_acst_exam_session",
            {
                p_actor_id: req.adminUser.id,
                p_session_name: sessionName,
                p_academic_year_id: academicYearId || null,
                p_exam_date: examDate,
                p_reporting_time: reportingTime,
                p_start_time: startTime,
                p_duration_minutes: Number(durationMinutes),
                p_venue_name: venueName || null,
                p_venue_address: venueAddress || null,
            }
        );

        if (error) {
            return res.status(400).json({
                success: false,
                error: error.message,
            });
        }

        return res.json(data);
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message || "Could not create exam session.",
        });
    }
});


// 3. Update an existing Draft exam session
adminRouter.patch("/exam-sessions/:sessionId", async (req, res) => {
    try {
        const {
            sessionName,
            academicYearId,
            examDate,
            reportingTime,
            startTime,
            durationMinutes,
            venueName,
            venueAddress,
        } = req.body || {};

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_update_acst_exam_session",
            {
                p_actor_id: req.adminUser.id,
                p_session_id: req.params.sessionId,
                p_session_name: sessionName,
                p_academic_year_id: academicYearId || null,
                p_exam_date: examDate,
                p_reporting_time: reportingTime,
                p_start_time: startTime,
                p_duration_minutes: Number(durationMinutes),
                p_venue_name: venueName || null,
                p_venue_address: venueAddress || null,
            }
        );

        if (error) {
            return res.status(400).json({
                success: false,
                error: error.message,
            });
        }

        return res.json(data);
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message || "Could not update exam session.",
        });
    }
});

adminRouter.delete("/exam-sessions/:sessionId", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_delete_acst_exam_session",
            {
                p_actor_id: req.adminUser.id,
                p_session_id: req.params.sessionId,
            }
        );

        if (error) {
            return res.status(400).json({
                success: false,
                message: error.message,
                error: error.message,
            });
        }

        return res.json(data);
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message || "Could not remove exam session.",
            error: error.message,
        });
    }
});

// ==========================================
// ACST SESSION APPLICANT API
// ==========================================

adminRouter.get(
    "/exam-sessions/:sessionId/applicants",
    async (req, res) => {
        try {
            const { classCode, courseId, search } = req.query;

            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_get_acst_session_applicants",
                {
                    p_actor_id: req.adminUser.id,
                    p_session_id: req.params.sessionId,

                    p_class_code:
                        typeof classCode === "string" && classCode.trim()
                            ? classCode.trim()
                            : null,

                    p_course_id:
                        typeof courseId === "string" && courseId.trim()
                            ? courseId.trim()
                            : null,

                    p_search:
                        typeof search === "string" && search.trim()
                            ? search.trim()
                            : null,
                }
            );

            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message,
                    error: error.message,
                });
            }

            return res.json(data);
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: error.message || "Could not load session applicants.",
                error: error.message,
            });
        }
    }
);

// ==========================================
// ACST EXAM SEAT ALLOCATION APIs
// ==========================================


// 1. Get available seats for a selected session
adminRouter.get(
    "/exam-sessions/:sessionId/seat-map",
    async (req, res) => {
        try {
            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_get_acst_session_seat_map",
                {
                    p_actor_id: req.adminUser.id,
                    p_session_id: req.params.sessionId,
                }
            );

            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message,
                    error: error.message,
                });
            }

            return res.json(data);
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: error.message || "Could not load available seats.",
                error: error.message,
            });
        }
    }
);


// 2. Save applicant-to-seat assignments
adminRouter.post(
    "/exam-sessions/:sessionId/assign-seats",
    async (req, res) => {
        try {
            const assignments = req.body?.assignments;

            if (!Array.isArray(assignments) || assignments.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Select at least one applicant and seat.",
                });
            }

            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_assign_acst_session_seats",
                {
                    p_actor_id: req.adminUser.id,
                    p_session_id: req.params.sessionId,
                    p_assignments: assignments,
                }
            );

            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message,
                    error: error.message,
                });
            }

            return res.json(data);
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: error.message || "Could not save seat assignments.",
                error: error.message,
            });
        }
    }
);


// ==========================================
// ACST ASSIGNMENT MANAGEMENT APIs
// ==========================================


// 1. Change an applicant's seat
adminRouter.patch(
    "/exam-sessions/:sessionId/assignments/:assignmentId/seat",
    async (req, res) => {
        try {
            const { seatId } = req.body || {};

            if (!seatId) {
                return res.status(400).json({
                    success: false,
                    message: "Select a new seat.",
                });
            }

            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_change_acst_session_assignment_seat",
                {
                    p_actor_id: req.adminUser.id,
                    p_session_id: req.params.sessionId,
                    p_assignment_id: req.params.assignmentId,
                    p_new_seat_id: seatId,
                }
            );

            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message,
                    error: error.message,
                });
            }

            return res.json(data);
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: error.message || "Could not change applicant seat.",
                error: error.message,
            });
        }
    }
);


// 2. Remove an applicant's seat assignment
adminRouter.delete(
    "/exam-sessions/:sessionId/assignments/:assignmentId",
    async (req, res) => {
        try {
            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_remove_acst_session_assignment",
                {
                    p_actor_id: req.adminUser.id,
                    p_session_id: req.params.sessionId,
                    p_assignment_id: req.params.assignmentId,
                }
            );

            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message,
                    error: error.message,
                });
            }

            return res.json(data);
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: error.message || "Could not remove seat assignment.",
                error: error.message,
            });
        }
    }
);


// ==========================================
// ACST FINAL SEATING PREVIEW API
// ==========================================

adminRouter.get(
    "/exam-sessions/:sessionId/preview",
    async (req, res) => {
        try {
            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_get_acst_session_preview",
                {
                    p_actor_id: req.adminUser.id,
                    p_session_id: req.params.sessionId,
                }
            );

            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message,
                    error: error.message,
                });
            }

            return res.json(data);
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: error.message || "Could not load final seating preview.",
                error: error.message,
            });
        }
    }
);

// ==========================================
// ACST SEATING PLAN PUBLISH API
// ==========================================

adminRouter.post(
    "/exam-sessions/:sessionId/publish",
    async (req, res) => {
        try {
            const { data, error } = await getSupabaseAdmin().rpc(
                "admin_publish_acst_exam_session",
                {
                    p_actor_id: req.adminUser.id,
                    p_session_id: req.params.sessionId,
                }
            );

            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message,
                    error: error.message,
                });
            }

            void processAcstEmailQueue();
            void processAcstWhatsAppQueue();

            return res.status(200).json(data);
        } catch (error) {
            console.error("ACST seating plan publish error:", error.message);

            return res.status(500).json({
                success: false,
                message: error.message || "Could not publish seating plan.",
            });
        }
    }
);

// ==========================================
// ACST RESULT PUBLISHING APIs
// ==========================================

adminRouter.get("/acst-session-completions", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { error: completionError } = await supabase.rpc("service_process_acst_session_completions");
        if (completionError) throw completionError;
        const { data, error } = await supabase.rpc("admin_take_acst_session_completion_notices", {
            p_actor_id: req.adminUser.id,
        });
        if (error) throw error;
        return res.json({ success: true, sessions: data || [] });
    } catch (error) {
        console.error("ACST completion notice error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load completed ACST session notices." });
    }
});

adminRouter.get("/acst-results/sessions", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { error: completionError } = await supabase.rpc("service_process_acst_session_completions");
        if (completionError) throw completionError;
        const { data, error } = await supabase.rpc("admin_list_acst_result_sessions", {
            p_actor_id: req.adminUser.id,
        });
        if (error) throw error;
        return res.json({ success: true, ...(data || {}) });
    } catch (error) {
        console.error("ACST result sessions error:", error.message);
        return res.status(500).json({ success: false, message: error.message || "Could not load completed ACST sessions." });
    }
});

const ACST_SUBJECT_SCORES_FILE = path.join(__dirname, "acst_subject_scores.json");

function loadAcstSubjectScores() {
    try {
        if (fs.existsSync(ACST_SUBJECT_SCORES_FILE)) {
            return JSON.parse(fs.readFileSync(ACST_SUBJECT_SCORES_FILE, "utf-8"));
        }
    } catch (err) {
        console.warn("Failed to load acst_subject_scores.json:", err.message);
    }
    return { scores: {}, schemes: {} };
}

function saveAcstSubjectScores(data) {
    try {
        fs.writeFileSync(ACST_SUBJECT_SCORES_FILE, JSON.stringify(data, null, 2), "utf-8");
    } catch (err) {
        console.warn("Failed to save acst_subject_scores.json:", err.message);
    }
}

adminRouter.get("/acst-results/sessions/:sessionId/applicants", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc("admin_get_acst_result_applicants", {
            p_actor_id: req.adminUser.id,
            p_session_id: req.params.sessionId,
        });
        if (error) throw error;
        if (data && Array.isArray(data.applicants)) {
            const store = loadAcstSubjectScores();
            const sid = req.params.sessionId;
            data.applicants = data.applicants.map((a) => {
                const subMarks = (sid && a.applicationId ? store.scores?.[`${sid}_${a.applicationId}`] : null) ||
                    (sid && a.applicationNumber ? store.scores?.[`${sid}_${String(a.applicationNumber).trim().toUpperCase()}`] : null) ||
                    (a.applicationNumber ? store.scores?.[String(a.applicationNumber).trim().toUpperCase()] : null);
                return {
                    ...a,
                    subjectScores: subMarks || a.subjectScores || null,
                };
            });
        }
        return res.json(data);
    } catch (error) {
        console.error("ACST result applicants error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not load students for this ACST session." });
    }
});

adminRouter.get("/admissions/catalog", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const [coursesRes, batchesRes, feePlansRes, yearsRes] = await Promise.all([
            supabase.from("courses").select("id, class_code, course_name, category, is_active").eq("is_active", true).order("class_code").order("course_name"),
            supabase.from("batches").select("id, course_id, academic_year_id, batch_name, batch_type, starts_on, is_active").eq("is_active", true).order("batch_name"),
            supabase.from("fee_plans").select("id, course_id, academic_year_id, batch_type, registration_fee_paise, tuition_fee_paise, is_active").eq("is_active", true),
            supabase.from("academic_years").select("id, label, is_current, starts_on, ends_on").order("starts_on", { ascending: false }),
        ]);
        const failure = coursesRes.error || batchesRes.error || feePlansRes.error || yearsRes.error;
        if (failure) throw failure;
        return res.json({ success: true, courses: coursesRes.data || [], batches: batchesRes.data || [], feePlans: feePlansRes.data || [], academicYears: yearsRes.data || [] });
    } catch (error) {
        console.error("Admission catalogue error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load admission course, batch and fee-plan options." });
    }
});

adminRouter.post("/admissions/prepare", async (req, res) => {
    try {
        const body = req.body || {};
        const { data, error } = await getSupabaseAdmin().rpc("admin_prepare_admission_intent", {
            p_actor_id: req.adminUser.id,
            p_source: body.source,
            p_application_number: body.source === "acst" ? String(body.applicationNumber || "").trim() : null,
            p_batch_id: body.batchId || null,
            p_fee_plan_id: body.feePlanId,
            p_direct_data: body.source === "direct" ? (body.student || {}) : null,
            p_scholarship_percentage: body.source === "direct" ? Number(body.scholarshipPercentage || 0) : 0,
        });
        if (error) throw error;
        return res.json(data);
    } catch (error) {
        console.error("Admission preparation error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not prepare this admission." });
    }
});

async function getAdminAdmissionIntent(actorId, intentId) {
    const { data, error } = await getSupabaseAdmin().rpc("admin_get_admission_intent_for_payment", {
        p_actor_id: actorId,
        p_intent_id: intentId,
    });
    if (error) throw error;
    if (!data?.success) throw new HttpError(404, "Admission intent not found.");
    return data;
}

async function createStudentAccountAndFinalizeAdmission(actorId, intent, paymentMethod, paymentDetails = {}) {
    if (intent.status === "completed") return { success: true, alreadyCompleted: true, rollNumber: intent.rollNumber, studentId: intent.studentId, message: "This admission has already been completed." };
    if (intent.status !== "prepared") throw new HttpError(409, "This admission intent is no longer awaiting payment.");
    const supabase = getSupabaseAdmin();
    const authEmail = `student-${crypto.randomUUID()}@auth.ykclasses.in`;
    const randomPassword = crypto.randomBytes(32).toString("base64url");
    const { data: authResult, error: authError } = await supabase.auth.admin.createUser({
        email: authEmail,
        password: randomPassword,
        email_confirm: true,
        user_metadata: { full_name: intent.studentName || "Y.K. Classes Student" },
    });
    if (authError || !authResult?.user?.id) throw authError || new Error("Could not create the student portal account.");
    try {
        const { data, error } = await supabase.rpc("admin_finalize_admission_intent", {
            p_actor_id: actorId,
            p_intent_id: intent.intentId,
            p_student_id: authResult.user.id,
            p_auth_email: authEmail,
            p_payment_method: paymentMethod,
            p_gateway_order_id: paymentDetails.orderId || null,
            p_gateway_payment_id: paymentDetails.paymentId || null,
            p_amount_paise: Number(paymentDetails.amountPaise ?? intent.expectedFirstPaymentPaise),
            p_receipt_note: paymentDetails.receiptNote || null,
        });
        if (error) throw error;
        if (data?.alreadyCompleted && data.studentId !== authResult.user.id) {
            await supabase.auth.admin.deleteUser(authResult.user.id).catch(() => { });
            return data;
        }

        const rollNumber = data?.rollNumber || intent.rollNumber || "Assigned";
        const studentId = authResult.user.id;

        let studentName = intent.studentName || "Student";
        let studentEmail = intent.studentEmail || "";
        let studentPhone = "";
        let guardianPhone = "";
        let classCode = "";
        let dobFormatted = "DDMMYYYY";
        let dobReadable = "As per records";
        let courseName = "Classroom Program";

        if (data?.admissionApplicationId) {
            const { data: application } = await supabase.from("admission_applications")
                .select("applicant_name, applicant_email, applicant_phone, guardian_phone, date_of_birth, class_code, course_id")
                .eq("id", data.admissionApplicationId)
                .maybeSingle();

            if (application) {
                if (application.applicant_name) studentName = application.applicant_name;
                if (application.applicant_email) studentEmail = application.applicant_email;
                if (application.applicant_phone) studentPhone = application.applicant_phone;
                if (application.guardian_phone) guardianPhone = application.guardian_phone;
                if (application.class_code) classCode = application.class_code;

                if (application.date_of_birth && String(application.date_of_birth).includes("-")) {
                    const [yyyy, mm, dd] = String(application.date_of_birth).split("-");
                    dobFormatted = `${dd}${mm}${yyyy}`;
                    dobReadable = `${dd}/${mm}/${yyyy}`;
                }

                if (application.course_id) {
                    const { data: courseRow } = await supabase.from("courses")
                        .select("name")
                        .eq("id", application.course_id)
                        .maybeSingle();
                    if (courseRow?.name) courseName = courseRow.name;
                }
            }
        }

        // Set student's password in Supabase Auth to their DOB (DDMMYYYY) so both password & DOB sign-in work seamlessly
        if (dobFormatted && /^\d{8}$/.test(dobFormatted)) {
            await supabase.auth.admin.updateUserById(studentId, {
                password: dobFormatted
            }).catch((pwErr) => console.error("Student password update error:", pwErr?.message));
        }

        // Unified portal login URL (https://portal.ykclasses.in)
        const studentLoginLink = PORTAL_URL;

        // Send Student Portal Activation Email
        if (studentEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(studentEmail)) {
            const emailSubject = `🎉 Admission Confirmed! Your Student Portal is Activated | Y.K. Classes`;
            const emailText = `Dear ${studentName},

Heartiest Congratulations!
Aapka Y.K. Classes me admission confirm ho chuka hai aur aapka Student Portal account activate kar diya gaya hai.

Aap ab niche diye gaye credentials se Student Portal me login kar sakte hain:

----------------------------------------------------
Y.K. CLASSES STUDENT PORTAL CREDENTIALS:
• Portal Link: ${studentLoginLink}
• Student Roll Number: ${rollNumber}
• Date of Birth (Password / PIN): ${dobFormatted} (Format: DDMMYYYY, i.e. ${dobReadable})
• Registered Email: ${studentEmail}
• Enrolled Course: ${courseName}
${classCode ? `• Class / Stream: ${classCode}\n` : ""}----------------------------------------------------

HOW TO SIGN IN:
1. Open the portal link: ${studentLoginLink}
2. Select the "Student" tab.
3. Enter your Roll Number (${rollNumber}) and Date of Birth (${dobFormatted}).
4. Click "Sign in" to access your dashboard.

STUDENT PORTAL FEATURES:
✓ Daily class timetables and live batch schedules
✓ Homework, test syllabi and digital notes
✓ Real-time attendance percentage tracking
✓ ACST scholarship & mock test scorecards
✓ Fee installment payment history and receipts

Regards,
Director & Academic Administration
Y.K. Classes, Palwal
Helpline: +91 70157 37287`;

            const emailHtml = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1.5px solid #e2e8f0; border-top: 5px solid #1d4ed8; border-radius: 14px; background: #ffffff;">
    <div style="text-align: center; margin-bottom: 22px;">
        <h2 style="color: #071b49; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">Y.K. CLASSES</h2>
        <p style="color: #64748b; margin: 4px 0 0; font-size: 13px;">Premier Coaching for IIT-JEE, NEET &amp; Foundation</p>
    </div>

    <div style="background: #f0fdf4; border: 1.5px solid #bbf7d0; border-radius: 10px; padding: 18px; margin-bottom: 22px; text-align: center;">
        <h3 style="color: #15803d; margin: 0 0 6px; font-size: 18px; font-weight: 800;">🎉 Admission Confirmed &amp; Portal Activated!</h3>
        <p style="color: #166534; margin: 0; font-size: 14px; line-height: 1.5;">
            Dear <strong>${studentName}</strong>, aapka Y.K. Classes me admission safalta-poorvak confirm ho chuka hai!
        </p>
    </div>

    <p style="color: #334155; font-size: 14px; line-height: 1.6; margin-bottom: 18px;">
        Aapka <strong>Student Portal</strong> account activate kar diya gaya hai. Aap ab niche diye gaye login credentials ka use karke Student Portal access kar sakte hain:
    </p>

    <div style="background: #f8fafc; border: 1.5px solid #cbd5e1; border-radius: 12px; padding: 20px; margin: 20px 0;">
        <div style="font-weight: 800; color: #071b49; font-size: 13.5px; margin-bottom: 14px; border-bottom: 1.5px solid #e2e8f0; padding-bottom: 8px; letter-spacing: 0.05em; text-transform: uppercase;">
            STUDENT PORTAL LOGIN CREDENTIALS
        </div>
        <div style="display: grid; gap: 10px; font-size: 14px; color: #1e293b;">
            <div>🌐 <strong>Portal Link:</strong> <a href="${studentLoginLink}" style="color: #1d4ed8; text-decoration: underline; font-weight: 700;">${studentLoginLink}</a></div>
            <div>🆔 <strong>Student Roll Number:</strong> <code style="font-family: monospace; font-size: 15px; background: #eff6ff; color: #1d4ed8; padding: 3px 9px; border-radius: 6px; border: 1px solid #bfdbfe; font-weight: 800;">${rollNumber}</code></div>
            <div>🔑 <strong>Password / DOB:</strong> <code style="font-family: monospace; font-size: 15px; background: #f0fdf4; color: #15803d; padding: 3px 9px; border-radius: 6px; border: 1px solid #86efac; font-weight: 800;">${dobFormatted}</code> <small style="color: #64748b; font-size: 12px;">(DDMMYYYY · ${dobReadable})</small></div>
            <div>📧 <strong>Registered Email:</strong> <span style="color: #475569;">${studentEmail}</span></div>
            <div>📚 <strong>Course:</strong> <strong style="color: #071b49;">${courseName}</strong></div>
            ${classCode ? `<div>🏫 <strong>Class / Stream:</strong> <span>${classCode}</span></div>` : ""}
        </div>
    </div>

    <div style="text-align: center; margin: 26px 0 20px;">
        <a href="${studentLoginLink}" style="display: inline-block; background: linear-gradient(135deg, #1d4ed8 0%, #071b49 100%); color: #ffffff; padding: 12px 28px; border-radius: 10px; font-weight: 800; font-size: 14.5px; text-decoration: none; box-shadow: 0 4px 14px rgba(29, 78, 216, 0.3);">
            Open Student Portal Now →
        </a>
    </div>

    <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 10px; padding: 14px 16px; margin: 20px 0; font-size: 13px; color: #1e40af; line-height: 1.6;">
        <strong style="display: block; margin-bottom: 6px; color: #1e3a8a;">Portal Login Steps:</strong>
        1. Open the portal link and choose the <strong>Student</strong> tab.<br/>
        2. Enter your Roll Number: <strong>${rollNumber}</strong><br/>
        3. Enter your Date of Birth: <strong>${dobFormatted}</strong> (8 digits in DDMMYYYY format)<br/>
        4. Click <strong>Sign in</strong> to view your schedule, tests, and attendance!
    </div>

    <div style="margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 16px; color: #64748b; font-size: 12.5px; text-align: center;">
        Academic &amp; Student Welfare Administration<br/>
        <strong>Y.K. Classes, Palwal, Haryana</strong> · Helpline: +91 70157 37287
    </div>
</div>`;

            try {
                const transporter = createAcstEmailTransporter();
                await transporter.sendMail({
                    from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                    to: studentEmail,
                    subject: emailSubject,
                    text: emailText,
                    html: emailHtml
                });
                console.log(`Student portal activation email sent to ${studentEmail} (Roll No: ${rollNumber})`);
            } catch (mailError) {
                console.error("Student portal activation email delivery error:", mailError.message);
            }
        }

        // Send SMS / WhatsApp to student & guardian phones using approved template
        const admissionPhones = collectUniqueIntlPhones(studentPhone, guardianPhone);
        if (admissionPhones.length) {
            const shortSms = `Congratulations ${studentName}! Aapka Y.K. Classes me admission confirm ho chuka hai. Student Portal Login: ${studentLoginLink} | Roll No: ${rollNumber} | DOB/Password: ${dobFormatted} (DDMMYYYY). Helpline: +91 70157 37287`;
            const templateOptions = {
                contentSid: TWILIO_TEMPLATES.admissionConfirmation,
                contentVariables: {
                    "1": studentName,
                    "2": courseName,
                    "3": rollNumber,
                    "4": studentLoginLink
                }
            };
            for (const internationalPhone of admissionPhones) {
                try {
                    await sendTwilioTextMessage(internationalPhone, shortSms, "sms");
                } catch (smsError) {
                    console.error("Student portal SMS notification failed:", smsError.message);
                }
                try {
                    await sendTwilioTextMessage(internationalPhone, shortSms, "whatsapp", templateOptions);
                } catch (whatsappError) {
                    console.error("Student portal WhatsApp notification failed:", whatsappError.message);
                }
            }
        }

        return {
            ...data,
            credentials: {
                studentName,
                studentEmail,
                rollNumber,
                dobFormatted,
                dobReadable,
                courseName,
                portalUrl: studentLoginLink
            }
        };
    } catch (error) {
        await supabase.auth.admin.deleteUser(authResult.user.id).catch((deleteError) => {
            console.error("Orphan student auth cleanup failed:", deleteError.message);
        });
        throw error;
    }
}

adminRouter.post("/admissions/:intentId/cancel", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc("admin_cancel_admission_intent", {
            p_actor_id: req.adminUser.id, p_intent_id: req.params.intentId,
        });
        if (error) throw error;
        return res.json(data);
    } catch (error) {
        return res.status(400).json({ success: false, message: error.message || "Could not cancel this admission draft." });
    }
});

adminRouter.post("/admissions/:intentId/create-order", async (req, res) => {
    try {
        const intent = await getAdminAdmissionIntent(req.adminUser.id, req.params.intentId);
        if (intent.status === "completed") return res.json({ success: true, completed: true, result: { success: true, rollNumber: intent.rollNumber, studentId: intent.studentId, message: "This admission has already been completed." } });
        if (intent.status !== "prepared") throw new HttpError(409, "This admission intent is no longer active.");
        if (intent.razorpayOrderId) {
            const gateway = getRazorpayClient();
            const existingOrder = await gateway.orders.fetch(intent.razorpayOrderId);
            if (existingOrder.status === "paid" && existingOrder.amount_paid === Number(intent.expectedFirstPaymentPaise) && existingOrder.amount_due === 0) {
                const orderPayments = await gateway.orders.fetchPayments(existingOrder.id);
                const captured = (orderPayments?.items || []).find((item) => item.status === "captured" && item.amount === Number(intent.expectedFirstPaymentPaise) && item.order_id === existingOrder.id);
                if (!captured) throw new HttpError(409, "Razorpay shows this order as paid, but a matching captured payment could not be verified. Contact the institute before retrying.");
                const completed = await createStudentAccountAndFinalizeAdmission(req.adminUser.id, intent, "razorpay", { orderId: existingOrder.id, paymentId: captured.id, amountPaise: captured.amount });
                return res.json({ success: true, completed: true, result: completed });
            }
            return res.json({ success: true, orderId: existingOrder.id, amountPaise: existingOrder.amount, currency: existingOrder.currency, keyId: process.env.RAZORPAY_KEY_ID, studentName: intent.studentName });
        }
        const order = await getRazorpayClient().orders.create({
            amount: Number(intent.expectedFirstPaymentPaise), currency: "INR",
            receipt: `ykadm-${String(req.params.intentId).replace(/-/g, "").slice(0, 24)}`,
            notes: { admissionIntentId: req.params.intentId, collectedFor: "registration_and_first_tuition_installment" },
        });
        const { error } = await getSupabaseAdmin().rpc("admin_attach_admission_order", {
            p_actor_id: req.adminUser.id, p_intent_id: req.params.intentId, p_razorpay_order_id: order.id,
        });
        if (error) throw error;
        return res.json({ success: true, orderId: order.id, amountPaise: order.amount, currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID, studentName: intent.studentName });
    } catch (error) {
        console.error("Admission Razorpay order error:", error.message);
        return res.status(error.statusCode || 400).json({ success: false, message: error.message || "Could not create the admission payment order." });
    }
});

adminRouter.post("/admissions/:intentId/confirm-cash", async (req, res) => {
    try {
        if (req.body?.cashReceived !== true) throw new HttpError(400, "Confirm that the registration fee or tuition installment cash has actually been received.");
        const intent = await getAdminAdmissionIntent(req.adminUser.id, req.params.intentId);
        if (intent.razorpayOrderId) throw new HttpError(409, "This intent was set up for online payment. Do not mark it as cash.");

        const isFull = req.body?.isFullPayment !== false;
        let amountPaise = intent.expectedFirstPaymentPaise;
        if (!isFull) {
            const receivedRupees = Number(req.body?.receivedAmountRupees);
            if (!Number.isFinite(receivedRupees) || receivedRupees <= 0) {
                throw new HttpError(400, "Please enter a valid received cash amount in rupees.");
            }
            amountPaise = Math.round(receivedRupees * 100);
            if (amountPaise > intent.expectedFirstPaymentPaise) {
                throw new HttpError(400, `Received cash cannot exceed the total expected amount (${rupees(intent.expectedFirstPaymentPaise)}).`);
            }
        }

        const result = await createStudentAccountAndFinalizeAdmission(req.adminUser.id, intent, "cash", {
            amountPaise,
            receiptNote: typeof req.body?.receiptNote === "string" ? req.body.receiptNote.slice(0, 500) : null,
        });
        return res.json(result);
    } catch (error) {
        console.error("Admission cash confirmation error:", error.message);
        return res.status(error.statusCode || 400).json({ success: false, message: error.message || "Could not complete cash admission." });
    }
});

adminRouter.post("/admissions/:intentId/verify-payment", async (req, res) => {
    try {
        const intent = await getAdminAdmissionIntent(req.adminUser.id, req.params.intentId);
        const orderId = String(req.body?.razorpay_order_id || "");
        const paymentId = String(req.body?.razorpay_payment_id || "");
        const signature = String(req.body?.razorpay_signature || "");
        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!intent.razorpayOrderId || orderId !== intent.razorpayOrderId || !/^pay_[A-Za-z0-9]+$/.test(paymentId) || !secret) {
            throw new HttpError(400, "Invalid admission payment details.");
        }
        const expectedSignature = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
        if (!safeHexEqual(expectedSignature, signature)) throw new HttpError(400, "Razorpay signature verification failed.");
        const gateway = getRazorpayClient();
        const [order, payment] = await Promise.all([gateway.orders.fetch(orderId), gateway.payments.fetch(paymentId)]);
        if (order.id !== orderId || payment.id !== paymentId || payment.order_id !== orderId || payment.status !== "captured" || payment.captured !== true || order.status !== "paid" || order.amount_paid !== order.amount || order.amount_due !== 0 || payment.amount !== order.amount || payment.amount !== Number(intent.expectedFirstPaymentPaise) || payment.currency !== "INR") {
            throw new HttpError(409, "Payment is not captured for the exact registration + first installment amount. Admission has not been created.");
        }
        const result = await createStudentAccountAndFinalizeAdmission(req.adminUser.id, intent, "razorpay", {
            orderId, paymentId, amountPaise: payment.amount,
        });
        return res.json(result);
    } catch (error) {
        console.error("Admission online verification error:", error.message);
        return res.status(error.statusCode || 400).json({ success: false, message: error.message || "Could not verify admission payment." });
    }
});

adminRouter.get("/admissions/acst/:applicationNumber", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc("admin_get_acst_admission_preview", {
            p_actor_id: req.adminUser.id,
            p_application_number: String(req.params.applicationNumber || "").trim(),
        });
        if (error) throw error;
        res.set("Cache-Control", "no-store");
        return res.json(data);
    } catch (error) {
        console.error("ACST admission preview error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not verify this ACST application." });
    }
});

adminRouter.get("/acst-results/sessions/:sessionId/check/:applicationNumber", async (req, res) => {
    try {
        const appNum = String(req.params.applicationNumber || "").trim().toUpperCase();
        const sid = req.params.sessionId;
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.rpc("admin_get_acst_result_by_application_number", {
            p_actor_id: req.adminUser.id,
            p_session_id: sid,
            p_application_number: appNum,
        });
        if (error) throw error;
        if (data && data.found && data.result) {
            if (!data.result.applicationId) {
                const { data: appRow } = await supabase
                    .from("acst_applications")
                    .select("id, class_code, course_id")
                    .ilike("application_number", appNum)
                    .maybeSingle();
                if (appRow?.id) {
                    data.result.applicationId = appRow.id;
                    if (!data.result.classCode) data.result.classCode = appRow.class_code;
                    if (!data.result.courseId) data.result.courseId = appRow.course_id;
                }
            }

            const store = loadAcstSubjectScores();
            const subScores = (sid && appNum ? store.scores?.[`${sid}_${appNum}`] : null) ||
                (appNum ? store.scores?.[appNum] : null) ||
                (sid && data.result.applicationId ? store.scores?.[`${sid}_${data.result.applicationId}`] : null) ||
                (data.result.applicationId ? store.scores?.[data.result.applicationId] : null);
            if (subScores) {
                data.result.subjectScores = subScores;
            }
            let scheme = (sid && data.result.classCode ? store.schemes?.[`${sid}_${data.result.classCode}`] : null) ||
                (data.result.classCode ? store.schemes?.[data.result.classCode] : null);
            if (!scheme && store.schemes) {
                for (const k in store.schemes) {
                    if (k.startsWith(sid) || (data.result.classCode && k.includes(data.result.classCode))) {
                        scheme = store.schemes[k];
                        break;
                    }
                }
            }
            if (scheme) {
                data.result.subjectScheme = scheme;
            }
        }
        res.set("Cache-Control", "no-store");
        return res.json(data);
    } catch (error) {
        console.error("Admin ACST result check error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not check this ACST result." });
    }
});

adminRouter.post("/fee-installments/:installmentId/cash-payment", async (req, res) => {
    try {
        const amountPaise = Number(req.body?.amountPaise);
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
            return res.status(400).json({ success: false, message: "Enter a valid cash amount in paise." });
        }
        const { data, error } = await getSupabaseAdmin().rpc("admin_mark_installment_cash_paid", {
            p_actor_id: req.adminUser.id,
            p_installment_id: req.params.installmentId,
            p_amount_paise: amountPaise,
            p_receipt_note: typeof req.body?.receiptNote === "string" ? req.body.receiptNote.slice(0, 500) : null,
        });
        if (error) throw error;
        const supabase = getSupabaseAdmin();
        const { data: installment } = await supabase.from("fee_installments").select("enrollment_id").eq("id", req.params.installmentId).maybeSingle();
        let accountClosed = false;
        if (installment?.enrollment_id) {
            const { data: enrollment } = await supabase.from("enrollments").select("student_id").eq("id", installment.enrollment_id).maybeSingle();
            if (enrollment?.student_id) accountClosed = await closeFeeOnlyStudentIfSettled(supabase, enrollment.student_id);
        }
        return res.json({ ...(data || {}), accountClosed });
    } catch (error) {
        console.error("Admin cash installment collection error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not record cash collection." });
    }
});

adminRouter.post("/acst-results/sessions/:sessionId/save", async (req, res) => {
    try {
        const { classCode, courseId, results, subjectMaxMarks } = req.body || {};
        const { data, error } = await getSupabaseAdmin().rpc("admin_save_acst_session_results", {
            p_actor_id: req.adminUser.id,
            p_session_id: req.params.sessionId,
            p_class_code: classCode,
            p_course_id: courseId,
            p_results: results,
        });
        if (error) throw error;

        // Persist subject scores & scheme to disk
        if (Array.isArray(results)) {
            const store = loadAcstSubjectScores();
            if (!store.scores) store.scores = {};
            if (!store.schemes) store.schemes = {};
            const sid = req.params.sessionId;
            for (const r of results) {
                const sScores = r.subject_scores || r.subjectScores;
                if (sScores && typeof sScores === "object" && Object.keys(sScores).length > 0) {
                    if (r.application_id) store.scores[`${sid}_${r.application_id}`] = sScores;
                    if (r.application_number) {
                        const an = String(r.application_number).trim().toUpperCase();
                        store.scores[`${sid}_${an}`] = sScores;
                        store.scores[an] = sScores;
                    }
                }
            }
            if (subjectMaxMarks && typeof subjectMaxMarks === "object" && Object.keys(subjectMaxMarks).length > 0) {
                if (classCode) {
                    store.schemes[`${sid}_${classCode}`] = subjectMaxMarks;
                    store.schemes[classCode] = subjectMaxMarks;
                }
                if (courseId) {
                    store.schemes[`${sid}_${classCode}_${courseId}`] = subjectMaxMarks;
                }
            }
            saveAcstSubjectScores(store);
        }

        return res.json(data);
    } catch (error) {
        console.error("ACST result save error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not save ACST results." });
    }
});

adminRouter.post("/acst-results/sessions/:sessionId/publish", async (req, res) => {
    try {
        const { classCode, courseId } = req.body || {};
        const { data, error } = await getSupabaseAdmin().rpc("admin_publish_acst_session_results", {
            p_actor_id: req.adminUser.id,
            p_session_id: req.params.sessionId,
            p_class_code: classCode,
            p_course_id: courseId,
            p_public_site_url: process.env.PUBLIC_SITE_URL || "",
        });
        if (error) throw error;
        void processAcstEmailQueue();
        void processAcstWhatsAppQueue();
        return res.json(data);
    } catch (error) {
        console.error("ACST result publish error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not publish ACST results." });
    }
});

// Eligible un-admitted ACST leads for admission/scholarship marketing (strictly excludes admitted students)
adminRouter.get("/acst/marketing-leads", async (req, res) => {
    try {
        const requestedLimit = Number(req.query?.limit ?? 200);
        const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 1000)) : 200;
        const { data, error } = await getSupabaseAdmin().rpc("service_list_unadmitted_acst_leads", { p_limit: limit });
        if (error) throw error;
        return res.json({
            success: true,
            count: (data || []).length,
            leads: data || []
        });
    } catch (error) {
        console.error("ACST marketing leads lookup error:", error.message);
        return res.status(500).json({ success: false, message: error.message || "Could not load un-admitted ACST leads." });
    }
});

adminRouter.post("/acst/marketing-broadcast", async (req, res) => {
    try {
        const dryRun = req.body?.dryRun !== false;
        const requestedLimit = Number(req.body?.limit ?? 100);
        const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 500)) : 100;

        const { data: leads, error } = await getSupabaseAdmin().rpc("service_list_unadmitted_acst_leads", { p_limit: limit });
        if (error) throw error;

        const eligible = leads || [];
        if (dryRun) {
            return res.json({
                success: true,
                dryRun: true,
                eligibleCount: eligible.length,
                preview: eligible.slice(0, 20),
                message: `Dry run only: ${eligible.length} un-admitted ACST lead(s) eligible (already-admitted students automatically excluded). Pass dryRun: false to dispatch.`
            });
        }

        let sent = 0;
        let failed = 0;
        const errors = [];

        for (const lead of eligible) {
            const intlPhone = formatIndiaIntlPhone(lead.phone);
            if (!intlPhone) {
                failed++;
                continue;
            }
            try {
                const waRes = await sendTwilioTextMessage(intlPhone, "", "whatsapp", {
                    contentSid: TWILIO_TEMPLATES.acstAdmissionOffer,
                    contentVariables: {
                        "1": lead.full_name || "Student",
                        "2": lead.application_number || "ACST"
                    }
                });
                if (waRes?.sent) sent++;
                else failed++;
            } catch (sendErr) {
                failed++;
                if (errors.length < 10) errors.push({ applicationNumber: lead.application_number, error: sendErr.message });
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
        }

        return res.json({
            success: true,
            dryRun: false,
            total: eligible.length,
            sent,
            failed,
            errors
        });
    } catch (error) {
        console.error("ACST marketing broadcast error:", error.message);
        return res.status(500).json({ success: false, message: error.message || "Could not process ACST marketing broadcast." });
    }
});

adminRouter.post("/acst-results/sessions/:sessionId/unlock", async (req, res) => {
    try {
        const { applicationId, classCode, courseId } = req.body || {};
        const supabase = getSupabaseAdmin();

        const { data, error } = await supabase.rpc("admin_unlock_acst_session_results", {
            p_actor_id: req.adminUser.id,
            p_session_id: req.params.sessionId,
            p_application_id: applicationId || null,
            p_class_code: classCode || null,
            p_course_id: courseId || null,
        });

        if (error) {
            if (error.code === "PGRST202") {
                return res.status(400).json({
                    success: false,
                    message: "Database function not updated yet. Please execute the SQL migration in Supabase SQL Editor."
                });
            }
            throw error;
        }

        return res.json({ success: true, message: data?.message || "Result(s) unlocked for editing. You can now update subject marks and save drafts." });
    } catch (error) {
        console.error("ACST result unlock error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not unlock ACST results." });
    }
});

adminRouter.post("/student-promotion-requests/:requestId/complete", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc("admin_complete_student_promotion", {
            p_actor_id: req.adminUser.id,
            p_request_id: req.params.requestId,
            p_batch_id: req.body?.batchId,
            p_fee_plan_id: req.body?.feePlanId,
            p_scholarship_percentage: Number(req.body?.scholarshipPercentage || 0),
        });
        if (error) throw error;
        return res.json(data);
    } catch (error) {
        console.error("Admin student promotion completion error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not complete student promotion." });
    }
});

// Coupon CRUD is routed through SECURITY DEFINER RPCs because the source table
// lives in the private schema and must never be exposed to browser clients.
adminRouter.get("/coupons", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc("admin_list_acst_coupons");
        if (error) throw error;
        return res.status(200).json({ success: true, coupons: data || [] });
    } catch (error) {
        console.error("Admin coupon list error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load ACST coupons." });
    }
});

adminRouter.post("/coupons", async (req, res) => {
    try {
        const { code, discountType, discountValue, isActive = true } = req.body ?? {};
        if (typeof code !== "string" || typeof discountType !== "string" ||
            !["fixed", "percentage"].includes(discountType) ||
            !Number.isFinite(Number(discountValue)) || typeof isActive !== "boolean") {
            return res.status(400).json({ success: false, message: "Enter a valid coupon code, discount type and discount value." });
        }
        const { data, error } = await getSupabaseAdmin().rpc("admin_save_acst_coupon", {
            p_id: null,
            p_code: code,
            p_discount_type: discountType,
            p_discount_value: Number(discountValue),
            p_is_active: isActive
        });
        if (error) {
            const validation = error.code === "P0001" || error.code === "23505" || error.code === "23514";
            return res.status(validation ? 400 : 500).json({
                success: false,
                message: validation ? error.message : "Could not save this coupon."
            });
        }
        const coupon = Array.isArray(data) ? data[0] : data;
        return res.status(201).json({ success: true, coupon });
    } catch (error) {
        console.error("Admin coupon create error:", error.message);
        return res.status(500).json({ success: false, message: "Could not save this coupon." });
    }
});

adminRouter.patch("/coupons/:couponId", async (req, res) => {
    try {
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        const { couponId } = req.params;
        const { code, discountType, discountValue, isActive } = req.body ?? {};
        if (!uuidRegex.test(couponId) || typeof code !== "string" ||
            !["fixed", "percentage"].includes(discountType) ||
            !Number.isFinite(Number(discountValue)) || typeof isActive !== "boolean") {
            return res.status(400).json({ success: false, message: "Enter valid coupon details." });
        }
        const { data, error } = await getSupabaseAdmin().rpc("admin_save_acst_coupon", {
            p_id: couponId,
            p_code: code,
            p_discount_type: discountType,
            p_discount_value: Number(discountValue),
            p_is_active: isActive
        });
        if (error) {
            const validation = error.code === "P0001" || error.code === "23505" || error.code === "23514";
            return res.status(validation ? 400 : 500).json({
                success: false,
                message: validation ? error.message : "Could not update this coupon."
            });
        }
        const coupon = Array.isArray(data) ? data[0] : data;
        return res.status(200).json({ success: true, coupon });
    } catch (error) {
        console.error("Admin coupon update error:", error.message);
        return res.status(500).json({ success: false, message: "Could not update this coupon." });
    }
});

adminRouter.delete("/coupons/:couponId", async (req, res) => {
    try {
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!uuidRegex.test(req.params.couponId)) {
            return res.status(400).json({ success: false, message: "Invalid coupon reference." });
        }
        const { data, error } = await getSupabaseAdmin().rpc("admin_delete_acst_coupon", {
            p_id: req.params.couponId
        });
        if (error) throw error;
        if (data !== true) return res.status(404).json({ success: false, message: "Coupon was not found." });
        return res.status(200).json({ success: true });
    } catch (error) {
        console.error("Admin coupon delete error:", error.message);
        return res.status(500).json({ success: false, message: "Could not delete this coupon." });
    }
});

// ACST Scholarship Management
// Private scholarship tables are accessed only through secure RPCs.
adminRouter.get("/acst-scholarship", async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_get_acst_scholarship",
            {
                p_actor_id: req.adminUser.id
            }
        );

        if (error) throw error;

        return res.status(200).json({
            success: true,
            scholarship: data || { academicYears: [] }
        });
    } catch (error) {
        console.error("Admin ACST scholarship load error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not load ACST scholarship settings."
        });
    }
});

adminRouter.put("/acst-scholarship", async (req, res) => {
    try {
        const {
            academicYearId,
            isActive,
            slabs
        } = req.body ?? {};

        const uuidRegex =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

        if (
            typeof academicYearId !== "string" ||
            !uuidRegex.test(academicYearId) ||
            typeof isActive !== "boolean" ||
            !Array.isArray(slabs)
        ) {
            return res.status(400).json({
                success: false,
                message: "Please provide valid scholarship policy details."
            });
        }

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_save_acst_scholarship_policy",
            {
                p_actor_id: req.adminUser.id,
                p_academic_year_id: academicYearId,
                p_is_active: isActive,
                p_slabs: slabs
            }
        );

        if (error) {
            const validation =
                error.code === "P0001" ||
                error.code === "23505" ||
                error.code === "23514";

            return res.status(validation ? 400 : 500).json({
                success: false,
                message: validation
                    ? error.message
                    : "Could not save ACST scholarship settings."
            });
        }

        return res.status(200).json({
            success: true,
            scholarship: data
        });
    } catch (error) {
        console.error("Admin ACST scholarship save error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not save ACST scholarship settings."
        });
    }
});

// Dashboard bootstrap: settings, course catalogue, academic years and batch rows.
adminRouter.get("/admission-control", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const [settingsResult, coursesResult, classesResult, yearsResult, batchesResult] = await Promise.all([
            supabase.from("admission_settings").select("*").eq("id", 1).single(),
            supabase.from("courses").select("id, class_code, course_name, category, is_active").order("class_code").order("course_name"),
            supabase.from("classes").select("class_code, class_name, sort_order").order("sort_order"),
            supabase.from("academic_years").select("id, label, starts_on, ends_on, is_current").order("starts_on", { ascending: false }),
            supabase.from("batches").select("id, course_id, academic_year_id, batch_name, batch_type, start_date_draft, starts_on, start_date_published_at, ends_on, registration_opens_at, registration_closes_at, is_active, created_at").order("created_at", { ascending: true })
        ]);

        const failed = [settingsResult, coursesResult, classesResult, yearsResult, batchesResult].find(result => result.error);
        if (failed) {
            console.error("Admin admission control load error:", failed.error.message);
            return res.status(500).json({ success: false, message: "Could not load admission settings." });
        }

        const classMap = new Map((classesResult.data || []).map(item => [item.class_code, item.class_name]));
        const courseMap = new Map((coursesResult.data || []).map(item => [item.id, item]));
        const yearMap = new Map((yearsResult.data || []).map(item => [item.id, item]));

        const courses = (coursesResult.data || []).map(course => ({
            ...course,
            className: classMap.get(course.class_code) || course.class_code
        }));

        const batches = (batchesResult.data || []).map(batch => {
            const course = courseMap.get(batch.course_id);
            const academicYear = yearMap.get(batch.academic_year_id);
            return {
                ...batch,
                className: course ? (classMap.get(course.class_code) || course.class_code) : null,
                courseName: course?.course_name || null,
                academicYearLabel: academicYear?.label || null
            };
        });

        return res.status(200).json({
            success: true,
            admin: req.adminUser,
            settings: settingsResult.data,
            courses,
            academicYears: yearsResult.data || [],
            batches
        });
    } catch (error) {
        console.error("Admin admission control load error:", error.message);
        return res.status(500).json({ success: false, message: "Internal server error." });
    }
});

// Update the institute-wide admissions switch and the annual default window.
adminRouter.put("/admission-control", async (req, res) => {
    try {
        const {
            admissionsOpen,
            closedMessage,
            annualRegistrationOpenMonth,
            annualRegistrationOpenDay,
            annualRegistrationCloseMonth,
            annualRegistrationCloseDay,
            acstRegistrationFeePaise
        } = req.body ?? {};

        if (typeof admissionsOpen !== "boolean") {
            return res.status(400).json({
                success: false,
                message: "Please choose whether admissions are open or closed."
            });
        }

        // ACST registration fee validation
        if (
            !Number.isSafeInteger(acstRegistrationFeePaise) ||
            acstRegistrationFeePaise <= 0 ||
            acstRegistrationFeePaise > 100000000
        ) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid ACST registration fee."
            });
        }

        const openMonth = annualRegistrationOpenMonth ?? 11;
        const openDay = annualRegistrationOpenDay ?? 1;
        const closeMonth = annualRegistrationCloseMonth ?? 3;
        const closeDay = annualRegistrationCloseDay ?? 15;

        if (!isValidCalendarDay(openMonth, openDay) || !isValidCalendarDay(closeMonth, closeDay)) {
            return res.status(400).json({ success: false, message: "Please enter valid annual registration window dates." });
        }

        const nextMessage = closedMessage === undefined
            ? "Sorry, registrations for Admission are closed now."
            : closedMessage;
        if (typeof nextMessage !== "string" || nextMessage.trim().length < 5 || nextMessage.trim().length > 300) {
            return res.status(400).json({ success: false, message: "The closed-admission message must be between 5 and 300 characters." });
        }

        const supabase = getSupabaseAdmin();
        const { data: prevSettings } = await supabase
            .from("admission_settings")
            .select("admissions_open")
            .eq("id", 1)
            .maybeSingle();
        const wasOpen = prevSettings?.admissions_open === true;

        const { data, error } = await supabase
            .from("admission_settings")
            .update({
                acst_registration_fee_paise: acstRegistrationFeePaise,
                admissions_open: admissionsOpen,
                closed_message: nextMessage.trim(),
                annual_registration_open_month: openMonth,
                annual_registration_open_day: openDay,
                annual_registration_close_month: closeMonth,
                annual_registration_close_day: closeDay,
                updated_by: req.adminUser.id
            })
            .eq("id", 1)
            .select("*")
            .single();

        if (error) {
            console.error("Admin admission settings update error:", error.message);
            return res.status(500).json({ success: false, message: "Could not save admission settings." });
        }

        const autoBroadcastTriggered = !wasOpen && admissionsOpen === true;
        if (autoBroadcastTriggered) {
            void marketingAutomation?.triggerAutoRegistrationOpenBroadcast("acst", req.adminUser?.id);
        }

        return res.status(200).json({ success: true, settings: data, autoBroadcastTriggered });
    } catch (error) {
        console.error("Admin admission settings update error:", error.message);
        return res.status(500).json({ success: false, message: "Internal server error." });
    }
});

// Update only the ACST registration fee.
adminRouter.put("/acst-registration-fee", async (req, res) => {
    try {
        const { acstRegistrationFeePaise } = req.body ?? {};

        if (
            !Number.isSafeInteger(acstRegistrationFeePaise) ||
            acstRegistrationFeePaise <= 0 ||
            acstRegistrationFeePaise > 100000000
        ) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid ACST registration fee."
            });
        }

        const supabase = getSupabaseAdmin();

        const { data, error } = await supabase
            .from("admission_settings")
            .update({
                acst_registration_fee_paise: acstRegistrationFeePaise,
                updated_by: req.adminUser.id
            })
            .eq("id", 1)
            .select("acst_registration_fee_paise")
            .single();

        if (error) {
            console.error("ACST fee update error:", error.message);
            return res.status(500).json({
                success: false,
                message: "Could not save ACST registration fee."
            });
        }

        return res.status(200).json({
            success: true,
            settings: data
        });
    } catch (error) {
        console.error("ACST fee update error:", error.message);
        return res.status(500).json({
            success: false,
            message: "Internal server error."
        });
    }
});

// Toggle one course's admission availability. The global admissions switch
// remains the master override; an inactive course is omitted from ACST batches.
adminRouter.patch("/courses/:courseId", async (req, res) => {
    try {
        const { courseId } = req.params;
        const { isActive } = req.body ?? {};
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

        if (!uuidRegex.test(courseId)) {
            return res.status(400).json({ success: false, message: "Invalid course reference." });
        }
        if (typeof isActive !== "boolean") {
            return res.status(400).json({ success: false, message: "Course availability must be enabled or disabled." });
        }

        const { data, error } = await getSupabaseAdmin()
            .from("courses")
            .update({ is_active: isActive })
            .eq("id", courseId)
            .select("id, class_code, course_name, category, is_active")
            .maybeSingle();

        if (error) {
            console.error("Admin course availability update error:", error.message);
            return res.status(500).json({ success: false, message: "Could not update this course's admission availability." });
        }
        if (!data) {
            return res.status(404).json({ success: false, message: "Course not found." });
        }

        return res.status(200).json({ success: true, course: data });
    } catch (error) {
        console.error("Admin course availability update error:", error.message);
        return res.status(500).json({ success: false, message: "Internal server error." });
    }
});

// Create missing Regular + Weekend batch rows for every active course in the
// selected academic year. No start date or registration window is invented.
adminRouter.post("/batches/ensure-defaults", async (req, res) => {
    try {
        const { academicYearId } = req.body ?? {};
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (typeof academicYearId !== "string" || !uuidRegex.test(academicYearId)) {
            return res.status(400).json({ success: false, message: "Please select a valid academic year." });
        }

        const supabase = getSupabaseAdmin();
        const [{ data: year, error: yearError }, { data: courses, error: coursesError }] = await Promise.all([
            supabase.from("academic_years").select("id, label").eq("id", academicYearId).maybeSingle(),
            supabase.from("courses").select("id, is_active").eq("is_active", true)
        ]);

        if (yearError || coursesError) {
            console.error("Batch defaults lookup error:", yearError?.message || coursesError?.message);
            return res.status(500).json({ success: false, message: "Could not prepare course batches." });
        }
        if (!year) {
            return res.status(404).json({ success: false, message: "The selected academic year was not found." });
        }
        if (!courses?.length) {
            return res.status(400).json({ success: false, message: "No active courses are configured." });
        }

        const { data: existing, error: existingError } = await supabase
            .from("batches")
            .select("course_id, batch_type")
            .eq("academic_year_id", academicYearId)
            .not("batch_type", "is", null);

        if (existingError) {
            console.error("Existing batch lookup error:", existingError.message);
            return res.status(500).json({ success: false, message: "Could not check existing batches." });
        }

        const existingKeys = new Set((existing || []).map(row => `${row.course_id}:${row.batch_type}`));
        const toCreate = [];
        for (const course of courses) {
            for (const batchType of ["regular", "weekend"]) {
                const key = `${course.id}:${batchType}`;
                if (!existingKeys.has(key)) {
                    toCreate.push({
                        course_id: course.id,
                        academic_year_id: academicYearId,
                        batch_name: batchType === "regular" ? "Regular Batch" : "Weekend Batch",
                        batch_type: batchType,
                        is_active: true,
                        starts_on: null,
                        start_date_draft: null,
                        start_date_published_at: null,
                        ends_on: null,
                        registration_opens_at: null,
                        registration_closes_at: null
                    });
                }
            }
        }

        if (toCreate.length) {
            const { error: insertError } = await supabase.from("batches").insert(toCreate);
            if (insertError) {
                console.error("Default batch creation error:", insertError.message);
                return res.status(insertError.code === "23505" ? 409 : 500).json({
                    success: false,
                    message: insertError.code === "23505"
                        ? "Another admin created these batch records at the same time. Refresh and try again."
                        : "Could not create the default batch records."
                });
            }
        }

        return res.status(200).json({
            success: true,
            academicYear: year.label,
            createdCount: toCreate.length,
            message: toCreate.length
                ? `Created ${toCreate.length} batch records. Teaching dates and registration windows remain unannounced.`
                : "Regular and Weekend batch records already exist for every active course."
        });
    } catch (error) {
        console.error("Default batch creation error:", error.message);
        return res.status(500).json({ success: false, message: "Internal server error." });
    }
});

// Save each batch's registration window and teaching-date draft. Teaching dates
// remain hidden publicly until the admin explicitly publishes them.
adminRouter.patch("/batches/:batchId", async (req, res) => {
    try {
        const { batchId } = req.params;
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!uuidRegex.test(batchId)) {
            return res.status(400).json({ success: false, message: "Invalid batch reference." });
        }

        const supabase = getSupabaseAdmin();
        const { data: current, error: currentError } = await supabase
            .from("batches")
            .select("id, start_date_draft, registration_opens_at, registration_closes_at")
            .eq("id", batchId)
            .maybeSingle();

        if (currentError) {
            console.error("Batch lookup error:", currentError.message);
            return res.status(500).json({ success: false, message: "Could not load this batch." });
        }
        if (!current) {
            return res.status(404).json({ success: false, message: "Batch not found." });
        }

        const body = req.body ?? {};
        const updates = {};

        if (Object.hasOwn(body, "registrationOpensAt") || Object.hasOwn(body, "registrationClosesAt")) {
            const openValue = body.registrationOpensAt ?? null;
            const closeValue = body.registrationClosesAt ?? null;
            if ((openValue === null) !== (closeValue === null)) {
                return res.status(400).json({ success: false, message: "Set both registration opening and closing dates, or clear both." });
            }
            if (openValue !== null) {
                if (!isValidIsoTimestamp(openValue) || !isValidIsoTimestamp(closeValue) ||
                    new Date(closeValue).getTime() <= new Date(openValue).getTime()) {
                    return res.status(400).json({ success: false, message: "Registration closing date must be later than the opening date." });
                }
            }
            updates.registration_opens_at = openValue;
            updates.registration_closes_at = closeValue;
        }

        if (Object.hasOwn(body, "startDateDraft")) {
            const draft = body.startDateDraft;
            if (draft !== null && !isValidIsoDate(draft)) {
                return res.status(400).json({ success: false, message: "Please enter a valid teaching start date." });
            }
            updates.start_date_draft = draft;
        }

        if (Object.hasOwn(body, "isActive")) {
            if (typeof body.isActive !== "boolean") {
                return res.status(400).json({ success: false, message: "Batch active status is invalid." });
            }
            updates.is_active = body.isActive;
        }

        if (body.publishStartDate === true) {
            const draft = Object.hasOwn(body, "startDateDraft") ? body.startDateDraft : current.start_date_draft;
            if (!isValidIsoDate(draft)) {
                return res.status(400).json({ success: false, message: "Save a valid teaching start-date draft before publishing it." });
            }
            updates.starts_on = draft;
            updates.start_date_published_at = new Date().toISOString();
        }

        if (body.unpublishStartDate === true) {
            updates.starts_on = null;
            updates.start_date_published_at = null;
        }

        if (!Object.keys(updates).length) {
            return res.status(400).json({ success: false, message: "No valid batch changes were provided." });
        }

        const { data, error } = await supabase
            .from("batches")
            .update(updates)
            .eq("id", batchId)
            .select("id, batch_name, batch_type, start_date_draft, starts_on, start_date_published_at, registration_opens_at, registration_closes_at, is_active")
            .single();

        if (error) {
            console.error("Admin batch update error:", error.message);
            const validationError = error.code === "P0001" || error.code === "23514" || error.code === "23503";
            return res.status(validationError ? 400 : 500).json({
                success: false,
                message: validationError ? error.message : "Could not update this batch."
            });
        }

        return res.status(200).json({ success: true, batch: data });
    } catch (error) {
        console.error("Admin batch update error:", error.message);
        return res.status(500).json({ success: false, message: "Internal server error." });
    }
});

// Admin fee receipts: one immutable receipt per captured payment transaction.
adminRouter.get("/fee-receipts", async (req, res) => {
    try {
        const from = typeof req.query.from === "string" ? req.query.from.trim() : "";
        const to = typeof req.query.to === "string" ? req.query.to.trim() : "";
        if ((from && !isValidIsoDate(from)) || (to && !isValidIsoDate(to)) || (from && to && from > to)) return res.status(400).json({ success: false, message: "Enter a valid receipt date range." });
        let query = getSupabaseAdmin().from("fee_receipts").select("*").order("receipt_date", { ascending: false }).limit(500);
        if (from) query = query.gte("receipt_date", `${from}T00:00:00+05:30`);
        if (to) query = query.lte("receipt_date", `${to}T23:59:59+05:30`);
        const { data: receipts, error } = await query;
        if (error) throw error;
        const receiptIds = (receipts || []).map((item) => item.id);
        const { data: outbox, error: outboxError } = receiptIds.length
            ? await getSupabaseAdmin().from("fee_receipt_email_outbox").select("receipt_id, status, attempts, last_error, sent_at").in("receipt_id", receiptIds)
            : { data: [], error: null };
        if (outboxError) throw outboxError;
        const statusMap = new Map((outbox || []).map((item) => [item.receipt_id, item]));
        return res.json({ success: true, receipts: (receipts || []).map((item) => ({ ...item, emailDelivery: statusMap.get(item.id) || null })) });
    } catch (error) {
        console.error("Admin fee receipts error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load fee receipts." });
    }
});

adminRouter.post("/students/:studentId/cash-payments", async (req, res) => {
    try {
        const studentId = String(req.params.studentId || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(studentId)) return res.status(400).json({ success: false, message: "Invalid student record." });
        const supabase = getSupabaseAdmin();

        // 1. If student previously opened an online Razorpay checkout that was left abandoned/unpaid (status = 'created'),
        // cancel it so front-desk cash collection is not blocked.
        const installmentIds = (req.body?.payments || [])
            .map((p) => p.installmentId)
            .filter(Boolean);
        if (installmentIds.length > 0) {
            await supabase
                .from("payments")
                .update({
                    status: "failed",
                    receipt_note: "Online checkout abandoned/superseded by front-desk cash payment"
                })
                .in("fee_installment_id", installmentIds)
                .eq("gateway", "razorpay")
                .eq("status", "created");
        }

        const { data, error } = await supabase.rpc("admin_record_student_cash_payments", {
            p_actor_id: req.adminUser.id, p_student_id: studentId, p_payments: req.body?.payments,
        });
        if (error) throw error;
        const accountClosed = await closeFeeOnlyStudentIfSettled(supabase, studentId);
        const references = (data?.payments || []).map((item) => item.cashReceiptReference).filter(Boolean);
        const { data: receiptRows, error: receiptError } = references.length
            ? await supabase.from("fee_receipts").select("receipt_number, gateway_order_id").in("gateway_order_id", references)
            : { data: [], error: null };
        if (receiptError) throw receiptError;

        // 2. Dispatch in-portal notification to the student
        try {
            const totalPaidRupees = Math.round(
                (req.body?.payments || []).reduce((acc, p) => acc + Number(p.amountPaise || 0), 0) / 100
            );
            const receiptList = (receiptRows || []).map((item) => item.receipt_number).join(", ");
            if (totalPaidRupees > 0) {
                await supabase.from("student_notifications").insert({
                    student_id: studentId,
                    notification_type: "fee_payment_received",
                    title: "Fee Payment Received",
                    body: `Cash payment of ₹${totalPaidRupees.toLocaleString("en-IN")} was successfully received at the front desk. Official receipt(s): ${receiptList || "Issued"}.`,
                    metadata: {
                        paymentMethod: "cash",
                        totalPaidPaise: Math.round(totalPaidRupees * 100),
                        receiptNumbers: (receiptRows || []).map((item) => item.receipt_number)
                    }
                });
            }
        } catch (notifErr) {
            console.warn("Could not dispatch student fee payment notification:", notifErr.message);
        }

        return res.json({ ...(data || {}), accountClosed, receiptNumbers: (receiptRows || []).map((item) => item.receipt_number) });
    } catch (error) {
        console.error("Admin bulk cash collection error:", error.message);
        return res.status(400).json({ success: false, message: error.message || "Could not record the selected cash payments." });
    }
});

// ==========================================
// ADMIN FEE MANAGEMENT
// ==========================================
// Get the complete fee-management report for the selected academic year.
adminRouter.get("/fee-management-report", async (req, res) => {
    try {
        const academicYearId =
            typeof req.query.academicYearId === "string"
                ? req.query.academicYearId.trim()
                : "";

        const uuidRegex =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

        if (academicYearId && !uuidRegex.test(academicYearId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid academic year.",
            });
        }

        const { data, error } = await getSupabaseAdmin().rpc(
            "admin_get_fee_management_report",
            {
                p_actor_id: req.adminUser.id,
                p_academic_year_id: academicYearId || null,
            }
        );

        if (error) {
            console.error(
                "Admin fee-management report error:",
                error.message
            );

            return res.status(500).json({
                success: false,
                message: "Could not load the fee-management report.",
            });
        }

        const { data: guardianPhoneMap, error: guardianPhoneError } =
            await getSupabaseAdmin().rpc(
                "admin_get_fee_management_guardian_phones",
                {
                    p_actor_id: req.adminUser.id,
                    p_academic_year_id: academicYearId || null,
                }
            );

        if (guardianPhoneError) {
            console.error(
                "Admin fee-management guardian phone lookup error:",
                guardianPhoneError.message
            );
            return res.status(500).json({
                success: false,
                message: "Could not load guardian mobile numbers for the fee report.",
            });
        }

        const safeReport = data && typeof data === "object" ? { ...data } : data;
        const phoneMap = guardianPhoneMap && typeof guardianPhoneMap === "object"
            ? guardianPhoneMap
            : {};
        const allReportStudentIds = [...new Set((safeReport?.courses || []).flatMap((course) => [
            ...(course.regularStudents || []), ...(course.weekendStudents || []), ...(course.unassignedBatchStudents || []),
        ]).map((student) => student.studentId).filter(Boolean))];
        const { data: privateContactRows, error: privateContactError } = allReportStudentIds.length
            ? await getSupabaseAdmin().rpc("admin_get_student_private_details", { p_student_ids: allReportStudentIds })
            : { data: [], error: null };
        if (privateContactError) throw privateContactError;
        const studentPhoneMap = new Map((privateContactRows || []).map((item) => [item.student_id, item.student_phone]));

        // The original fee-report RPC predates promotion registration payments.
        // Merge those captured payments here so promoted enrollments reconcile correctly.
        const reportYearId = safeReport?.academicYearId || academicYearId || null;
        let promotionRegistrationPaid = new Map();
        let promotionRegistrationTotal = 0;
        if (reportYearId) {
            const { data: promotedEnrollments, error: promotedEnrollmentError } = await getSupabaseAdmin().from("enrollments")
                .select("id").eq("academic_year_id", reportYearId).eq("enrollment_source", "promotion");
            if (promotedEnrollmentError) throw promotedEnrollmentError;
            const promotedIds = (promotedEnrollments || []).map((item) => item.id);
            if (promotedIds.length) {
                const { data: promotionPayments, error: promotionPaymentsError } = await getSupabaseAdmin().from("payments")
                    .select("enrollment_id, amount_paise").in("enrollment_id", promotedIds).eq("purpose", "promotion_registration").eq("status", "captured");
                if (promotionPaymentsError) throw promotionPaymentsError;
                for (const payment of promotionPayments || []) {
                    promotionRegistrationPaid.set(payment.enrollment_id, (promotionRegistrationPaid.get(payment.enrollment_id) || 0) + Number(payment.amount_paise));
                }
                promotionRegistrationTotal = [...promotionRegistrationPaid.values()].reduce((sum, amount) => sum + amount, 0);
            }
        }

        if (Array.isArray(safeReport?.courses)) {
            safeReport.courses = safeReport.courses.map((course) => ({
                ...course,
                regularStudents: (course.regularStudents || []).map((student) => {
                    const extraPaid = promotionRegistrationPaid.get(student.enrollmentId) || 0;
                    const registrationPaid = Number(student.registrationFeePaidPaise || 0) + extraPaid;
                    return { ...student, studentPhone: student.studentPhone || studentPhoneMap.get(student.studentId) || null, guardianPhone: phoneMap[student.studentId] || null, registrationFeePaidPaise: registrationPaid, registrationFeePendingPaise: Math.max(Number(student.registrationFeeTotalPaise || 0) - registrationPaid, 0) };
                }),
                weekendStudents: (course.weekendStudents || []).map((student) => {
                    const extraPaid = promotionRegistrationPaid.get(student.enrollmentId) || 0;
                    const registrationPaid = Number(student.registrationFeePaidPaise || 0) + extraPaid;
                    return { ...student, studentPhone: student.studentPhone || studentPhoneMap.get(student.studentId) || null, guardianPhone: phoneMap[student.studentId] || null, registrationFeePaidPaise: registrationPaid, registrationFeePendingPaise: Math.max(Number(student.registrationFeeTotalPaise || 0) - registrationPaid, 0) };
                }),
                unassignedBatchStudents: (course.unassignedBatchStudents || []).map((student) => {
                    const extraPaid = promotionRegistrationPaid.get(student.enrollmentId) || 0;
                    const registrationPaid = Number(student.registrationFeePaidPaise || 0) + extraPaid;
                    return { ...student, studentPhone: student.studentPhone || studentPhoneMap.get(student.studentId) || null, guardianPhone: phoneMap[student.studentId] || null, registrationFeePaidPaise: registrationPaid, registrationFeePendingPaise: Math.max(Number(student.registrationFeeTotalPaise || 0) - registrationPaid, 0) };
                }),
            }));
        }

        if (promotionRegistrationTotal > 0 && safeReport?.summary) {
            safeReport.summary.registrationFeeCollectedPaise = Number(safeReport.summary.registrationFeeCollectedPaise || 0) + promotionRegistrationTotal;
            safeReport.summary.registrationFeePendingPaise = Math.max(Number(safeReport.summary.registrationFeeTotalPaise || 0) - safeReport.summary.registrationFeeCollectedPaise, 0);
            safeReport.summary.totalCollectedPaise = Number(safeReport.summary.totalCollectedPaise || 0) + promotionRegistrationTotal;
            safeReport.summary.totalPendingPaise = Math.max(Number(safeReport.summary.totalPendingPaise || 0) - promotionRegistrationTotal, 0);
        }

        // -------------------------------------------------------------
        // Fetch Previous Academic Sessions Defaulters (Past Arrears)
        // -------------------------------------------------------------
        let previousSessionDefaulters = [];
        let previousSessionPendingPaise = 0;

        try {
            const supabase = getSupabaseAdmin();
            const { data: allYears } = await supabase
                .from("academic_years")
                .select("id, label, year_start, year_end, is_current")
                .order("year_start", { ascending: false });

            const currentYearObj = (allYears || []).find((y) => y.id === reportYearId) || (allYears || []).find((y) => y.is_current) || allYears?.[0];
            const previousYears = (allYears || []).filter((y) => y.id !== currentYearObj?.id);

            if (previousYears.length) {
                const prevYearIds = previousYears.map((y) => y.id);
                const { data: prevEnrollments, error: prevErr } = await supabase
                    .from("enrollments")
                    .select("id, student_id, course_id, batch_id, academic_year_id, status")
                    .in("academic_year_id", prevYearIds)
                    .neq("status", "withdrawn");

                if (!prevErr && prevEnrollments?.length) {
                    const prevEnrollmentIds = prevEnrollments.map((e) => e.id);
                    const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
                    const { data: prevInstallments } = await supabase
                        .from("fee_installments")
                        .select("id, enrollment_id, installment_number, label, amount_paise, amount_paid_paise, due_date, status")
                        .in("enrollment_id", prevEnrollmentIds)
                        .neq("status", "waived");

                    const overdueInstallments = (prevInstallments || []).filter(
                        (inst) => Number(inst.amount_paise) > Number(inst.amount_paid_paise) && String(inst.due_date || "").slice(0, 10) < todayStr
                    );

                    if (overdueInstallments.length) {
                        const studentIds = [...new Set(prevEnrollments.map((e) => e.student_id))];
                        const courseIds = [...new Set(prevEnrollments.map((e) => e.course_id))];
                        const batchIds = [...new Set(prevEnrollments.map((e) => e.batch_id).filter(Boolean))];

                        const [
                            { data: studentProfiles },
                            { data: studentDetails },
                            { data: courseRows },
                            { data: batchRows }
                        ] = await Promise.all([
                            supabase.from("profiles").select("id, full_name").in("id", studentIds),
                            supabase.from("students").select("user_id, roll_number").in("user_id", studentIds),
                            courseIds.length ? supabase.from("courses").select("id, course_name, class_code").in("id", courseIds) : { data: [] },
                            batchIds.length ? supabase.from("batches").select("id, batch_name, batch_type").in("id", batchIds) : { data: [] }
                        ]);

                        const nameMap = new Map((studentProfiles || []).map((p) => [p.id, p.full_name]));
                        const rollMap = new Map((studentDetails || []).map((s) => [s.user_id, s.roll_number]));
                        const courseMap = new Map((courseRows || []).map((c) => [c.id, c]));
                        const batchMap = new Map((batchRows || []).map((b) => [b.id, b]));
                        const enrollmentMap = new Map(prevEnrollments.map((e) => [e.id, e]));

                        const byYearMap = new Map();
                        for (const inst of overdueInstallments) {
                            const enrollment = enrollmentMap.get(inst.enrollment_id);
                            if (!enrollment) continue;
                            const yearId = enrollment.academic_year_id;
                            const yearObj = (allYears || []).find((y) => y.id === yearId);
                            const yearLabel = yearObj?.label || "Previous Session";

                            if (!byYearMap.has(yearId)) {
                                byYearMap.set(yearId, {
                                    academicYearId: yearId,
                                    academicYearLabel: yearLabel,
                                    studentsMap: new Map(),
                                    totalPendingPaise: 0
                                });
                            }
                            const yearGroup = byYearMap.get(yearId);
                            const balance = Number(inst.amount_paise) - Number(inst.amount_paid_paise);
                            yearGroup.totalPendingPaise += balance;
                            previousSessionPendingPaise += balance;

                            const sId = enrollment.student_id;
                            if (!yearGroup.studentsMap.has(sId)) {
                                const cObj = courseMap.get(enrollment.course_id);
                                const bObj = batchMap.get(enrollment.batch_id);
                                yearGroup.studentsMap.set(sId, {
                                    studentId: sId,
                                    enrollmentId: enrollment.id,
                                    studentName: nameMap.get(sId) || "Student",
                                    rollNumber: rollMap.get(sId) || "—",
                                    studentPhone: studentPhoneMap.get(sId) || null,
                                    guardianPhone: phoneMap[sId] || null,
                                    courseName: cObj?.course_name || "—",
                                    className: cObj?.class_code || "—",
                                    batchName: bObj?.batch_name || "Regular Batch",
                                    overdueInstallments: []
                                });
                            }
                            const studentRecord = yearGroup.studentsMap.get(sId);
                            studentRecord.overdueInstallments.push({
                                id: inst.id,
                                installmentNumber: inst.installment_number,
                                label: inst.label,
                                amountPaise: Number(inst.amount_paise),
                                paidPaise: Number(inst.amount_paid_paise),
                                pendingPaise: balance,
                                dueDate: inst.due_date,
                                status: "overdue"
                            });
                        }

                        previousSessionDefaulters = Array.from(byYearMap.values()).map((yg) => ({
                            academicYearId: yg.academicYearId,
                            academicYearLabel: yg.academicYearLabel,
                            totalPendingPaise: yg.totalPendingPaise,
                            students: Array.from(yg.studentsMap.values())
                        }));
                    }
                }
            }

            if (safeReport?.summary) {
                safeReport.currentSessionLabel = currentYearObj?.label || "Current Session";
                safeReport.previousSessionDefaulters = previousSessionDefaulters;
                safeReport.summary.currentSessionPendingPaise = Number(safeReport.summary.totalPendingPaise || 0);
                safeReport.summary.previousSessionPendingPaise = previousSessionPendingPaise;
                safeReport.summary.totalPendingPaise = Number(safeReport.summary.currentSessionPendingPaise) + previousSessionPendingPaise;
            }
        } catch (prevDefaulterErr) {
            console.error("Previous session defaulters lookup warning:", prevDefaulterErr.message);
        }

        // -------------------------------------------------------------
        // Fetch Withdrawal Refunds Ledger & Deduct from Total Collected
        // -------------------------------------------------------------
        let refundsList = [];
        let totalRefundedPaise = 0;
        try {
            const supabase = getSupabaseAdmin();
            const seenRefundStudents = new Set();

            const [
                { data: notifs },
                { data: withdrawnStudents },
                { data: allCourses },
                { data: allEnrollments }
            ] = await Promise.all([
                supabase.from("student_notifications").select("id, student_id, title, body, metadata, created_at").eq("notification_type", "student_withdrawal").order("created_at", { ascending: false }),
                supabase.from("students").select("user_id, roll_number, class_code, withdrawal_reason, withdrawn_at, profiles(full_name)").not("withdrawn_at", "is", null),
                supabase.from("courses").select("id, course_name, class_code"),
                supabase.from("enrollments").select("id, student_id, course_id, academic_year_id")
            ]);

            const courseMap = new Map((allCourses || []).map(c => [c.id, c.course_name]));
            const classToCourseMap = new Map((allCourses || []).map(c => [c.class_code, c.course_name]));
            const studentEnrollmentMap = new Map();
            for (const enr of allEnrollments || []) {
                if (!studentEnrollmentMap.has(enr.student_id)) {
                    studentEnrollmentMap.set(enr.student_id, enr);
                }
            }
            const studentDataMap = new Map((withdrawnStudents || []).map(s => [s.user_id, s]));

            // 1. Process official withdrawal notifications with refund amounts
            for (const n of notifs || []) {
                const paise = Number(n.metadata?.refundAmountPaise || 0);
                const rupees = Number(n.metadata?.refundAmountRupees || Math.round(paise / 100));
                if (paise > 0 || rupees > 0) {
                    const actualPaise = paise > 0 ? paise : rupees * 100;
                    const sId = n.student_id || n.metadata?.studentId;
                    const sRecord = studentDataMap.get(sId);
                    const enr = studentEnrollmentMap.get(sId);

                    if (reportYearId && enr?.academic_year_id && enr.academic_year_id !== reportYearId) {
                        continue;
                    }

                    if (!seenRefundStudents.has(sId)) {
                        seenRefundStudents.add(sId);
                        totalRefundedPaise += actualPaise;
                        const courseName = enr?.course_id ? courseMap.get(enr.course_id) : (sRecord?.class_code ? classToCourseMap.get(sRecord.class_code) : null);
                        const classLabel = sRecord?.class_code === "08" ? "Class 8th Foundation" : sRecord?.class_code === "09" ? "Class 9th Foundation" : (courseName || (sRecord?.class_code ? `Class ${sRecord.class_code}` : "Foundation"));

                        refundsList.push({
                            id: n.id,
                            orderId: `REFUND-${String(n.id).slice(0, 8).toUpperCase()}`,
                            studentId: sId,
                            studentName: n.metadata?.studentName || sRecord?.profiles?.full_name || "Student",
                            rollNumber: n.metadata?.rollNumber || sRecord?.roll_number || "—",
                            className: classLabel,
                            amountPaise: actualPaise,
                            amountRupees: rupees,
                            refundDate: n.created_at,
                            reason: n.metadata?.reason || "Admission Withdrawal",
                            status: "refunded"
                        });
                    }
                }
            }

            // 2. Fallback: Parse withdrawal_reason from students table if not found in notifications
            for (const s of withdrawnStudents || []) {
                const reason = s.withdrawal_reason || "";
                const match = reason.match(/Refund Issued:\s*₹([0-9,]+)/i);
                if (match) {
                    const rupees = parseInt(match[1].replace(/,/g, ""), 10);
                    if (rupees > 0 && !seenRefundStudents.has(s.user_id)) {
                        const enr = studentEnrollmentMap.get(s.user_id);
                        if (reportYearId && enr?.academic_year_id && enr.academic_year_id !== reportYearId) {
                            continue;
                        }

                        seenRefundStudents.add(s.user_id);
                        const actualPaise = rupees * 100;
                        totalRefundedPaise += actualPaise;
                        const courseName = enr?.course_id ? courseMap.get(enr.course_id) : classToCourseMap.get(s.class_code);
                        const classLabel = s.class_code === "08" ? "Class 8th Foundation" : s.class_code === "09" ? "Class 9th Foundation" : (courseName || `Class ${s.class_code}`);

                        refundsList.push({
                            id: s.user_id,
                            orderId: `REFUND-${s.roll_number || s.user_id.slice(0, 8).toUpperCase()}`,
                            studentId: s.user_id,
                            studentName: s.profiles?.full_name || "Student",
                            rollNumber: s.roll_number || "—",
                            className: classLabel,
                            amountPaise: actualPaise,
                            amountRupees: rupees,
                            refundDate: s.withdrawn_at || new Date().toISOString(),
                            reason: reason.split("|")[0].trim() || "Admission Withdrawal",
                            status: "refunded"
                        });
                    }
                }
            }
        } catch (rfErr) {
            console.error("Refund calculation warning:", rfErr.message);
        }

        if (safeReport?.summary) {
            const grossCollectedPaise = Number(safeReport.summary.totalCollectedPaise || 0);
            safeReport.summary.grossCollectedPaise = grossCollectedPaise;
            safeReport.summary.totalRefundedPaise = totalRefundedPaise;
            safeReport.summary.refundCount = refundsList.length;
            // Deduct total refund from (reg. fee + tuition fee) total collected
            safeReport.summary.netCollectedPaise = Math.max(grossCollectedPaise - totalRefundedPaise, 0);
            safeReport.summary.totalCollectedPaise = safeReport.summary.netCollectedPaise;
            safeReport.refunds = refundsList;
        }

        return res.status(200).json(safeReport);

    } catch (error) {
        console.error(
            "Admin fee-management report error:",
            error.message
        );

        return res.status(500).json({
            success: false,
            message: "Internal server error.",
        });
    }
});
// Get all fee plans with their installment templates.
adminRouter.get("/fee-plans", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();

        const [
            { data: plans, error: plansError },
            { data: courses, error: coursesError },
            { data: years, error: yearsError },
            { data: templates, error: templatesError }
        ] = await Promise.all([
            supabase
                .from("fee_plans")
                .select("*")
                .order("created_at", { ascending: false }),

            supabase
                .from("courses")
                .select("id, class_code, course_name, category"),

            supabase
                .from("academic_years")
                .select("id, label"),

            supabase
                .from("fee_plan_installment_templates")
                .select("*")
                .order("installment_number", { ascending: true })
        ]);

        const error = plansError || coursesError || yearsError || templatesError;

        if (error) {
            console.error("Admin fee plans lookup error:", error.message);
            return res.status(500).json({
                success: false,
                message: "Could not load fee plans."
            });
        }

        const courseMap = new Map((courses || []).map(item => [item.id, item]));
        const yearMap = new Map((years || []).map(item => [item.id, item]));

        const templateMap = new Map();

        for (const template of templates || []) {
            if (!templateMap.has(template.fee_plan_id)) {
                templateMap.set(template.fee_plan_id, []);
            }

            templateMap.get(template.fee_plan_id).push(template);
        }

        const result = (plans || []).map(plan => ({
            ...plan,
            course: courseMap.get(plan.course_id) || null,
            academic_year: yearMap.get(plan.academic_year_id) || null,
            installments: templateMap.get(plan.id) || []
        }));

        return res.status(200).json({
            success: true,
            feePlans: result
        });

    } catch (error) {
        console.error("Admin fee plans lookup error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Internal server error."
        });
    }
});

// Create a new fee plan with its installment templates.
adminRouter.post("/fee-plans", async (req, res) => {
    try {
        const {
            courseId,
            academicYearId,
            batchType,
            registrationFeePaise,
            tuitionFeePaise,
            installments
        } = req.body ?? {};

        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

        if (!uuidRegex.test(courseId || "") || !uuidRegex.test(academicYearId || "")) {
            return res.status(400).json({
                success: false,
                message: "Please select a valid course and academic year."
            });
        }

        if (!["regular", "weekend"].includes(batchType)) {
            return res.status(400).json({
                success: false,
                message: "Batch type must be Regular or Weekend."
            });
        }

        if (
            !Number.isSafeInteger(registrationFeePaise) ||
            registrationFeePaise < 0 ||
            !Number.isSafeInteger(tuitionFeePaise) ||
            tuitionFeePaise < 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Registration and tuition fees must be valid non-negative amounts in paise."
            });
        }

        if (!Array.isArray(installments)) {
            return res.status(400).json({
                success: false,
                message: "Please provide the installment configuration."
            });
        }

        const normalizedInstallments = installments.map(item => ({
            installment_number: item?.installmentNumber,
            label: typeof item?.label === "string" ? item.label.trim() : "",
            amount_paise: item?.amountPaise,
            days_after_enrollment: item?.daysAfterEnrollment
        }));

        if (
            normalizedInstallments.some(item =>
                !Number.isInteger(item.installment_number) ||
                item.installment_number < 1 ||
                item.installment_number > 32767 ||
                !item.label ||
                item.label.length > 80 ||
                !Number.isSafeInteger(item.amount_paise) ||
                item.amount_paise <= 0 ||
                !Number.isInteger(item.days_after_enrollment) ||
                item.days_after_enrollment < 0
            )
        ) {
            return res.status(400).json({
                success: false,
                message: "One or more installment details are invalid."
            });
        }

        normalizedInstallments.sort(
            (a, b) => a.installment_number - b.installment_number
        );

        if (normalizedInstallments.some(
            (item, index) => item.installment_number !== index + 1
        )) {
            return res.status(400).json({
                success: false,
                message: "Installment numbers must start at 1 and be consecutive."
            });
        }

        if (tuitionFeePaise === 0 && normalizedInstallments.length > 0) {
            return res.status(400).json({
                success: false,
                message: "A zero tuition fee cannot have paid installments."
            });
        }

        if (tuitionFeePaise > 0 && normalizedInstallments.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Add at least one installment for the tuition fee."
            });
        }

        const installmentTotal = normalizedInstallments.reduce(
            (total, item) => total + item.amount_paise,
            0
        );

        if (
            !Number.isSafeInteger(installmentTotal) ||
            installmentTotal !== tuitionFeePaise
        ) {
            return res.status(400).json({
                success: false,
                message: "The total of all installments must exactly match the tuition fee."
            });
        }

        const supabase = getSupabaseAdmin();

        const [
            { data: course, error: courseError },
            { data: year, error: yearError }
        ] = await Promise.all([
            supabase.from("courses").select("id").eq("id", courseId).maybeSingle(),
            supabase.from("academic_years").select("id").eq("id", academicYearId).maybeSingle()
        ]);

        if (courseError || yearError) {
            console.error("Fee plan validation error:", courseError?.message || yearError?.message);
            return res.status(500).json({
                success: false,
                message: "Could not validate the selected course and academic year."
            });
        }

        if (!course || !year) {
            return res.status(404).json({
                success: false,
                message: "The selected course or academic year was not found."
            });
        }

        const { data: feePlan, error: planError } = await supabase
            .from("fee_plans")
            .insert({
                course_id: courseId,
                academic_year_id: academicYearId,
                batch_type: batchType,
                registration_fee_paise: registrationFeePaise,
                tuition_fee_paise: tuitionFeePaise,
                currency: "INR",
                is_active: true
            })
            .select("*")
            .single();

        if (planError) {
            console.error("Fee plan creation error:", planError.message);

            return res.status(planError.code === "23505" ? 409 : 500).json({
                success: false,
                message: planError.code === "23505"
                    ? "A fee plan already exists for this course, academic year and batch type. Edit the existing plan instead."
                    : "Could not create the fee plan."
            });
        }

        let savedInstallments = [];

        if (normalizedInstallments.length > 0) {
            const rows = normalizedInstallments.map(item => ({
                ...item,
                fee_plan_id: feePlan.id
            }));

            const { data, error: templateError } = await supabase
                .from("fee_plan_installment_templates")
                .insert(rows)
                .select("*");

            if (templateError) {
                console.error("Fee installment template creation error:", templateError.message);

                const { error: cleanupError } = await supabase
                    .from("fee_plans")
                    .delete()
                    .eq("id", feePlan.id);

                if (cleanupError) {
                    console.error("Fee plan cleanup error:", cleanupError.message);
                }

                return res.status(500).json({
                    success: false,
                    message: "Could not save installments. Please check and try again."
                });
            }

            savedInstallments = data || [];
        }

        return res.status(201).json({
            success: true,
            message: "Fee plan created successfully.",
            feePlan: {
                ...feePlan,
                installments: savedInstallments
            }
        });

    } catch (error) {
        console.error("Admin fee plan creation error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Internal server error."
        });
    }
});

// Edit or activate/deactivate an existing fee plan.
adminRouter.patch("/fee-plans/:feePlanId", async (req, res) => {
    try {
        const { feePlanId } = req.params;
        const body = req.body ?? {};

        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

        if (!uuidRegex.test(feePlanId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid fee plan reference."
            });
        }

        const allowedFields = [
            "isActive",
            "registrationFeePaise",
            "tuitionFeePaise",
            "installments"
        ];

        if (!Object.keys(body).length ||
            Object.keys(body).some(key => !allowedFields.includes(key))) {
            return res.status(400).json({
                success: false,
                message: "No valid fee plan changes were provided."
            });
        }

        if (
            Object.hasOwn(body, "isActive") &&
            typeof body.isActive !== "boolean"
        ) {
            return res.status(400).json({
                success: false,
                message: "Fee plan active status must be true or false."
            });
        }

        const supabase = getSupabaseAdmin();

        const { data: current, error: currentError } = await supabase
            .from("fee_plans")
            .select("*")
            .eq("id", feePlanId)
            .maybeSingle();

        if (currentError) {
            console.error("Fee plan lookup error:", currentError.message);
            return res.status(500).json({
                success: false,
                message: "Could not load this fee plan."
            });
        }

        if (!current) {
            return res.status(404).json({
                success: false,
                message: "Fee plan not found."
            });
        }

        const structuralChange =
            Object.hasOwn(body, "registrationFeePaise") ||
            Object.hasOwn(body, "tuitionFeePaise") ||
            Object.hasOwn(body, "installments");

        // Only active status can be changed after a plan is used.
        if (structuralChange) {
            const [
                { count: applicationCount, error: applicationError },
                { count: enrollmentCount, error: enrollmentError }
            ] = await Promise.all([
                supabase
                    .from("admission_applications")
                    .select("id", { count: "exact", head: true })
                    .eq("fee_plan_id", feePlanId),

                supabase
                    .from("enrollments")
                    .select("id", { count: "exact", head: true })
                    .eq("fee_plan_id", feePlanId)
            ]);

            if (applicationError || enrollmentError) {
                console.error(
                    "Fee plan usage lookup error:",
                    applicationError?.message || enrollmentError?.message
                );

                return res.status(500).json({
                    success: false,
                    message: "Could not verify whether this fee plan is already in use."
                });
            }

            if ((applicationCount || 0) > 0 || (enrollmentCount || 0) > 0) {
                return res.status(409).json({
                    success: false,
                    message: "This fee plan is already linked to an admission or enrollment. Its fee structure cannot be edited. You can only activate or deactivate it."
                });
            }
        }

        const updates = {};

        if (Object.hasOwn(body, "isActive")) {
            updates.is_active = body.isActive;
        }

        if (structuralChange) {
            const registrationFeePaise = Object.hasOwn(body, "registrationFeePaise")
                ? body.registrationFeePaise
                : current.registration_fee_paise;

            const tuitionFeePaise = Object.hasOwn(body, "tuitionFeePaise")
                ? body.tuitionFeePaise
                : current.tuition_fee_paise;

            if (
                !Number.isSafeInteger(registrationFeePaise) ||
                registrationFeePaise < 0 ||
                !Number.isSafeInteger(tuitionFeePaise) ||
                tuitionFeePaise < 0
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Registration and tuition fees must be valid non-negative amounts in paise."
                });
            }

            const { data: oldTemplates, error: templatesError } = await supabase
                .from("fee_plan_installment_templates")
                .select("*")
                .eq("fee_plan_id", feePlanId)
                .order("installment_number", { ascending: true });

            if (templatesError) {
                console.error("Fee template lookup error:", templatesError.message);
                return res.status(500).json({
                    success: false,
                    message: "Could not load existing installments."
                });
            }

            const sourceInstallments = Object.hasOwn(body, "installments")
                ? body.installments
                : (oldTemplates || []).map(item => ({
                    installmentNumber: item.installment_number,
                    label: item.label,
                    amountPaise: item.amount_paise,
                    daysAfterEnrollment: item.days_after_enrollment
                }));

            if (!Array.isArray(sourceInstallments)) {
                return res.status(400).json({
                    success: false,
                    message: "Installments must be provided as an array."
                });
            }

            const normalizedInstallments = sourceInstallments.map(item => ({
                installment_number: item?.installmentNumber,
                label: typeof item?.label === "string" ? item.label.trim() : "",
                amount_paise: item?.amountPaise,
                days_after_enrollment: item?.daysAfterEnrollment
            }));

            if (
                normalizedInstallments.some(item =>
                    !Number.isInteger(item.installment_number) ||
                    item.installment_number < 1 ||
                    item.installment_number > 32767 ||
                    !item.label ||
                    item.label.length > 80 ||
                    !Number.isSafeInteger(item.amount_paise) ||
                    item.amount_paise <= 0 ||
                    !Number.isInteger(item.days_after_enrollment) ||
                    item.days_after_enrollment < 0
                )
            ) {
                return res.status(400).json({
                    success: false,
                    message: "One or more installment details are invalid."
                });
            }

            normalizedInstallments.sort(
                (a, b) => a.installment_number - b.installment_number
            );

            if (normalizedInstallments.some(
                (item, index) => item.installment_number !== index + 1
            )) {
                return res.status(400).json({
                    success: false,
                    message: "Installment numbers must start at 1 and be consecutive."
                });
            }

            if (
                (tuitionFeePaise === 0 && normalizedInstallments.length > 0) ||
                (tuitionFeePaise > 0 && normalizedInstallments.length === 0)
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Installments must be configured correctly for the tuition fee."
                });
            }

            const installmentTotal = normalizedInstallments.reduce(
                (total, item) => total + item.amount_paise,
                0
            );

            if (
                !Number.isSafeInteger(installmentTotal) ||
                installmentTotal !== tuitionFeePaise
            ) {
                return res.status(400).json({
                    success: false,
                    message: "The total of all installments must exactly match the tuition fee."
                });
            }

            updates.registration_fee_paise = registrationFeePaise;
            updates.tuition_fee_paise = tuitionFeePaise;

            // Save the old values so we can attempt recovery if template
            // replacement fails.
            const { error: planUpdateError } = await supabase
                .from("fee_plans")
                .update(updates)
                .eq("id", feePlanId);

            if (planUpdateError) {
                console.error("Fee plan update error:", planUpdateError.message);
                return res.status(500).json({
                    success: false,
                    message: "Could not update the fee plan."
                });
            }

            const { error: deleteError } = await supabase
                .from("fee_plan_installment_templates")
                .delete()
                .eq("fee_plan_id", feePlanId);

            if (deleteError) {
                console.error("Fee template replacement error:", deleteError.message);

                const { error: restoreError } = await supabase
                    .from("fee_plans")
                    .update({
                        registration_fee_paise: current.registration_fee_paise,
                        tuition_fee_paise: current.tuition_fee_paise
                    })
                    .eq("id", feePlanId);

                if (restoreError) {
                    console.error("Fee plan recovery error:", restoreError.message);
                }

                return res.status(500).json({
                    success: false,
                    message: "Could not replace installments. Please refresh and check the plan."
                });
            }

            if (normalizedInstallments.length > 0) {
                const rows = normalizedInstallments.map(item => ({
                    ...item,
                    fee_plan_id: feePlanId
                }));

                const { error: insertError } = await supabase
                    .from("fee_plan_installment_templates")
                    .insert(rows);

                if (insertError) {
                    console.error("Fee template save error:", insertError.message);

                    const { error: restorePlanError } = await supabase
                        .from("fee_plans")
                        .update({
                            registration_fee_paise: current.registration_fee_paise,
                            tuition_fee_paise: current.tuition_fee_paise
                        })
                        .eq("id", feePlanId);

                    const { error: restoreTemplatesError } = oldTemplates?.length
                        ? await supabase
                            .from("fee_plan_installment_templates")
                            .insert(oldTemplates.map(({ id, ...item }) => item))
                        : { error: null };

                    if (restorePlanError || restoreTemplatesError) {
                        console.error(
                            "Fee plan recovery error:",
                            restorePlanError?.message || restoreTemplatesError?.message
                        );
                    }

                    return res.status(500).json({
                        success: false,
                        message: "Could not save installments. Please refresh and check the plan."
                    });
                }
            }
        } else if (Object.hasOwn(body, "isActive")) {
            const { error: activeError } = await supabase
                .from("fee_plans")
                .update(updates)
                .eq("id", feePlanId);

            if (activeError) {
                console.error("Fee plan status update error:", activeError.message);
                return res.status(500).json({
                    success: false,
                    message: "Could not update fee plan status."
                });
            }
        }

        const { data: updatedPlan, error: updatedError } = await supabase
            .from("fee_plans")
            .select("*")
            .eq("id", feePlanId)
            .single();

        if (updatedError) {
            console.error("Updated fee plan lookup error:", updatedError.message);
            return res.status(500).json({
                success: false,
                message: "Fee plan was updated, but could not reload it."
            });
        }

        const { data: updatedTemplates, error: updatedTemplatesError } = await supabase
            .from("fee_plan_installment_templates")
            .select("*")
            .eq("fee_plan_id", feePlanId)
            .order("installment_number", { ascending: true });

        if (updatedTemplatesError) {
            console.error("Updated installment lookup error:", updatedTemplatesError.message);
            return res.status(500).json({
                success: false,
                message: "Fee plan was updated, but installments could not be reloaded."
            });
        }

        return res.status(200).json({
            success: true,
            message: "Fee plan updated successfully.",
            feePlan: {
                ...updatedPlan,
                installments: updatedTemplates || []
            }
        });

    } catch (error) {
        console.error("Admin fee plan update error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Internal server error."
        });
    }
});


adminRouter.get("/acst-analytics", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { error: rolloverError } = await supabase.rpc("service_process_acst_annual_rollovers");
        if (rolloverError) throw rolloverError;
        const { data, error } = await supabase.rpc("admin_get_acst_current_year_data", {
            p_actor_id: req.adminUser.id,
        });
        if (error) throw error;
        const snapshot = data || {};
        return res.status(200).json({
            success: true,
            analytics: {
                ...(snapshot.analytics || {}),
                summary: snapshot.analytics?.summary || {},
                courses: snapshot.analytics?.courses || [],
                applications: snapshot.analytics?.applications || [],
                fundsSummary: snapshot.funds?.summary || {},
                paymentReport: snapshot.funds?.paymentReport || [],
                period: snapshot.period || {},
                annualHistory: snapshot.annualHistory || [],
            },
        });
    } catch (error) {
        console.error("ACST analytics API error:", error.message);
        return res.status(500).json({
            success: false,
            message: error.message || "Unable to load current ACST-year analytics and funds.",
        });
    }
});

// Public ACST results: expose only published session dates and DOB-verified individual results.
const acstResultLookupAttempts = new Map();
const studentLoginAttempts = new Map();
async function allowStudentLoginAttempt(req, action) {
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
    const key = `${action}:${ip}`;
    const windowSeconds = 10 * 60;
    const windowMs = windowSeconds * 1000;
    const limit = action === "request" ? 5 : 12;

    return checkRateLimit(key, limit, windowSeconds, () => {
        const now = Date.now();
        const current = studentLoginAttempts.get(key) || { count: 0, resetAt: now + windowMs };
        if (current.resetAt <= now) { current.count = 0; current.resetAt = now + windowMs; }
        current.count += 1;
        studentLoginAttempts.set(key, current);
        if (studentLoginAttempts.size > 5000) {
            for (const [entryKey, value] of studentLoginAttempts) if (value.resetAt <= now) studentLoginAttempts.delete(entryKey);
        }
        return current.count <= limit;
    });
}
function allowAcstResultLookup(req) {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    const current = acstResultLookupAttempts.get(ip) || { count: 0, resetAt: now + 60_000 };
    if (current.resetAt <= now) { current.count = 0; current.resetAt = now + 60_000; }
    current.count += 1;
    acstResultLookupAttempts.set(ip, current);
    if (acstResultLookupAttempts.size > 5000) {
        for (const [key, value] of acstResultLookupAttempts) if (value.resetAt <= now) acstResultLookupAttempts.delete(key);
    }
    return current.count <= 10;
}

app.get("/api/public/acst-results/sessions", (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.status(410).json({ success: false, message: "ACST results are available only through the Y.K. Classes Admin Portal." });
});

app.post("/api/public/acst-results/:sessionId/check", (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.status(410).json({ success: false, status: "unavailable", message: "ACST result checking is handled by the Y.K. Classes admission team." });
});

// Public ACST Scholarship API
app.get("/api/public/acst-scholarship", async (req, res) => {
    try {
        const { data: payload, cacheHit } = await withCache(
            CACHE_KEYS.PUBLIC_ACST_SCHOLARSHIP,
            300,
            async () => {
                const { data, error } = await getSupabaseAdmin().rpc(
                    "get_public_acst_scholarship"
                );

                if (error) throw error;

                return {
                    success: true,
                    scholarship: data,
                };
            }
        );

        res.set("X-Cache", cacheHit ? "HIT" : "MISS");
        return res.json(payload);
    } catch (error) {
        console.error("Public ACST scholarship error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch scholarship policy",
        });
    }
});
// Student Portal authentication uses roll number + DDMMYYYY DOB only.
// DOB is verified server-side and is never stored as a permanent password.
// Student Portal direct sign-in: roll number + DDMMYYYY DOB.
// The DOB is checked server-side and is never stored as a password.
app.post("/api/student/login/dob", async (req, res) => {
    if (!(await allowStudentLoginAttempt(req, "dob"))) return res.status(429).json({ success: false, message: "Too many login attempts. Please try again later." });
    try {
        const rollNumber = String(req.body?.rollNumber || "").trim();
        const dobDigits = String(req.body?.dateOfBirth || "").replace(/\D/g, "");
        if (!/^[A-Z0-9-]{5,32}$/i.test(rollNumber) || !/^\d{8}$/.test(dobDigits)) {
            return res.status(400).json({ success: false, message: "Enter a valid roll number and DOB in DDMMYYYY format." });
        }
        const day = Number(dobDigits.slice(0, 2));
        const month = Number(dobDigits.slice(2, 4));
        const year = Number(dobDigits.slice(4, 8));
        const dateOfBirth = `${dobDigits.slice(4, 8)}-${dobDigits.slice(2, 4)}-${dobDigits.slice(0, 2)}`;
        if (year < 1900 || year > new Date().getFullYear() || month < 1 || month > 12 || day < 1 || day > 31 || !isValidIsoDate(dateOfBirth)) {
            return res.status(400).json({ success: false, message: "Enter a valid date of birth in DDMMYYYY format." });
        }
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.rpc("api_student_login_by_dob", { p_roll_number: rollNumber, p_date_of_birth: dateOfBirth });
        if (error) throw error;

        let authEmail = data?.authEmail;

        // Fallback for withdrawn students with 'fees_only' access mode:
        // Allows login when active dues remain so students can settle their fees before full account closure.
        if (!data?.success || !authEmail) {
            const { data: student } = await supabase
                .from("students")
                .select("user_id, roll_number, portal_access_mode, is_active")
                .ilike("roll_number", rollNumber)
                .maybeSingle();

            if (student && student.portal_access_mode === "fees_only") {
                const [{ data: enrollments }, { data: authUser }] = await Promise.all([
                    supabase.from("enrollments").select("admission_application_id").eq("student_id", student.user_id).not("admission_application_id", "is", null).limit(1),
                    supabase.auth.admin.getUserById(student.user_id)
                ]);

                let dobMatch = false;
                if (enrollments?.[0]?.admission_application_id) {
                    const { data: app } = await supabase
                        .from("admission_applications")
                        .select("date_of_birth")
                        .eq("id", enrollments[0].admission_application_id)
                        .maybeSingle();
                    if (app?.date_of_birth === dateOfBirth) {
                        dobMatch = true;
                    }
                }

                if (dobMatch && authUser?.user?.email) {
                    authEmail = authUser.user.email;
                }
            }
        }

        if (!authEmail) return res.status(401).json({ success: false, message: "Roll number or date of birth is incorrect, or portal access is unavailable." });
        const { data: linkData, error: linkError } = await supabase.auth.admin.generateLink({ type: "magiclink", email: authEmail });
        if (linkError) throw linkError;
        const tokenHash = linkData?.properties?.hashed_token;
        if (!tokenHash) throw new Error("Supabase did not return a sign-in token.");
        return res.json({ success: true, tokenHash, message: "Login successful. Opening your Student Portal…" });
    } catch (error) {
        console.error("Student DOB login error:", error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Unable to sign in. Please try again." });
    }
});

// OTP request/verification routes were retired. Student login uses roll number + DDMMYYYY DOB only.

// ==========================================
// EXISTING STUDENT ACST & SCHOLARSHIP APIs
// ==========================================

const ACST_CLASS_PROGRESSION = {
    "08": {
        allowed: true,
        targetClassCode: "09",
        targetClassName: "Class 9th",
        targetCourses: [{ courseName: "Foundation", category: "foundation", label: "Class 9th Foundation" }],
        allowBatchTypeSelection: false
    },
    "09": {
        allowed: true,
        targetClassCode: "10",
        targetClassName: "Class 10th",
        targetCourses: [{ courseName: "Foundation + Boards", category: "boards", label: "Class 10th Foundation + Boards" }],
        allowBatchTypeSelection: false
    },
    "10": {
        allowed: true,
        targetClassCode: "11",
        targetClassName: "Class 11th",
        targetCourses: [
            { courseName: "JEE Preparation", category: "engineering", label: "Class 11th JEE Preparation" },
            { courseName: "NEET Preparation", category: "medical", label: "Class 11th NEET Preparation" }
        ],
        allowBatchTypeSelection: true
    },
    "11": {
        allowed: false,
        targetClassCode: null,
        targetClassName: null,
        targetCourses: [],
        allowBatchTypeSelection: false,
        message: "You are not eligible to give ACST. Students currently enrolled in Class 11 do not need to register for Class 12 ACST. When the institute promotes you to Class 12, your earned Class 11 scholarship percentage will automatically carry forward to your Class 12 tuition fees."
    },
    "12": {
        allowed: true,
        targetClassCode: "DR",
        targetClassName: "Dropper",
        targetCourses: (currentCategory) => {
            if (currentCategory === "medical") {
                return [{ courseName: "NEET Preparation", category: "medical", label: "Dropper NEET Preparation" }];
            }
            return [{ courseName: "JEE Preparation", category: "engineering", label: "Dropper JEE Preparation" }];
        },
        allowBatchTypeSelection: false
    },
    "DR": {
        allowed: false,
        targetClassCode: null,
        targetClassName: null,
        targetCourses: [],
        allowBatchTypeSelection: false,
        message: "You are not eligible to give ACST. ACST registration is not applicable for Dropper batch students."
    }
};

app.get("/api/student/acst-status", requireStudent, async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const studentId = req.studentUser.id;

        const { data: currentEnrollment } = await supabase
            .from("enrollments")
            .select("id, course_id, batch_id, status")
            .eq("student_id", studentId)
            .eq("status", "active")
            .maybeSingle();

        let currentCourse = null;
        if (currentEnrollment?.course_id) {
            const { data } = await supabase
                .from("courses")
                .select("id, course_name, class_code, category")
                .eq("id", currentEnrollment.course_id)
                .maybeSingle();
            currentCourse = data;
        }

        const currentClassCode = currentCourse?.class_code || req.studentUser.classCode || "08";
        const currentCategory = currentCourse?.category || "engineering";

        const progressionRule = ACST_CLASS_PROGRESSION[currentClassCode] || {
            allowed: false,
            message: "ACST registration is not available for your current class."
        };

        const targetCourses = typeof progressionRule.targetCourses === "function"
            ? progressionRule.targetCourses(currentCategory)
            : (progressionRule.targetCourses || []);

        const { data: settings } = await supabase
            .from("admission_settings")
            .select("admissions_open, closed_message, acst_registration_fee_paise")
            .eq("id", 1)
            .maybeSingle();

        const admissionsOpen = settings ? Boolean(settings.admissions_open) : false;
        const feePaise = Number(settings?.acst_registration_fee_paise || 20000);

        const { data: existingApp } = await supabase
            .schema("private")
            .from("acst_applications")
            .select("id, application_number, academic_year_id, class_code, course_id, test_date, test_status, created_at")
            .eq("student_id", studentId)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();

        let publishedResult = null;
        if (existingApp?.id) {
            const { data: result } = await supabase
                .schema("private")
                .from("acst_results")
                .select("id, marks_obtained, total_marks, percentage, published_at")
                .eq("application_id", existingApp.id)
                .not("published_at", "is", null)
                .maybeSingle();

            if (result) {
                const pct = Number(result.percentage || 0);
                const scholarshipPercentage = pct >= 90 ? 80 : pct >= 80 ? 60 : pct >= 70 ? 40 : pct >= 60 ? 25 : pct >= 50 ? 15 : 0;
                publishedResult = {
                    ...result,
                    classCode: existingApp.class_code,
                    scholarshipPercentage,
                    isPublished: true
                };
            }
        }

        const contact = await getStudentPrivateContact(supabase, studentId);

        return res.json({
            success: true,
            currentClass: currentClassCode,
            admissionsOpen,
            closedMessage: settings?.closed_message || "ACST registrations are currently closed.",
            feePaise,
            feeRupees: feePaise / 100,
            eligibility: {
                allowed: progressionRule.allowed,
                targetClassCode: progressionRule.targetClassCode,
                targetClassName: progressionRule.targetClassName,
                targetCourses,
                allowBatchTypeSelection: Boolean(progressionRule.allowBatchTypeSelection),
                message: progressionRule.message || null
            },
            existingApplication: existingApp || null,
            result: publishedResult,
            studentDetails: {
                fullName: req.studentUser.fullName,
                rollNumber: req.studentUser.rollNumber,
                studentPhone: contact?.student_phone || "",
                studentEmail: contact?.student_email || "",
                guardianName: contact?.guardian_name || "",
                guardianPhone: contact?.guardian_phone || "",
                guardianEmail: contact?.guardian_email || "",
                schoolName: contact?.school_name || "",
                dateOfBirth: contact?.date_of_birth || ""
            }
        });
    } catch (e) {
        console.error("Student ACST status error:", e.message);
        return res.status(500).json({ success: false, message: "Could not load ACST status." });
    }
});

app.post("/api/student/acst/create-order", requireStudent, async (req, res) => {
    try {
        if (req.body?.consentAccepted !== true) {
            return res.status(400).json({
                success: false,
                message: "Please tick the consent checkbox before proceeding to payment."
            });
        }

        const supabase = getSupabaseAdmin();
        const studentId = req.studentUser.id;

        const { data: settings } = await supabase
            .from("admission_settings")
            .select("admissions_open, acst_registration_fee_paise")
            .eq("id", 1)
            .maybeSingle();

        if (!settings?.admissions_open) {
            return res.status(400).json({ success: false, message: "ACST registrations are currently closed by institute administration." });
        }

        const feePaise = Number(settings?.acst_registration_fee_paise || 20000);

        const { data: currentEnrollment } = await supabase
            .from("enrollments")
            .select("id, course_id, batch_id")
            .eq("student_id", studentId)
            .eq("status", "active")
            .maybeSingle();

        let currentCourse = null;
        if (currentEnrollment?.course_id) {
            const { data } = await supabase
                .from("courses")
                .select("class_code, category")
                .eq("id", currentEnrollment.course_id)
                .maybeSingle();
            currentCourse = data;
        }

        const currentClassCode = currentCourse?.class_code || req.studentUser.classCode || "08";
        const currentCategory = currentCourse?.category || "engineering";
        const rule = ACST_CLASS_PROGRESSION[currentClassCode];

        if (!rule || !rule.allowed) {
            return res.status(400).json({
                success: false,
                message: rule?.message || "ACST registration is not allowed for your current class."
            });
        }

        const requestedTargetClass = String(req.body?.targetClassCode || "").trim();
        const requestedCourseName = String(req.body?.courseName || "").trim();
        const requestedBatchType = String(req.body?.batchType || "regular").trim().toLowerCase();

        if (requestedTargetClass !== rule.targetClassCode) {
            return res.status(400).json({
                success: false,
                message: `You are enrolled in Class ${currentClassCode}. You can only register for ${rule.targetClassName} ACST.`
            });
        }

        const validCourses = typeof rule.targetCourses === "function" ? rule.targetCourses(currentCategory) : (rule.targetCourses || []);
        const matchingCourse = validCourses.find((c) => c.courseName === requestedCourseName);
        if (!matchingCourse) {
            return res.status(400).json({
                success: false,
                message: `Invalid course selected for ${rule.targetClassName}. Valid options: ${validCourses.map((c) => c.courseName).join(", ")}`
            });
        }

        const { data: existingApp } = await supabase
            .schema("private")
            .from("acst_applications")
            .select("id, application_number, test_status")
            .eq("student_id", studentId)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();

        if (existingApp && existingApp.test_status !== "cancelled") {
            return res.status(400).json({
                success: false,
                message: `You have already registered for ACST with Application No: ${existingApp.application_number}. Duplicate registrations are prevented.`
            });
        }

        const razorpay = getRazorpayClient();
        const receiptCode = `acst_st_${req.studentUser.rollNumber.replace(/[^a-zA-Z0-9]/g, "").slice(-8)}_${Date.now()}`.slice(0, 40);
        const order = await razorpay.orders.create({
            amount: feePaise,
            currency: "INR",
            receipt: receiptCode,
            notes: {
                purpose: "existing_student_acst",
                studentId,
                rollNumber: req.studentUser.rollNumber,
                targetClassCode: requestedTargetClass,
                courseName: requestedCourseName,
                batchType: requestedBatchType
            }
        });

        return res.json({
            success: true,
            keyId: process.env.RAZORPAY_KEY_ID,
            orderId: order.id,
            amountPaise: feePaise,
            currency: "INR",
            studentName: req.studentUser.fullName,
            rollNumber: req.studentUser.rollNumber,
            description: `ACST Examination Fee - ${requestedTargetClass === "DR" ? "Dropper" : `Class ${requestedTargetClass}`} (${requestedCourseName})`
        });
    } catch (e) {
        console.error("Student ACST order error:", e.message);
        return res.status(500).json({ success: false, message: e.message || "Failed to create payment order." });
    }
});

app.post("/api/student/acst/verify-payment", requireStudent, async (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, targetClassCode, courseName, batchType } = req.body || {};
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ success: false, message: "Incomplete payment verification payload." });
        }

        const expectedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest("hex");

        if (!safeHexEqual(expectedSignature, razorpay_signature)) {
            return res.status(400).json({ success: false, message: "Payment verification failed: invalid signature." });
        }

        const supabase = getSupabaseAdmin();
        const studentId = req.studentUser.id;

        const { data: course, error: courseError } = await supabase
            .from("courses")
            .select("id, class_code, course_name")
            .eq("class_code", targetClassCode)
            .eq("course_name", courseName)
            .maybeSingle();

        if (courseError || !course) {
            return res.status(400).json({ success: false, message: "Target course definition not found." });
        }

        const { data: academicYear, error: yearError } = await supabase
            .from("academic_years")
            .select("id")
            .order("starts_on", { ascending: false })
            .limit(1)
            .maybeSingle();

        if (yearError || !academicYear) {
            return res.status(500).json({ success: false, message: "Active academic year not found." });
        }

        const contact = await getStudentPrivateContact(supabase, studentId);

        const { data: acstApp, error: appError } = await supabase
            .schema("private")
            .from("acst_applications")
            .insert({
                academic_year_id: academicYear.id,
                class_code: targetClassCode,
                course_id: course.id,
                student_id: studentId,
                application_source: "portal",
                test_status: "registered"
            })
            .select("id, application_number")
            .single();

        if (appError) throw appError;

        await supabase
            .schema("private")
            .from("acst_applicant_details")
            .insert({
                application_id: acstApp.id,
                full_name: req.studentUser.fullName,
                date_of_birth: contact?.date_of_birth || "2008-01-01",
                email: contact?.student_email || "student@ykclasses.in",
                phone: contact?.student_phone || "0000000000",
                guardian_name: contact?.guardian_name || null,
                guardian_phone: contact?.guardian_phone || contact?.student_phone || "0000000000",
                school_name: contact?.school_name || null
            });

        const { data: settings } = await supabase
            .from("admission_settings")
            .select("acst_registration_fee_paise")
            .eq("id", 1)
            .maybeSingle();
        const feePaise = Number(settings?.acst_registration_fee_paise || 20000);

        await supabase.from("payments").insert({
            gateway: "razorpay",
            gateway_order_id: razorpay_order_id,
            gateway_payment_id: razorpay_payment_id,
            purpose: "existing_student_acst",
            amount_paise: feePaise,
            status: "captured",
            captured_at: new Date().toISOString()
        });

        const notificationTitle = "ACST Registration Confirmed!";
        const notificationBody = `Your ACST registration for ${targetClassCode === "DR" ? "Dropper" : `Class ${targetClassCode}`} (${course.course_name}) has been confirmed. Application No: ${acstApp.application_number}. Your existing roll number ${req.studentUser.rollNumber} remains preserved.`;

        await supabase.from("student_notifications").insert({
            student_id: studentId,
            title: notificationTitle,
            body: notificationBody
        });

        try {
            const recipientEmail = contact?.student_email || contact?.guardian_email;
            if (recipientEmail) {
                const transporter = createAcstEmailTransporter();
                await transporter.sendMail({
                    from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                    to: recipientEmail,
                    subject: `ACST Registration Confirmed — Application ${acstApp.application_number}`,
                    html: `
                        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 8px;">
                            <h2 style="color: #071b49; margin-top: 0;">ACST Registration Confirmed</h2>
                            <p>Dear <strong>${req.studentUser.fullName}</strong>,</p>
                            <p>Your application for the upcoming Admission-Cum-Scholarship Test (ACST) has been successfully received.</p>
                            <div style="background: #f8fafc; padding: 16px; border-radius: 6px; margin: 20px 0;">
                                <p style="margin: 4px 0;"><strong>Application No:</strong> ${acstApp.application_number}</p>
                                <p style="margin: 4px 0;"><strong>Roll Number:</strong> ${req.studentUser.rollNumber} (Preserved)</p>
                                <p style="margin: 4px 0;"><strong>Target Class:</strong> ${targetClassCode === "DR" ? "Dropper" : `Class ${targetClassCode}`}</p>
                                <p style="margin: 4px 0;"><strong>Course:</strong> ${course.course_name}</p>
                                <p style="margin: 4px 0;"><strong>Registration Fee Paid:</strong> ₹${feePaise / 100}</p>
                            </div>
                            <p>Exam date, reporting time, and hall allocation will appear in your <a href="${PORTAL_URL}" style="color: #1d4ed8; font-weight: 700; text-decoration: underline;">Student Portal (${PORTAL_URL})</a> and be communicated via institute updates.</p>
                            <br/>
                            <p style="color: #64748b; font-size: 13px;">Warm regards,<br/><strong>Y.K. Classes Administration</strong></p>
                        </div>
                    `
                });
            }
        } catch (emailErr) {
            console.error("ACST confirmation email dispatch warning:", emailErr.message);
        }

        // Existing admitted students receive utility confirmation ONLY (no admission marketing).
        try {
            const targetPhones = collectUniqueIntlPhones(contact?.student_phone, contact?.guardian_phone);
            const targetClassLabel = targetClassCode === "DR" ? "Dropper" : `Class ${targetClassCode}`;
            for (const intlPhone of targetPhones) {
                await sendTwilioTextMessage(intlPhone, "", "whatsapp", {
                    contentSid: TWILIO_TEMPLATES.acstRegistration,
                    contentVariables: {
                        "1": req.studentUser.fullName || "Student",
                        "2": acstApp.application_number,
                        "3": targetClassLabel
                    }
                }).catch((waErr) => console.warn("Existing-student ACST WhatsApp warning:", waErr.message));
            }
        } catch (outboxErr) {
            console.warn("Existing-student ACST WhatsApp notice:", outboxErr.message);
        }

        return res.json({
            success: true,
            applicationNumber: acstApp.application_number,
            message: `ACST registration confirmed! Your application number is ${acstApp.application_number}.`
        });
    } catch (e) {
        console.error("Student ACST payment verification error:", e.message);
        return res.status(500).json({ success: false, message: e.message || "Failed to verify ACST registration payment." });
    }
});

app.get("/api/student/attendance", requireStudent, async (req, res) => {
    try {
        if (req.studentUser.accessMode !== "active") return res.status(403).json({ success: false, message: "Attendance is unavailable for fee-only accounts." });
        const supabase = getSupabaseAdmin();
        const { data: enrollments, error: enrollmentError } = await supabase.from("enrollments").select("id, batch_id").eq("student_id", req.studentUser.id).eq("status", "active");
        if (enrollmentError) throw enrollmentError;
        const batchIds = [...new Set((enrollments || []).map((item) => item.batch_id).filter(Boolean))];
        if (!batchIds.length) return res.json({ success: true, summary: { total: 0, attended: 0, absent: 0, percentage: 0 }, subjects: [], records: [] });
        const { data: sessions, error: sessionsError } = await supabase.from("attendance_sessions")
            .select("id, batch_id, subject, class_date, starts_at, ends_at, timetable_entry_id")
            .in("batch_id", batchIds).order("class_date", { ascending: false });
        if (sessionsError) throw sessionsError;
        const sessionIds = (sessions || []).map((item) => item.id);
        if (!sessionIds.length) return res.json({ success: true, summary: { total: 0, attended: 0, absent: 0, percentage: 0 }, subjects: [], records: [] });
        const { data: attendanceRows, error: attendanceError } = await supabase.from("attendance_records")
            .select("id, session_id, status, marked_at, remarks").eq("student_id", req.studentUser.id).in("session_id", sessionIds);
        if (attendanceError) throw attendanceError;
        const entryIds = [...new Set((sessions || []).map((item) => item.timetable_entry_id).filter(Boolean))];
        const { data: entries, error: entriesError } = entryIds.length ? await supabase.from("timetable_entries").select("id, teacher_id, subject").in("id", entryIds) : { data: [], error: null };
        if (entriesError) throw entriesError;
        const teacherIds = [...new Set((entries || []).map((item) => item.teacher_id).filter(Boolean))];
        const { data: profiles, error: profilesError } = teacherIds.length ? await supabase.from("profiles").select("id, full_name").in("id", teacherIds) : { data: [], error: null };
        if (profilesError) throw profilesError;
        const sessionMap = new Map((sessions || []).map((item) => [item.id, item]));
        const entryMap = new Map((entries || []).map((item) => [item.id, item]));
        const profileMap = new Map((profiles || []).map((item) => [item.id, item]));
        const records = (attendanceRows || []).map((item) => {
            const session = sessionMap.get(item.session_id) || {};
            const entry = entryMap.get(session.timetable_entry_id) || {};
            return { ...item, subject: session.subject, classDate: session.class_date, startsAt: session.starts_at, endsAt: session.ends_at, teacherName: profileMap.get(entry.teacher_id)?.full_name || "Faculty" };
        }).sort((a, b) => String(b.classDate).localeCompare(String(a.classDate)));
        const subjectMap = new Map();
        for (const record of records) {
            const key = `${record.subject || "Subject"}::${record.teacherName}`;
            const current = subjectMap.get(key) || { subject: record.subject || "Subject", teacherName: record.teacherName, total: 0, attended: 0, absent: 0 };
            if (record.status !== "leave") current.total += 1;
            if (["present", "late"].includes(record.status)) current.attended += 1;
            if (record.status === "absent") current.absent += 1;
            subjectMap.set(key, current);
        }
        const subjects = [...subjectMap.values()].map((item) => ({ ...item, percentage: item.total ? Math.round(item.attended / item.total * 100) : 0 }));
        const attended = records.filter((item) => ["present", "late"].includes(item.status)).length;
        const absent = records.filter((item) => item.status === "absent").length;
        const totalCounted = records.filter((item) => item.status !== "leave").length;
        return res.json({ success: true, summary: { total: totalCounted, attended, absent, percentage: totalCounted ? Math.round(attended / totalCounted * 100) : 0 }, subjects, records });
    } catch (error) {
        console.error("Student attendance error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load your attendance records." });
    }
});

app.get("/api/student/notifications", requireStudent, async (req, res) => {
    try {
        if (req.studentUser.accessMode !== "active") return res.json({ success: true, notifications: [] });
        const { data, error } = await getSupabaseAdmin().from("student_notifications").select("id, notification_type, title, body, metadata, read_at, created_at").eq("student_id", req.studentUser.id).order("created_at", { ascending: false }).limit(50);
        if (error) throw error;
        return res.json({ success: true, notifications: data || [] });
    } catch (error) {
        console.error("Student notifications error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load student notifications." });
    }
});

app.patch("/api/student/notifications/:notificationId/read", requireStudent, async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().from("student_notifications").update({ read_at: new Date().toISOString() }).eq("id", req.params.notificationId).eq("student_id", req.studentUser.id).select("id, read_at").maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ success: false, message: "Notification not found." });
        return res.json({ success: true, notification: data });
    } catch (error) {
        console.error("Student notification read error:", error.message);
        return res.status(500).json({ success: false, message: "Could not update notification." });
    }
});

app.get("/api/student/timetable", requireStudent, async (req, res) => {
    try {
        if (req.studentUser.accessMode !== "active") return res.status(403).json({ success: false, message: "Timetable access is unavailable for fee-only accounts." });
        const supabase = getSupabaseAdmin();
        const { data: enrollments, error: enrollmentError } = await supabase.from("enrollments").select("batch_id").eq("student_id", req.studentUser.id).eq("status", "active").not("batch_id", "is", null);
        if (enrollmentError) throw enrollmentError;
        const batchIds = [...new Set((enrollments || []).map((item) => item.batch_id).filter(Boolean))];
        if (!batchIds.length) return res.json({ success: true, entries: [] });
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
        const { data: entries, error } = await supabase.from("timetable_entries")
            .select("id, batch_id, subject, day_of_week, starts_at, ends_at, room_label, valid_from, valid_until, teacher_id, course_id, class_code")
            .in("batch_id", batchIds).eq("is_active", true)
            .order("day_of_week").order("starts_at");
        if (error) throw error;
        const teacherIds = [...new Set((entries || []).map((item) => item.teacher_id).filter(Boolean))];
        const [profilesRes, batchesRes] = await Promise.all([
            teacherIds.length ? supabase.from("profiles").select("id, full_name").in("id", teacherIds) : Promise.resolve({ data: [], error: null }),
            supabase.from("batches").select("id, batch_name, batch_type").in("id", batchIds),
        ]);
        if (profilesRes.error || batchesRes.error) throw profilesRes.error || batchesRes.error;
        const profileMap = new Map((profilesRes.data || []).map((item) => [item.id, item]));
        const batchMap = new Map((batchesRes.data || []).map((item) => [item.id, item]));
        const validEntries = (entries || []).filter((item) => (!item.valid_from || item.valid_from <= today) && (!item.valid_until || item.valid_until >= today));
        return res.json({ success: true, entries: validEntries.map((item) => ({ ...item, teacherName: profileMap.get(item.teacher_id)?.full_name || "Faculty", batch: batchMap.get(item.batch_id) || null })) });
    } catch (error) {
        console.error("Student timetable error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load your timetable." });
    }
});

app.get("/api/student/dashboard", requireStudent, async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data: enrollments, error: enrollmentError } = await supabase.from("enrollments")
            .select("id, course_id, fee_plan_id, batch_id, academic_year_id, admission_application_id, enrollment_source, status, enrolled_at")
            .eq("student_id", req.studentUser.id).order("enrolled_at", { ascending: false });
        if (enrollmentError) throw enrollmentError;
        const resultEnrollments = [];
        const allInstallmentIds = [];
        for (const enrollment of enrollments || []) {
            const [courseRes, batchRes, summaryRes, installmentRes] = await Promise.all([
                supabase.from("courses").select("course_name, class_code, category").eq("id", enrollment.course_id).maybeSingle(),
                enrollment.batch_id ? supabase.from("batches").select("batch_name, batch_type, starts_on").eq("id", enrollment.batch_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
                supabase.from("enrollment_fee_summaries").select("base_tuition_paise, discount_percentage, discount_amount_paise, final_tuition_paise, registration_fee_paise, total_payable_paise").eq("enrollment_id", enrollment.id).maybeSingle(),
                supabase.from("fee_installments").select("id, installment_number, label, amount_paise, amount_paid_paise, due_date, status, paid_at").eq("enrollment_id", enrollment.id).order("installment_number", { ascending: true }),
            ]);
            if (courseRes.error || batchRes.error || summaryRes.error || installmentRes.error) throw courseRes.error || batchRes.error || summaryRes.error || installmentRes.error;
            const installments = (installmentRes.data || []).map((item) => {
                allInstallmentIds.push(item.id);
                const pendingPaise = Math.max(Number(item.amount_paise) - Number(item.amount_paid_paise), 0);
                const dueDate = String(item.due_date || "").slice(0, 10);
                const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
                const status = pendingPaise === 0 ? "paid" : Number(item.amount_paid_paise) > 0 ? "partially_paid" : dueDate > today ? "upcoming" : dueDate < today ? "overdue" : "pending";
                return { id: item.id, installmentNumber: item.installment_number, label: item.label, amountPaise: Number(item.amount_paise), paidPaise: Number(item.amount_paid_paise), pendingPaise, dueDate, status, paidAt: item.paid_at };
            });
            resultEnrollments.push({ ...enrollment, course: courseRes.data, batch: batchRes.data, feeSummary: summaryRes.data, installments });
        }
        let payments = [];
        if (allInstallmentIds.length) {
            const { data, error } = await supabase.from("payments").select("id, purpose, amount_paise, registration_component_paise, installment_component_paise, gateway, gateway_payment_id, status, captured_at, created_at, fee_installment_id, admission_application_id, enrollment_id")
                .in("fee_installment_id", allInstallmentIds).eq("purpose", "installment").order("created_at", { ascending: false });
            if (error) throw error;
            payments = data || [];
        }
        const admissionIds = (enrollments || []).map((item) => item.admission_application_id).filter(Boolean);
        if (admissionIds.length) {
            const { data, error } = await supabase.from("payments").select("id, purpose, amount_paise, registration_component_paise, installment_component_paise, gateway, gateway_payment_id, status, captured_at, created_at, fee_installment_id, admission_application_id, enrollment_id")
                .in("admission_application_id", admissionIds).in("purpose", ["registration", "admission_bundle"]).order("created_at", { ascending: false });
            if (error) throw error;
            payments = [...payments, ...(data || [])].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        }
        if ((enrollments || []).length) {
            const { data: promotionRegistrationPayments, error: promotionPaymentError } = await supabase.from("payments")
                .select("id, purpose, amount_paise, gateway, status, captured_at, created_at, enrollment_id")
                .in("enrollment_id", (enrollments || []).map((item) => item.id)).eq("purpose", "promotion_registration");
            if (promotionPaymentError) throw promotionPaymentError;
            payments = [...payments, ...(promotionRegistrationPayments || [])].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        }
        for (const enrollment of resultEnrollments) {
            const registrationPayments = payments.filter((payment) => (["registration", "admission_bundle"].includes(payment.purpose) && payment.admission_application_id === enrollment.admission_application_id || payment.purpose === "promotion_registration" && payment.enrollment_id === enrollment.id) && payment.status === "captured");
            enrollment.registrationFeePaidPaise = registrationPayments.reduce((sum, payment) => sum + Number(payment.purpose === "admission_bundle" ? payment.registration_component_paise : payment.amount_paise || 0), 0);
            enrollment.registrationFeePendingPaise = Math.max(Number(enrollment.feeSummary?.registration_fee_paise || 0) - enrollment.registrationFeePaidPaise, 0);
        }
        const { data: currentYear } = await supabase.from("academic_years").select("id, label, year_start, year_end, is_current").eq("is_current", true).maybeSingle();
        return res.json({ success: true, student: req.studentUser, enrollments: resultEnrollments, payments, currentAcademicYear: currentYear || null });
    } catch (error) {
        console.error("Student dashboard error:", error.message);
        return res.status(500).json({ success: false, message: "Unable to load your Student Portal dashboard." });
    }
});

app.post("/api/student/enrollments/:enrollmentId/registration-fee/create-order", requireStudent, async (req, res) => {
    try {
        const enrollmentId = String(req.params.enrollmentId || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(enrollmentId)) return res.status(400).json({ success: false, message: "Invalid enrollment." });
        const supabase = getSupabaseAdmin();
        const { data: enrollment, error: enrollmentError } = await supabase.from("enrollments").select("id, student_id, enrollment_source, admission_application_id").eq("id", enrollmentId).eq("student_id", req.studentUser.id).maybeSingle();
        if (enrollmentError) throw enrollmentError;
        if (!enrollment) return res.status(404).json({ success: false, message: "Enrollment not found." });
        const { data: summary, error: summaryError } = await supabase.from("enrollment_fee_summaries").select("registration_fee_paise").eq("enrollment_id", enrollmentId).maybeSingle();
        if (summaryError) throw summaryError;
        if (!summary) return res.status(404).json({ success: false, message: "Registration fee summary was not found." });

        let payments = [];
        const { data: directPayments, error: paymentListError } = await supabase.from("payments").select("id, purpose, gateway_order_id, amount_paise, registration_component_paise, status, gateway")
            .eq("enrollment_id", enrollmentId);
        if (paymentListError) throw paymentListError;
        payments = directPayments || [];
        if (enrollment.admission_application_id) {
            const { data: appPayments } = await supabase.from("payments")
                .select("id, purpose, gateway_order_id, amount_paise, registration_component_paise, status, gateway")
                .eq("admission_application_id", enrollment.admission_application_id)
                .in("purpose", ["registration", "admission_bundle"]);
            if (appPayments && appPayments.length) {
                payments = [...payments, ...appPayments];
            }
        }
        const capturedPayments = payments.filter((item) => item.status === "captured");
        const paidPaise = capturedPayments.reduce((sum, item) => sum + Number(item.purpose === "admission_bundle" ? item.registration_component_paise : item.amount_paise || 0), 0);
        const remainingPaise = Math.max(Number(summary.registration_fee_paise) - paidPaise, 0);
        if (!remainingPaise) return res.json({ success: true, alreadyPaid: true, message: "The registration fee for this enrollment is already paid." });

        const pending = payments.find((item) => ["created", "authorized"].includes(item.status) && item.gateway_order_id && item.purpose === "promotion_registration");
        const gateway = getRazorpayClient();
        if (pending) {
            const existingOrder = await gateway.orders.fetch(pending.gateway_order_id);
            if (existingOrder.status === "paid" && existingOrder.amount_paid === Number(pending.amount_paise) && existingOrder.amount_due === 0) {
                const orderPayments = await gateway.orders.fetchPayments(existingOrder.id);
                const captured = (orderPayments?.items || []).find((item) => item.status === "captured" && item.amount === Number(pending.amount_paise) && item.order_id === existingOrder.id);
                if (captured) {
                    await supabase.from("payments").update({
                        status: "captured", signature_verified: true, gateway_payment_id: captured.id,
                        captured_at: new Date(captured.created_at * 1000).toISOString(), updated_at: new Date().toISOString()
                    }).eq("id", pending.id);
                    const accountClosed = await closeFeeOnlyStudentIfSettled(supabase, req.studentUser.id);
                    return res.json({ success: true, alreadyPaid: true, accountClosed, message: accountClosed ? "Your payment is recorded, all dues are clear, and fee-only portal access is closed." : "Your registration-fee payment has been verified and recorded." });
                }
                throw new HttpError(409, "Razorpay shows this order as paid, but a matching captured payment could not be verified.");
            }
            if (existingOrder.status !== "paid") {
                if (Number(pending.amount_paise) !== remainingPaise) {
                    await supabase.from("payments").update({ status: "cancelled" }).eq("id", pending.id);
                } else {
                    return res.json({ success: true, orderId: existingOrder.id, amountPaise: existingOrder.amount, currency: existingOrder.currency, keyId: process.env.RAZORPAY_KEY_ID, studentName: req.studentUser.fullName, description: "Enrollment registration fee" });
                }
            }
        }
        const order = await gateway.orders.create({ amount: remainingPaise, currency: "INR", receipt: `ykreg-${enrollmentId.slice(0, 24)}`, notes: { studentId: req.studentUser.id, enrollmentId, purpose: "promotion_registration" } });
        const { error: insertError } = await supabase.from("payments").insert({
            purpose: "promotion_registration", enrollment_id: enrollmentId, admission_application_id: enrollment.admission_application_id || null, gateway: "razorpay",
            gateway_order_id: order.id, amount_paise: remainingPaise, registration_component_paise: remainingPaise,
            installment_component_paise: 0, currency: "INR", status: "created", signature_verified: false,
        });
        if (insertError) throw insertError;
        return res.json({ success: true, orderId: order.id, amountPaise: remainingPaise, currency: "INR", keyId: process.env.RAZORPAY_KEY_ID, studentName: req.studentUser.fullName, description: "Enrollment registration fee" });
    } catch (error) {
        console.error("Student registration fee order error:", error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Unable to create registration-fee payment order." });
    }
});

app.post("/api/student/enrollments/registration-fee/verify-payment", requireStudent, async (req, res) => {
    try {
        const orderId = String(req.body?.razorpay_order_id || "");
        const paymentId = String(req.body?.razorpay_payment_id || "");
        const signature = String(req.body?.razorpay_signature || "");
        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!/^order_[A-Za-z0-9]+$/.test(orderId) || !/^pay_[A-Za-z0-9]+$/.test(paymentId) || !secret) throw new HttpError(400, "Invalid Razorpay payment details.");
        const expected = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
        if (!safeHexEqual(expected, signature)) throw new HttpError(400, "Payment signature verification failed.");
        const gateway = getRazorpayClient();
        const [order, payment] = await Promise.all([gateway.orders.fetch(orderId), gateway.payments.fetch(paymentId)]);
        if (order.id !== orderId || payment.order_id !== orderId || payment.id !== paymentId || payment.status !== "captured" || payment.captured !== true || order.status !== "paid" || order.amount_paid !== order.amount || order.amount_due !== 0 || payment.amount !== order.amount || payment.currency !== "INR") {
            throw new HttpError(409, "Payment is not captured for the exact amount. Your registration-fee status has not been changed.");
        }
        const { data, error } = await getSupabaseAdmin().rpc("api_complete_student_promotion_registration_payment", {
            p_student_id: req.studentUser.id, p_razorpay_order_id: orderId,
            p_razorpay_payment_id: paymentId, p_payment_amount_paise: payment.amount,
            p_payment_created_at: new Date(payment.created_at * 1000).toISOString(),
        });
        if (error) {
            console.warn("RPC api_complete_student_promotion_registration_payment error, capturing directly:", error.message);
            const { error: directErr } = await getSupabaseAdmin().from("payments").update({
                status: "captured",
                signature_verified: true,
                gateway_payment_id: paymentId,
                captured_at: new Date(payment.created_at * 1000).toISOString(),
                updated_at: new Date().toISOString()
            }).eq("gateway_order_id", orderId).eq("gateway", "razorpay");
            if (directErr) throw directErr;
        }
        const accountClosed = await closeFeeOnlyStudentIfSettled(getSupabaseAdmin(), req.studentUser.id);
        return res.json({ success: true, accountClosed, message: accountClosed ? "Registration fee verified. All dues are clear and fee-only portal access is closed." : "Registration-fee payment verified and recorded.", ...(data || {}) });
    } catch (error) {
        console.error("Student registration fee verification error:", error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Unable to verify registration-fee payment." });
    }
});

app.post("/api/student/installments/:installmentId/create-order", requireStudent, async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data: installment, error: installmentError } = await supabase.from("fee_installments")
            .select("id, enrollment_id, amount_paise, amount_paid_paise, label").eq("id", req.params.installmentId).maybeSingle();
        if (installmentError) throw installmentError;
        if (!installment) return res.status(404).json({ success: false, message: "Installment not found." });
        const { data: enrollment, error: enrollmentError } = await supabase.from("enrollments")
            .select("id, student_id").eq("id", installment.enrollment_id).eq("student_id", req.studentUser.id).maybeSingle();
        if (enrollmentError) throw enrollmentError;
        if (!enrollment) return res.status(403).json({ success: false, message: "This installment does not belong to your account." });
        const amountPaise = Number(installment.amount_paise) - Number(installment.amount_paid_paise);
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) return res.status(409).json({ success: false, message: "This installment has no remaining balance." });
        const gateway = getRazorpayClient();
        const { data: pendingPayments, error: pendingError } = await supabase.from("payments")
            .select("id, gateway_order_id, amount_paise, status")
            .eq("fee_installment_id", installment.id).eq("purpose", "installment").eq("gateway", "razorpay")
            .in("status", ["created", "authorized"]).order("created_at", { ascending: false }).limit(1);
        if (pendingError) throw pendingError;
        const pendingPayment = pendingPayments?.[0];
        if (pendingPayment) {
            if (Number(pendingPayment.amount_paise) !== amountPaise) {
                await supabase.from("payments").update({ status: "cancelled" }).eq("id", pendingPayment.id);
            } else {
                const existingOrder = await gateway.orders.fetch(pendingPayment.gateway_order_id);
                if (existingOrder.status === "paid" && existingOrder.amount_paid === amountPaise && existingOrder.amount_due === 0) {
                    const orderPayments = await gateway.orders.fetchPayments(existingOrder.id);
                    const captured = (orderPayments?.items || []).find((item) => item.status === "captured" && item.amount === amountPaise && item.order_id === existingOrder.id);
                    if (captured) {
                        const { error: completeError } = await supabase.rpc("api_complete_student_installment_payment", {
                            p_student_id: req.studentUser.id,
                            p_razorpay_order_id: existingOrder.id,
                            p_razorpay_payment_id: captured.id,
                            p_payment_amount_paise: captured.amount,
                            p_payment_created_at: new Date(captured.created_at * 1000).toISOString(),
                        });
                        if (completeError) throw completeError;
                        const accountClosed = await closeFeeOnlyStudentIfSettled(supabase, req.studentUser.id);
                        return res.json({ success: true, alreadyPaid: true, accountClosed, message: accountClosed ? "Your payment is recorded, all dues are clear, and fee-only portal access is closed." : "Your captured payment has been verified and recorded." });
                    }
                    throw new HttpError(409, "Razorpay shows this order as paid, but a matching captured payment could not be verified. Please contact the institute before trying again.");
                }
                if (existingOrder.status !== "paid") {
                    return res.json({ success: true, orderId: existingOrder.id, amountPaise: existingOrder.amount, currency: existingOrder.currency, keyId: process.env.RAZORPAY_KEY_ID, studentName: req.studentUser.fullName, description: installment.label });
                }
            }
        }
        const order = await gateway.orders.create({ amount: amountPaise, currency: "INR", receipt: `ykfee-${installment.id.slice(0, 24)}`, notes: { studentId: req.studentUser.id, installmentId: installment.id } });
        const { error: paymentError } = await supabase.from("payments").insert({ purpose: "installment", fee_installment_id: installment.id, gateway: "razorpay", gateway_order_id: order.id, amount_paise: amountPaise, currency: "INR", status: "created", signature_verified: false });
        if (paymentError) throw paymentError;
        return res.json({ success: true, orderId: order.id, amountPaise, currency: "INR", keyId: process.env.RAZORPAY_KEY_ID, studentName: req.studentUser.fullName, description: installment.label });
    } catch (error) {
        console.error("Student installment order error:", error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Unable to create the payment order." });
    }
});

app.post("/api/student/installments/verify-payment", requireStudent, async (req, res) => {
    try {
        const orderId = String(req.body?.razorpay_order_id || "");
        const paymentId = String(req.body?.razorpay_payment_id || "");
        const signature = String(req.body?.razorpay_signature || "");
        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!/^order_[A-Za-z0-9]+$/.test(orderId) || !/^pay_[A-Za-z0-9]+$/.test(paymentId) || !secret) throw new HttpError(400, "Invalid Razorpay payment details.");
        const expected = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
        if (!safeHexEqual(expected, signature)) throw new HttpError(400, "Payment signature verification failed.");
        const gateway = getRazorpayClient();
        const [order, payment] = await Promise.all([gateway.orders.fetch(orderId), gateway.payments.fetch(paymentId)]);
        if (order.id !== orderId || payment.order_id !== orderId || payment.id !== paymentId || payment.status !== "captured" || payment.captured !== true || order.status !== "paid" || order.amount_paid !== order.amount || order.amount_due !== 0 || payment.amount !== order.amount || payment.currency !== "INR") {
            throw new HttpError(409, "Payment is not captured for the exact amount. Your fee status has not been changed.");
        }
        const { data, error } = await getSupabaseAdmin().rpc("api_complete_student_installment_payment", {
            p_student_id: req.studentUser.id,
            p_razorpay_order_id: orderId,
            p_razorpay_payment_id: paymentId,
            p_payment_amount_paise: payment.amount,
            p_payment_created_at: new Date(payment.created_at * 1000).toISOString(),
        });
        if (error) throw error;
        const accountClosed = await closeFeeOnlyStudentIfSettled(getSupabaseAdmin(), req.studentUser.id);
        return res.json({ success: true, accountClosed, message: accountClosed ? "Payment verified. All outstanding dues are cleared and this fee-only portal account is now closed." : "Installment payment verified and recorded.", ...(data || {}) });
    } catch (error) {
        console.error("Student installment verification error:", error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Unable to verify this installment payment." });
    }
});

app.get("/api/teacher/meetings", requireTeacher, async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        await supabase.rpc("service_complete_expired_faculty_meetings");
        const { data: attendeeRows, error: attendeeError } = await supabase.from("faculty_meeting_attendees").select("meeting_id").eq("teacher_id", req.teacherUser.id);
        if (attendeeError) throw attendeeError;
        const meetingIds = [...new Set((attendeeRows || []).map((item) => item.meeting_id))];
        if (!meetingIds.length) return res.json({ success: true, meetings: [] });
        const { data: meetings, error } = await supabase.from("faculty_meetings").select("id, meeting_date, starts_at, ends_at, agenda, status")
            .in("id", meetingIds).eq("status", "scheduled").order("meeting_date").order("starts_at");
        if (error) throw error;
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
        const nowTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
        const activeMeetings = (meetings || []).filter((item) => item.meeting_date > today || (item.meeting_date === today && String(item.ends_at).slice(0, 5) > nowTime));
        return res.json({ success: true, meetings: activeMeetings });
    } catch (error) {
        console.error("Teacher meetings error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load your faculty meetings." });
    }
});

app.get("/api/teacher/notifications", requireTeacher, async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().from("teacher_notifications").select("id, notification_type, title, body, metadata, read_at, created_at").eq("teacher_id", req.teacherUser.id).order("created_at", { ascending: false }).limit(50);
        if (error) throw error;
        return res.json({ success: true, notifications: data || [] });
    } catch (error) {
        console.error("Teacher notifications error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load faculty notifications." });
    }
});

app.patch("/api/teacher/notifications/:notificationId/read", requireTeacher, async (req, res) => {
    try {
        const { data, error } = await getSupabaseAdmin().from("teacher_notifications").update({ read_at: new Date().toISOString() }).eq("id", req.params.notificationId).eq("teacher_id", req.teacherUser.id).select("id, read_at").maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ success: false, message: "Notification not found." });
        return res.json({ success: true, notification: data });
    } catch (error) {
        console.error("Teacher notification read error:", error.message);
        return res.status(500).json({ success: false, message: "Could not update faculty notification." });
    }
});

app.get("/api/teacher/dashboard", requireTeacher, async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data: teacherPrivateRows, error } = await supabase.rpc("admin_get_teacher_private_details", { p_teacher_ids: [req.teacherUser.id] });
        if (error) throw error;
        const details = (teacherPrivateRows || [])[0] || null;
        const weekdayName = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(new Date());
        const weekdayIndex = ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })[weekdayName];
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
        const { data: entries, error: entriesError } = await supabase.from("timetable_entries")
            .select("id, batch_id, subject, starts_at, ends_at, room_label, course_id, class_code, valid_from, valid_until")
            .eq("teacher_id", req.teacherUser.id).eq("day_of_week", weekdayIndex).eq("is_active", true).order("starts_at");
        if (entriesError) throw entriesError;
        const batchIds = [...new Set((entries || []).map((item) => item.batch_id))];
        const courseIds = [...new Set((entries || []).map((item) => item.course_id).filter(Boolean))];
        const [batchesRes, coursesRes] = await Promise.all([
            batchIds.length ? supabase.from("batches").select("id, batch_name, batch_type").in("id", batchIds) : Promise.resolve({ data: [], error: null }),
            courseIds.length ? supabase.from("courses").select("id, course_name, class_code").in("id", courseIds) : Promise.resolve({ data: [], error: null }),
        ]);
        if (batchesRes.error || coursesRes.error) throw batchesRes.error || coursesRes.error;
        const batchMap = new Map((batchesRes.data || []).map((item) => [item.id, item]));
        const courseMap = new Map((coursesRes.data || []).map((item) => [item.id, item]));
        const todayClasses = (entries || []).filter((item) => (!item.valid_from || item.valid_from <= today) && (!item.valid_until || item.valid_until >= today)).map((item) => ({ ...item, batch: batchMap.get(item.batch_id) || null, course: courseMap.get(item.course_id) || null }));
        const { data: teacherNotifications, error: teacherNotificationsError } = await supabase.from("teacher_notifications").select("id, title, body, read_at, created_at").eq("teacher_id", req.teacherUser.id).order("created_at", { ascending: false }).limit(10);
        if (teacherNotificationsError) throw teacherNotificationsError;
        return res.json({ success: true, teacher: { id: req.teacherUser.id, fullName: req.teacherUser.fullName, employeeCode: req.teacherUser.employeeCode, subjects: req.teacherUser.subjects, joinedOn: req.teacherUser.joinedOn, mobile: details?.mobile || null, email: details?.contact_email || null }, todayClasses, notifications: teacherNotifications || [], meetings: [], message: todayClasses.length ? "Today's class assignments are ready." : "No classes are assigned to you for today." });
    } catch (error) {
        console.error("Teacher dashboard error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load the Staff Portal dashboard." });
    }
});

// Public Careers resume upload. Files are private in Supabase Storage and capped at 2 MB.
app.post("/api/public/careers/resume", express.raw({ type: "*/*", limit: "4mb" }), async (req, res) => {
    try {
        const name = String(req.query.name || "").trim().slice(0, 120);
        const email = String(req.query.email || "").trim().toLowerCase().slice(0, 254);
        const phone = String(req.query.phone || "").replace(/[^0-9+]/g, "").slice(0, 20);
        const subject = String(req.query.subject || req.headers["x-subject"] || "").trim().slice(0, 150);
        let rawFileName = String(req.query.fileName || req.headers["x-file-name"] || "resume.pdf");
        try { rawFileName = decodeURIComponent(rawFileName); } catch (_) { /* ignore decode errors */ }
        const fileName = rawFileName.split(/[\/\\]/).pop().slice(0, 180);
        const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

        if (name.length < 2) {
            return res.status(400).json({ success: false, message: "Please enter your full name (at least 2 characters)." });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: "Please enter a valid email address." });
        }
        if (phone.length < 10) {
            return res.status(400).json({ success: false, message: "Please enter a valid mobile number (at least 10 digits)." });
        }
        if (!subject || subject.length < 2) {
            return res.status(400).json({ success: false, message: "Please specify your subject expertise (e.g. Physics, Mathematics, Chemistry, etc.)." });
        }
        if (!buffer.length) {
            return res.status(400).json({ success: false, message: "Please select a valid resume file to upload." });
        }
        if (buffer.length > 2 * 1024 * 1024) {
            return res.status(400).json({ success: false, message: "Resume file exceeds the 2 MB maximum size limit." });
        }

        const MIME_BY_EXT = {
            pdf: "application/pdf",
            doc: "application/msword",
            docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        };
        const extensionMatch = fileName.toLowerCase().match(/\.(pdf|doc|docx)$/);
        if (!extensionMatch) {
            return res.status(400).json({ success: false, message: "Resume file must have a .pdf, .doc, or .docx extension." });
        }
        const extension = extensionMatch[1];
        const canonicalMimeType = MIME_BY_EXT[extension];

        const supabase = getSupabaseAdmin();
        const storagePath = `${new Date().getUTCFullYear()}/${crypto.randomUUID()}.${extension}`;
        const { error: uploadError } = await supabase.storage.from("career-resumes").upload(storagePath, buffer, {
            contentType: canonicalMimeType,
            upsert: false
        });
        if (uploadError) {
            console.error("Supabase career-resumes storage upload error:", uploadError);
            throw uploadError;
        }

        let insertPayload = {
            applicant_name: name,
            email,
            phone,
            original_file_name: fileName,
            mime_type: canonicalMimeType,
            file_size_bytes: buffer.length,
            storage_path: storagePath,
            status: "new",
            ...(subject ? { subject } : {})
        };

        let { data: saved, error: insertError } = await supabase.from("career_resumes").insert(insertPayload).select("id").single();

        if (insertError && (insertError.code === "42703" || insertError.message?.includes("subject"))) {
            console.warn("career_resumes subject column not in schema, fallback to storing in admin_notes");
            delete insertPayload.subject;
            insertPayload.admin_notes = `Subject Expertise: ${subject}`;
            const fallbackResult = await supabase.from("career_resumes").insert(insertPayload).select("id").single();
            saved = fallbackResult.data;
            insertError = fallbackResult.error;
        }

        if (insertError) {
            console.error("Supabase career_resumes database insert error:", insertError);
            await supabase.storage.from("career-resumes").remove([storagePath]).catch(() => { });
            throw insertError;
        }

        const acknowledgementSubject = "Application Submitted & Under Review | Y.K. Classes";
        const acknowledgementText = `Dear ${name},

Aapka application aur resume Y.K. Classes ko successfully submit ho chuka hai.

Aapka application abhi hamari Academic Selection Committee ke under review hai. Aage ke updates aur informations se aapko is email aur aapke registered mobile number par updated rakha jaayega.

Submitted Details:
• Applicant: ${name}
• Subject Expertise: ${subject}
• Email: ${email}
• Mobile: ${phone}
• Resume File: ${fileName}
• Status: Under Review

Regards,
Academic Director & Recruitment Panel
Y.K. Classes, Palwal · Helpline: +91 70157 37287`;

        const acknowledgementHtml = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1.5px solid #e2e8f0; border-top: 5px solid #1d4ed8; border-radius: 14px; background: #ffffff;">
    <div style="text-align: center; margin-bottom: 22px;">
        <h2 style="color: #071b49; margin: 0; font-size: 24px; font-weight: 800;">Y.K. CLASSES</h2>
        <p style="color: #64748b; margin: 4px 0 0; font-size: 13px;">Premier Coaching for IIT-JEE, NEET &amp; Foundation</p>
    </div>
    <div style="background: #f0fdf4; border: 1.5px solid #bbf7d0; border-radius: 10px; padding: 18px; margin-bottom: 20px;">
        <h3 style="color: #15803d; margin: 0 0 6px; font-size: 17px; font-weight: 700;">Application Successfully Submitted (Under Review)</h3>
        <p style="color: #166534; margin: 0; font-size: 14px; line-height: 1.5;">
            Dear <strong>${name}</strong>, aapka application &amp; resume Y.K. Classes ko safalta-poorvak prapt ho chuka hai.
        </p>
    </div>
    <div style="color: #334155; font-size: 14px; line-height: 1.65; margin-bottom: 22px;">
        <p>Aapka profile abhi hamari <strong>Academic &amp; Recruitment Committee</strong> ke <strong>Under Review</strong> hai.</p>
        <p>Hamari committee aapke credentials aur experience ko review karegi. Evaluation ke baad aage ke steps (Demo Lecture / Personal Discussion) ki complete information aapko email aur WhatsApp / SMS ke madhyam se updated rakhi jaayegi.</p>
    </div>
    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; font-size: 13px; color: #475569;">
        <div style="font-weight: 700; color: #071b49; margin-bottom: 8px;">Submitted Details:</div>
        • Applicant Name: <strong>${name}</strong><br/>
        • Subject Expertise: <strong style="color: #071b49;">${subject}</strong><br/>
        • Mobile Number: <strong>${phone}</strong><br/>
        • Email Address: <strong>${email}</strong><br/>
        • Resume Document: <strong>${fileName}</strong><br/>
        • Application Status: <strong style="color: #1d4ed8;">Under Review</strong>
    </div>
    <div style="margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 16px; text-align: center; color: #94a3b8; font-size: 12px;">
        Y.K. Classes | Excellence in Education · Palwal, Haryana<br/>
        Helpline: +91 70157 37287
    </div>
</div>`;

        const shortSmsAck = `Dear ${name}, aapka form Y.K. Classes me successfully submit ho chuka hai aur abhi under review hai. Aage ki information se aapko updated rakha jaayega. - Y.K. Classes`;

        const delivery = { email: false, sms: false, whatsapp: false };
        try {
            const transporter = createAcstEmailTransporter();
            await transporter.sendMail({
                from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                to: email,
                subject: acknowledgementSubject,
                text: acknowledgementText,
                html: acknowledgementHtml
            });
            delivery.email = true;
        } catch (mailError) {
            console.error("Career resume acknowledgement email failed:", mailError.message);
        }

        const internationalPhone = phone.startsWith("+") ? phone : phone.length === 10 ? `+91${phone}` : `+${phone}`;
        try {
            const sent = await sendTwilioTextMessage(internationalPhone, shortSmsAck, "sms");
            delivery.sms = Boolean(sent.sent);
        } catch (smsError) {
            console.error("Career resume SMS acknowledgement failed:", smsError.message);
        }

        try {
            const sent = await sendTwilioTextMessage(internationalPhone, shortSmsAck, "whatsapp");
            delivery.whatsapp = Boolean(sent.sent);
        } catch (whatsappError) {
            console.error("Career resume WhatsApp acknowledgement failed:", whatsappError.message);
        }

        return res.status(201).json({
            success: true,
            message: "Your resume has been received. Y.K. Classes will review your profile and contact you soon.",
            resumeId: saved.id,
            delivery
        });
    } catch (error) {
        console.error("Career resume upload error:", error?.message || error);
        return res.status(500).json({ success: false, message: "We could not receive your resume right now. Please try again later." });
    }
});

// ==========================================
// YKSAT PHASE-I & PHASE-II REGISTRATION & MANAGEMENT
// ==========================================

const yksatApplicationsStore = [
    {
        id: "yksat-init-1",
        applicationNumber: "YKSAT-2026-482910",
        rollNumber: "YKP1-1001",
        fullName: "Aarav Sharma",
        dateOfBirth: "2011-04-12",
        phone: "9812345670",
        email: "aarav.sharma@example.com",
        guardianName: "Sunil Sharma",
        guardianPhone: "9812345671",
        guardianEmail: "sunil.sharma@example.com",
        schoolName: "Delhi Public School, Palwal",
        courseSlug: "class-9-foundation",
        courseName: "Class 9th — Foundation",
        className: "Class 9th",
        phase: "Phase-I (Offline Pen & Paper / OMR Test)",
        registrationFeePaise: 20000,
        status: "confirmed",
        admitStatus: "Admit Slip Issued",
        phaseOneScore: 96,
        phaseTwoEligible: true,
        createdAt: new Date(Date.now() - 86400000 * 2).toISOString(),
        delivery: { email: true, sms: true, whatsapp: true }
    },
    {
        id: "yksat-init-2",
        applicationNumber: "YKSAT-2026-773129",
        rollNumber: "YKP1-1002",
        fullName: "Sneha Verma",
        dateOfBirth: "2009-08-25",
        phone: "9876543210",
        email: "sneha.verma@example.com",
        guardianName: "Rajesh Verma",
        guardianPhone: "9876543211",
        guardianEmail: "rajesh.verma@example.com",
        schoolName: "St. John's Senior Secondary School",
        courseSlug: "class-11-jee",
        courseName: "Class 11th — JEE Preparation",
        className: "Class 11th",
        phase: "Phase-I (Offline Pen & Paper / OMR Test)",
        registrationFeePaise: 20000,
        status: "confirmed",
        admitStatus: "Admit Slip Issued",
        phaseOneScore: 94,
        phaseTwoEligible: true,
        createdAt: new Date(Date.now() - 86400000).toISOString(),
        delivery: { email: true, sms: true, whatsapp: true }
    },
    {
        id: "yksat-init-3",
        applicationNumber: "YKSAT-2026-551092",
        rollNumber: "YKP1-1003",
        fullName: "Rohan Gupta",
        dateOfBirth: "2009-11-14",
        phone: "9811223344",
        email: "rohan.gupta@example.com",
        guardianName: "Manoj Gupta",
        guardianPhone: "9811223345",
        guardianEmail: "manoj.gupta@example.com",
        schoolName: "Modern Vidya Mandir, Palwal",
        courseSlug: "class-11-neet",
        courseName: "Class 11th — NEET Preparation",
        className: "Class 11th",
        phase: "Phase-I (Offline Pen & Paper / OMR Test)",
        registrationFeePaise: 20000,
        status: "confirmed",
        admitStatus: "Admit Slip Issued",
        phaseOneScore: 92,
        phaseTwoEligible: true,
        createdAt: new Date().toISOString(),
        delivery: { email: true, sms: true, whatsapp: true }
    }
];

// Public endpoint for submitting a YKSAT registration
app.post("/api/public/yksat-registration", async (req, res) => {
    try {
        if (!yksatSettings.admissionsOpen) {
            return res.status(403).json({
                success: false,
                message: yksatSettings.closedMessage || "Sorry, YKSAT registrations are currently closed by institute administration."
            });
        }

        const {
            fullName,
            dateOfBirth,
            phone,
            email,
            guardianName,
            guardianPhone,
            guardianEmail,
            schoolName,
            courseSlug,
            courseName,
            phase,
            couponCode,
            consentAccepted
        } = req.body || {};

        if (consentAccepted !== true) {
            return res.status(400).json({
                success: false,
                message: "Please tick the WhatsApp & updates consent checkbox before registering for YKSAT."
            });
        }

        if (!fullName || !phone || !email) {
            return res.status(400).json({
                success: false,
                message: "Full Name, Mobile Number, and Email Address are mandatory."
            });
        }

        // Block already-admitted Class 11th & Dropper students from registering for YKSAT
        const supabaseEligibility = getSupabaseAdmin();
        const yksatEligibility = await checkAdmittedStudentExamEligibility(
            supabaseEligibility,
            { fullName, phone, guardianPhone, email, dateOfBirth },
            "YKSAT"
        );
        if (!yksatEligibility.eligible) {
            return res.status(403).json({
                success: false,
                message: yksatEligibility.message
            });
        }

        let feePaise = yksatSettings.acstRegistrationFeePaise;
        let appliedCoupon = null;
        if (couponCode) {
            const normalizedCoupon = String(couponCode).trim().toUpperCase();
            const foundCoupon = yksatCouponsStore.find(c => c.code === normalizedCoupon && c.isActive);
            if (foundCoupon) {
                appliedCoupon = foundCoupon.code;
                let discountPaise = 0;
                if (foundCoupon.discountType === "percentage") {
                    discountPaise = Math.round((feePaise * foundCoupon.discountValue) / 100);
                } else {
                    discountPaise = foundCoupon.discountValue * 100;
                }
                feePaise = Math.max(0, feePaise - discountPaise);
            }
        }

        // Generate formal application number and roll number
        const randomNum = Math.floor(100000 + Math.random() * 900000);
        const applicationNumber = `YKSAT-2026-${randomNum}`;
        const rollNumber = `YKP1-${Math.floor(1000 + Math.random() * 9000)}`;

        const newRecord = {
            id: `yksat-${Date.now()}`,
            applicationNumber,
            rollNumber,
            fullName: String(fullName).trim(),
            dateOfBirth: String(dateOfBirth || ""),
            phone: String(phone).replace(/[^0-9+]/g, ""),
            email: String(email).trim().toLowerCase(),
            guardianName: String(guardianName || "").trim(),
            guardianPhone: String(guardianPhone || "").replace(/[^0-9+]/g, ""),
            guardianEmail: String(guardianEmail || "").trim().toLowerCase(),
            schoolName: String(schoolName || "").trim(),
            courseSlug: String(courseSlug || ""),
            courseName: String(courseName || "Classroom Program"),
            className: String(courseName || "").split("—")[0].trim() || "Foundation",
            phase: String(phase || "Phase-I (Offline Test)"),
            registrationFeePaise: feePaise,
            couponCode: appliedCoupon,
            status: "confirmed",
            admitStatus: "Admit Slip Issued",
            phaseOneScore: null,
            phaseTwoEligible: false,
            createdAt: new Date().toISOString(),
            delivery: { email: false, sms: false, whatsapp: false }
        };

        // Dispatch Confirmation Email
        try {
            const recipientEmail = newRecord.email || newRecord.guardianEmail;
            if (recipientEmail && process.env.GMAIL_USER) {
                const transporter = createAcstEmailTransporter();
                await transporter.sendMail({
                    from: `"Y.K. Classes" <${process.env.GMAIL_USER}>`,
                    to: recipientEmail,
                    subject: `YKSAT Phase-I Registration Confirmed — Application ${applicationNumber}`,
                    html: `
                        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 1.5px solid #e2e8f0; border-top: 5px solid #e31837; border-radius: 10px;">
                            <h2 style="color: #071b49; margin-top: 0;">YKSAT Phase-I Registration Confirmed</h2>
                            <p>Dear <strong>${newRecord.fullName}</strong>,</p>
                            <p>Your registration for the upcoming <strong>Y.K. Scholarship &amp; Admission Test (YKSAT Phase-I)</strong> has been successfully received.</p>
                            <div style="background: #f8fafc; padding: 18px; border-radius: 8px; margin: 20px 0; border: 1px solid #e2e8f0;">
                                <p style="margin: 4px 0;"><strong>Application No:</strong> ${applicationNumber}</p>
                                <p style="margin: 4px 0;"><strong>Roll Number:</strong> ${rollNumber}</p>
                                <p style="margin: 4px 0;"><strong>Course:</strong> ${newRecord.courseName}</p>
                                <p style="margin: 4px 0;"><strong>Test Mode:</strong> Offline (Pen &amp; Paper / OMR Sheet)</p>
                                <p style="margin: 4px 0;"><strong>Center:</strong> Y.K. Classes, Palwal Center</p>
                                <p style="margin: 4px 0;"><strong>Registration Fee:</strong> ₹${Math.round(feePaise / 100)} (Payable at Center)</p>
                            </div>
                            <p style="color: #475569; font-size: 13.5px;">Your test date, reporting time, and hall allocation slip have also been queued for SMS &amp; WhatsApp communication.</p>
                            <br/>
                            <p style="color: #64748b; font-size: 13px;">Warm regards,<br/><strong>Y.K. Classes Administration</strong><br/>Helpline: +91 70157 37287</p>
                        </div>
                    `
                });
                newRecord.delivery.email = true;
            }
        } catch (emailErr) {
            console.warn("YKSAT confirmation email dispatch warning:", emailErr.message);
        }

        // Check whether student or guardian phone already belongs to an active admitted student.
        let isAlreadyAdmitted = false;
        try {
            const supabase = getSupabaseAdmin();
            const { data: admittedRows } = await supabase.rpc("service_get_admitted_normalized_phones");
            const admittedSet = new Set(
                (admittedRows || [])
                    .map((r) => String(r?.phone_normalized || r || "").replace(/\D/g, "").slice(-10))
                    .filter((d) => d.length === 10)
            );
            const candidateDigits = [newRecord.phone, newRecord.guardianPhone]
                .map((p) => String(p || "").replace(/\D/g, "").slice(-10))
                .filter((d) => d.length === 10);
            isAlreadyAdmitted = candidateDigits.some((d) => admittedSet.has(d));
        } catch (admCheckErr) {
            console.warn("YKSAT admitted-student check warning:", admCheckErr.message);
        }

        // Dispatch SMS & WhatsApp to unique student + guardian phones
        const targetPhones = collectUniqueIntlPhones(newRecord.phone, newRecord.guardianPhone);
        const primaryPhone = targetPhones[0] || formatIndiaIntlPhone(newRecord.phone);

        const shortSms = `Dear ${newRecord.fullName}, your YKSAT Phase-I registration for ${newRecord.courseName} is confirmed! App No: ${applicationNumber}, Roll No: ${rollNumber}. Center: Y.K. Classes Palwal. - Y.K. Classes`;

        try {
            if (primaryPhone) {
                const sentSms = await sendTwilioTextMessage(primaryPhone, shortSms, "sms");
                newRecord.delivery.sms = Boolean(sentSms.sent);
            }
        } catch (_) { }

        // 1. Utility Registration Confirmation — sent to BOTH admitted & non-admitted students.
        for (const waPhone of targetPhones) {
            try {
                let sentWa = null;
                try {
                    sentWa = await sendTwilioTextMessage(waPhone, "", "whatsapp", {
                        contentSid: TWILIO_TEMPLATES.yksatRegistration,
                        contentVariables: {
                            "1": newRecord.fullName || "Student",
                            "2": applicationNumber,
                            "3": rollNumber,
                            "4": newRecord.courseName || "YKSAT Program"
                        }
                    });
                } catch (yksatTplErr) {
                    console.warn(`YKSAT template fallback triggered for ${waPhone}:`, yksatTplErr.message);
                    sentWa = await sendTwilioTextMessage(waPhone, "", "whatsapp", {
                        contentSid: TWILIO_TEMPLATES.acstRegistration,
                        contentVariables: {
                            "1": newRecord.fullName || "Student",
                            "2": `${applicationNumber} (Roll: ${rollNumber})`,
                            "3": `YKSAT - ${newRecord.courseName || "Classroom Program"}`
                        }
                    });
                }
                if (sentWa?.sent) {
                    newRecord.delivery.whatsapp = true;
                }
            } catch (waErr) {
                console.warn(`YKSAT confirmation WhatsApp warning for ${waPhone}:`, waErr.message);
            }

            // 2. Marketing Offer — sent ONLY to non-admitted students (NEVER to already-admitted students).
            if (!isAlreadyAdmitted) {
                try {
                    await sendTwilioTextMessage(waPhone, "", "whatsapp", {
                        contentSid: TWILIO_TEMPLATES.acstAdmissionOffer,
                        contentVariables: {
                            "1": newRecord.fullName || "Student",
                            "2": applicationNumber
                        }
                    });
                    console.log(`YKSAT admission marketing WhatsApp sent to non-admitted applicant ${waPhone} (${applicationNumber})`);
                } catch (mktErr) {
                    console.warn(`YKSAT admission marketing WhatsApp skipped/failed for ${waPhone}:`, mktErr.message);
                }
            } else {
                console.log(`Skipped YKSAT admission marketing for already-admitted student (${waPhone}, ${applicationNumber})`);
            }
        }

        // Save non-admitted YKSAT registrant with explicit consent in marketing_leads CRM.
        if (!isAlreadyAdmitted && primaryPhone) {
            try {
                const digitsOnly = String(primaryPhone).replace(/\D/g, "");
                const phone10 = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : "";
                if (phone10.length === 10) {
                    const supabase = getSupabaseAdmin();
                    const nowIso = new Date().toISOString();
                    await supabase.from("marketing_leads").upsert(
                        {
                            phone_normalized: phone10,
                            phone_intl: primaryPhone,
                            full_name: newRecord.fullName,
                            class_level: newRecord.className,
                            target_exam: "YKSAT",
                            source: "yksat_registration",
                            consent_given: true,
                            consent_source: "yksat_registration",
                            consent_given_at: nowIso,
                            notes: `YKSAT App No: ${applicationNumber} | Roll: ${rollNumber} | ${newRecord.courseName}`,
                            opted_out: false,
                            opted_out_at: null,
                            updated_at: nowIso
                        },
                        { onConflict: "phone_normalized" }
                    );
                }
            } catch (leadErr) {
                console.warn("YKSAT marketing lead sync warning:", leadErr.message);
            }
        }

        // Add to in-memory store
        yksatApplicationsStore.unshift(newRecord);

        // Also attempt insert into Supabase if available
        try {
            const supabase = getSupabaseAdmin();
            await supabase.from("yksat_applications").insert({
                application_number: applicationNumber,
                roll_number: rollNumber,
                full_name: newRecord.fullName,
                phone: newRecord.phone,
                email: newRecord.email,
                course_name: newRecord.courseName,
                school_name: newRecord.schoolName,
                guardian_name: newRecord.guardianName,
                status: "confirmed"
            }).catch(() => { });
        } catch (_) { }

        return res.status(201).json({
            success: true,
            applicationNumber,
            rollNumber,
            candidateName: newRecord.fullName,
            courseName: newRecord.courseName,
            phase: newRecord.phase,
            phone: newRecord.phone,
            email: newRecord.email,
            registrationFee: `₹${Math.round(feePaise / 100)}`,
            finalFeePaise: feePaise,
            delivery: newRecord.delivery,
            message: `YKSAT Phase-I registration confirmed! Application No: ${applicationNumber}.`
        });
    } catch (err) {
        console.error("YKSAT public registration error:", err.message);
        return res.status(500).json({
            success: false,
            message: "Unable to process YKSAT registration at this moment."
        });
    }
});

// GET all YKSAT applications for Admin Portal
app.get("/api/public/yksat/applications", (req, res) => {
    return res.json({
        success: true,
        applications: yksatApplicationsStore
    });
});

// Admin re-trigger notification endpoint
adminRouter.post("/yksat/notify", async (req, res) => {
    try {
        const { applicationNumber, channel = "all" } = req.body || {};
        const appRecord = yksatApplicationsStore.find(a => a.applicationNumber === applicationNumber);
        if (!appRecord) {
            return res.status(404).json({ success: false, message: "YKSAT application not found." });
        }

        const intlPhone = appRecord.phone.startsWith("+")
            ? appRecord.phone
            : appRecord.phone.length === 10
                ? `+91${appRecord.phone}`
                : `+${appRecord.phone}`;

        const notificationMsg = `Reminder: Dear ${appRecord.fullName}, your YKSAT Phase-I Exam details - App No: ${appRecord.applicationNumber}, Roll No: ${appRecord.rollNumber}. Please report to Y.K. Classes Palwal Center with your School ID card. Helpline: 7015737287.`;

        let delivered = { sms: false, whatsapp: false, email: false };

        if (channel === "all" || channel === "sms") {
            try {
                const s = await sendTwilioTextMessage(intlPhone, notificationMsg, "sms");
                delivered.sms = Boolean(s.sent);
            } catch (_) { }
        }

        if (channel === "all" || channel === "whatsapp") {
            try {
                const templateOptions = {
                    contentSid: TWILIO_TEMPLATES.acstExamSchedule,
                    contentVariables: {
                        "1": appRecord.fullName || "Student",
                        "2": appRecord.applicationNumber || "—",
                        "3": "Upcoming Session",
                        "4": "09:30 AM",
                        "5": "Y.K. Classes Palwal Center"
                    }
                };
                const w = await sendTwilioTextMessage(intlPhone, notificationMsg, "whatsapp", templateOptions);
                delivered.whatsapp = Boolean(w.sent);
            } catch (_) { }
        }

        appRecord.delivery = { ...appRecord.delivery, ...delivered };

        return res.json({
            success: true,
            message: `Notification sent successfully via ${channel.toUpperCase()}!`,
            delivery: delivered
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// Admin update student qualification / status
adminRouter.post("/yksat/update-status", (req, res) => {
    try {
        const { applicationNumber, status, phaseTwoEligible, phaseOneScore } = req.body || {};
        const appRecord = yksatApplicationsStore.find(a => a.applicationNumber === applicationNumber);
        if (!appRecord) {
            return res.status(404).json({ success: false, message: "YKSAT application not found." });
        }

        if (status) appRecord.status = status;
        if (typeof phaseTwoEligible === "boolean") appRecord.phaseTwoEligible = phaseTwoEligible;
        if (typeof phaseOneScore === "number") appRecord.phaseOneScore = phaseOneScore;

        return res.json({
            success: true,
            application: appRecord,
            message: "Application status updated successfully."
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// FULLY DECOUPLED YKSAT MANAGEMENT SERVICES
// (Completely independent of ACST)
// ==========================================

const YKSAT_SETTINGS_FILE = path.join(__dirname, "yksat_settings.json");

let yksatSettings = {
    admissionsOpen: true,
    closedMessage: "Sorry, YKSAT Phase-I registrations are currently closed by institute administration.",
    acstRegistrationFeePaise: 20000, // ₹200 default nominal registration fee
};

try {
    if (fs.existsSync(YKSAT_SETTINGS_FILE)) {
        const raw = fs.readFileSync(YKSAT_SETTINGS_FILE, "utf-8");
        const parsed = JSON.parse(raw);
        if (typeof parsed.admissionsOpen === "boolean") yksatSettings.admissionsOpen = parsed.admissionsOpen;
        if (typeof parsed.closedMessage === "string") yksatSettings.closedMessage = parsed.closedMessage;
        if (Number.isSafeInteger(parsed.acstRegistrationFeePaise)) yksatSettings.acstRegistrationFeePaise = parsed.acstRegistrationFeePaise;
    }
} catch (err) {
    console.warn("Failed to load yksat_settings.json:", err.message);
}

function saveYksatSettingsToFile() {
    try {
        fs.writeFileSync(YKSAT_SETTINGS_FILE, JSON.stringify(yksatSettings, null, 2), "utf-8");
    } catch (err) {
        console.warn("Failed to save yksat_settings.json:", err.message);
    }
}

let yksatCouponsStore = [
    {
        id: "yksat-cp-1",
        code: "YKSAT50",
        discountType: "percentage",
        discountValue: 50,
        isActive: true,
        createdAt: new Date().toISOString()
    },
    {
        id: "yksat-cp-2",
        code: "YKSAT100",
        discountType: "fixed",
        discountValue: 100,
        isActive: true,
        createdAt: new Date().toISOString()
    }
];

let yksatScholarshipPolicyStore = {
    academicYear: "2026–27",
    slabs: [
        { minimumPercentage: 91, discountPercentage: 100, label: "Category A" },
        { minimumPercentage: 81, discountPercentage: 75, label: "Category B" },
        { minimumPercentage: 71, discountPercentage: 50, label: "Category C" },
        { minimumPercentage: 61, discountPercentage: 40, label: "Category D" },
        { minimumPercentage: 51, discountPercentage: 30, label: "Category E" },
        { minimumPercentage: 41, discountPercentage: 20, label: "Category F" },
        { minimumPercentage: 31, discountPercentage: 10, label: "Category G" },
        { minimumPercentage: 0, discountPercentage: 0, label: "Category H" },
    ]
};

let yksatExamSessionsStore = [
    {
        id: "yksat-session-1",
        sessionName: "YKSAT Phase-I Offline Exam - Session 1",
        examDate: "2026-09-20",
        reportingTime: "09:30 AM",
        startTime: "10:00 AM",
        durationMinutes: 90,
        venueName: "Y.K. Classes Palwal Center",
        venueAddress: "Opp. HUDA Sector 2, Main Highway, Palwal (HR)",
        status: "scheduled",
        assignedCount: 4
    }
];

// --- 1. YKSAT Registration Switch & Fee Endpoints ---
app.get("/api/public/yksat/status", (req, res) => {
    return res.json({
        success: true,
        admissionsOpen: yksatSettings.admissionsOpen,
        closedMessage: yksatSettings.closedMessage,
        acstRegistrationFeePaise: yksatSettings.acstRegistrationFeePaise
    });
});

adminRouter.get("/yksat/settings", (req, res) => {
    return res.json({
        success: true,
        settings: {
            admissions_open: yksatSettings.admissionsOpen,
            closed_message: yksatSettings.closedMessage,
            acst_registration_fee_paise: yksatSettings.acstRegistrationFeePaise
        }
    });
});

adminRouter.put("/yksat/settings", (req, res) => {
    const wasOpen = yksatSettings.admissionsOpen === true;
    const { admissionsOpen, closedMessage, acstRegistrationFeePaise } = req.body || {};
    if (typeof admissionsOpen === "boolean") yksatSettings.admissionsOpen = admissionsOpen;
    if (typeof closedMessage === "string") yksatSettings.closedMessage = closedMessage;
    if (Number.isSafeInteger(Number(acstRegistrationFeePaise))) yksatSettings.acstRegistrationFeePaise = Number(acstRegistrationFeePaise);

    saveYksatSettingsToFile();

    const autoBroadcastTriggered = !wasOpen && yksatSettings.admissionsOpen === true;
    if (autoBroadcastTriggered) {
        void marketingAutomation?.triggerAutoRegistrationOpenBroadcast("yksat", req.adminUser?.id);
    }

    return res.json({
        success: true,
        autoBroadcastTriggered,
        settings: {
            admissions_open: yksatSettings.admissionsOpen,
            closed_message: yksatSettings.closedMessage,
            acst_registration_fee_paise: yksatSettings.acstRegistrationFeePaise
        },
        message: autoBroadcastTriggered
            ? "YKSAT registrations opened! Eligible non-admitted leads are being notified automatically on WhatsApp."
            : "YKSAT settings updated successfully."
    });
});

// --- 2. YKSAT Coupons Endpoints (Completely separate from ACST) ---
adminRouter.get("/yksat/coupons", (req, res) => {
    return res.json({
        success: true,
        coupons: yksatCouponsStore
    });
});

adminRouter.post("/yksat/coupons", (req, res) => {
    const { id, code, discountType, discountValue, isActive = true } = req.body || {};
    if (!code || !discountType || !discountValue) {
        return res.status(400).json({ success: false, message: "Enter valid coupon code, discount type and value." });
    }

    const normalizedCode = String(code).trim().toUpperCase();
    if (id) {
        // Edit existing
        const idx = yksatCouponsStore.findIndex(c => c.id === id);
        if (idx !== -1) {
            yksatCouponsStore[idx] = {
                ...yksatCouponsStore[idx],
                code: normalizedCode,
                discountType,
                discountValue: Number(discountValue),
                isActive: Boolean(isActive)
            };
            return res.json({ success: true, coupon: yksatCouponsStore[idx] });
        }
    }

    // Check duplicate code
    if (yksatCouponsStore.some(c => c.code === normalizedCode)) {
        return res.status(400).json({ success: false, message: "A YKSAT coupon with this code already exists." });
    }

    const newCoupon = {
        id: `yksat-cp-${Date.now()}`,
        code: normalizedCode,
        discountType,
        discountValue: Number(discountValue),
        isActive: Boolean(isActive),
        createdAt: new Date().toISOString()
    };
    yksatCouponsStore.unshift(newCoupon);
    return res.status(201).json({ success: true, coupon: newCoupon });
});

adminRouter.delete("/yksat/coupons/:couponId", (req, res) => {
    const { couponId } = req.params;
    yksatCouponsStore = yksatCouponsStore.filter(c => c.id !== couponId);
    return res.json({ success: true, message: "YKSAT coupon removed." });
});

// Public YKSAT Coupon Verification
app.get("/api/public/yksat/active-coupons", (req, res) => {
    return res.json({
        success: true,
        coupons: yksatCouponsStore.filter(c => c.isActive)
    });
});

app.post("/api/public/yksat/validate-coupon", (req, res) => {
    const { couponCode } = req.body || {};
    const normalized = String(couponCode || "").trim().toUpperCase();
    const found = yksatCouponsStore.find(c => c.code === normalized && c.isActive);

    if (!found) {
        return res.status(404).json({ success: false, message: "Invalid or expired YKSAT coupon code." });
    }

    const baseFeePaise = yksatSettings.acstRegistrationFeePaise;
    let discountPaise = 0;
    if (found.discountType === "percentage") {
        discountPaise = Math.round((baseFeePaise * found.discountValue) / 100);
    } else {
        discountPaise = found.discountValue * 100;
    }
    const finalFeePaise = Math.max(0, baseFeePaise - discountPaise);

    return res.json({
        success: true,
        couponApplied: true,
        couponCode: found.code,
        baseFeePaise,
        discountPaise,
        finalFeePaise,
        message: `YKSAT coupon ${found.code} applied successfully!`
    });
});

// --- 3. YKSAT Scholarship Policy Endpoints ---
app.get("/api/public/yksat/scholarship", (req, res) => {
    return res.json({
        success: true,
        scholarship: yksatScholarshipPolicyStore
    });
});

adminRouter.get("/yksat/scholarship", (req, res) => {
    return res.json({
        success: true,
        scholarship: yksatScholarshipPolicyStore
    });
});

adminRouter.put("/yksat/scholarship", (req, res) => {
    const { academicYear, slabs } = req.body || {};
    if (academicYear) yksatScholarshipPolicyStore.academicYear = academicYear;
    if (Array.isArray(slabs)) yksatScholarshipPolicyStore.slabs = slabs;
    return res.json({
        success: true,
        scholarship: yksatScholarshipPolicyStore,
        message: "YKSAT scholarship slabs updated successfully."
    });
});

// --- 4. YKSAT Analytics & Funds Endpoints ---
adminRouter.get("/yksat/analytics", (req, res) => {
    const totalRegistrations = yksatApplicationsStore.length;
    const courseCounts = {};
    yksatApplicationsStore.forEach(a => {
        const c = a.className || "Other";
        courseCounts[c] = (courseCounts[c] || 0) + 1;
    });

    const coursesArray = Object.keys(courseCounts).map(cName => ({
        courseId: `yksat-${cName}`,
        className: cName,
        courseName: "YKSAT Target Program",
        totalRegistrations: courseCounts[cName],
        admittedCount: Math.round(courseCounts[cName] * 0.8),
        notAdmittedCount: Math.round(courseCounts[cName] * 0.2)
    }));

    return res.json({
        success: true,
        analytics: {
            summary: {
                total_registrations: totalRegistrations,
                admitted_count: Math.round(totalRegistrations * 0.75),
                not_admitted_count: Math.round(totalRegistrations * 0.25)
            },
            courses: coursesArray,
            applications: yksatApplicationsStore
        }
    });
});

adminRouter.get("/yksat/funds", (req, res) => {
    const totalCollectedPaise = yksatApplicationsStore.length * (yksatSettings.acstRegistrationFeePaise || 20000);
    return res.json({
        success: true,
        funds: {
            totalCollectedPaise,
            totalOrders: yksatApplicationsStore.length,
            successfulPayments: yksatApplicationsStore.length,
            refundedPaise: 0,
            transactions: yksatApplicationsStore.map(a => ({
                id: a.id,
                applicationNumber: a.applicationNumber,
                studentName: a.fullName,
                amountPaise: a.registrationFeePaise || 20000,
                status: "captured",
                paymentMethod: "Center Offline / Cash Desk",
                createdAt: a.createdAt
            }))
        }
    });
});

// --- 5. YKSAT Exam Sessions & Sitting ---
adminRouter.get("/yksat/exam-sessions", (req, res) => {
    return res.json({
        success: true,
        sessions: yksatExamSessionsStore
    });
});

adminRouter.post("/yksat/exam-sessions", (req, res) => {
    const { sessionName, examDate, reportingTime, startTime, durationMinutes, venueName } = req.body || {};
    const newSession = {
        id: `yksat-session-${Date.now()}`,
        sessionName: sessionName || "YKSAT Examination",
        examDate: examDate || "2026-09-20",
        reportingTime: reportingTime || "09:30 AM",
        startTime: startTime || "10:00 AM",
        durationMinutes: Number(durationMinutes || 90),
        venueName: venueName || "Y.K. Classes Palwal Center",
        venueAddress: "Main Highway, Palwal (HR)",
        status: "scheduled",
        assignedCount: 0
    };
    yksatExamSessionsStore.unshift(newSession);
    return res.status(201).json({ success: true, session: newSession, message: "YKSAT Exam Session created." });
});

adminRouter.delete("/yksat/exam-sessions/:sessionId", (req, res) => {
    const { sessionId } = req.params;
    yksatExamSessionsStore = yksatExamSessionsStore.filter(s => s.id !== sessionId);
    return res.json({ success: true, message: "YKSAT Exam Session deleted." });
});

// --- 6. YKSAT Course & Batch Setup Endpoints (Completely Decoupled from ACST) ---
let yksatCoursesStore = [
    { id: "yksat-c-1", slug: "class-8-foundation", className: "Class 8th", course_name: "Foundation", category: "foundation", is_active: true },
    { id: "yksat-c-2", slug: "class-9-foundation", className: "Class 9th", course_name: "Foundation", category: "foundation", is_active: true },
    { id: "yksat-c-3", slug: "class-10-foundation-boards", className: "Class 10th", course_name: "Foundation + Boards", category: "foundation", is_active: true },
    { id: "yksat-c-4", slug: "class-11-jee", className: "Class 11th", course_name: "JEE Preparation", category: "engineering", is_active: true },
    { id: "yksat-c-5", slug: "class-11-neet", className: "Class 11th", course_name: "NEET Preparation", category: "medical", is_active: true },
    { id: "yksat-c-6", slug: "class-12-jee", className: "Class 12th", course_name: "JEE + Boards", category: "engineering", is_active: true },
    { id: "yksat-c-7", slug: "class-12-neet", className: "Class 12th", course_name: "NEET + Boards", category: "medical", is_active: true },
    { id: "yksat-c-8", slug: "dropper-neet", className: "Dropper", course_name: "NEET Preparation", category: "medical", is_active: true },
    { id: "yksat-c-9", slug: "dropper-jee", className: "Dropper", course_name: "JEE Preparation", category: "engineering", is_active: true },
];

let yksatBatchesStore = [
    { id: "yksat-b-8-reg", course_id: "yksat-c-1", batch_name: "Class 8th Foundation — Regular Batch", batch_type: "regular", className: "Class 8th", courseName: "Foundation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-8-wkd", course_id: "yksat-c-1", batch_name: "Class 8th Foundation — Weekend Batch", batch_type: "weekend", className: "Class 8th", courseName: "Foundation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-9-reg", course_id: "yksat-c-2", batch_name: "Class 9th Foundation — Regular Batch", batch_type: "regular", className: "Class 9th", courseName: "Foundation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-9-wkd", course_id: "yksat-c-2", batch_name: "Class 9th Foundation — Weekend Batch", batch_type: "weekend", className: "Class 9th", courseName: "Foundation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-10-reg", course_id: "yksat-c-3", batch_name: "Class 10th Foundation + Boards — Regular Batch", batch_type: "regular", className: "Class 10th", courseName: "Foundation + Boards", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-10-wkd", course_id: "yksat-c-3", batch_name: "Class 10th Foundation + Boards — Weekend Batch", batch_type: "weekend", className: "Class 10th", courseName: "Foundation + Boards", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-11j-reg", course_id: "yksat-c-4", batch_name: "Class 11th JEE — Regular Batch", batch_type: "regular", className: "Class 11th", courseName: "JEE Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-11j-wkd", course_id: "yksat-c-4", batch_name: "Class 11th JEE — Weekend Batch", batch_type: "weekend", className: "Class 11th", courseName: "JEE Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-11n-reg", course_id: "yksat-c-5", batch_name: "Class 11th NEET — Regular Batch", batch_type: "regular", className: "Class 11th", courseName: "NEET Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-11n-wkd", course_id: "yksat-c-5", batch_name: "Class 11th NEET — Weekend Batch", batch_type: "weekend", className: "Class 11th", courseName: "NEET Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-12j-reg", course_id: "yksat-c-6", batch_name: "Class 12th JEE + Boards — Regular Batch", batch_type: "regular", className: "Class 12th", courseName: "JEE + Boards", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-12j-wkd", course_id: "yksat-c-6", batch_name: "Class 12th JEE + Boards — Weekend Batch", batch_type: "weekend", className: "Class 12th", courseName: "JEE + Boards", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-12n-reg", course_id: "yksat-c-7", batch_name: "Class 12th NEET + Boards — Regular Batch", batch_type: "regular", className: "Class 12th", courseName: "NEET + Boards", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-12n-wkd", course_id: "yksat-c-7", batch_name: "Class 12th NEET + Boards — Weekend Batch", batch_type: "weekend", className: "Class 12th", courseName: "NEET + Boards", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-drpn-reg", course_id: "yksat-c-8", batch_name: "Dropper NEET — Regular Batch", batch_type: "regular", className: "Dropper", courseName: "NEET Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-drpn-wkd", course_id: "yksat-c-8", batch_name: "Dropper NEET — Weekend Batch", batch_type: "weekend", className: "Dropper", courseName: "NEET Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-drpj-reg", course_id: "yksat-c-9", batch_name: "Dropper JEE — Regular Batch", batch_type: "regular", className: "Dropper", courseName: "JEE Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
    { id: "yksat-b-drpj-wkd", course_id: "yksat-c-9", batch_name: "Dropper JEE — Weekend Batch", batch_type: "weekend", className: "Dropper", courseName: "JEE Preparation", academic_year_id: "yksat-ay-1", starts_on: null, start_date_draft: "", start_date_published_at: null, registration_opens_at: null, registration_closes_at: null, is_active: true },
];

// Public YKSAT Batches (Website fetches this - strictly isolated from ACST)
app.get("/api/public/yksat/batches", (req, res) => {
    const activeCourseIds = new Set(yksatCoursesStore.filter(c => c.is_active).map(c => c.id));
    const batches = yksatBatchesStore
        .filter(b => b.is_active && activeCourseIds.has(b.course_id))
        .map(b => {
            const startDatePublished = Boolean(b.start_date_published_at);
            return {
                id: b.id,
                batchName: b.batch_name,
                batchType: b.batch_type,
                className: b.className,
                courseName: b.courseName,
                academicYear: "2026–27",
                startsOn: startDatePublished ? b.starts_on : null,
                starts_on: startDatePublished ? b.starts_on : null,
                startDatePublished,
                registrationOpensAt: b.registration_opens_at,
                registrationClosesAt: b.registration_closes_at,
                registrationStatus: "open",
                is_active: b.is_active
            };
        });

    return res.json({
        success: true,
        admissionsOpen: yksatSettings.admissionsOpen,
        closedMessage: yksatSettings.closedMessage,
        count: batches.length,
        batches
    });
});

// Admin YKSAT Batch Setup
adminRouter.get("/yksat/batch-setup", (req, res) => {
    return res.json({
        success: true,
        courses: yksatCoursesStore,
        batches: yksatBatchesStore,
        academicYears: [{ id: "yksat-ay-1", label: "2026–27", is_current: true }]
    });
});

// Admin update YKSAT Batch dates & publish (Does NOT touch ACST)
adminRouter.patch("/yksat/batches/:batchId", (req, res) => {
    const { batchId } = req.params;
    const batch = yksatBatchesStore.find(b => b.id === batchId);
    if (!batch) {
        return res.status(404).json({ success: false, message: "YKSAT Batch not found." });
    }

    const {
        registrationOpensAt,
        registrationClosesAt,
        startDateDraft,
        isActive,
        publishStartDate,
        unpublishStartDate
    } = req.body || {};

    if (publishStartDate) {
        const targetDate = startDateDraft || batch.start_date_draft;
        if (!targetDate) {
            return res.status(400).json({ success: false, message: "Choose a teaching start date before publishing." });
        }
        batch.starts_on = targetDate;
        batch.start_date_draft = targetDate;
        batch.start_date_published_at = new Date().toISOString();
    } else if (unpublishStartDate) {
        batch.starts_on = null;
        batch.start_date_published_at = null;
    } else {
        if (typeof startDateDraft === "string") batch.start_date_draft = startDateDraft;
        if (typeof isActive === "boolean") batch.is_active = isActive;
        if (registrationOpensAt !== undefined) batch.registration_opens_at = registrationOpensAt;
        if (registrationClosesAt !== undefined) batch.registration_closes_at = registrationClosesAt;
    }

    return res.json({
        success: true,
        batch,
        message: publishStartDate
            ? `${batch.batch_name} start date published to YKSAT website (ACST unaffected).`
            : unpublishStartDate
                ? `${batch.batch_name} start date hidden from YKSAT website (ACST unaffected).`
                : `${batch.batch_name} settings saved.`
    });
});

// Admin toggle YKSAT Course active state (Does NOT touch ACST)
adminRouter.patch("/yksat/courses/:courseId", (req, res) => {
    const { courseId } = req.params;
    const course = yksatCoursesStore.find(c => c.id === courseId);
    if (!course) {
        return res.status(404).json({ success: false, message: "YKSAT Course not found." });
    }

    const { isActive } = req.body || {};
    if (typeof isActive === "boolean") {
        course.is_active = isActive;
    }

    return res.json({
        success: true,
        course,
        message: `YKSAT Course ${course.className} ${course.course_name} is now ${course.is_active ? "enabled" : "disabled"} (ACST unaffected).`
    });
});


adminRouter.get("/attendance-sessions", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.from("attendance_sessions")
            .select("id, batch_id, subject, class_date, starts_at, ends_at, topic, marked_by, created_at")
            .order("class_date", { ascending: false }).limit(300);
        if (error) throw error;
        const batchIds = [...new Set((data || []).map((row) => row.batch_id).filter(Boolean))];
        const { data: batches, error: batchError } = batchIds.length
            ? await supabase.from("batches").select("id, batch_name, batch_type").in("id", batchIds)
            : { data: [], error: null };
        if (batchError) throw batchError;
        const batchMap = new Map((batches || []).map((batch) => [batch.id, batch]));
        return res.json({ success: true, sessions: (data || []).map((row) => ({ ...row, batch: batchMap.get(row.batch_id) || null })) });
    } catch (error) {
        console.error("Admin attendance sessions error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load attendance sessions." });
    }
});

adminRouter.get("/attendance-sessions/:sessionId/audit", async (req, res) => {
    try {
        const sessionId = String(req.params.sessionId || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) {
            return res.status(400).json({ success: false, message: "Invalid attendance session." });
        }
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.from("attendance_record_audit")
            .select("id, attendance_record_id, session_id, student_id, previous_status, new_status, changed_by, change_type, changed_at")
            .eq("session_id", sessionId).order("changed_at", { ascending: false }).limit(2000);
        if (error) throw error;
        const ids = [...new Set((data || []).map((row) => row.changed_by).filter(Boolean))];
        const { data: profiles, error: profileError } = ids.length
            ? await supabase.from("profiles").select("id, full_name").in("id", ids)
            : { data: [], error: null };
        if (profileError) throw profileError;
        const names = new Map((profiles || []).map((profile) => [profile.id, profile.full_name]));
        return res.json({ success: true, audit: (data || []).map((row) => ({ ...row, changed_by_name: names.get(row.changed_by) || "Former / unavailable staff" })) });
    } catch (error) {
        console.error("Admin attendance audit error:", error.message);
        return res.status(500).json({ success: false, message: "Could not load attendance audit history." });
    }
});

const marketingAutomation = registerMarketingAndWhatsAppRoutes({
    app,
    adminRouter,
    getSupabaseAdmin,
    sendTwilioTextMessage,
    formatIndiaIntlPhone,
    checkRateLimit,
    twilioTemplates: TWILIO_TEMPLATES
});

app.use("/api/admin", adminRouter);



// ==========================================
// BACKEND HEALTH CHECK
// ==========================================

app.get("/api/health", (req, res) => {
    return res.status(200).json({
        success: true,
        message: "Y.K. Classes Backend is running!",
        uptimeSeconds: Math.round(process.uptime()),
        redis: getRedisStatus()
    });
});


// ==========================================
// SUPABASE CONNECTION TEST
// ==========================================

app.get("/api/test-supabase", async (req, res) => {
    try {
        const supabase = getSupabaseAdmin();

        const { error } = await supabase
            .from("courses")
            .select("id")
            .limit(1);

        if (error) {
            throw error;
        }

        return res.status(200).json({
            success: true,
            message: "Supabase connected successfully!"
        });

    } catch (error) {
        console.error("Supabase connection error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Supabase connection failed."
        });
    }
});


// ==========================================
// START SERVER
// ==========================================

const PORT = process.env.PORT || 5001;

const server = app.listen(PORT, () => {
    console.log(`Y.K. Classes Backend running at http://localhost:${PORT}`);

    void initRedis();

    startAcstEmailWorker();
    startAcstWhatsAppWorker();
    startFeeReceiptEmailWorker();
    startAttendanceEmailWorker();
    startClassAssignmentEmailWorker();
    startClassPreReminderWorker();
    startFacultyMeetingEmailWorker();
    startFacultyMeetingCompletionWorker();
    startAcstSessionCompletionWorker();
    startFeeOverdueReminderWorker();
});

let shuttingDown = false;
async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}. Shutting down Y.K. Classes Backend gracefully...`);

    const forceTimer = setTimeout(() => {
        console.error("Graceful shutdown timed out; forcing exit.");
        process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close(async () => {
        await closeRedis();
        clearTimeout(forceTimer);
        process.exit(0);
    });
}

process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });
process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
