import crypto from "crypto";
import Booking from "../models/Booking.js";
import Hotel from "../models/Hotel.js";
import Room from "../models/Room.js";
import InventoryDay from "../models/InventoryDay.js";
import User from "../models/User.js";
import {
  isSmtpConfigured,
  sendBookingConfirmationEmail,
  sendBookingCancellationEmail,
} from "../services/emailService.js";

/**
 * Generate a unique, readable booking reference.
 * Format: SE-XXXXXXXX
 */
function generateReference() {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `SE-${ts}${rnd}`.slice(0, 11);
}

/**
 * Safely send booking confirmation email without rolling back a committed booking.
 * Prevents duplicate emails using notifications.confirmationSentAt.
 */
export async function sendBookingConfirmationSafely(bookingDoc, hotel = null, room = null) {
  if (!bookingDoc || bookingDoc.status !== "confirmed") {
    return { sent: false, reason: "Booking is not confirmed." };
  }
  if (bookingDoc.notifications?.confirmationSentAt) {
    return { sent: false, alreadySent: true, reason: "Confirmation email already sent." };
  }

  const toEmail = bookingDoc.guestDetails?.email;
  if (!toEmail) {
    return { sent: false, reason: "Guest email is missing." };
  }

  if (!isSmtpConfigured()) {
    return { sent: false, reason: "SMTP is not configured." };
  }

  try {
    await sendBookingConfirmationEmail(toEmail, bookingDoc, hotel, room);
    await Booking.findByIdAndUpdate(bookingDoc._id, {
      $set: {
        "notifications.confirmationSentAt": new Date(),
        "notifications.lastError": "",
      },
    });
    return { sent: true };
  } catch (err) {
    await Booking.findByIdAndUpdate(bookingDoc._id, {
      $set: { "notifications.lastError": err.message || "Email delivery failed." },
    }).catch(() => {});
    console.warn(`⚠️  [Booking] Confirmation email failed for ${bookingDoc.reference}:`, err.message);
    return { sent: false, error: err.message };
  }
}

/**
 * Safely send booking cancellation email without rolling back cancellation.
 * Prevents duplicate emails using notifications.cancellationSentAt.
 */
export async function sendBookingCancellationSafely(bookingDoc, refundInfo = {}) {
  if (!bookingDoc || bookingDoc.status !== "cancelled") {
    return { sent: false, reason: "Booking is not cancelled." };
  }
  if (bookingDoc.notifications?.cancellationSentAt) {
    return { sent: false, alreadySent: true, reason: "Cancellation email already sent." };
  }

  const toEmail = bookingDoc.guestDetails?.email;
  if (!toEmail || !isSmtpConfigured()) {
    return { sent: false, reason: "Recipient or SMTP unavailable." };
  }

  try {
    await sendBookingCancellationEmail(toEmail, bookingDoc, refundInfo);
    await Booking.findByIdAndUpdate(bookingDoc._id, {
      $set: {
        "notifications.cancellationSentAt": new Date(),
        "notifications.lastError": "",
      },
    });
    return { sent: true };
  } catch (err) {
    await Booking.findByIdAndUpdate(bookingDoc._id, {
      $set: { "notifications.lastError": err.message || "Email delivery failed." },
    }).catch(() => {});
    console.warn(`⚠️  [Booking] Cancellation email failed for ${bookingDoc.reference}:`, err.message);
    return { sent: false, error: err.message };
  }
}

function canAccessBooking(reqUser, booking) {
  if (!reqUser) return false;
  if (reqUser.role === "admin") return true;
  const userId = String(reqUser._id || reqUser.id || "");
  const bookingUserId = String(booking.userId || "");
  const userEmail = (reqUser.email || "").toLowerCase();
  const bookingEmail = (booking.guestDetails?.email || "").toLowerCase();
  return (userId && bookingUserId && userId === bookingUserId) || (userEmail && bookingEmail && userEmail === bookingEmail);
}

/**
 * Get bookings for the authenticated user
 */
