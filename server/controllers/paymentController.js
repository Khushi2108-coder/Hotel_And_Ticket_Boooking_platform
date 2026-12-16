import crypto from "crypto";
import Razorpay from "razorpay";
import Booking from "../models/Booking.js";
import Hotel from "../models/Hotel.js";
import Room from "../models/Room.js";
import InventoryDay from "../models/InventoryDay.js";
import Payment from "../models/Payment.js";
import User from "../models/User.js";
import { config } from "../config/config.js";
import { sendBookingConfirmationSafely } from "./bookingController.js";

export function getPaymentProvider() {
  return String(config.PAYMENT_PROVIDER || "MOCK").toUpperCase() === "RAZORPAY"
    ? "RAZORPAY"
    : "MOCK";
}

export function isRazorpayConfigured() {
  const id = config.RAZORPAY_KEY_ID || "";
  const secret = config.RAZORPAY_KEY_SECRET || "";
  return Boolean(
    id &&
    secret &&
    !id.includes("XXXX") &&
    !secret.includes("XXXX")
  );
}

function getRazorpayClient() {
  if (!isRazorpayConfigured()) return null;
  return new Razorpay({
    key_id: config.RAZORPAY_KEY_ID,
    key_secret: config.RAZORPAY_KEY_SECRET,
  });
}

function canPayForBooking(reqUser, booking) {
  if (!reqUser || !booking) return false;
  if (reqUser.role === "admin") return true;
  const reqUserId = String(reqUser._id || reqUser.id || "");
  const bookingUserId = String(booking.userId || "");
  const reqEmail = (reqUser.email || "").toLowerCase();
  const bookingEmail = (booking.guestDetails?.email || "").toLowerCase();

  if (bookingUserId && reqUserId && bookingUserId === reqUserId) return true;
  if (!bookingUserId && reqEmail && bookingEmail && reqEmail === bookingEmail) return true;
  return false;
}

/**
 * Get public payment gateway configuration (never exposes secret keys)
 * GET /api/payments/config
 */
export function getPaymentConfig(req, res) {
  const provider = getPaymentProvider();
  if (provider === "MOCK") {
    return res.status(200).json({
      success: true,
      provider: "MOCK",
      configured: true,
      mode: "mock",
      keyId: null,
      supportedMethods: ["mock", "pay_at_hotel"],
    });
  }

  const configured = isRazorpayConfigured();
  return res.status(200).json({
    success: true,
    provider: "RAZORPAY",
    configured,
    mode: configured ? "razorpay" : "development_unconfigured",
    keyId: configured ? config.RAZORPAY_KEY_ID : null,
    supportedMethods: configured ? ["razorpay", "pay_at_hotel"] : ["pay_at_hotel"],
  });
}

/**
 * Create a Razorpay payment order for an existing pending booking.
 * Uses official Razorpay SDK; amount computed strictly on server from MongoDB.
 * POST /api/payments/create-order
 */
