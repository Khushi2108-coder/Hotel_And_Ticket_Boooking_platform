import nodemailer from "nodemailer";
import { config } from "../config/config.js";

let transporter = null;
let customTestTransporter = null;

const SUPPORT_EMAIL = "support@stayease.com";
const BRAND_PRIMARY = "#244b38";
const BRAND_ACCENT = "#9a8767";

/**
 * Escape dynamic values before interpolating into HTML email templates.
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Inject a custom transporter (used for mocked automated tests).
 */
export function setEmailTransporter(mockTransporter) {
  customTestTransporter = mockTransporter;
  transporter = mockTransporter;
}

/**
 * Reset cached transporter (e.g. after tests or config changes).
 */
export function resetEmailTransporter() {
  customTestTransporter = null;
  transporter = null;
}

/**
 * Check whether SMTP credentials (or a test transporter) are configured.
 */
export function isSmtpConfigured() {
  if (customTestTransporter) return true;
  return Boolean(
    config.EMAIL_HOST &&
      config.EMAIL_PORT &&
      config.EMAIL_USER &&
      config.EMAIL_PASS &&
      !String(config.EMAIL_PASS).includes("your_")
  );
}

/**
 * Create or return the singleton Nodemailer transporter.
 */
export function getTransporter() {
  if (customTestTransporter) return customTestTransporter;
  if (!isSmtpConfigured()) return null;

  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.EMAIL_HOST,
      port: Number(config.EMAIL_PORT) || 587,
      secure: Number(config.EMAIL_PORT) === 465,
      auth: {
        user: config.EMAIL_USER,
        pass: config.EMAIL_PASS,
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }
  return transporter;
}

/**
 * Verify SMTP configuration and server connectivity without exposing secrets.
 */
export async function verifySmtpConnection() {
  if (!isSmtpConfigured()) {
    return {
      configured: false,
      connected: false,
      message: "SMTP credentials (EMAIL_USER / EMAIL_PASS) are not configured.",
    };
  }

  const trans = getTransporter();
  try {
    await trans.verify();
    return {
      configured: true,
      connected: true,
      host: config.EMAIL_HOST,
      port: Number(config.EMAIL_PORT) || 587,
      message: "SMTP connection verified successfully.",
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      host: config.EMAIL_HOST,
      port: Number(config.EMAIL_PORT) || 587,
      message: err?.message || "SMTP verification failed.",
    };
  }
}

function isTransientSmtpError(err) {
  const code = err?.code || "";
  const responseCode = Number(err?.responseCode || 0);
  if (["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ESOCKET", "EAI_AGAIN"].includes(code)) {
    return true;
  }
  if (responseCode >= 400 && responseCode < 500) {
    return true;
  }
  return false;
}

/**
 * Send mail with safe retry handling for transient SMTP errors.
 * Throws a clean error if configuration is missing or delivery fails.
 */
async function sendMailWithRetry(mailOptions, { maxRetries = 2 } = {}) {
  const trans = getTransporter();
  if (!trans) {
    const err = new Error("SMTP email service is not configured.");
    err.code = "SMTP_NOT_CONFIGURED";
    throw err;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const info = await trans.sendMail({
        from: config.EMAIL_FROM || `StayEase <${config.EMAIL_USER}>`,
        ...mailOptions,
      });
      return {
        delivered: true,
        messageId: info?.messageId || null,
        attempts: attempt,
      };
    } catch (err) {
      lastErr = err;
      if (attempt <= maxRetries && isTransientSmtpError(err)) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
        continue;
      }
      break;
    }
  }

  const safeMsg = lastErr?.message || "Email delivery failed.";
  console.error(`❌ [EmailService] Delivery failed to ${mailOptions.to}: ${safeMsg}`);
  const wrapped = new Error(safeMsg);
  wrapped.code = lastErr?.code || "EMAIL_DELIVERY_FAILED";
  throw wrapped;
}

function getFrontendBaseUrl() {
  return (config.FRONTEND_URL || config.CLIENT_URL || "http://localhost:5173").replace(/\/+$/, "");
}