export async function getMyBookings(req, res, next) {
  try {
    const userId = req.user?._id || req.user?.id;
    const userEmail = req.user?.email?.toLowerCase();
    const orConditions = [];
    if (userId) orConditions.push({ userId: String(userId) });
    if (userId && /^[0-9a-fA-F]{24}$/.test(String(userId))) {
      orConditions.push({ userId });
    }
    if (userEmail) orConditions.push({ "guestDetails.email": userEmail });
    if (orConditions.length === 0) {
      return res.status(400).json({ success: false, message: "User identity not found." });
    }
    const bookings = await Booking.find({ $or: orConditions })
      .sort({ createdAt: -1 })
      .lean();
    return res.status(200).json({ success: true, count: bookings.length, bookings });
  } catch (error) {
    next(error);
  }
}

/**
 * Get all bookings (admin only)
 */
export async function getAllBookings(req, res, next) {
  try {
    const bookings = await Booking.find().sort({ createdAt: -1 }).lean();
    return res.status(200).json({ success: true, count: bookings.length, bookings });
  } catch (error) {
    next(error);
  }
}

/**
 * Get single booking by MongoDB ObjectId, legacyId, or reference
 */
export async function getBookingById(req, res, next) {
  try {
    const { id } = req.params;
    let booking = null;
    if (/^[0-9a-fA-F]{24}$/.test(id)) {
      booking = await Booking.findById(id).lean();
    }
    if (!booking) {
      booking = await Booking.findOne({ legacyId: id }).lean();
    }
    if (!booking) {
      booking = await Booking.findOne({ reference: id.toUpperCase() }).lean();
    }
    if (!booking) {
      return res.status(404).json({ success: false, message: `Booking ${id} was not found.` });
    }

    if (req.user && !canAccessBooking(req.user, booking)) {
      return res.status(403).json({ success: false, message: "Unauthorized to view this booking." });
    }
    return res.status(200).json({ success: true, booking });
  } catch (error) {
    next(error);
  }
}

/**
 * Create a new booking with server-side pricing, availability check & idempotency.
 * POST /api/bookings
 */
