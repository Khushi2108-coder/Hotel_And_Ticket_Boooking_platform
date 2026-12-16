/**
 * STAYEASE – AUTOMATED TEST SUITE FOR EMAIL, PASSWORD RESET & BOOKING WORKFLOW
 * Uses mocked Nodemailer transport (no real emails sent during test execution).
 */

import http from "http";
import crypto from "crypto";
import express from "express";
import authRoutes from "../routes/authRoutes.js";
import bookingRoutes from "../routes/bookingRoutes.js";
import paymentRoutes from "../routes/paymentRoutes.js";
import { connectDB, disconnectDB } from "../config/database.js";
import { config } from "../config/config.js";
import User from "../models/User.js";
import Hotel from "../models/Hotel.js";
import Room from "../models/Room.js";
import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import {
  setEmailTransporter,
  resetEmailTransporter,
  verifySmtpConnection,
  sendPasswordResetEmail,
  isSmtpConfigured,
} from "../services/emailService.js";

const app = express();
app.use(express.json());
app.use("/api/auth", authRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/payments", paymentRoutes);

let server;
let baseUrl;

const runId = Date.now();
const testUserEmail = `wf_user_${runId}@example.com`;
const otherUserEmail = `wf_other_${runId}@example.com`;
const testPassword = "WorkflowPass123!";
const newPassword = "NewWorkflowPass456!";

const sentEmails = [];
let shouldFailSend = false;
let shouldFailVerify = false;

const mockTransporter = {
  async verify() {
    if (shouldFailVerify) {
      throw new Error("ECONNREFUSED: Mock SMTP connection failure");
    }
    return true;
  },
  async sendMail(mailOptions) {
    if (shouldFailSend) {
      const err = new Error("Mock SMTP delivery failure");
      err.code = "EAUTH";
      throw err;
    }
    sentEmails.push(mailOptions);
    return { messageId: `<mock-${sentEmails.length}@stayease.test>` };
  },
};

function request(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {
            json = data;
          }
          resolve({ status: res.statusCode, headers: res.headers, data: json });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const results = [];
function record(num, name, passed, details = "") {
  results.push({ num, name, passed, details });
  console.log(`${passed ? "✅ PASS" : "❌ FAIL"} [${String(num).padStart(2, "0")}] ${name}`);
  if (details) console.log(`   └─ ${details}`);
}

async function run() {
  console.log("\n============================================================");
  console.log("🧪 STAYEASE EMAIL, PASSWORD RESET & BOOKING WORKFLOW TESTS");
  console.log("============================================================\n");

  // Save original config values for SMTP unit checks
  const origUser = config.EMAIL_USER;
  const origPass = config.EMAIL_PASS;
  const origRzpId = config.RAZORPAY_KEY_ID;
  const origRzpSecret = config.RAZORPAY_KEY_SECRET;

  // ── Unit tests for SMTP missing config, connection failure & delivery failure (no DB needed) ──
  resetEmailTransporter();
  config.EMAIL_USER = "";
  config.EMAIL_PASS = "";
  const missingCfg = await verifySmtpConnection();
  record(16, "SMTP missing configuration handled cleanly", !missingCfg.configured && !isSmtpConfigured(), missingCfg.message);

  config.EMAIL_USER = "mock@gmail.com";
  config.EMAIL_PASS = "mock-app-pass";
  setEmailTransporter(mockTransporter);
  shouldFailVerify = true;
  const connFail = await verifySmtpConnection();
  record(17, "SMTP connection failure detected cleanly", connFail.configured && !connFail.connected, connFail.message);
  shouldFailVerify = false;

  shouldFailSend = true;
  let deliveryFailed = false;
  try {
    await sendPasswordResetEmail("user@example.com", "http://localhost:5173/reset-password/abc", "User");
  } catch (err) {
    deliveryFailed = err.message.includes("Mock SMTP delivery failure");
  }
  shouldFailSend = false;
  record(18, "Email delivery failure surfaces error instead of faking success", deliveryFailed);

  // Connect to MongoDB for integration tests
  await connectDB();

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  let createdHotel = null;
  let createdRoom = null;
  let createdBookingIds = [];

  try {
    // 1 & 2: Successful registration & welcome email
    sentEmails.length = 0;
    const regRes = await request("POST", "/api/auth/register", {
      name: "Workflow Tester",
      email: testUserEmail,
      username: `wf_${runId}`,
      password: testPassword,
      confirmPassword: testPassword,
    });
    const welcomeEmail = sentEmails.find((m) => m.to === testUserEmail && m.subject.includes("Welcome"));
    record(1, "Successful user registration", regRes.status === 201 && !!regRes.data.token, `Status: ${regRes.status}`);
    record(2, "Welcome email sent to registered email", Boolean(welcomeEmail && !welcomeEmail.html.includes(testPassword)), `Recipient: ${welcomeEmail?.to}`);

    const userToken = regRes.data.token;

    // Register a second user for authorization check
    const otherRes = await request("POST", "/api/auth/register", {
      name: "Other User",
      email: otherUserEmail,
      username: `other_${runId}`,
      password: testPassword,
      confirmPassword: testPassword,
    });
    const otherToken = otherRes.data.token;

    // 3, 4, 5: Forgot password request, correct recipient, hashed token generation
    sentEmails.length = 0;
    const forgotRes = await request("POST", "/api/auth/forgot-password", { email: testUserEmail });
    const resetEmail = sentEmails.find((m) => m.to === testUserEmail && m.subject === "Reset Your StayEase Password");
    const urlMatch = resetEmail?.text?.match(/\/reset-password\/([a-f0-9]{64})/);
    const extractedToken = urlMatch?.[1] || null;
    const dbUser = await User.findOne({ email: testUserEmail }).select("+resetPasswordToken +resetPasswordExpires");

    record(3, "Forgot password request succeeds with email sent", forgotRes.status === 200 && forgotRes.data.emailSent === true);
    record(4, "Reset email sent to exact registered recipient", resetEmail?.to === testUserEmail, `To: ${resetEmail?.to}`);
    record(
      5,
      "Reset token generated & stored as SHA-256 hash with 1h expiry",
      Boolean(extractedToken && dbUser?.resetPasswordToken?.length === 64 && dbUser.resetPasswordToken !== extractedToken && dbUser.resetPasswordExpires > new Date())
    );

    // 6: Invalid reset token rejected
    const invalidResetRes = await request("POST", "/api/auth/reset-password/invalidtoken123", {
      password: newPassword,
      confirmPassword: newPassword,
    });
    record(6, "Invalid reset token rejected", invalidResetRes.status === 400);

    // 7: Expired reset token rejected
    await User.updateOne({ email: testUserEmail }, { resetPasswordExpires: new Date(Date.now() - 60000) });
    const expiredResetRes = await request("POST", `/api/auth/reset-password/${extractedToken}`, {
      password: newPassword,
      confirmPassword: newPassword,
    });
    record(7, "Expired reset token rejected", expiredResetRes.status === 400);

    // Request fresh token for valid reset
    sentEmails.length = 0;
    await request("POST", "/api/auth/forgot-password", { email: testUserEmail });
    const freshEmail = sentEmails.find((m) => m.subject === "Reset Your StayEase Password");
    const freshToken = freshEmail?.text?.match(/\/reset-password\/([a-f0-9]{64})/)?.[1];

    // 8, 9, 10: Successful reset, reuse blocked, password changed email
    sentEmails.length = 0;
    const resetOkRes = await request("POST", `/api/auth/reset-password/${freshToken}`, {
      password: newPassword,
      confirmPassword: newPassword,
    });
    const loginNewRes = await request("POST", "/api/auth/login", {
      email: testUserEmail,
      password: newPassword,
    });
    const reuseRes = await request("POST", `/api/auth/reset-password/${freshToken}`, {
      password: "AnotherPassword789!",
    });
    const changedEmail = sentEmails.find((m) => m.to === testUserEmail && m.subject.includes("Password Has Been Changed"));

    record(8, "Successful password reset updates MongoDB & allows login", resetOkRes.status === 200 && loginNewRes.status === 200);
    record(9, "Reset token cannot be reused (single-use)", reuseRes.status === 400);
    record(10, "Password changed notification email sent", Boolean(changedEmail));

    const activeToken = loginNewRes.data.token;

    // Setup isolated Hotel & Room for booking & payment tests
    createdHotel = await Hotel.create({
      name: `Workflow Test Resort ${runId}`,
      description: "Test hotel for booking email workflow",
      category: "resort",
      city: "Goa",
      location: { address: "Beach Road, Goa", city: "Goa", country: "India" },
      price: 4000,
      isActive: true,
    });
    createdRoom = await Room.create({
      hotelId: createdHotel._id,
      name: "Deluxe Ocean Room",
      type: "deluxe",
      capacity: { adults: 2, children: 1 },
      basePrice: 4000,
      totalInventory: 5,
      isActive: true,
    });

    // 11: Successful booking confirmation email (Pay at Hotel with server-side pricing)
    sentEmails.length = 0;
    const bookingRes = await request(
      "POST",
      "/api/bookings",
      {
        hotelId: createdHotel._id,
        roomId: createdRoom._id,
        checkIn: "2026-12-20",
        checkOut: "2026-12-22",
        guests: 2,
        rooms: 1,
        guestName: "Workflow Tester",
        email: testUserEmail,
        phone: "+91 9876543210",
        roomPrice: 1, // Tampered price from frontend — MUST be ignored by server!
        paymentMethod: "pay_at_hotel",
        idempotencyKey: `idem-payhotel-${runId}`,
      },
      { Authorization: `Bearer ${activeToken}` }
    );
    const b1 = bookingRes.data?.booking;
    if (b1?._id) createdBookingIds.push(b1._id);
    const confirmEmail = sentEmails.find((m) => m.to === testUserEmail && m.subject.includes(b1?.reference));
    const serverPriceEnforced = b1?.pricing?.totalAmount === 8960; // 2 nights * 4000 + 12% tax (960)
    record(
      11,
      "Booking confirmation email sent & server-side pricing enforced",
      bookingRes.status === 201 && b1?.status === "confirmed" && serverPriceEnforced && Boolean(confirmEmail && confirmEmail.html.includes("₹8,960")),
      `Total: ₹${b1?.pricing?.totalAmount}, Email sent: ${Boolean(confirmEmail)}`
    );

    // 12, 13, 14: Payment flow (pending booking, failed payment, invalid signature, valid verify & duplicate callback)
    config.RAZORPAY_KEY_ID = "rzp_test_mock_key";
    config.RAZORPAY_KEY_SECRET = "mock_razorpay_secret_key";

    const pendingRes = await request(
      "POST",
      "/api/bookings",
      {
        hotelId: createdHotel._id,
        roomId: createdRoom._id,
        checkIn: "2026-12-24",
        checkOut: "2026-12-25",
        guests: 2,
        rooms: 1,
        guestName: "Workflow Tester",
        email: testUserEmail,
        phone: "+91 9876543210",
        paymentMethod: "razorpay",
        idempotencyKey: `idem-rzp-${runId}`,
      },
      { Authorization: `Bearer ${activeToken}` }
    );
    const b2 = pendingRes.data?.booking;
    if (b2?._id) createdBookingIds.push(b2._id);

    const mockOrderId = `order_mock_${runId}`;
    await Payment.create({
      bookingId: b2._id,
      userId: b2.userId,
      razorpayOrderId: mockOrderId,
      amount: b2.pricing.totalAmount * 100,
      currency: "INR",
      status: "created",
    });

    // 12: Unauthorized payment request blocked (401 without token & 403 for another user)
    const unauthPayRes = await request("POST", "/api/payments/create-order", {
      bookingId: b2._id,
    });
    const wrongUserVerifyRes = await request(
      "POST",
      "/api/payments/verify",
      {
        bookingId: b2._id,
        razorpay_order_id: mockOrderId,
        razorpay_payment_id: `pay_mock_${runId}`,
        razorpay_signature: "a".repeat(64),
      },
      { Authorization: `Bearer ${otherToken}` }
    );
    const unauthBlocked = unauthPayRes.status === 401 && wrongUserVerifyRes.status === 403;

    // Failed payment leaves booking unconfirmed
    const failPayRes = await request(
      "POST",
      "/api/payments/failure",
      {
        bookingId: b2._id,
        razorpay_order_id: mockOrderId,
        reason: "Card declined",
      },
      { Authorization: `Bearer ${activeToken}` }
    );
    const b2AfterFail = await Booking.findById(b2._id).lean();
    record(
      12,
      "Failed payment keeps booking pending & unauthorized payment blocked",
      unauthBlocked && failPayRes.status === 200 && b2AfterFail.status === "pending" && b2AfterFail.paymentStatus === "failed"
    );

    // 13: Invalid payment signature rejected
    const badSigRes = await request(
      "POST",
      "/api/payments/verify",
      {
        bookingId: b2._id,
        razorpay_order_id: mockOrderId,
        razorpay_payment_id: `pay_mock_${runId}`,
        razorpay_signature: "invalid_signature_hex",
      },
      { Authorization: `Bearer ${activeToken}` }
    );
    record(13, "Invalid Razorpay signature rejected", badSigRes.status === 400);

    // Valid payment verification + duplicate callback check (14)
    const paymentId = `pay_mock_${runId}`;
    const validSig = crypto
      .createHmac("sha256", config.RAZORPAY_KEY_SECRET)
      .update(`${mockOrderId}|${paymentId}`)
      .digest("hex");

    sentEmails.length = 0;
    const validVerifyRes = await request(
      "POST",
      "/api/payments/verify",
      {
        bookingId: b2._id,
        razorpay_order_id: mockOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: validSig,
      },
      { Authorization: `Bearer ${activeToken}` }
    );
    const dupVerifyRes = await request(
      "POST",
      "/api/payments/verify",
      {
        bookingId: b2._id,
        razorpay_order_id: mockOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: validSig,
      },
      { Authorization: `Bearer ${activeToken}` }
    );
    const verifyEmailCount = sentEmails.filter((m) => m.subject.includes(b2.reference)).length;
    record(
      14,
      "Duplicate payment callback handled idempotently (no duplicate email)",
      validVerifyRes.status === 200 && dupVerifyRes.status === 200 && dupVerifyRes.data.alreadyProcessed === true && verifyEmailCount === 1
    );

    // 15: Unauthorized cancel blocked & authorized cancel sends cancellation email once
    const unauthCancelRes = await request("DELETE", `/api/bookings/${b1._id}`, null, {
      Authorization: `Bearer ${otherToken}`,
    });
    sentEmails.length = 0;
    const cancelRes = await request("DELETE", `/api/bookings/${b1._id}`, null, {
      Authorization: `Bearer ${activeToken}`,
    });
    const dupCancelRes = await request("DELETE", `/api/bookings/${b1._id}`, null, {
      Authorization: `Bearer ${activeToken}`,
    });
    const cancelEmails = sentEmails.filter((m) => m.to === testUserEmail && m.subject.includes("Cancelled"));
    record(
      15,
      "Authorized booking cancellation sends single cancellation email",
      unauthCancelRes.status === 403 && cancelRes.status === 200 && dupCancelRes.data.alreadyCancelled === true && cancelEmails.length === 1
    );

    // 19: Complete MOCK Payment Mode flow (create-order -> fail -> new order -> success -> duplicate check -> never marked Razorpay)
    const origProvider = config.PAYMENT_PROVIDER;
    config.PAYMENT_PROVIDER = "MOCK";
    try {
      const cfgRes = await request("GET", "/api/payments/config");
      const mockBookingRes = await request(
        "POST",
        "/api/bookings",
        {
          hotelId: createdHotel._id,
          roomId: createdRoom._id,
          checkIn: "2026-12-27",
          checkOut: "2026-12-28",
          guests: 2,
          rooms: 1,
          guestName: "Workflow Tester",
          email: testUserEmail,
          phone: "+91 9876543210",
          paymentMethod: "mock",
          idempotencyKey: `idem-mock-${runId}`,
        },
        { Authorization: `Bearer ${activeToken}` }
      );
      const b3 = mockBookingRes.data?.booking;
      if (b3?._id) createdBookingIds.push(b3._id);

      const mockOrder1 = await request(
        "POST",
        "/api/payments/create-order",
        { bookingId: b3._id, idempotencyKey: `idem-mock-ord1-${runId}` },
        { Authorization: `Bearer ${activeToken}` }
      );

      const mockFailRes = await request(
        "POST",
        "/api/payments/mock-complete",
        { bookingId: b3._id, orderId: mockOrder1.data.orderId, outcome: "failed" },
        { Authorization: `Bearer ${activeToken}` }
      );
      const b3AfterFail = await Booking.findById(b3._id).lean();

      const mockOrder2 = await request(
        "POST",
        "/api/payments/create-order",
        { bookingId: b3._id, idempotencyKey: `idem-mock-ord2-${runId}` },
        { Authorization: `Bearer ${activeToken}` }
      );

      const wrongUserMock = await request(
        "POST",
        "/api/payments/mock-complete",
        { bookingId: b3._id, orderId: mockOrder2.data.orderId, outcome: "success" },
        { Authorization: `Bearer ${otherToken}` }
      );

      sentEmails.length = 0;
      const mockOkRes = await request(
        "POST",
        "/api/payments/mock-complete",
        { bookingId: b3._id, orderId: mockOrder2.data.orderId, outcome: "success" },
        { Authorization: `Bearer ${activeToken}` }
      );
      const mockDupRes = await request(
        "POST",
        "/api/payments/mock-complete",
        { bookingId: b3._id, orderId: mockOrder2.data.orderId, outcome: "success" },
        { Authorization: `Bearer ${activeToken}` }
      );
      const mockPaymentDoc = await Payment.findOne({ razorpayOrderId: mockOrder2.data.orderId }).lean();
      const mockConfirmEmails = sentEmails.filter((m) => m.subject.includes(b3.reference));

      const passMock =
        cfgRes.data?.provider === "MOCK" &&
        mockOrder1.data?.isMock === true &&
        mockFailRes.data?.simulatedFailure === true &&
        b3AfterFail?.status === "pending" &&
        wrongUserMock.status === 403 &&
        mockOkRes.status === 200 &&
        mockOkRes.data?.booking?.status === "confirmed" &&
        mockOkRes.data?.booking?.paymentStatus === "mock_paid" &&
        mockPaymentDoc?.provider === "mock" &&
        mockPaymentDoc?.isMock === true &&
        mockPaymentDoc?.webhookVerified === false &&
        mockDupRes.data?.alreadyProcessed === true &&
        mockConfirmEmails.length === 1;

      record(
        19,
        "Mock Payment Mode (fail, success, ownership, idempotency & non-Razorpay marking)",
        passMock,
        `Status: ${mockOkRes.data?.booking?.status}, paymentStatus: ${mockOkRes.data?.booking?.paymentStatus}, isMock: ${mockPaymentDoc?.isMock}`
      );
    } finally {
      config.PAYMENT_PROVIDER = origProvider;
    }
  } finally {
    // Restore config & cleanup test records
    config.EMAIL_USER = origUser;
    config.EMAIL_PASS = origPass;
    config.RAZORPAY_KEY_ID = origRzpId;
    config.RAZORPAY_KEY_SECRET = origRzpSecret;
    resetEmailTransporter();

    if (createdBookingIds.length > 0) {
      await Payment.deleteMany({ bookingId: { $in: createdBookingIds } });
      await Booking.deleteMany({ _id: { $in: createdBookingIds } });
    }
    if (createdRoom) await Room.deleteOne({ _id: createdRoom._id });
    if (createdHotel) await Hotel.deleteOne({ _id: createdHotel._id });
    await User.deleteMany({ email: { $in: [testUserEmail, otherUserEmail] } });

    if (server) server.close();
    await disconnectDB();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log("\n============================================================");
  console.log(`📊 WORKFLOW TEST RESULTS: ${passed} PASSED, ${failed} FAILED out of ${results.length}`);
  console.log("============================================================\n");
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error("❌ Fatal test error:", err);
  process.exit(1);
});