function wrapLayout({ title, subtitle, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f6f5f0;font-family:Arial,Helvetica,sans-serif;color:#26382d;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f6f5f0;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e9e6df;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="background-color:${BRAND_PRIMARY};padding:28px 32px;text-align:center;">
              <h1 style="margin:0;color:#ffffff;font-size:26px;letter-spacing:0.5px;">StayEase</h1>
              ${subtitle ? `<p style="margin:8px 0 0;color:#d6e4dc;font-size:13px;">${escapeHtml(subtitle)}</p>` : ""}
            </td>
          </tr>
          <tr>
            <td style="padding:32px;line-height:1.6;font-size:15px;color:#26382d;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="background-color:#faf9f5;border-top:1px solid #eeece6;padding:20px 32px;text-align:center;font-size:12px;color:#777b70;">
              <p style="margin:0 0 6px;">Need help? Contact StayEase Support at <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND_PRIMARY};text-decoration:none;">${SUPPORT_EMAIL}</a></p>
              <p style="margin:0;">&copy; ${new Date().getFullYear()} StayEase Hospitality. All rights reserved.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function formatInr(amount) {
  const num = Number(amount) || 0;
  return `₹${num.toLocaleString("en-IN")}`;
}

function formatDisplayDate(dateValue) {
  if (!dateValue) return "N/A";
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return String(dateValue);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

/**
 * 1. Send Welcome Email after registration
 */
export async function sendWelcomeEmail(toEmail, userName) {
  const loginUrl = `${getFrontendBaseUrl()}/login`;
  const safeName = escapeHtml(userName || "Traveler");

  const html = wrapLayout({
    title: "Welcome to StayEase",
    subtitle: "Your curated stay journey begins",
    bodyHtml: `
      <h2 style="margin:0 0 12px;color:${BRAND_PRIMARY};font-size:22px;">Welcome to StayEase, ${safeName}!</h2>
      <p>Thank you for creating your StayEase account. You can now explore handpicked boutique hotels, manage reservations, and earn loyalty rewards on every stay.</p>
      <div style="text-align:center;margin:28px 0;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background-color:${BRAND_PRIMARY};color:#ffffff;padding:13px 28px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px;">
          Log In to StayEase
        </a>
      </div>
      <p style="font-size:13px;color:#6d7468;">If you did not create this account, please contact our support team immediately at ${SUPPORT_EMAIL}.</p>
    `,
  });

  const text = [
    `Welcome to StayEase, ${userName || "Traveler"}!`,
    "",
    "Thank you for registering with StayEase.",
    `Log in to your account: ${loginUrl}`,
    "",
    `Support: ${SUPPORT_EMAIL}`,
  ].join("\n");

  return sendMailWithRetry({
    to: toEmail,
    subject: "Welcome to StayEase!",
    html,
    text,
  });
}

/**
 * 2. Send Password Reset Email
 */
export async function sendPasswordResetEmail(toEmail, resetUrl, userName) {
  const safeName = escapeHtml(userName || "there");
  const safeUrl = escapeHtml(resetUrl);

  const html = wrapLayout({
    title: "Reset Your StayEase Password",
    subtitle: "Account Security",
    bodyHtml: `
      <h2 style="margin:0 0 12px;color:${BRAND_PRIMARY};font-size:22px;">Hello ${safeName},</h2>
      <p>We received a request to reset the password for your StayEase account. Click the button below to choose a new password:</p>
      <div style="text-align:center;margin:28px 0;">
        <a href="${safeUrl}" style="display:inline-block;background-color:${BRAND_PRIMARY};color:#ffffff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:15px;">
          Reset Password
        </a>
      </div>
      <p style="background-color:#fef9ee;border:1px solid #f5d896;border-radius:8px;padding:12px 14px;font-size:13px;color:#784b0e;">
        <strong>Expiry Notice:</strong> This password reset link is valid for <strong>1 hour</strong> and can only be used once.
      </p>
      <p style="font-size:13px;color:#6d7468;margin-top:16px;">
        <strong>Security Warning:</strong> If you did not request a password reset, please ignore this email—your password will remain unchanged. If you suspect unauthorized activity, contact <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND_PRIMARY};">${SUPPORT_EMAIL}</a>.
      </p>
      <p style="font-size:12px;color:#85877f;word-break:break-all;margin-top:16px;">
        If the button does not work, copy and paste this link into your browser:<br />
        <a href="${safeUrl}" style="color:${BRAND_PRIMARY};">${safeUrl}</a>
      </p>
    `,
  });

  const text = [
    `Hello ${userName || "there"},`,
    "",
    "We received a request to reset your StayEase password.",
    `Reset your password using this link (expires in 1 hour): ${resetUrl}`,
    "",
    "If you did not request this, please ignore this email and your password will remain unchanged.",
    `StayEase Support: ${SUPPORT_EMAIL}`,
  ].join("\n");

  return sendMailWithRetry({
    to: toEmail,
    subject: "Reset Your StayEase Password",
    html,
    text,
  });
}

/**
 * 3. Send Password Changed Notification Email
 */
export async function sendPasswordChangedEmail(toEmail, userName) {
  const safeName = escapeHtml(userName || "there");
  const loginUrl = `${getFrontendBaseUrl()}/login`;

  const html = wrapLayout({
    title: "Your StayEase Password Was Changed",
    subtitle: "Security Confirmation",
    bodyHtml: `
      <h2 style="margin:0 0 12px;color:${BRAND_PRIMARY};font-size:22px;">Hello ${safeName},</h2>
      <p>Your StayEase account password was successfully changed. For your security, any previous active sessions have been signed out.</p>
      <div style="text-align:center;margin:24px 0;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background-color:${BRAND_PRIMARY};color:#ffffff;padding:12px 26px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px;">
          Log In with New Password
        </a>
      </div>
      <p style="font-size:13px;color:#991b1b;background-color:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px 14px;">
        If you did <strong>not</strong> make this change, please contact StayEase Support immediately at <a href="mailto:${SUPPORT_EMAIL}" style="color:#991b1b;">${SUPPORT_EMAIL}</a>.
      </p>
    `,
  });

  const text = [
    `Hello ${userName || "there"},`,
    "",
    "Your StayEase account password was successfully changed.",
    `Log in: ${loginUrl}`,
    "",
    `If you did not make this change, contact ${SUPPORT_EMAIL} immediately.`,
  ].join("\n");

  return sendMailWithRetry({
    to: toEmail,
    subject: "Your StayEase Password Has Been Changed",
    html,
    text,
  });
}

/**
 * 4. Send Email Verification Email (optional verification flow)
 */
export async function sendEmailVerificationEmail(toEmail, verifyUrl, userName) {
  const safeName = escapeHtml(userName || "there");
  const safeUrl = escapeHtml(verifyUrl);

  const html = wrapLayout({
    title: "Verify Your StayEase Email",
    subtitle: "Email Verification",
    bodyHtml: `
      <h2 style="margin:0 0 12px;color:${BRAND_PRIMARY};font-size:22px;">Hello ${safeName},</h2>
      <p>Please verify your email address to complete your StayEase profile.</p>
      <div style="text-align:center;margin:28px 0;">
        <a href="${safeUrl}" style="display:inline-block;background-color:${BRAND_PRIMARY};color:#ffffff;padding:13px 28px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px;">
          Verify Email Address
        </a>
      </div>
      <p style="font-size:13px;color:#6d7468;">This link expires in 24 hours.</p>
    `,
  });

  const text = [
    `Hello ${userName || "there"},`,
    "",
    `Verify your StayEase email address: ${verifyUrl}`,
    "This link expires in 24 hours.",
  ].join("\n");

  return sendMailWithRetry({
    to: toEmail,
    subject: "Verify Your StayEase Email Address",
    html,
    text,
  });
}

/**
 * 5. Send Booking Confirmation Email
 */
export async function sendBookingConfirmationEmail(toEmail, booking, hotel, room) {
  const customerName = booking?.guestDetails?.name || booking?.guestName || "Guest";
  const reference = booking?.reference || "N/A";
  const hotelName = hotel?.name || booking?.hotelName || "StayEase Hotel";
  const hotelLocation =
    hotel?.location?.address ||
    hotel?.location?.city ||
    booking?.hotelCity ||
    hotel?.city ||
    "India";
  const roomType = room?.name || booking?.roomName || "Standard Room";
  const checkIn = formatDisplayDate(booking?.checkIn);
  const checkOut = formatDisplayDate(booking?.checkOut);
  const guests = booking?.guests ?? 1;
  const rooms = booking?.rooms ?? 1;
  const nights = booking?.nights ?? 1;

  const baseAmount = booking?.pricing?.baseAmount ?? booking?.subtotal ?? 0;
  const taxes = booking?.pricing?.taxes ?? booking?.taxes ?? 0;
  const pointsDiscount = booking?.pricing?.pointsDiscount ?? booking?.pointsDiscount ?? 0;
  const couponDiscount = booking?.pricing?.couponDiscount ?? booking?.couponDiscount ?? 0;
  const totalAmount = booking?.pricing?.totalAmount ?? booking?.total ?? 0;

  const paymentStatus = booking?.paymentStatus || "pending";
  const bookingStatus = booking?.status || "confirmed";
  const detailsUrl = `${getFrontendBaseUrl()}/booking-confirmation?ref=${encodeURIComponent(reference)}`;

  const html = wrapLayout({
    title: `Booking Confirmed - ${reference}`,
    subtitle: "Reservation Confirmation",
    bodyHtml: `
      <h2 style="margin:0 0 8px;color:${BRAND_PRIMARY};font-size:22px;">Your Stay Is Confirmed!</h2>
      <p style="margin:0 0 18px;">Hello ${escapeHtml(customerName)}, thank you for booking with StayEase. Here are your reservation details:</p>

      <div style="background-color:#edf3ec;border-radius:8px;padding:14px 18px;margin-bottom:20px;text-align:center;">
        <span style="font-size:11px;text-transform:uppercase;letter-spacing:1.5px;color:${BRAND_ACCENT};font-weight:bold;display:block;">Booking Reference</span>
        <strong style="font-size:20px;color:${BRAND_PRIMARY};letter-spacing:1px;">${escapeHtml(reference)}</strong>
      </div>

      <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="border-collapse:collapse;font-size:14px;border:1px solid #eeece6;">
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Hotel</td><td align="right"><strong>${escapeHtml(hotelName)}</strong></td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Location</td><td align="right">${escapeHtml(hotelLocation)}</td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Room Type</td><td align="right">${escapeHtml(roomType)}</td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Check-in</td><td align="right">${escapeHtml(checkIn)} (${escapeHtml(booking?.checkInTime || "14:00")})</td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Check-out</td><td align="right">${escapeHtml(checkOut)} (${escapeHtml(booking?.checkOutTime || "11:00")})</td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Stay Details</td><td align="right">${escapeHtml(nights)} night(s) &middot; ${escapeHtml(rooms)} room(s) &middot; ${escapeHtml(guests)} guest(s)</td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Booking Status</td><td align="right" style="text-transform:capitalize;"><strong>${escapeHtml(bookingStatus)}</strong></td></tr>
        <tr><td style="color:#6d7468;">Payment Status</td><td align="right" style="text-transform:capitalize;"><strong>${escapeHtml(paymentStatus.replace(/_/g, " "))}</strong></td></tr>
      </table>

      <h3 style="margin:22px 0 10px;font-size:16px;color:${BRAND_PRIMARY};">Price Breakdown</h3>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:14px;background-color:#faf9f5;border-radius:8px;">
        <tr><td style="color:#6d7468;">Room Subtotal</td><td align="right">${escapeHtml(formatInr(baseAmount))}</td></tr>
        <tr><td style="color:#6d7468;">Taxes &amp; Fees</td><td align="right">${escapeHtml(formatInr(taxes))}</td></tr>
        ${pointsDiscount > 0 ? `<tr><td style="color:#2e7d32;">Loyalty Points Discount</td><td align="right" style="color:#2e7d32;">-${escapeHtml(formatInr(pointsDiscount))}</td></tr>` : ""}
        ${couponDiscount > 0 ? `<tr><td style="color:#2e7d32;">Coupon Discount</td><td align="right" style="color:#2e7d32;">-${escapeHtml(formatInr(couponDiscount))}</td></tr>` : ""}
        <tr style="border-top:1px solid #e2dfd7;font-size:16px;"><td><strong>Final Amount</strong></td><td align="right"><strong>${escapeHtml(formatInr(totalAmount))}</strong></td></tr>
      </table>

      <div style="text-align:center;margin:26px 0 8px;">
        <a href="${escapeHtml(detailsUrl)}" style="display:inline-block;background-color:${BRAND_PRIMARY};color:#ffffff;padding:13px 28px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px;">
          View Booking Details
        </a>
      </div>
    `,
  });

  const text = [
    `StayEase Booking Confirmed - ${reference}`,
    `Guest: ${customerName}`,
    `Hotel: ${hotelName} (${hotelLocation})`,
    `Room: ${roomType}`,
    `Check-in: ${checkIn} | Check-out: ${checkOut}`,
    `Guests: ${guests}, Rooms: ${rooms}, Nights: ${nights}`,
    `Booking Status: ${bookingStatus} | Payment Status: ${paymentStatus}`,
    `Subtotal: ${formatInr(baseAmount)} | Taxes: ${formatInr(taxes)} | Final Amount: ${formatInr(totalAmount)}`,
    `View details: ${detailsUrl}`,
    `Support: ${SUPPORT_EMAIL}`,
  ].join("\n");

  return sendMailWithRetry({
    to: toEmail,
    subject: `StayEase Booking Confirmed – ${reference}`,
    html,
    text,
  });
}

/**
 * 6. Send Booking Cancellation Email
 */
export async function sendBookingCancellationEmail(toEmail, booking, refundInfo = {}) {
  const customerName = booking?.guestDetails?.name || booking?.guestName || "Guest";
  const reference = booking?.reference || "N/A";
  const hotelName = booking?.hotelName || "StayEase Hotel";
  const checkIn = formatDisplayDate(booking?.checkIn);
  const checkOut = formatDisplayDate(booking?.checkOut);

  const refundAmount = typeof refundInfo === "number" ? refundInfo : Number(refundInfo?.refundAmount ?? booking?.refundAmount ?? 0);
  const refundStatus = (typeof refundInfo === "object" ? refundInfo?.refundStatus : null) || booking?.refundStatus || "not_applicable";

  let refundMessage = "No refund is applicable for this booking.";
  if (refundAmount > 0) {
    if (refundStatus === "processed") {
      refundMessage = `A refund of ${formatInr(refundAmount)} has been processed.`;
    } else if (refundStatus === "pending") {
      refundMessage = `You are eligible for a refund of ${formatInr(refundAmount)} (status: pending initiation/processing within 5–7 business days).`;
    } else {
      refundMessage = `Refund amount calculated: ${formatInr(refundAmount)} (status: ${refundStatus}).`;
    }
  }

  const html = wrapLayout({
    title: `Booking Cancelled - ${reference}`,
    subtitle: "Cancellation Confirmation",
    bodyHtml: `
      <h2 style="margin:0 0 12px;color:${BRAND_PRIMARY};font-size:22px;">Booking Cancelled</h2>
      <p>Hello ${escapeHtml(customerName)}, your StayEase reservation has been cancelled.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="border-collapse:collapse;font-size:14px;border:1px solid #eeece6;margin:18px 0;">
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Booking Reference</td><td align="right"><strong>${escapeHtml(reference)}</strong></td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Hotel</td><td align="right">${escapeHtml(hotelName)}</td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Check-in</td><td align="right">${escapeHtml(checkIn)}</td></tr>
        <tr style="border-bottom:1px solid #eeece6;"><td style="color:#6d7468;">Check-out</td><td align="right">${escapeHtml(checkOut)}</td></tr>
        <tr><td style="color:#6d7468;">Cancellation Status</td><td align="right"><strong>Cancelled</strong></td></tr>
      </table>
      <p style="background-color:#faf9f5;border:1px solid #e9e6df;border-radius:8px;padding:12px 14px;font-size:14px;">
        <strong>Refund Details:</strong> ${escapeHtml(refundMessage)}
      </p>
      <p style="font-size:13px;color:#6d7468;">If you have any questions about this cancellation, contact us at <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND_PRIMARY};">${SUPPORT_EMAIL}</a>.</p>
    `,
  });

  const text = [
    `StayEase Booking Cancelled - ${reference}`,
    `Hello ${customerName},`,
    `Hotel: ${hotelName}`,
    `Check-in: ${checkIn} | Check-out: ${checkOut}`,
    `Status: Cancelled`,
    `Refund Details: ${refundMessage}`,
    `Support: ${SUPPORT_EMAIL}`,
  ].join("\n");

  return sendMailWithRetry({
    to: toEmail,
    subject: `StayEase Booking Cancelled – ${reference}`,
    html,
    text,
  });
}

export const sendCancellationEmail = sendBookingCancellationEmail;