export async function createBooking(req, res, next) {
  try {
    const {
      hotelId,
      roomId,
      checkIn,
      checkOut,
      checkInTime,
      checkOutTime,
      guests,
      rooms,
      guestName,
      email,
      phone,
      specialRequests,
      redeemPoints,
      paymentMethod = "razorpay",
      idempotencyKey,
    } = req.body;

    // 1. Idempotency check to prevent duplicate bookings
    if (idempotencyKey) {
      const existing = await Booking.findOne({ idempotencyKey: String(idempotencyKey) }).lean();
      if (existing) {
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Existing booking retrieved.",
          booking: existing,
        });
      }
    }

    // 2. Validate hotel exists
    let hotel = null;
    if (/^[0-9a-fA-F]{24}$/.test(String(hotelId))) {
      hotel = await Hotel.findById(hotelId).lean();
    }
    if (!hotel && !isNaN(Number(hotelId))) {
      hotel = await Hotel.findOne({ legacyId: Number(hotelId) }).lean();
    }
    if (!hotel) {
      return res.status(404).json({ success: false, message: `Hotel ${hotelId} not found.` });
    }

    // 3. Resolve room from MongoDB
    let room = null;
    if (roomId && /^[0-9a-fA-F]{24}$/.test(String(roomId))) {
      room = await Room.findById(roomId).lean();
    }
    if (!room && roomId) {
      room = await Room.findOne({ hotelId: hotel._id, legacyId: String(roomId) }).lean();
    }
    if (!room) {
      room = await Room.findOne({ hotelId: hotel._id, isActive: { $ne: false } }).lean();
    }
    if (!room) {
      return res.status(404).json({ success: false, message: "No rooms available for this hotel." });
    }

    // 4. Validate dates & availability
    const start = new Date(`${checkIn}T00:00:00.000Z`);
    const end = new Date(`${checkOut}T00:00:00.000Z`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      return res.status(400).json({ success: false, message: "Check-out date must be after check-in date." });
    }

    const nights = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000));
    const roomCount = Math.max(1, Number(rooms) || 1);
    const guestCount = Math.max(1, Number(guests) || 1);

    if ((room.totalInventory || 1) < roomCount) {
      return res.status(409).json({
        success: false,
        message: `Only ${room.totalInventory} room(s) of this type are available.`,
      });
    }

    const invDocs = await InventoryDay.find({
      roomId: room._id,
      date: { $gte: start, $lt: end },
    }).lean();

    for (const inv of invDocs) {
      if (inv.blocked || inv.available < roomCount) {
        return res.status(409).json({
          success: false,
          message: "Selected room is unavailable for one or more nights in your date range.",
        });
      }
    }

    // 5. Server-side independent price calculation (NEVER trust frontend price/total)
    const pricePerNight = Number(room.basePrice ?? hotel.price ?? 3500);
    const subtotal = pricePerNight * nights * roomCount;
    const taxes = Math.round(subtotal * 0.12);

    let pointsRedeemed = 0;
    let pointsDiscount = 0;
    const uid = req.user?._id || req.user?.id;
    if (redeemPoints && uid) {
      const dbUser = await User.findById(uid).select("loyaltyPoints").lean();
      const availablePoints = Number(dbUser?.loyaltyPoints || 0);
      pointsRedeemed = Math.min(availablePoints, 500, Math.floor(subtotal * 0.5));
      pointsDiscount = pointsRedeemed;
    }

    const total = Math.max(0, subtotal + taxes - pointsDiscount);
    const normalizedMethod = ["razorpay", "pay_at_hotel", "netbanking", "mock"].includes(paymentMethod)
      ? paymentMethod
      : "razorpay";

    const isPayAtHotel = normalizedMethod === "pay_at_hotel";
    const initialStatus = isPayAtHotel ? "confirmed" : "pending";
    const initialPaymentStatus = isPayAtHotel ? "pay_at_hotel" : "pending";
    const pointsEarned = isPayAtHotel ? Math.round(total / 100) : 0;

    const reference = generateReference();

    const booking = new Booking({
      reference,
      userId: uid || undefined,
      hotelId: hotel._id,
      roomId: room._id,
      hotelName: hotel.name || "",
      hotelCity: hotel.city || hotel.location?.city || "",
      hotelImage: hotel.image || hotel.images?.[0] || "",
      roomName: room.name || "",
      roomPrice: pricePerNight,
      checkIn: start,
      checkOut: end,
      checkInTime: checkInTime || "14:00",
      checkOutTime: checkOutTime || "11:00",
      guests: guestCount,
      rooms: roomCount,
      nights,
      subtotal,
      taxes,
      total,
      pointsRedeemed,
      pointsEarned,
      paymentMethod: normalizedMethod,
      paymentStatus: initialPaymentStatus,
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
      guestDetails: {
        name: (guestName || req.user?.name || "Guest").trim(),
        email: (email || req.user?.email || "").toLowerCase().trim(),
        phone: (phone || req.user?.phone || "").trim(),
      },
      pricing: {
        baseAmount: subtotal,
        taxes,
        totalAmount: total,
        weekendSurcharge: 0,
        seasonalSurcharge: 0,
        couponDiscount: 0,
        pointsDiscount,
      },
      specialRequests: specialRequests || "",
      status: initialStatus,
    });

    await booking.save();

    let emailResult = { sent: false };
    if (isPayAtHotel) {
      if (uid && (pointsEarned > 0 || pointsRedeemed > 0)) {
        await User.findByIdAndUpdate(uid, {
          $inc: { loyaltyPoints: pointsEarned - pointsRedeemed },
        });
      }
      emailResult = await sendBookingConfirmationSafely(booking, hotel, room);
    }

    const latestBooking = await Booking.findById(booking._id).lean();

    return res.status(201).json({
      success: true,
      message: isPayAtHotel
        ? "Booking confirmed! Pay upon check-in."
        : "Booking created. Complete payment verification to confirm.",
      emailSent: Boolean(emailResult.sent),
      booking: latestBooking,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Resend booking confirmation email safely (retry mechanism)
 * POST /api/bookings/:id/resend-confirmation
 */
export async function resendBookingConfirmation(req, res, next) {
  try {
    const { id } = req.params;
    let booking = null;
    if (/^[0-9a-fA-F]{24}$/.test(id)) {
      booking = await Booking.findById(id);
    } else {
      booking = await Booking.findOne({ reference: id.toUpperCase() });
    }

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }

    if (!canAccessBooking(req.user, booking)) {
      return res.status(403).json({ success: false, message: "Unauthorized." });
    }

    if (booking.status !== "confirmed") {
      return res.status(400).json({
        success: false,
        message: "Confirmation emails can only be sent for confirmed bookings.",
      });
    }

    if (booking.notifications?.confirmationSentAt) {
      return res.status(200).json({
        success: true,
        alreadySent: true,
        message: "Confirmation email was already delivered for this booking.",
      });
    }

    const hotel = await Hotel.findById(booking.hotelId).lean();
    const room = await Room.findById(booking.roomId).lean();
    const result = await sendBookingConfirmationSafely(booking, hotel, room);

    if (!result.sent) {
      return res.status(503).json({
        success: false,
        message: result.error || result.reason || "Failed to send confirmation email.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Booking confirmation email sent successfully.",
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Update an existing booking
 * PUT /api/bookings/:id
 */
export async function updateBooking(req, res, next) {
  try {
    const { id } = req.params;
    const filter = /^[0-9a-fA-F]{24}$/.test(id) ? { _id: id } : { legacyId: id };

    const existing = await Booking.findOne(filter).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }

    if (!canAccessBooking(req.user, existing)) {
      return res.status(403).json({ success: false, message: "Unauthorized to update this booking." });
    }

    const allowedUpdates = {};
    if (req.body.specialRequests !== undefined) allowedUpdates.specialRequests = req.body.specialRequests;

    const updated = await Booking.findOneAndUpdate(
      filter,
      { $set: allowedUpdates },
      { new: true, runValidators: true }
    ).lean();

    return res.status(200).json({ success: true, message: "Booking updated successfully.", booking: updated });
  } catch (error) {
    next(error);
  }
}

/**
 * Cancel a booking (authorized users only) and send cancellation email
 * DELETE /api/bookings/:id
 */
export async function cancelBooking(req, res, next) {
  try {
    const { id } = req.params;

    let filter = /^[0-9a-fA-F]{24}$/.test(id)
      ? { _id: id }
      : { $or: [{ legacyId: id }, { reference: id.toUpperCase() }] };

    const booking = await Booking.findOne(filter).lean();
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found." });
    }

    if (!canAccessBooking(req.user, booking)) {
      return res.status(403).json({ success: false, message: "Unauthorized to cancel this booking." });
    }

    if (req.query.permanent === "true" && req.user?.role === "admin") {
      await Booking.findOneAndDelete({ _id: booking._id });
      return res.status(200).json({ success: true, message: "Booking record deleted permanently." });
    }

    if (booking.status === "cancelled") {
      return res.status(200).json({
        success: true,
        alreadyCancelled: true,
        message: "Booking is already cancelled.",
        booking,
      });
    }

    let refundAmount = 0;
    let refundStatus = "not_applicable";
    if (booking.paymentStatus === "paid" && (booking.pricing?.totalAmount || booking.total || 0) > 0) {
      const paidTotal = Number(booking.pricing?.totalAmount || booking.total || 0);
      const hoursUntilCheckIn = (new Date(booking.checkIn).getTime() - Date.now()) / 3600000;
      if (booking.cancellationPolicy === "flexible") {
        refundAmount = paidTotal;
      } else if (booking.cancellationPolicy === "moderate") {
        refundAmount = hoursUntilCheckIn >= 48 ? paidTotal : Math.round(paidTotal * 0.5);
      } else {
        refundAmount = 0;
      }
      refundStatus = refundAmount > 0 ? "pending" : "not_applicable";
    }

    const cancelled = await Booking.findByIdAndUpdate(
      booking._id,
      {
        $set: {
          status: "cancelled",
          cancelledAt: new Date(),
          cancellationReason: req.body?.reason || "",
          refundAmount,
          refundStatus,
        },
      },
      { new: true }
    );

    const emailResult = await sendBookingCancellationSafely(cancelled, {
      refundAmount,
      refundStatus,
    });

    const latest = await Booking.findById(booking._id).lean();

    return res.status(200).json({
      success: true,
      message: "Booking has been cancelled.",
      emailSent: Boolean(emailResult.sent),
      booking: latest,
    });
  } catch (error) {
    next(error);
  }
}