export async function createPaymentOrder(req, res, next) {
  try {
    const { bookingId, idempotencyKey } = req.body;
    if (!bookingId) {
      return res.status(400).json({ success: false, message: "bookingId is required." });
    }

    const booking = await Booking.findById(bookingId).lean();
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }

    if (!canPayForBooking(req.user, booking)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to pay for this booking.",
      });
    }

    if (booking.status === "cancelled") {
      return res.status(400).json({ success: false, message: "Cannot pay for a cancelled booking." });
    }
    if (booking.status === "confirmed" && booking.paymentStatus === "paid") {
      return res.status(400).json({ success: false, message: "Booking is already paid and confirmed." });
    }

    // Re-validate room & inventory availability before creating payment order
    const room = await Room.findById(booking.roomId).lean();
    if (!room || room.isActive === false || (room.totalInventory || 1) < (booking.rooms || 1)) {
      return res.status(409).json({
        success: false,
        message: "Selected room is no longer available for your stay.",
      });
    }

    const invDocs = await InventoryDay.find({
      roomId: room._id,
      date: { $gte: new Date(booking.checkIn), $lt: new Date(booking.checkOut) },
    }).lean();

    for (const inv of invDocs) {
      if (inv.blocked || inv.available < (booking.rooms || 1)) {
        return res.status(409).json({
          success: false,
          message: "Selected room is unavailable for one or more dates in your booking.",
        });
      }
    }

    const provider = getPaymentProvider();
    if (provider === "RAZORPAY" && !getRazorpayClient()) {
      return res.status(503).json({
        success: false,
        mode: "development_unconfigured",
        message:
          "Razorpay credentials are not configured on the server. Please configure Test Mode keys in server/.env or switch PAYMENT_PROVIDER=MOCK.",
      });
    }

    // Server-side INR -> Paise conversion (1 INR = 100 paise)
    const amountInPaise = Math.round(Number(booking.pricing?.totalAmount ?? booking.total ?? 0) * 100);
    if (amountInPaise <= 0) {
      return res.status(400).json({ success: false, message: "Invalid booking payment amount." });
    }

    // Idempotency check
    if (idempotencyKey) {
      const existingByKey = await Payment.findOne({ idempotencyKey: String(idempotencyKey) }).lean();
      if (existingByKey) {
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          provider: existingByKey.provider?.toUpperCase() || provider,
          isMock: Boolean(existingByKey.isMock),
          orderId: existingByKey.razorpayOrderId,
          amount: existingByKey.amount,
          currency: existingByKey.currency,
          keyId: existingByKey.isMock ? null : config.RAZORPAY_KEY_ID,
        });
      }
    }

    const existingCreated = await Payment.findOne({
      bookingId: booking._id,
      status: "created",
      provider: provider.toLowerCase(),
    }).lean();
    if (existingCreated) {
      return res.status(200).json({
        success: true,
        provider,
        isMock: Boolean(existingCreated.isMock),
        orderId: existingCreated.razorpayOrderId,
        amount: existingCreated.amount,
        currency: existingCreated.currency,
        keyId: existingCreated.isMock ? null : config.RAZORPAY_KEY_ID,
      });
    }

    if (provider === "MOCK") {
      const mockOrderId = `mock_order_${crypto.randomBytes(8).toString("hex")}`;
      const payment = await Payment.create({
        bookingId: booking._id,
        userId: booking.userId || req.user?._id || req.user?.id || undefined,
        provider: "mock",
        isMock: true,
        razorpayOrderId: mockOrderId,
        amount: amountInPaise,
        currency: "INR",
        status: "created",
        method: "mock_demo",
        webhookVerified: false,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
      });

      return res.status(201).json({
        success: true,
        provider: "MOCK",
        isMock: true,
        orderId: payment.razorpayOrderId,
        amount: payment.amount,
        currency: payment.currency,
        keyId: null,
      });
    }

    const razorpay = getRazorpayClient();
    const rzpOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: "INR",
      receipt: booking.reference,
      notes: {
        bookingId: String(booking._id),
        reference: booking.reference,
        userId: String(req.user?._id || req.user?.id || ""),
      },
    });

    if (!rzpOrder?.id) {
      return res.status(502).json({
        success: false,
        message: "Failed to create Razorpay order.",
      });
    }

    const payment = await Payment.create({
      bookingId: booking._id,
      userId: booking.userId || req.user?._id || req.user?.id || undefined,
      razorpayOrderId: rzpOrder.id,
      amount: amountInPaise,
      currency: rzpOrder.currency || "INR",
      status: "created",
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
    });

    return res.status(201).json({
      success: true,
      orderId: payment.razorpayOrderId,
      amount: payment.amount,
      currency: payment.currency,
      keyId: config.RAZORPAY_KEY_ID,
    });
  } catch (error) {
    if (error?.statusCode && error?.error?.description) {
      return res.status(502).json({
        success: false,
        message: error.error.description,
      });
    }
    next(error);
  }
}

/**
 * Verify Razorpay HMAC-SHA256 signature and confirm booking only upon valid signature.
 * Handles duplicate callbacks idempotently.
 * POST /api/payments/verify
 */
