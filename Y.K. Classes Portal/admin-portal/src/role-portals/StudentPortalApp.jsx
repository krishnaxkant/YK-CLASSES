import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Award,
  Bell,
  BookOpen,
  Calendar,
  CalendarDays,
  CheckCircle2,
  Clock3,
  CreditCard,
  GraduationCap,
  Lock,
  LogOut,
  MessageSquare,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  Wallet,
  X
} from "lucide-react";
import { supabase } from "./lib/supabase";
import { navigatePortal } from "../lib/portalNavigation";

const BACKEND = (import.meta.env.VITE_BACKEND_URL || "http://localhost:5001").replace(/\/$/, "");
const rupees = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const dateText = (value) =>
  value
    ? new Date(`${String(value).slice(0, 10)}T00:00:00`).toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      })
    : "—";

async function api(path, token, options = {}) {
  const response = await fetch(`${BACKEND}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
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

export default function StudentPortalApp() {
  const [session, setSession] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [acstStatus, setAcstStatus] = useState(null);
  const [timetable, setTimetable] = useState([]);
  const [timetableError, setTimetableError] = useState("");
  const [attendance, setAttendance] = useState({
    summary: { total: 0, attended: 0, absent: 0, percentage: 0 },
    subjects: [],
    records: [],
  });
  const [attendanceError, setAttendanceError] = useState("");
  const [notifications, setNotifications] = useState([]);
  const [myReviews, setMyReviews] = useState([]);
  const [myComplaints, setMyComplaints] = useState([]);
  const [reviewRating, setReviewRating] = useState(5);
  const [reviewText, setReviewText] = useState("");
  const [reviewSaving, setReviewSaving] = useState(false);
  const [complaintCategory, setComplaintCategory] = useState("academic");
  const [complaintSubject, setComplaintSubject] = useState("");
  const [complaintDescription, setComplaintDescription] = useState("");
  const [complaintSaving, setComplaintSaving] = useState(false);

  const [activeTab, setActiveTab] = useState("dashboard");
  const [showSettingsMenu, setShowSettingsMenu] = useState(false);
  const [showAcstModal, setShowAcstModal] = useState(false);
  const [acstCourseId, setAcstCourseId] = useState("");
  const [acstBatchType, setAcstBatchType] = useState("regular");
  const [acstConsent, setAcstConsent] = useState(false);
  const [acstApplying, setAcstApplying] = useState(false);

  const [loading, setLoading] = useState(true);
  const [busyInstallment, setBusyInstallment] = useState("");
  const [busyRegistration, setBusyRegistration] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const loadAcstStatus = useCallback(async (token) => {
    if (!token) return;
    try {
      const data = await api("/api/student/acst-status", token);
      setAcstStatus(data);
      if (data?.eligibleCourses?.length && !acstCourseId) {
        setAcstCourseId(data.eligibleCourses[0].id);
      }
    } catch {
      setAcstStatus(null);
    }
  }, [acstCourseId]);

  const loadDashboard = useCallback(async (activeSession) => {
    if (!activeSession?.access_token) {
      setDashboard(null);
      setTimetable([]);
      setAttendance({ summary: { total: 0, attended: 0, absent: 0, percentage: 0 }, subjects: [], records: [] });
      setNotifications([]);
      setMyReviews([]);
      setMyComplaints([]);
      setAcstStatus(null);
      setActiveTab("dashboard");
      setLoading(false);
      window.localStorage.removeItem("yk-classes-portal-role");
      if (window.location.pathname.startsWith("/student")) navigatePortal("/?role=student");
      return;
    }
    setLoading(true);
    setError("");
    setAttendance({ summary: { total: 0, attended: 0, absent: 0, percentage: 0 }, subjects: [], records: [] });
    setAttendanceError("");
    setNotifications([]);

    try {
      const dashboardData = await api("/api/student/dashboard", activeSession.access_token);
      setDashboard(dashboardData);
      loadAcstStatus(activeSession.access_token);

      if (dashboardData?.student?.accessMode === "active") {
        try {
          const timetableData = await api("/api/student/timetable", activeSession.access_token);
          setTimetable(timetableData.entries || []);
          setTimetableError("");
        } catch (timetableLoadError) {
          setTimetable([]);
          setTimetableError(timetableLoadError.message);
        }
        try {
          const attendanceData = await api("/api/student/attendance", activeSession.access_token);
          setAttendance(attendanceData);
          setAttendanceError("");
        } catch (attendanceLoadError) {
          setAttendanceError(attendanceLoadError.message);
        }
        try {
          const notificationData = await api("/api/student/notifications", activeSession.access_token);
          setNotifications(notificationData.notifications || []);
        } catch {
          setNotifications([]);
        }
        try {
          const reviewData = await api("/api/student/reviews", activeSession.access_token);
          setMyReviews(reviewData.reviews || []);
        } catch {
          setMyReviews([]);
        }
        try {
          const complaintData = await api("/api/student/complaints", activeSession.access_token);
          setMyComplaints(complaintData.complaints || []);
        } catch {
          setMyComplaints([]);
        }
        setActiveTab((current) => current || "dashboard");
      } else {
        setTimetable([]);
        setActiveTab("fees");
        setTimetableError("");
        setAttendance({ summary: { total: 0, attended: 0, absent: 0, percentage: 0 }, subjects: [], records: [] });
        setNotifications([]);
        setMyReviews([]);
        setMyComplaints([]);
      }
    } catch (e) {
      setError(e.message);
      setDashboard(null);
    } finally {
      setLoading(false);
    }
  }, [loadAcstStatus]);

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      setError("Portal Supabase settings are missing. Configure the unified Portal .env file.");
      return;
    }
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session || null);
      loadDashboard(data.session || null);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      loadDashboard(nextSession);
    });
    return () => listener.subscription.unsubscribe();
  }, [loadDashboard]);

  const submitReview = async (event) => {
    event.preventDefault();
    setReviewSaving(true);
    setError("");
    try {
      const result = await api("/api/student/reviews", session?.access_token, {
        method: "POST",
        body: JSON.stringify({ rating: reviewRating, reviewText }),
      });
      setNotice(result.message);
      setReviewText("");
      const reviewData = await api("/api/student/reviews", session?.access_token);
      setMyReviews(reviewData.reviews || []);
    } catch (e) {
      setError(e.message);
    } finally {
      setReviewSaving(false);
    }
  };

  const submitComplaint = async (event) => {
    event.preventDefault();
    setComplaintSaving(true);
    setError("");
    try {
      const result = await api("/api/student/complaints", session?.access_token, {
        method: "POST",
        body: JSON.stringify({
          category: complaintCategory,
          subject: complaintSubject,
          description: complaintDescription,
        }),
      });
      setNotice(result.message);
      setComplaintSubject("");
      setComplaintDescription("");
      const complaintData = await api("/api/student/complaints", session?.access_token);
      setMyComplaints(complaintData.complaints || []);
    } catch (e) {
      setError(e.message);
    } finally {
      setComplaintSaving(false);
    }
  };

  const logout = async () => {
    window.localStorage.removeItem("yk-classes-portal-role");
    await supabase?.auth.signOut();
    navigatePortal("/?role=student");
  };

  const payInstallment = async (installment) => {
    if (!session?.access_token) return;
    setBusyInstallment(installment.id);
    setError("");
    setNotice("");
    try {
      const order = await api(`/api/student/installments/${installment.id}/create-order`, session.access_token, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (order.alreadyPaid) {
        setNotice(order.message || "Payment verified and recorded.");
        await loadDashboard(session);
        setBusyInstallment("");
        return;
      }
      await loadRazorpay();
      const checkout = new window.Razorpay({
        key: order.keyId,
        amount: order.amountPaise,
        currency: order.currency,
        name: "Y.K. Classes",
        description: order.description || "Tuition fee installment",
        order_id: order.orderId,
        prefill: { name: order.studentName },
        theme: { color: "#6366f1" },
        handler: async (payment) => {
          try {
            const verification = await api(
              "/api/student/installments/verify-payment",
              session.access_token,
              { method: "POST", body: JSON.stringify(payment) }
            );
            if (verification.accountClosed) {
              setNotice(verification.message || "All outstanding dues are paid. Student Portal access is now closed.");
              setDashboard(null);
              await supabase.auth.signOut();
              setSession(null);
            } else {
              setNotice(verification.message || "Payment verified. Your fee record has been updated.");
              await loadDashboard(session);
            }
          } catch (e) {
            setError(e.message);
          } finally {
            setBusyInstallment("");
          }
        },
        modal: { ondismiss: () => setBusyInstallment("") },
      });
      checkout.on("payment.failed", (failure) => {
        setError(failure.error?.description || "Payment failed. Your fee status was not changed.");
        setBusyInstallment("");
      });
      checkout.open();
    } catch (e) {
      setError(e.message);
      setBusyInstallment("");
    }
  };

  const payRegistrationFee = async (enrollment) => {
    if (!session?.access_token) return;
    setBusyRegistration(enrollment.id);
    setError("");
    setNotice("");
    try {
      const order = await api(
        `/api/student/enrollments/${enrollment.id}/registration-fee/create-order`,
        session.access_token,
        { method: "POST", body: JSON.stringify({}) }
      );
      if (order.alreadyPaid) {
        setNotice(order.message || "Registration fee already paid.");
        await loadDashboard(session);
        setBusyRegistration("");
        return;
      }
      await loadRazorpay();
      const checkout = new window.Razorpay({
        key: order.keyId,
        amount: order.amountPaise,
        currency: order.currency,
        name: "Y.K. Classes",
        description: order.description || "Enrollment registration fee",
        order_id: order.orderId,
        prefill: { name: order.studentName },
        theme: { color: "#6366f1" },
        handler: async (payment) => {
          try {
            const result = await api(
              "/api/student/enrollments/registration-fee/verify-payment",
              session.access_token,
              { method: "POST", body: JSON.stringify(payment) }
            );
            setNotice(result.message || "Registration fee payment verified.");
            if (result.accountClosed) {
              setDashboard(null);
              await supabase.auth.signOut();
              setSession(null);
            } else {
              await loadDashboard(session);
            }
          } catch (e) {
            setError(e.message);
          } finally {
            setBusyRegistration("");
          }
        },
        modal: { ondismiss: () => setBusyRegistration("") },
      });
      checkout.on("payment.failed", (failure) => {
        setError(failure.error?.description || "Registration-fee payment failed. Your fee status was not changed.");
        setBusyRegistration("");
      });
      checkout.open();
    } catch (e) {
      setError(e.message);
      setBusyRegistration("");
    }
  };

  const handleAcstRegister = async () => {
    if (!session?.access_token || !acstCourseId || !acstConsent) return;
    setAcstApplying(true);
    setError("");
    setNotice("");
    try {
      const order = await api("/api/student/acst/create-order", session.access_token, {
        method: "POST",
        body: JSON.stringify({
          courseId: acstCourseId,
          batchType: acstBatchType,
          consentAccepted: acstConsent,
        }),
      });

      await loadRazorpay();
      const checkout = new window.Razorpay({
        key: order.keyId,
        amount: order.amountPaise,
        currency: order.currency,
        name: "Y.K. Classes",
        description: `ACST Registration · Class ${order.targetClass}`,
        order_id: order.orderId,
        prefill: {
          name: order.studentName,
          email: order.studentEmail,
          contact: order.studentPhone,
        },
        theme: { color: "#6366f1" },
        handler: async (payment) => {
          try {
            const result = await api("/api/student/acst/verify-payment", session.access_token, {
              method: "POST",
              body: JSON.stringify({
                razorpay_order_id: payment.razorpay_order_id,
                razorpay_payment_id: payment.razorpay_payment_id,
                razorpay_signature: payment.razorpay_signature,
                courseId: acstCourseId,
                batchType: acstBatchType,
              }),
            });
            setNotice(result.message || "ACST registration completed successfully!");
            setShowAcstModal(false);
            setAcstConsent(false);
            await loadAcstStatus(session.access_token);
            await loadDashboard(session);
          } catch (e) {
            setError(e.message);
          } finally {
            setAcstApplying(false);
          }
        },
        modal: { ondismiss: () => setAcstApplying(false) },
      });
      checkout.on("payment.failed", (failure) => {
        setError(failure.error?.description || "Payment failed. Please retry.");
        setAcstApplying(false);
      });
      checkout.open();
    } catch (e) {
      setError(e.message);
      setAcstApplying(false);
    }
  };

  const markNotificationRead = async (notificationId) => {
    try {
      await api(`/api/student/notifications/${notificationId}/read`, session?.access_token, {
        method: "PATCH",
        body: JSON.stringify({}),
      });
      setNotifications((current) =>
        current.map((item) => (item.id === notificationId ? { ...item, read_at: new Date().toISOString() } : item))
      );
    } catch (e) {
      setError(e.message);
    }
  };

  const enrollments = dashboard?.enrollments || [];
  const feeOnly = dashboard?.student?.accessMode === "fees_only";

  // Pending fee breakdowns
  const totalRegPendingPaise = useMemo(() => {
    return enrollments.reduce((sum, e) => sum + Number(e.registrationFeePendingPaise || 0), 0);
  }, [enrollments]);

  const totalInstPendingPaise = useMemo(() => {
    return enrollments.reduce((total, enrollment) => {
      return (
        total +
        (enrollment.installments || []).reduce(
          (sum, i) => sum + Number(i.pendingPaise || 0),
          0
        )
      );
    }, 0);
  }, [enrollments]);

  const totalPendingPaise = useMemo(() => {
    return totalRegPendingPaise + totalInstPendingPaise;
  }, [totalRegPendingPaise, totalInstPendingPaise]);

  // Lookup the student's most recently captured payment (cash at desk, admission payment, or online payment)
  const latestCapturedPayment = useMemo(() => {
    const list = (dashboard?.payments || [])
      .filter((p) => p.status === "captured")
      .map((p) => {
        const rawDate = p.captured_at || p.created_at;
        return {
          ...p,
          dateObj: rawDate ? new Date(rawDate) : null,
        };
      })
      .filter((p) => p.dateObj && !isNaN(p.dateObj.getTime()))
      .sort((a, b) => b.dateObj.getTime() - a.dateObj.getTime());
    return list[0] || null;
  }, [dashboard?.payments]);

  // Calculate overdue installments based on due dates
  const overdueInstallments = useMemo(() => {
    const list = [];
    const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

    for (const enrollment of enrollments) {
      for (const inst of enrollment.installments || []) {
        const pendingPaise = Number(inst.pendingPaise || 0);
        if (pendingPaise > 0 && inst.dueDate) {
          const instDueStr = String(inst.dueDate).slice(0, 10);
          if (instDueStr <= todayStr) {
            let daysOverdue = 0;
            if (instDueStr < todayStr) {
              const dueD = new Date(`${instDueStr}T00:00:00`);
              const todayD = new Date(`${todayStr}T00:00:00`);
              daysOverdue = Math.max(1, Math.round((todayD - dueD) / (1000 * 60 * 60 * 24)));
            }
            list.push({
              ...inst,
              daysOverdue,
              courseName: enrollment.course?.course_name,
            });
          }
        }
      }
    }
    return list.sort((a, b) => b.daysOverdue - a.daysOverdue);
  }, [enrollments]);

  const worstOverdue = overdueInstallments[0] || null;

  // Dynamic 7-day payment grace period vs overdue lock logic:
  // 1. If totalPendingPaise === 0: student owes nothing, fully unlocked.
  // 2. If student has paid ANY fee recently (latestCapturedPayment exists):
  //    - If <= 7 days since that payment: UNLOCKED for 7 days grace countdown.
  //    - If > 7 days since that payment without clearing remaining dues: LOCKED into fee-only mode.
  // 3. If student has NOT made any payment yet:
  //    - Fallback to worstOverdue due date: <= 7 days overdue is grace warning; > 7 days is locked.
  const {
    isPastGracePeriodLocked,
    isInGracePeriodWarning,
    graceDaysRemaining,
    graceSource, // "payment" | "due_date" | null
    gracePaymentDateText,
  } = useMemo(() => {
    if (totalPendingPaise <= 0) {
      return {
        isPastGracePeriodLocked: false,
        isInGracePeriodWarning: false,
        graceDaysRemaining: 7,
        graceSource: null,
        gracePaymentDateText: "",
      };
    }

    const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const todayD = new Date(`${todayStr}T00:00:00`);

    if (latestCapturedPayment?.dateObj) {
      const payISTStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(latestCapturedPayment.dateObj);
      const payD = new Date(`${payISTStr}T00:00:00`);
      const daysSincePayment = Math.max(0, Math.floor((todayD.getTime() - payD.getTime()) / (1000 * 60 * 60 * 24)));

      if (daysSincePayment > 7) {
        return {
          isPastGracePeriodLocked: true,
          isInGracePeriodWarning: false,
          graceDaysRemaining: 0,
          graceSource: "payment",
          gracePaymentDateText: payISTStr,
        };
      } else {
        return {
          isPastGracePeriodLocked: false,
          isInGracePeriodWarning: true,
          graceDaysRemaining: Math.max(0, 7 - daysSincePayment),
          graceSource: "payment",
          gracePaymentDateText: payISTStr,
        };
      }
    }

    if (worstOverdue) {
      if (worstOverdue.daysOverdue > 7) {
        return {
          isPastGracePeriodLocked: true,
          isInGracePeriodWarning: false,
          graceDaysRemaining: 0,
          graceSource: "due_date",
          gracePaymentDateText: "",
        };
      } else {
        return {
          isPastGracePeriodLocked: false,
          isInGracePeriodWarning: true,
          graceDaysRemaining: Math.max(0, 7 - worstOverdue.daysOverdue),
          graceSource: "due_date",
          gracePaymentDateText: "",
        };
      }
    }

    return {
      isPastGracePeriodLocked: false,
      isInGracePeriodWarning: false,
      graceDaysRemaining: 7,
      graceSource: null,
      gracePaymentDateText: "",
    };
  }, [totalPendingPaise, latestCapturedPayment, worstOverdue]);

  // Synthesize instant in-portal fee notification when student has overdue/pending dues
  const combinedNotifications = useMemo(() => {
    const list = [...notifications];
    if (feeOnly) {
      list.unshift({
        id: "withdrawn-fee-settlement",
        title: "🛑 Admission Cancelled · Fee Settlement Due",
        body: `Y.K. Classes se aapka admission cancel ho chuka hai. Aapki ₹${(totalPendingPaise / 100).toLocaleString("en-IN")} fees pending hai, ise jald se jald submit kijiye. Fee submit hone ke baad aapka is portal par se access hat jaayega.`,
        created_at: new Date().toISOString(),
        read_at: null,
      });
    } else if (totalPendingPaise > 0) {
      const breakdownText =
        totalRegPendingPaise > 0 && totalInstPendingPaise > 0
          ? ` (Registration Fee: ₹${(totalRegPendingPaise / 100).toLocaleString("en-IN")} + Tuition: ₹${(totalInstPendingPaise / 100).toLocaleString("en-IN")})`
          : totalRegPendingPaise > 0
          ? ` (Registration Fee: ₹${(totalRegPendingPaise / 100).toLocaleString("en-IN")})`
          : worstOverdue
          ? ` (${worstOverdue.label}: ₹${(worstOverdue.pendingPaise / 100).toLocaleString("en-IN")})`
          : "";

      if (isPastGracePeriodLocked) {
        list.unshift({
          id: "fee-locked-grace-expired",
          title: "🔒 Student Portal Locked (7-Day Grace Expired)",
          body: `Aapki pending fees ₹${(totalPendingPaise / 100).toLocaleString("en-IN")}${breakdownText} 7 days ke grace period me submit na hone ke karan portal lock kar diya gaya hai. Timetable, Attendance aur baaki sabhi access band hain. Kripya fees portal se online pay karein ya office me deposit karein. Koi bhi pending fee bharte hi portal turant 7 days ke liye dobara unlock ho jaayega!`,
          created_at: new Date().toISOString(),
          read_at: null,
        });
      } else if (isInGracePeriodWarning) {
        list.unshift({
          id: "fee-grace-active",
          title:
            graceSource === "payment"
              ? `🟢 Payment Received · ${graceDaysRemaining} Day${graceDaysRemaining === 1 ? "" : "s"} Grace Remaining`
              : `⚠️ Urgent Fee Alert · ${graceDaysRemaining} Day${graceDaysRemaining === 1 ? "" : "s"} Grace Remaining`,
          body:
            graceSource === "payment"
              ? `Aapki payment receive ho chuki hai! Ab aapki baki ₹${(totalPendingPaise / 100).toLocaleString("en-IN")} fees pending hai${breakdownText}. Kripya ise ${graceDaysRemaining} din me submit karein, anyatha 7 din baad portal dobara lock ho jaayega aur keval fees bharne ka access milega.`
              : `Aapki ${
                  worstOverdue ? `"${worstOverdue.label}" ki ₹${(worstOverdue.pendingPaise / 100).toLocaleString("en-IN")}` : "fees"
                } pending ho chuki hai${
                  totalRegPendingPaise > 0 ? ` aur Registration fee ki ₹${(totalRegPendingPaise / 100).toLocaleString("en-IN")} bhi pending hai` : ""
                }. Agar ${graceDaysRemaining} din me pay nahi hui to portal lock ho jaayega. Online fees portal se bharein ya office me cash jama karein.`,
          created_at: latestCapturedPayment?.captured_at || latestCapturedPayment?.created_at || new Date().toISOString(),
          read_at: null,
        });
      }
    }
    return list;
  }, [
    notifications,
    feeOnly,
    totalPendingPaise,
    totalRegPendingPaise,
    totalInstPendingPaise,
    worstOverdue,
    isPastGracePeriodLocked,
    isInGracePeriodWarning,
    graceDaysRemaining,
    graceSource,
    latestCapturedPayment,
  ]);

  const currentAcademicYear = dashboard?.currentAcademicYear || null;

  // Rule 1: Check if student belongs to previous session and is NOT yet promoted to new session
  const hasCurrentSessionEnrollment = useMemo(() => {
    if (!currentAcademicYear?.id) return true;
    return enrollments.some((e) => e.academic_year_id === currentAcademicYear.id);
  }, [enrollments, currentAcademicYear]);

  const isUnderMaintenanceForNewSession = Boolean(
    !feeOnly && currentAcademicYear && !hasCurrentSessionEnrollment && enrollments.length > 0
  );

  // Promoted enrollment in current session awaiting registration/1st installment fee payment
  const promotedEnrollment = useMemo(() => {
    return enrollments.find(
      (e) => e.academic_year_id === currentAcademicYear?.id && e.enrollment_source === "promotion"
    );
  }, [enrollments, currentAcademicYear]);

  // If student has made ANY payment (e.g. registration fee or installment 1),
  // they are unlocked under the 7-day payment grace window.
  // Only lock initial promotion if they have made NO payment yet AND both are pending.
  const isPromotionAwaitingUnlock = Boolean(
    promotedEnrollment &&
    !latestCapturedPayment &&
    (Number(promotedEnrollment.registrationFeePendingPaise || 0) > 0 &&
     Number(promotedEnrollment.installments?.[0]?.pendingPaise || 0) > 0)
  );

  const effectiveFeeOnly = feeOnly || isPastGracePeriodLocked || isPromotionAwaitingUnlock;

  const currentEnrollment = enrollments.find((item) => item.status === "active") || enrollments[0] || null;
  const currentEnrollmentId = currentEnrollment?.id || null;
  const currentReview = myReviews.find((item) => item.enrollment_id === currentEnrollmentId) || null;
  const currentClassCode = String(dashboard?.student?.classCode || currentEnrollment?.course?.class_code || "");
  const currentBatchName = currentEnrollment?.batch?.batch_name || currentEnrollment?.course?.course_name || "Y.K. Classes Institute";
  const subjectCount = ["08", "09", "10"].includes(currentClassCode)
    ? 6
    : currentClassCode === "11"
    ? 3
    : currentClassCode === "12"
    ? 4
    : currentClassCode === "DR"
    ? 3
    : 0;

  const studentName = dashboard?.student?.fullName || "Student";
  const studentInitials = useMemo(() => {
    const parts = studentName.trim().split(/\s+/);
    if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    return studentName.slice(0, 2).toUpperCase() || "YK";
  }, [studentName]);

  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const todayName = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "long" }).format(new Date());
  const todayIndex = dayNames.indexOf(todayName);
  const todayEntries = timetable.filter((entry) => Number(entry.day_of_week) === todayIndex);
  const formatTime = (value) => {
    const [hours, minutes] = String(value || "").slice(0, 5).split(":").map(Number);
    return Number.isFinite(hours)
      ? new Date(2000, 0, 1, hours, minutes || 0).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })
      : value;
  };

  const totalPending = enrollments.reduce(
    (sum, enrollment) => sum + enrollment.installments.reduce((inner, item) => inner + item.pendingPaise, 0),
    0
  );

  if (!session) {
    return (
      <main className="loading-state dark-canvas">
        <RefreshCw className="spin" /> Returning to the Y.K. Classes secure login...
      </main>
    );
  }

  // Rule 1: Previous session admitted student whose promotion is pending in new session
  if (isUnderMaintenanceForNewSession) {
    return (
      <div className="dark-portal-layout" style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "24px", background: "#0b1120" }}>
        <div className="dark-card" style={{ maxWidth: "560px", width: "100%", textAlign: "center", padding: "40px 32px", border: "1px solid #334155", background: "#0f172a", borderRadius: "16px", boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.5)" }}>
          <div style={{ display: "inline-block", padding: "6px 16px", background: "#1e293b", color: "#94a3b8", border: "1px solid #334155", borderRadius: "999px", fontSize: "11px", fontWeight: "700", letterSpacing: "1px", marginBottom: "20px" }}>
            ACADEMIC YEAR {currentAcademicYear?.label || "NEW SESSION"}
          </div>
          <h1 style={{ color: "#f8fafc", fontSize: "26px", margin: "0 0 8px", fontWeight: "800" }}>
            Welcome, {studentName}
          </h1>
          <p style={{ color: "#64748b", fontSize: "14px", margin: "0 0 28px", fontFamily: "monospace" }}>
            Roll Number: {dashboard?.student?.rollNumber || "—"}
          </p>

          <div style={{ background: "#1e1b4b", border: "1px solid #4338ca", borderRadius: "12px", padding: "20px", marginBottom: "24px", textAlign: "left" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", color: "#a5b4fc", fontWeight: "800", fontSize: "15px", marginBottom: "8px" }}>
              <span style={{ fontSize: "20px" }}>🛠️</span>
              <span>New Session Begins.. Portal Under Maintainance</span>
            </div>
            <p style={{ color: "#c7d2fe", fontSize: "13px", lineHeight: "1.6", margin: 0 }}>
              The new academic session has officially begun. Admissions, course allocations, and class promotions are currently underway at Y.K. Classes.
              Your full student dashboard will be activated once your admission promotion to the next class is confirmed by the institute administration.
            </p>
          </div>

          <div style={{ display: "flex", justifyContent: "center", gap: "16px" }}>
            <button
              type="button"
              className="menu-logout-btn"
              onClick={logout}
              style={{ display: "inline-flex", alignItems: "center", gap: "8px", background: "transparent", border: "1px solid #475569", color: "#cbd5e1", padding: "10px 22px", borderRadius: "8px", cursor: "pointer", fontSize: "13px", fontWeight: "600" }}
            >
              <LogOut size={16} /> Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="dark-portal-layout">
      {/* Top Navigation Bar strictly matching the visual reference screenshot */}
      <header className="dark-top-nav">
        <div className="dark-nav-left">
          <div className="user-avatar-badge">{studentInitials}</div>
          <span className="user-role-label">Student</span>
        </div>

        <nav className="nav-center-pills" aria-label="Portal Navigation">
          {(!effectiveFeeOnly
            ? [
                { id: "dashboard", label: "Dashboard" },
                { id: "attendance", label: "Attendance" },
                { id: "timetable", label: "Timetable" },
                { id: "complaints", label: "Complaints" },
                { id: "fees", label: "Fees" },
                {
                  id: "acst",
                  label: "ACST Exam",
                  badge: acstStatus?.eligible && !acstStatus?.hasExistingApplication ? "Open" : null,
                },
              ]
            : [{ id: "fees", label: "Tuition & Fees" }]
          ).map((item) => (
            <button
              type="button"
              key={item.id}
              className={`nav-pill-btn ${activeTab === item.id ? "active" : ""}`}
              onClick={() => setActiveTab(item.id)}
            >
              {item.label}
              {item.badge && <span className="pill-dot-badge">{item.badge}</span>}
            </button>
          ))}
        </nav>

        <div className="dark-nav-right">
          <div className="settings-menu-container">
            <button
              type="button"
              className="settings-icon-btn"
              aria-label="Student Account Menu"
              onClick={() => setShowSettingsMenu(!showSettingsMenu)}
            >
              <Settings size={20} />
            </button>

            {showSettingsMenu && (
              <div className="settings-dropdown-menu">
                <div className="settings-student-info">
                  <strong>{studentName}</strong>
                  <small>Roll No: {dashboard?.student?.rollNumber || "—"}</small>
                  <small>Class: {currentClassCode || "—"}</small>
                </div>
                <hr className="menu-divider" />
                <button type="button" className="menu-logout-btn" onClick={logout}>
                  <LogOut size={16} /> Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Workspace Body */}
      <main className="dark-workspace-body">
        {error ? <div className="dark-banner error-banner">{error}</div> : null}
        {notice ? (
          <div className="dark-banner success-banner">
            <CheckCircle2 size={17} />
            {notice}
          </div>
        ) : null}

        {/* Promoted Student Awaiting New Session Fee Unlock */}
        {isPromotionAwaitingUnlock && (
          <div className="dark-banner promotion-unlock-banner" style={{ background: "linear-gradient(135deg, #064e3b 0%, #022c22 100%)", border: "1px solid #059669", padding: "18px 22px", borderRadius: "14px", marginBottom: "20px", color: "#d1fae5" }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: "14px" }}>
              <span style={{ fontSize: "28px" }}>🎉</span>
              <div style={{ flex: 1 }}>
                <span style={{ fontSize: "11px", fontWeight: "800", color: "#6ee7b7", letterSpacing: "1px", textTransform: "uppercase" }}>
                  NEW ACADEMIC SESSION · CONGRATULATIONS!
                </span>
                <h3 style={{ margin: "4px 0 6px", color: "#ffffff", fontSize: "17px", fontWeight: "800" }}>
                  Congratulations! Moved to next class ({promotedEnrollment.course?.course_name || "Next Class"})....
                </h3>
                <p style={{ margin: "0 0 10px", fontSize: "13px", lineHeight: "1.5", color: "#a7f3d0" }}>
                  To get more information and unlock your portal, please pay the <strong>New class's Registration fee + First Installment</strong> (ACST scholarship applied).
                </p>
                <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", fontSize: "12px", color: "#cbd5e1" }}>
                  <span>💳 <strong>Pay Online:</strong> Select the pending registration/tuition fee in the Fees tab to unlock immediately.</span>
                  <span>🏢 <strong>Pay Cash:</strong> Office cash payments at Palwal desk will also unlock full access instantly upon recording.</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 0. Withdrawn Student Fee Settlement Banner */}
        {feeOnly && (
          <div className="dark-banner fee-locked-banner" style={{ background: "linear-gradient(90deg, #450a0a 0%, #1c1917 100%)", border: "1px solid #ef4444", padding: "18px 22px", borderRadius: "12px", marginBottom: "20px", color: "#fecaca", boxShadow: "0 4px 16px rgba(239, 68, 68, 0.25)" }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: "16px" }}>
              <span style={{ fontSize: "28px", lineHeight: 1 }}>🛑</span>
              <div style={{ flex: 1 }}>
                <h3 style={{ margin: "0 0 6px", color: "#fee2e2", fontSize: "16px", fontWeight: "800" }}>
                  Admission Cancelled · Pending Fee Settlement
                </h3>
                <p style={{ margin: "0 0 10px", fontSize: "13px", lineHeight: "1.6", color: "#fca5a5" }}>
                  Y.K. Classes se aapka admission cancel ho chuka hai. Aapki <strong>₹{(totalPendingPaise / 100).toLocaleString("en-IN")}</strong> fees pending hai, ise jald se jald submit kijiye. Fee submit hone ke baad aapka is portal par se access hat jaayega.
                </p>
                <div style={{ display: "flex", gap: "16px", flexWrap: "wrap", fontSize: "12px", color: "#cbd5e1" }}>
                  <span>💳 <strong>Online Pay:</strong> Neeche diye gaye installment schedule me "Pay Online" button se UPI / Card se payment karein.</span>
                  <span>🏢 <strong>Offline Cash:</strong> Y.K. Classes Palwal office me cash counter par jama karwayein.</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 1. Locked Banner if Grace Period Expired (Only for non-withdrawn active students) */}
        {!feeOnly && isPastGracePeriodLocked && (
          <div className="dark-banner fee-locked-banner" style={{ background: "linear-gradient(90deg, #450a0a 0%, #1c1917 100%)", border: "1px solid #dc2626", padding: "18px 22px", borderRadius: "12px", marginBottom: "20px", color: "#fecaca", boxShadow: "0 4px 16px rgba(220, 38, 38, 0.25)" }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: "16px" }}>
              <span style={{ fontSize: "28px", lineHeight: 1 }}>🔒</span>
              <div style={{ flex: 1 }}>
                <h3 style={{ margin: "0 0 6px", color: "#fee2e2", fontSize: "16px", fontWeight: "800" }}>
                  Student Portal Access Locked · 7-Day Grace Period Expired
                </h3>
                <p style={{ margin: "0 0 10px", fontSize: "13px", lineHeight: "1.5", color: "#fca5a5" }}>
                  Aapki pending fees <strong>₹{(totalPendingPaise / 100).toLocaleString("en-IN")}</strong>
                  {totalRegPendingPaise > 0 && totalInstPendingPaise > 0 ? (
                    <> (Registration Fee: <strong>₹{(totalRegPendingPaise / 100).toLocaleString("en-IN")}</strong> + Tuition: <strong>₹{(totalInstPendingPaise / 100).toLocaleString("en-IN")}</strong>)</>
                  ) : totalRegPendingPaise > 0 ? (
                    <> (Registration Fee: <strong>₹{(totalRegPendingPaise / 100).toLocaleString("en-IN")}</strong>)</>
                  ) : worstOverdue ? (
                    <> (Tuition Installment "{worstOverdue.label}": <strong>₹{(worstOverdue.pendingPaise / 100).toLocaleString("en-IN")}</strong>)</>
                  ) : null}{" "}
                  {graceSource === "payment"
                    ? "pichle payment ke 7 days grace period me submit na hone ke karan student portal lock kar diya gaya hai."
                    : "7 days ke grace period me submit na hone ke karan student portal lock kar diya gaya hai."}{" "}
                  Timetable, Attendance aur baaki sabhi sections band hain — <strong>keval fees pay karne ka access open hai</strong>. Koi bhi pending fee bharte hi portal turant <strong>7 days ke liye dobara unlock</strong> ho jaayega!
                </p>
                <div style={{ display: "flex", gap: "16px", flexWrap: "wrap", fontSize: "12px", color: "#cbd5e1" }}>
                  <span>💳 <strong>Online Pay:</strong> Neeche diye gaye Fees section se UPI ya Card se online pay karein. Payment hote hi portal turant unlock hoga!</span>
                  <span>🏢 <strong>Offline Cash:</strong> Y.K. Classes Palwal office me cash counter par deposit karein. Receipt generate hote hi unlock hoga.</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 2. Cautious Alert Banner if in Grace Period (Only for non-withdrawn active students) */}
        {!feeOnly && isInGracePeriodWarning && !isPastGracePeriodLocked && (
          <div className="dark-banner fee-grace-banner" style={{ background: "linear-gradient(90deg, #422006 0%, #1c1917 100%)", border: "1px solid #f59e0b", padding: "16px 20px", borderRadius: "12px", marginBottom: "20px", color: "#fde68a", boxShadow: "0 4px 14px rgba(245, 158, 11, 0.15)" }}>
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "16px", flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "flex-start", gap: "14px", flex: 1, minWidth: "280px" }}>
                <span style={{ fontSize: "26px", lineHeight: 1 }}>{graceSource === "payment" ? "🟢" : "⚠️"}</span>
                <div>
                  <strong style={{ fontSize: "15px", color: "#fef3c7", display: "block" }}>
                    {graceSource === "payment"
                      ? `Payment Received · 7-Day Grace Period Active (${graceDaysRemaining} Day${graceDaysRemaining === 1 ? "" : "s"} Remaining)`
                      : `Urgent Fee Reminder · Grace Period Active (${graceDaysRemaining} Day${graceDaysRemaining === 1 ? "" : "s"} Remaining)`}
                  </strong>
                  <p style={{ margin: "5px 0 8px", fontSize: "13px", lineHeight: "1.5", color: "#fde68a" }}>
                    {graceSource === "payment" ? (
                      <>
                        Aapki payment receive ho chuki hai! Ab aapki baki{" "}
                        <strong>₹{(totalPendingPaise / 100).toLocaleString("en-IN")}</strong> fees pending hai
                        {totalRegPendingPaise > 0 && totalInstPendingPaise > 0 ? (
                          <> (Registration Fee: <strong>₹{(totalRegPendingPaise / 100).toLocaleString("en-IN")}</strong> + Installment: <strong>₹{(totalInstPendingPaise / 100).toLocaleString("en-IN")}</strong>)</>
                        ) : totalRegPendingPaise > 0 ? (
                          <> (Registration Fee: <strong>₹{(totalRegPendingPaise / 100).toLocaleString("en-IN")}</strong>)</>
                        ) : worstOverdue ? (
                          <> ("{worstOverdue.label}": <strong>₹{(worstOverdue.pendingPaise / 100).toLocaleString("en-IN")}</strong>)</>
                        ) : null}. Agar <strong>{graceDaysRemaining} din</strong> me pay nahi hui to 7 days ke baad aapka student portal lock ho jaayega aur keval fees fill karne ka hi access milega.
                      </>
                    ) : (
                      <>
                        Aapki{" "}
                        {worstOverdue ? (
                          <><strong>"{worstOverdue.label}"</strong> ki <strong>₹{(worstOverdue.pendingPaise / 100).toLocaleString("en-IN")}</strong> fee pending ho chuki hai (Due Date: {worstOverdue.dueDate})</>
                        ) : (
                          <>fees pending hai</>
                        )}
                        {totalRegPendingPaise > 0 ? (
                          <> aur <strong>Registration Fee</strong> ki <strong>₹{(totalRegPendingPaise / 100).toLocaleString("en-IN")}</strong> bhi pending hai</>
                        ) : ""}. Agar <strong>{graceDaysRemaining} din</strong> me pay nahi hui to 7 days ke baad aapka student portal lock ho jaayega aur keval fees fill karne ka hi access milega.
                      </>
                    )}
                  </p>
                  <div style={{ display: "flex", gap: "16px", flexWrap: "wrap", fontSize: "12px", color: "#fcd34d" }}>
                    <span>💳 <strong>Online Pay:</strong> Portal ke Fees section se UPI / Card se turant bharein.</span>
                    <span>🏢 <strong>Offline Cash:</strong> Y.K. Classes Palwal office me cash counter par jama karwayein.</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab("fees")}
                style={{ background: "#f59e0b", color: "#78350f", border: "none", padding: "10px 18px", borderRadius: "8px", fontWeight: "800", fontSize: "13px", cursor: "pointer", whiteSpace: "nowrap", alignSelf: "center", boxShadow: "0 2px 8px rgba(245, 158, 11, 0.3)" }}
              >
                Pay Fees Online →
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="loading-state dark-canvas">
            <RefreshCw className="spin" /> Loading your records...
          </div>
        ) : (
          <>
            {/* ========================================================
                TAB: TIMETABLE (Pixel-perfect match to screenshot)
               ======================================================== */}
            {activeTab === "timetable" && !effectiveFeeOnly && (
              <section className="dark-section-view">
                <div className="page-heading-block">
                  <h1>Class Timetable</h1>
                  <p className="page-subheading">
                    Weekly schedule for <span className="brand-highlight">{currentBatchName}</span>
                  </p>
                </div>

                {timetableError ? (
                  <div className="dark-card empty-state-card">
                    <p className="empty-state-text">{timetableError}</p>
                  </div>
                ) : timetable.length === 0 ? (
                  <div className="dark-card empty-state-card">
                    <Calendar className="empty-state-icon" size={44} strokeWidth={1.5} />
                    <p className="empty-state-text">No scheduled classes found from today onwards.</p>
                  </div>
                ) : (
                  <div className="timetable-schedule-grid">
                    {dayNames.map((day, dayIndex) => {
                      const dayEntries = timetable.filter((entry) => Number(entry.day_of_week) === dayIndex);
                      if (!dayEntries.length) return null;
                      return (
                        <div key={day} className="dark-card timetable-day-card">
                          <h3 className="timetable-day-title">{day}</h3>
                          <div className="timetable-day-entries">
                            {dayEntries.map((entry) => (
                              <article key={entry.id} className="timetable-entry-row">
                                <div className="entry-time-col">
                                  <strong>{formatTime(entry.starts_at)}</strong>
                                  <small>{formatTime(entry.ends_at)}</small>
                                </div>
                                <div className="entry-details-col">
                                  <strong>{entry.subject}</strong>
                                  <small>Faculty: {entry.teacherName || "Assigned Faculty"}</small>
                                </div>
                                <span className="entry-room-tag">{entry.room_label || "Lecture Hall"}</span>
                              </article>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            {/* ========================================================
                TAB: DASHBOARD
               ======================================================== */}
            {activeTab === "dashboard" && !effectiveFeeOnly && (
              <section className="dark-section-view">
                <div className="page-heading-block">
                  <h1>Good to see you, {studentName}.</h1>
                  <p className="page-subheading">Your academic progress, timetable, and fee status at a glance.</p>
                </div>

                {/* ACST Registration Callout Banner for Eligible Current Students */}
                {acstStatus?.eligible && !acstStatus?.hasExistingApplication && (
                  <div className="dark-card acst-callout-card">
                    <div className="acst-callout-copy">
                      <span className="eyebrow-accent">
                        <Sparkles size={14} /> ADMISSION & SCHOLARSHIP 2026-2027
                      </span>
                      <h2>ACST Registration Open for Class {acstStatus.targetClass}</h2>
                      <p>
                        As an enrolled Y.K. Classes student, you can apply directly for next academic year's ACST.
                        Your roll number (<strong>{dashboard?.student?.rollNumber}</strong>) is preserved automatically!
                      </p>
                    </div>
                    <button type="button" className="action-button-primary" onClick={() => setShowAcstModal(true)}>
                      Apply for ACST <ArrowRight size={16} />
                    </button>
                  </div>
                )}

                {/* Class 11 Continuity Notice */}
                {acstStatus?.isClass11 && (
                  <div className="dark-card acst-continuity-card">
                    <Award size={22} className="accent-icon" />
                    <div>
                      <strong>Class 11 Scholarship Continuity Guaranteed</strong>
                      <p>
                        Your existing ACST scholarship earned in Class 11 will automatically carry forward to your Class 12
                        tuition fees upon promotion. No re-test required.
                      </p>
                    </div>
                  </div>
                )}

                {/* Published ACST Result Card */}
                {acstStatus?.hasPublishedResult && (
                  <div className="dark-card acst-result-hero-card">
                    <span className="eyebrow-accent">ACST SCHOLARSHIP RESULT</span>
                    <div className="result-stats-row">
                      <div className="result-stat-item">
                        <small>Scholarship Awarded</small>
                        <strong className="scholarship-percent-text">{acstStatus.publishedResult.scholarshipPercent}%</strong>
                      </div>
                      <div className="result-stat-item">
                        <small>Marks Obtained</small>
                        <strong>{acstStatus.publishedResult.marksObtained} / {acstStatus.publishedResult.totalMarks}</strong>
                      </div>
                      <div className="result-stat-item">
                        <small>Target Course</small>
                        <strong>{acstStatus.publishedResult.courseName}</strong>
                      </div>
                    </div>
                  </div>
                )}

                {/* Metric Overview Cards */}
                <div className="dark-grid-cards">
                  <article className="dark-card metric-card">
                    <div className="metric-header">
                      <GraduationCap size={18} />
                      <span>Active Enrolment</span>
                    </div>
                    <strong className="metric-value">{enrollments.length}</strong>
                    <small className="metric-caption">Current academic programs</small>
                  </article>

                  <article className="dark-card metric-card">
                    <div className="metric-header">
                      <BookOpen size={18} />
                      <span>Subjects</span>
                    </div>
                    <strong className="metric-value">{subjectCount || "—"}</strong>
                    <small className="metric-caption">Enrolled curriculum</small>
                  </article>

                  <article
                    className={`dark-card metric-card ${
                      attendance.summary.percentage < 90 && attendance.summary.total > 0
                        ? "metric-warning"
                        : "metric-positive"
                    }`}
                  >
                    <div className="metric-header">
                      {attendance.summary.percentage < 90 && attendance.summary.total > 0 ? (
                        <AlertTriangle size={18} />
                      ) : (
                        <CheckCircle2 size={18} />
                      )}
                      <span>Attendance</span>
                    </div>
                    <strong className="metric-value">{attendance.summary.percentage}%</strong>
                    <small className="metric-caption">
                      {attendance.summary.attended} / {attendance.summary.total} classes attended
                    </small>
                  </article>

                  <article className="dark-card metric-card">
                    <div className="metric-header">
                      <Wallet size={18} />
                      <span>Tuition Balance</span>
                    </div>
                    <strong className="metric-value">{rupees(totalPending)}</strong>
                    <small className="metric-caption">Remaining pending dues</small>
                  </article>
                </div>

                {/* Today's Schedule Card */}
                <div className="dark-card today-schedule-card">
                  <div className="card-top-bar">
                    <div>
                      <span className="eyebrow-accent">TODAY'S CLASSES</span>
                      <h3>Schedule for {todayName}</h3>
                    </div>
                    <button type="button" className="link-button" onClick={() => setActiveTab("timetable")}>
                      Full timetable <ArrowRight size={14} />
                    </button>
                  </div>
                  {todayEntries.length === 0 ? (
                    <p className="muted-text">No classes scheduled for today.</p>
                  ) : (
                    <div className="today-entries-list">
                      {todayEntries.map((entry) => (
                        <div key={entry.id} className="today-entry-item">
                          <div className="today-entry-time">
                            <strong>{formatTime(entry.starts_at)}</strong>
                            <small>{formatTime(entry.ends_at)}</small>
                          </div>
                          <div className="today-entry-info">
                            <strong>{entry.subject}</strong>
                            <small>
                              {entry.batch?.batch_name || "Batch"} · {entry.teacherName || "Faculty"}
                            </small>
                          </div>
                          <span className="today-entry-room">{entry.room_label || "Class"}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Notifications & Announcements */}
                <div className="dark-card notifications-card">
                  <div className="card-top-bar">
                    <div>
                      <span className="eyebrow-accent">NOTIFICATIONS</span>
                      <h3>Institute Announcements</h3>
                    </div>
                    <span className="badge-counter">{combinedNotifications.filter((n) => !n.read_at).length} unread</span>
                  </div>
                  {combinedNotifications.length === 0 ? (
                    <p className="muted-text">No announcements at this time.</p>
                  ) : (
                    <div className="notifications-list">
                      {combinedNotifications.slice(0, 5).map((item) => (
                        <article key={item.id} className={`notification-item ${item.read_at ? "is-read" : "is-unread"}`}>
                          <div>
                            <strong>{item.title}</strong>
                            <p>{item.body}</p>
                            <small>{new Date(item.created_at).toLocaleString("en-IN")}</small>
                          </div>
                          {!item.read_at && !item.isPriorityFee && (
                            <button
                              type="button"
                              className="mark-read-btn"
                              onClick={() => markNotificationRead(item.id)}
                            >
                              Mark read
                            </button>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </div>

                {/* Review Form */}
                <div className="dark-card review-submit-card">
                  <div className="card-top-bar">
                    <div>
                      <span className="eyebrow-accent">FEEDBACK</span>
                      <h3>Share Your Experience</h3>
                      <p className="card-subtext">Approved reviews are published on the Y.K. Classes website.</p>
                    </div>
                  </div>
                  {currentReview && currentReview.status !== "rejected" ? (
                    <div className="review-status-box">
                      <strong>Your review is {currentReview.status === "approved" ? "published" : "under review"}.</strong>
                      <p>
                        {currentReview.course_label} · {currentReview.rating} / 5 stars
                      </p>
                      <blockquote>"{currentReview.review_text}"</blockquote>
                    </div>
                  ) : (
                    <form onSubmit={submitReview} className="dark-review-form">
                      <div className="rating-select-row">
                        <label>Your rating</label>
                        <div className="star-picker">
                          {[1, 2, 3, 4, 5].map((val) => (
                            <button
                              type="button"
                              key={val}
                              className={val <= reviewRating ? "star-active" : "star-inactive"}
                              onClick={() => setReviewRating(val)}
                            >
                              ★
                            </button>
                          ))}
                        </div>
                      </div>
                      <textarea
                        rows={3}
                        value={reviewText}
                        onChange={(e) => setReviewText(e.target.value)}
                        placeholder="Write your honest review about the teachers, curriculum, and experience…"
                        required
                        minLength={10}
                        maxLength={1200}
                      />
                      <div className="form-submit-row">
                        <small>{reviewText.length}/1200 characters</small>
                        <button type="submit" disabled={reviewSaving || reviewText.trim().length < 10} className="action-button-primary">
                          {reviewSaving ? "Submitting…" : "Submit Review"}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </section>
            )}

            {/* ========================================================
                TAB: ATTENDANCE
               ======================================================== */}
            {activeTab === "attendance" && !effectiveFeeOnly && (
              <section className="dark-section-view">
                <div className="page-heading-block">
                  <h1>Attendance Overview</h1>
                  <p className="page-subheading">Track your attendance marked by course faculty across sessions.</p>
                </div>

                <div className="dark-card attendance-hero-card">
                  <div className="attendance-score-block">
                    <span className="attendance-percent-large">{attendance.summary.percentage}%</span>
                    <small>Overall Attendance</small>
                  </div>
                  <div className="attendance-summary-breakdown">
                    <div>
                      <strong>{attendance.summary.attended}</strong>
                      <small>Classes Attended</small>
                    </div>
                    <div>
                      <strong>{attendance.summary.absent}</strong>
                      <small>Classes Absent</small>
                    </div>
                    <div>
                      <strong>{attendance.summary.total}</strong>
                      <small>Total Sessions</small>
                    </div>
                  </div>
                </div>

                {attendance.subjects.length > 0 && (
                  <div className="dark-card">
                    <h3 className="card-inner-title">Subject-wise Breakdown</h3>
                    <div className="subject-attendance-list">
                      {attendance.subjects.map((item) => (
                        <div key={`${item.subject}-${item.teacherName}`} className="subject-attendance-row">
                          <div className="subject-info-col">
                            <strong>{item.subject}</strong>
                            <small>Faculty: {item.teacherName}</small>
                          </div>
                          <div className="subject-progress-col">
                            <div className="progress-bar-track">
                              <div className="progress-bar-fill" style={{ width: `${item.percentage}%` }} />
                            </div>
                          </div>
                          <div className="subject-stat-col">
                            <strong>{item.percentage}%</strong>
                            <small>{item.attended}/{item.total}</small>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="dark-card">
                  <h3 className="card-inner-title">Recent Attendance Records</h3>
                  {attendance.records.length === 0 ? (
                    <p className="muted-text">No attendance records found.</p>
                  ) : (
                    <div className="attendance-records-table">
                      {attendance.records.slice(0, 25).map((rec) => (
                        <div key={rec.id} className="record-table-row">
                          <span>{dateText(rec.classDate)}</span>
                          <strong>{rec.subject}</strong>
                          <small>{rec.teacherName}</small>
                          <span className={`status-pill ${rec.status}`}>{rec.status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* ========================================================
                TAB: COMPLAINTS & SUPPORT
               ======================================================== */}
            {activeTab === "complaints" && !effectiveFeeOnly && (
              <section className="dark-section-view">
                <div className="page-heading-block">
                  <h1>Complaints & Support</h1>
                  <p className="page-subheading">Submit your queries or grievances directly to the administration.</p>
                </div>

                <div className="dark-card">
                  <h3 className="card-inner-title">Submit a New Complaint</h3>
                  <form onSubmit={submitComplaint} className="dark-form-grid">
                    <label>
                      Category
                      <select value={complaintCategory} onChange={(e) => setComplaintCategory(e.target.value)}>
                        <option value="academic">Academic & Faculty</option>
                        <option value="fees">Fees & Installments</option>
                        <option value="facilities">Classroom & Facilities</option>
                        <option value="schedule">Schedule & Timetable</option>
                        <option value="other">Other Inquiries</option>
                      </select>
                    </label>
                    <label>
                      Subject
                      <input
                        type="text"
                        value={complaintSubject}
                        onChange={(e) => setComplaintSubject(e.target.value)}
                        placeholder="Brief summary of your issue"
                        required
                        minLength={4}
                        maxLength={160}
                      />
                    </label>
                    <label className="grid-full-width">
                      Detailed Description
                      <textarea
                        rows={4}
                        value={complaintDescription}
                        onChange={(e) => setComplaintDescription(e.target.value)}
                        placeholder="Describe your issue with full details so the team can resolve it…"
                        required
                        minLength={10}
                        maxLength={3000}
                      />
                    </label>
                    <div className="grid-full-width form-actions-right">
                      <button
                        type="submit"
                        disabled={complaintSaving || complaintSubject.trim().length < 4 || complaintDescription.trim().length < 10}
                        className="action-button-primary"
                      >
                        {complaintSaving ? "Submitting…" : "Submit Complaint"}
                      </button>
                    </div>
                  </form>
                </div>

                <div className="dark-card">
                  <h3 className="card-inner-title">Your Submitted Complaints</h3>
                  {myComplaints.length === 0 ? (
                    <p className="muted-text">You have not submitted any complaints.</p>
                  ) : (
                    <div className="complaints-list">
                      {myComplaints.map((item) => (
                        <article key={item.id} className="complaint-item-card">
                          <div className="complaint-item-header">
                            <div>
                              <strong>{item.subject}</strong>
                              <small>
                                {item.category} · Submitted {dateText(item.created_at)}
                              </small>
                            </div>
                            <span className={`status-pill ${item.status}`}>{item.status.replace("_", " ")}</span>
                          </div>
                          <p className="complaint-body">{item.description}</p>
                          {item.admin_note && (
                            <div className="admin-resolution-box">
                              <strong>Admin Response:</strong>
                              <p>{item.admin_note}</p>
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* ========================================================
                TAB: ACST EXAM & CONTINUITY
               ======================================================== */}
            {activeTab === "acst" && !effectiveFeeOnly && (
              <section className="dark-section-view">
                <div className="page-heading-block">
                  <h1>ACST 2026-2027 Admission & Scholarship</h1>
                  <p className="page-subheading">Apply for your next session entrance and scholarship test.</p>
                </div>

                {acstStatus?.isClass11 ? (
                  <div className="dark-card acst-continuity-card">
                    <Award size={32} className="accent-icon" />
                    <div>
                      <h2>Class 11 Scholarship Carry-Forward</h2>
                      <p>
                        Students currently enrolled in Class 11 do not need to sit for ACST again. Your Class 11
                        scholarship percentage is preserved and will automatically be applied to your Class 12 tuition fees
                        upon administrative promotion.
                      </p>
                    </div>
                  </div>
                ) : acstStatus?.hasExistingApplication ? (
                  <div className="dark-card acst-app-status-card">
                    <span className="eyebrow-accent">APPLICATION STATUS</span>
                    <h2>ACST Application Registered</h2>
                    <div className="prefilled-grid">
                      <div>
                        <small>Roll Number</small>
                        <strong>{dashboard?.student?.rollNumber}</strong>
                      </div>
                      <div>
                        <small>Target Course</small>
                        <strong>{acstStatus.existingApplication.targetCourseName}</strong>
                      </div>
                      <div>
                        <small>Registration Date</small>
                        <strong>{dateText(acstStatus.existingApplication.createdAt)}</strong>
                      </div>
                      <div>
                        <small>Fee Payment Status</small>
                        <span className="status-pill present">Paid</span>
                      </div>
                    </div>
                    {acstStatus.hasPublishedResult && (
                      <div className="published-result-highlight">
                        <CheckCircle2 size={24} />
                        <div>
                          <strong>Congratulations! Scholarship Awarded: {acstStatus.publishedResult.scholarshipPercent}%</strong>
                          <p>
                            Marks: {acstStatus.publishedResult.marksObtained} / {acstStatus.publishedResult.totalMarks}.
                            This scholarship discount will be credited when Admin processes your next session admission.
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                ) : acstStatus?.eligible ? (
                  <div className="dark-card acst-apply-card">
                    <span className="eyebrow-accent">REGISTRATION DESK</span>
                    <h2>Apply for Class {acstStatus.targetClass} ACST</h2>
                    <p>
                      Your existing student profile and academic history are preserved. Applying here maintains your
                      existing student account without generating a duplicate roll number.
                    </p>
                    <button type="button" className="action-button-primary" onClick={() => setShowAcstModal(true)}>
                      Open ACST Registration Form <ArrowRight size={16} />
                    </button>
                  </div>
                ) : (
                  <div className="dark-card empty-state-card">
                    <p className="empty-state-text">
                      {acstStatus?.ineligibilityReason || "ACST registrations are currently closed."}
                    </p>
                  </div>
                )}
              </section>
            )}

            {/* ========================================================
                TAB: FEES & INSTALLMENTS (Historical & Active)
               ======================================================== */}
            {(activeTab === "fees" || effectiveFeeOnly) && (
              <section className="dark-section-view">
                <div className="page-heading-block">
                  <h1>{feeOnly ? "Preserved Historical Fee Settlement" : isPastGracePeriodLocked ? "Fee Payment & Settlement (Restricted Access)" : "Tuition & Fees"}</h1>
                  <p className="page-subheading">
                    {feeOnly
                      ? "Your account is withdrawn. All historical records, dues, and payment histories are preserved."
                      : isPastGracePeriodLocked
                      ? "Your student portal is in restricted fee payment mode because a fee installment is overdue past 7 days. Pay your pending dues below to instantly restore full access."
                      : "View your installment schedule and pay tuition securely online."}
                  </p>
                </div>

                {enrollments.map((enrollment) => (
                  <div key={enrollment.id} className="dark-card fee-enrollment-card">
                    <div className="fee-card-top">
                      <div>
                        <span className="eyebrow-accent">
                          {feeOnly ? "HISTORICAL ENROLLMENT" : enrollment.course?.category || "PROGRAM"}
                        </span>
                        <h2>{enrollment.course?.course_name || "Course"}</h2>
                        <p className="card-subtext">
                          Class {enrollment.course?.class_code || dashboard?.student?.classCode} ·{" "}
                          {enrollment.batch?.batch_name || "Batch"}
                        </p>
                      </div>
                      <span className={`status-pill ${feeOnly ? "leave" : enrollment.status}`}>
                        {feeOnly ? "Fees Only" : enrollment.status}
                      </span>
                    </div>

                    {/* Financial Summary Executive 4-Card Grid */}
                    {(() => {
                      const finalTuition = Number(enrollment.feeSummary?.final_tuition_paise || 0);
                      const baseTuition = Number(enrollment.feeSummary?.base_tuition_paise || 0);
                      const scholarshipPct = Number(enrollment.feeSummary?.discount_percentage || 0);
                      const tuitionPaid = enrollment.installments?.reduce((sum, i) => sum + Number(i.paidPaise || 0), 0) || 0;
                      const tuitionRemaining = enrollment.installments?.reduce((sum, i) => sum + Number(i.pendingPaise || 0), 0) || 0;
                      const regFee = Number(enrollment.feeSummary?.registration_fee_paise || 0);
                      const regPaid = Number(enrollment.registrationFeePaidPaise || 0);
                      const regPending = Number(enrollment.registrationFeePendingPaise || 0);
                      const paidPct = finalTuition > 0 ? Math.min(100, Math.round((tuitionPaid / finalTuition) * 100)) : 0;

                      return (
                        <div className="fee-summary-grid">
                          <div className="fee-summary-card">
                            <div className="fee-card-header">
                              <span className="fee-card-label">TUITION PAYABLE</span>
                              <Wallet size={16} className="fee-icon-indigo" />
                            </div>
                            <div className="fee-card-value">{rupees(finalTuition)}</div>
                            <div className="fee-card-meta">
                              {scholarshipPct > 0 ? (
                                <span className="scholarship-tag">★ {scholarshipPct}% Scholarship Applied</span>
                              ) : (
                                <span>Base: {rupees(baseTuition)} · 0% Scholarship</span>
                              )}
                            </div>
                          </div>

                          <div className="fee-summary-card card-paid-accent">
                            <div className="fee-card-header">
                              <span className="fee-card-label text-emerald">TUITION PAID</span>
                              <CheckCircle2 size={16} className="fee-icon-emerald" />
                            </div>
                            <div className="fee-card-value text-emerald">{rupees(tuitionPaid)}</div>
                            <div className="fee-card-meta">
                              <div className="mini-progress-track">
                                <div className="mini-progress-bar bg-emerald" style={{ width: `${paidPct}%` }} />
                              </div>
                              <span className="meta-progress-text">{paidPct}% Settled</span>
                            </div>
                          </div>

                          <div className="fee-summary-card card-remaining-accent">
                            <div className="fee-card-header">
                              <span className="fee-card-label text-amber">TUITION REMAINING</span>
                              <Clock3 size={16} className="fee-icon-amber" />
                            </div>
                            <div className="fee-card-value text-amber">{rupees(tuitionRemaining)}</div>
                            <div className="fee-card-meta">
                              <span>
                                {tuitionRemaining === 0
                                  ? "✓ Fully settled"
                                  : `${enrollment.installments?.filter((i) => Number(i.pendingPaise || 0) > 0).length || 0} installment(s) remaining`}
                              </span>
                            </div>
                          </div>

                          <div className="fee-summary-card">
                            <div className="fee-card-header">
                              <span className="fee-card-label">REGISTRATION FEE</span>
                              <Award size={16} className="fee-icon-sky" />
                            </div>
                            <div className="fee-card-value">{rupees(regFee)}</div>
                            <div className="fee-card-meta">
                              {regPaid >= regFee ? (
                                <span className="text-emerald">✓ Fully Paid ({rupees(regPaid)})</span>
                              ) : (
                                <span className="text-amber">Pending: {rupees(regPending || (regFee - regPaid))}</span>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })()}

                    {enrollment.enrollment_source === "promotion" && enrollment.registrationFeePendingPaise > 0 && (
                      <div className="pending-registration-pay-banner">
                        <span>Promotion Registration Fee Pending: {rupees(enrollment.registrationFeePendingPaise)}</span>
                        <button
                          type="button"
                          className="action-button-primary"
                          onClick={() => payRegistrationFee(enrollment)}
                          disabled={busyRegistration === enrollment.id}
                        >
                          <CreditCard size={15} /> Pay Registration Fee
                        </button>
                      </div>
                    )}

                    <h3 className="card-inner-title installment-schedule-head">
                      <span>Installment Schedule</span>
                      <small className="schedule-sub-hint">
                        Installments settle sequentially via UPI / Card / Netbanking
                      </small>
                    </h3>

                    {/* Registration Due Notice right above Installment 1 */}
                    {Number(enrollment.registrationFeePendingPaise || 0) > 0 && (
                      <div className="registration-due-notice-card">
                        <div className="reg-due-notice-left">
                          <span className="reg-due-badge">
                            <AlertCircle size={13} /> REGISTRATION DUE
                          </span>
                          <div className="reg-due-notice-info">
                            <strong className="reg-due-amount-text">
                              Registration Due: {rupees(enrollment.registrationFeePendingPaise)}
                            </strong>
                            <span className="reg-due-subtext">
                              Admission registration fee balance pending ({rupees(enrollment.registrationFeePaidPaise || 0)} paid of {rupees(enrollment.feeSummary?.registration_fee_paise || 0)})
                            </span>
                          </div>
                        </div>
                        <div className="reg-due-notice-action">
                          <button
                            type="button"
                            className="action-button-primary reg-due-pay-btn"
                            onClick={() => payRegistrationFee(enrollment)}
                            disabled={busyRegistration === enrollment.id}
                            title={`Pay ${rupees(enrollment.registrationFeePendingPaise)} registration fee online`}
                          >
                            {busyRegistration === enrollment.id ? (
                              <RefreshCw className="spin" size={14} />
                            ) : (
                              <CreditCard size={14} />
                            )}{" "}
                            Pay {rupees(enrollment.registrationFeePendingPaise)} Online
                          </button>
                        </div>
                      </div>
                    )}

                    {(() => {
                      const installments = enrollment.installments || [];
                      let firstUnpaidIndex = -1;
                      for (let i = 0; i < installments.length; i++) {
                        if (Number(installments[i].pendingPaise || 0) > 0) {
                          firstUnpaidIndex = i;
                          break;
                        }
                      }

                      return (
                        <div className="installments-table">
                          {installments.map((item, idx) => {
                            const pendingPaise = Number(item.pendingPaise || 0);
                            const paidPaise = Number(item.paidPaise || 0);
                            const amountPaise = Number(item.amountPaise || 0);
                            const isPaid = pendingPaise <= 0;
                            const isActionable = idx === firstUnpaidIndex;
                            const isFutureLocked = idx > firstUnpaidIndex && firstUnpaidIndex !== -1;
                            const priorUnpaidNum = firstUnpaidIndex + 1;
                            const isOverdue = pendingPaise > 0 && item.dueDate && new Date(`${item.dueDate}T23:59:59`) < new Date();

                            let rowClass = "installment-table-row";
                            if (isPaid) rowClass += " is-paid";
                            else if (isActionable) rowClass += " is-actionable";
                            else if (isFutureLocked) rowClass += " is-upcoming";

                            return (
                              <div key={item.id} className={rowClass}>
                                <div className="installment-label-col">
                                  <div className="installment-num-pill">
                                    #{String(item.installmentNumber).padStart(2, "0")}
                                  </div>
                                  <div>
                                    <strong className="inst-title">{item.label}</strong>
                                    <small className={`inst-due-text ${isOverdue ? "text-danger" : ""}`}>
                                      {isPaid
                                        ? `Settled (${dateText(item.dueDate)})`
                                        : isOverdue
                                        ? `⚠️ Due ${dateText(item.dueDate)} · Overdue`
                                        : isActionable
                                        ? `Due ${dateText(item.dueDate)}`
                                        : `Scheduled · Due ${dateText(item.dueDate)}`}
                                    </small>
                                  </div>
                                </div>

                                <div className="installment-status-col">
                                  {isPaid ? (
                                    <span className="status-pill status-paid">
                                      <CheckCircle2 size={12} /> Paid
                                    </span>
                                  ) : isOverdue ? (
                                    <span className="status-pill status-overdue">
                                      <AlertTriangle size={12} /> Overdue
                                    </span>
                                  ) : paidPaise > 0 ? (
                                    <span className="status-pill status-partially-paid">
                                      🟡 Partially Paid
                                    </span>
                                  ) : isActionable ? (
                                    <span className="status-pill status-pending">
                                      🕒 Due Now
                                    </span>
                                  ) : (
                                    <span className="status-pill status-upcoming">
                                      ⚪ Upcoming
                                    </span>
                                  )}
                                </div>

                                <div className="installment-amount-col">
                                  {isPaid ? (
                                    <>
                                      <strong className="inst-amount-paid">{rupees(amountPaise)}</strong>
                                      <small className="paid-text">✓ Fully Settled</small>
                                    </>
                                  ) : paidPaise > 0 ? (
                                    <>
                                      <strong className="inst-amount-highlight text-amber">
                                        {rupees(pendingPaise)}
                                      </strong>
                                      <small className="inst-meta-text text-amber">
                                        Remaining Due ({rupees(paidPaise)} paid of {rupees(amountPaise)})
                                      </small>
                                    </>
                                  ) : isActionable ? (
                                    <>
                                      <strong className="inst-amount-highlight text-white">
                                        {rupees(amountPaise)}
                                      </strong>
                                      <small className="inst-meta-text text-muted">
                                        Full Installment Due
                                      </small>
                                    </>
                                  ) : (
                                    <>
                                      <strong className="inst-amount-muted">
                                        {rupees(amountPaise)}
                                      </strong>
                                      <small className="inst-meta-text text-muted">
                                        Scheduled Installment
                                      </small>
                                    </>
                                  )}
                                </div>

                                <div className="installment-action-col">
                                  {isPaid ? (
                                    <span className="paid-badge">
                                      <CheckCircle2 size={16} /> Paid
                                    </span>
                                  ) : isActionable ? (
                                    <button
                                      type="button"
                                      className="action-button-primary installment-pay-btn"
                                      onClick={() => payInstallment(item)}
                                      disabled={busyInstallment === item.id}
                                      title={`Pay ${rupees(pendingPaise)} online via UPI / Cards / Netbanking`}
                                    >
                                      {busyInstallment === item.id ? (
                                        <RefreshCw className="spin" size={14} />
                                      ) : (
                                        <CreditCard size={14} />
                                      )}{" "}
                                      Pay {rupees(pendingPaise)} Online
                                    </button>
                                  ) : (
                                    <div
                                      className="installment-locked-badge"
                                      title={`Please clear Installment #${priorUnpaidNum} first before paying future installments`}
                                    >
                                      <Lock size={12} /> Clear #{priorUnpaidNum} First
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>
                ))}

                <div className="dark-card">
                  <h3 className="card-inner-title">Payment History</h3>
                  {dashboard?.payments?.length ? (
                    <div className="payment-history-table">
                      {dashboard.payments.map((p) => {
                        const isPureReg = Number(p.registration_component_paise) > 0 && Number(p.installment_component_paise || 0) === 0;
                        const isBundle = Number(p.registration_component_paise) > 0 && Number(p.installment_component_paise || 0) > 0;
                        const receiptLabel = isPureReg
                          ? `Registration Fee Receipt (${p.gateway === "cash" ? "Cash at Desk" : "Online Payment"})`
                          : isBundle
                          ? `Admission Bundle Receipt (Reg + Inst #1 · ${p.gateway === "cash" ? "Cash" : "Online"})`
                          : p.purpose === "promotion_registration"
                          ? "Promotion Registration Fee Receipt"
                          : p.purpose === "existing_student_acst"
                          ? "ACST Registration Fee Receipt"
                          : p.gateway === "cash"
                          ? "Tuition Cash Receipt (Desk)"
                          : "Tuition Installment Receipt";

                        return (
                          <div key={p.id} className="payment-history-row">
                            <div>
                              <strong>{receiptLabel}</strong>
                              <small>{dateText(p.captured_at || p.created_at)} · Ref: {p.gateway_payment_id || p.gateway_order_id || "Direct Desk"}</small>
                            </div>
                            <strong className="payment-amount">{rupees(p.amount_paise)}</strong>
                            <span className="status-pill present">{p.status}</span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="muted-text">No payment records available.</p>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </main>

      {/* ========================================================
          MODAL: EXISTING STUDENT ACST REGISTRATION
         ======================================================== */}
      {showAcstModal && acstStatus && (
        <div className="dark-modal-backdrop">
          <div className="dark-modal-card">
            <div className="modal-top-bar">
              <div>
                <span className="eyebrow-accent">EXISTING STUDENT REGISTRATION</span>
                <h2>Apply for Class {acstStatus.targetClass} ACST</h2>
              </div>
              <button
                type="button"
                className="close-modal-btn"
                onClick={() => setShowAcstModal(false)}
                disabled={acstApplying}
              >
                <X size={20} />
              </button>
            </div>

            <p className="modal-description">
              Your student profile and existing roll number are locked and preserved. Select your target program below to
              proceed with the entrance examination registration.
            </p>

            <div className="prefilled-grid modal-prefilled">
              <div>
                <small>Student Roll Number</small>
                <strong>{acstStatus.studentDetails.rollNumber}</strong>
              </div>
              <div>
                <small>Full Name</small>
                <strong>{acstStatus.studentDetails.fullName}</strong>
              </div>
              <div>
                <small>Father's Name</small>
                <strong>{acstStatus.studentDetails.fatherName || "—"}</strong>
              </div>
              <div>
                <small>Mother's Name</small>
                <strong>{acstStatus.studentDetails.motherName || "—"}</strong>
              </div>
              <div>
                <small>Contact Phone</small>
                <strong>{acstStatus.studentDetails.phone || "—"}</strong>
              </div>
              <div>
                <small>Current Enrolled Class</small>
                <strong>Class {acstStatus.studentDetails.currentClass}</strong>
              </div>
            </div>

            <div className="modal-form-body">
              <label>
                Target Stream / Course
                <select
                  value={acstCourseId}
                  onChange={(e) => setAcstCourseId(e.target.value)}
                  disabled={acstApplying}
                >
                  {(acstStatus.eligibleCourses || []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.course_name}
                    </option>
                  ))}
                </select>
              </label>

              {["11", "DR"].includes(acstStatus.targetClass) && (
                <label>
                  Preferred Batch Schedule
                  <select
                    value={acstBatchType}
                    onChange={(e) => setAcstBatchType(e.target.value)}
                    disabled={acstApplying}
                  >
                    <option value="regular">Regular Weekday Batch</option>
                    <option value="weekend">Weekend Batch</option>
                  </select>
                </label>
              )}

              <div className="acst-fee-summary-box">
                <div>
                  <small>ACST Registration Fee</small>
                  <strong>{rupees(acstStatus.registrationFeePaise)}</strong>
                </div>
                <small className="fee-notice-text">
                  Secures your examination slot and scholarship evaluation.
                </small>
              </div>

              <label className="acst-modal-consent-label">
                <input
                  type="checkbox"
                  checked={acstConsent}
                  onChange={(e) => setAcstConsent(e.target.checked)}
                  disabled={acstApplying}
                />
                <span>
                  I agree to receive my ACST registration confirmation, exam date, admit card, and sitting plan updates from Y.K. Classes on WhatsApp &amp; Email.
                </span>
              </label>
            </div>

            <div className="modal-actions-bar">
              <button
                type="button"
                className="cancel-btn"
                onClick={() => {
                  setShowAcstModal(false);
                  setAcstConsent(false);
                }}
                disabled={acstApplying}
              >
                Cancel
              </button>
              <button
                type="button"
                className="action-button-primary"
                onClick={handleAcstRegister}
                disabled={acstApplying || !acstCourseId || !acstConsent}
              >
                {acstApplying ? <RefreshCw className="spin" size={16} /> : <CreditCard size={16} />}
                Pay {rupees(acstStatus.registrationFeePaise)} & Register
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