export async function verifyPayment(req, res, next) {
  try {
    const {
      bookingId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      method = "razorpay",
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Payment verification parameters are incomplete.",
      });
    }

    const payment = await Payment.findOne({ razorpayOrderId: String(razorpay_order_id) });
    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment order not found.",
      });
    }

    const targetBookingId = bookingId || payment.bookingId;
    const booking = await Booking.findById(targetBookingId);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Associated booking not found." });
    }

    if (!canPayForBooking(req.user, booking)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to verify payment for this booking.",
      });
    }

    // Duplicate callback protection
    if (payment.status === "captured") {
      return res.status(200).json({
        success: true,
        alreadyProcessed: true,
        message: "Payment already verified.",
        booking: booking.toObject(),
      });
    }

    const secret = config.RAZORPAY_KEY_SECRET;
    if (!secret) {
      return res.status(503).json({
        success: false,
        message: "Payment gateway secret is not configured.",
      });
    }

    const cleanSignature = String(razorpay_signature).trim();
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const isHexFormatValid = /^[a-f0-9]{64}$/i.test(cleanSignature);
    const sigBuffer = Buffer.from(cleanSignature, "utf8");
    const expectedBuffer = Buffer.from(expectedSignature, "utf8");
    const isValidSignature =
      isHexFormatValid &&
      sigBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(sigBuffer, expectedBuffer);

    if (!isValidSignature) {
      payment.status = "failed";
      payment.failureReason = "Invalid payment signature";
      await payment.save();

      booking.paymentStatus = "failed";
      await booking.save();

      return res.status(400).json({
        success: false,
        message: "Payment signature verification failed. Booking remains unconfirmed.",
      });
    }

    // Signature valid -> capture payment and confirm booking
    payment.status = "captured";
    payment.razorpayPaymentId = String(razorpay_payment_id);
    payment.razorpaySignature = cleanSignature;
    payment.method = method;
    payment.webhookVerified = true;
    await payment.save();

    const pointsEarned = Math.round((booking.pricing?.totalAmount ?? booking.total ?? 0) / 100);
    booking.status = "confirmed";
    booking.paymentStatus = "paid";
    booking.paymentId = payment._id;
    booking.pointsEarned = pointsEarned;
    await booking.save();

    if (booking.userId && (pointsEarned > 0 || booking.pointsRedeemed > 0)) {
      await User.findByIdAndUpdate(booking.userId, {
        $inc: { loyaltyPoints: pointsEarned - (booking.pointsRedeemed || 0) },
      });
    }

    const hotel = await Hotel.findById(booking.hotelId).lean();
    const room = await Room.findById(booking.roomId).lean();
    const emailResult = await sendBookingConfirmationSafely(booking, hotel, room);

    const updatedBooking = await Booking.findById(booking._id).lean();

    return res.status(200).json({
      success: true,
      message: "Payment verified and booking confirmed!",
      emailSent: Boolean(emailResult.sent),
      booking: updatedBooking,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Record failed payment without confirming booking
 * POST /api/payments/failure
 */
export async function recordPaymentFailure(req, res, next) {
  try {
    const { bookingId, razorpay_order_id, reason } = req.body;

    if (bookingId) {
      const booking = await Booking.findById(bookingId).lean();
      if (!booking) {
        return res.status(404).json({ success: false, message: "Booking not found." });
      }
      if (!canPayForBooking(req.user, booking)) {
        return res.status(403).json({ success: false, message: "Unauthorized." });
      }
      await Booking.findOneAndUpdate(
        { _id: bookingId, status: "pending" },
        { $set: { paymentStatus: "failed" } }
      );
    }

    if (razorpay_order_id) {
      const payment = await Payment.findOne({ razorpayOrderId: String(razorpay_order_id) });
      if (payment && payment.status !== "captured") {
        payment.status = "failed";
        payment.failureReason = reason || "Payment failed or cancelled by user";
        await payment.save();
      }
    }

    return res.status(200).json({
      success: true,
      message: "Payment failure recorded. Booking was not confirmed.",
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Complete or fail a payment in MOCK mode (development / portfolio demo only).
 * Never marks a mock payment as a real Razorpay transaction.
 * POST /api/payments/mock-complete
 */
export async function mockCompletePayment(req, res, next) {
  try {
    if (getPaymentProvider() !== "MOCK") {
      return res.status(403).json({
        success: false,
        message: "Mock payment endpoint is disabled when PAYMENT_PROVIDER=RAZORPAY.",
      });
    }

    const { bookingId, orderId, outcome = "success" } = req.body;
    if (!orderId || !["success", "failed"].includes(outcome)) {
      return res.status(400).json({
        success: false,
        message: "Valid orderId and outcome ('success' or 'failed') are required.",
      });
    }

    const payment = await Payment.findOne({ razorpayOrderId: String(orderId) });
    if (!payment || payment.provider !== "mock" || !payment.isMock) {
      return res.status(404).json({
        success: false,
        message: "Mock payment order not found.",
      });
    }

    const booking = await Booking.findById(bookingId || payment.bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Associated booking not found." });
    }

    if (!canPayForBooking(req.user, booking)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to complete payment for this booking.",
      });
    }

    // Prevent duplicate payment processing
    if (payment.status === "captured") {
      return res.status(200).json({
        success: true,
        alreadyProcessed: true,
        isMock: true,
        message: "Mock payment already processed.",
        booking: booking.toObject(),
      });
    }

    if (outcome === "failed") {
      payment.status = "failed";
      payment.failureReason = "Simulated payment failure (Mock Mode)";
      await payment.save();

      booking.paymentStatus = "failed";
      await booking.save();

      return res.status(200).json({
        success: false,
        simulatedFailure: true,
        isMock: true,
        message: "Mock payment failed (simulated). Booking remains pending.",
        booking: booking.toObject(),
      });
    }

    // Simulated success -> update Payment & Booking safely (clearly marked mock)
    payment.status = "captured";
    payment.razorpayPaymentId = `mock_pay_${crypto.randomBytes(8).toString("hex")}`;
    payment.method = "mock_demo";
    payment.webhookVerified = false;
    await payment.save();

    const pointsEarned = Math.round((booking.pricing?.totalAmount ?? booking.total ?? 0) / 100);
    booking.status = "confirmed";
    booking.paymentMethod = "mock";
    booking.paymentStatus = "mock_paid";
    booking.paymentId = payment._id;
    booking.pointsEarned = pointsEarned;
    await booking.save();

    if (booking.userId && (pointsEarned > 0 || booking.pointsRedeemed > 0)) {
      await User.findByIdAndUpdate(booking.userId, {
        $inc: { loyaltyPoints: pointsEarned - (booking.pointsRedeemed || 0) },
      });
    }

    const hotel = await Hotel.findById(booking.hotelId).lean();
    const room = await Room.findById(booking.roomId).lean();
    const emailResult = await sendBookingConfirmationSafely(booking, hotel, room);

    const updatedBooking = await Booking.findById(booking._id).lean();

    return res.status(200).json({
      success: true,
      isMock: true,
      message: "Mock payment successful and booking confirmed!",
      emailSent: Boolean(emailResult.sent),
      booking: updatedBooking,
    });
  } catch (error) {
    next(error);
  }
}
