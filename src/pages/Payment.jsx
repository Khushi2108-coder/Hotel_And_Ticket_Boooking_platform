import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useCurrency } from "../context/CurrencyContext";
import { bookingAPI, paymentAPI, userAPI } from "../services/api";

/**
 * StayEase — Payment & Booking Confirmation Checkout Page
 */
export default function Payment({ onNotify }) {
  const { state } = useLocation();
  const navigate = useNavigate();
  const { isLoggedIn } = useAuth();
  const { formatPrice } = useCurrency();

  const [selectedMethod, setSelectedMethod] = useState("mock");
  const [isProcessing, setIsProcessing] = useState(false);
  const [paymentError, setPaymentError] = useState("");
  const [mockModal, setMockModal] = useState(null);
  const [gatewayConfig, setGatewayConfig] = useState({
    provider: "MOCK",
    configured: true,
    mode: "mock",
  });
  const idempotencyKeyRef = useRef("");

  const getOrCreateIdempotencyKey = () => {
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    return idempotencyKeyRef.current;
  };

  useEffect(() => {
    paymentAPI
      .getConfig()
      .then((cfg) => {
        setGatewayConfig(cfg);
        if (cfg.provider === "RAZORPAY" && cfg.configured) {
          setSelectedMethod("razorpay");
        } else if (cfg.provider === "MOCK") {
          setSelectedMethod("mock");
        } else {
          setSelectedMethod("payathotel");
        }
      })
      .catch(() => {
        setGatewayConfig({ provider: "MOCK", configured: true, mode: "mock" });
      });
  }, []);

  // Extract booking details passed from Booking.jsx or use fallback demo state
  const bookingData = useMemo(() => {
    if (state?.booking) return state.booking;

    try {
      const saved = localStorage.getItem("stayeasePendingBooking");
      if (saved) return JSON.parse(saved);
    } catch {
      // ignore
    }

    // Default prototype state if accessed directly
    return {
      hotelName: "Coastal Palm Retreat",
      hotelCity: "Goa",
      hotelImage:
        "https://images.unsplash.com/photo-1571896349842-33c89424de2d?auto=format&fit=crop&w=900&q=80",
      roomName: "Standard Double Room",
      roomPrice: 4500,
      checkIn: "2026-12-20",
      checkOut: "2026-12-24",
      nights: 4,
      guests: 2,
      rooms: 1,
      guestName: "Aarav Sharma",
      email: "aarav@stayease.com",
      phone: "+91 98765 43210",
      subtotal: 18000,
      taxes: 2160,
      total: 20160,
    };
  }, [state]);

  const handleAttemptPayment = async () => {
    setPaymentError("");
    if (isProcessing) return;

    if (!isLoggedIn) {
      const msg = "Please log in to your StayEase account to complete payment securely.";
      setPaymentError(msg);
      if (onNotify) {
        onNotify({ type: "warning", title: "Login Required", message: msg });
      }
      navigate("/login", { state: { from: "/payment" } });
      return;
    }

    if (selectedMethod === "razorpay" && gatewayConfig.provider === "RAZORPAY" && !gatewayConfig.configured) {
      const msg =
        "Razorpay credentials are not configured on the server. Select 'Pay upon Check-in' or enable Mock Mode (PAYMENT_PROVIDER=MOCK).";
      setPaymentError(msg);
      if (onNotify) {
        onNotify({ type: "warning", title: "Online Payment Unavailable", message: msg });
      }
      return;
    }

    setIsProcessing(true);
    try {
      // Ensure active session (and refresh access token if expired) before creating booking/order
      if (selectedMethod !== "payathotel") {
        await userAPI.getProfile();
      }

      const bookingMethod =
        selectedMethod === "payathotel"
          ? "pay_at_hotel"
          : gatewayConfig.provider === "MOCK"
          ? "mock"
          : "razorpay";

      const created = await bookingAPI.create({
        hotelId: bookingData.hotelId,
        roomId: bookingData.roomId,
        checkIn: bookingData.checkIn,
        checkOut: bookingData.checkOut,
        checkInTime: bookingData.checkInTime,
        checkOutTime: bookingData.checkOutTime,
        guests: bookingData.guests,
        rooms: bookingData.rooms,
        guestName: bookingData.guestName,
        email: bookingData.email,
        phone: bookingData.phone,
        redeemPoints: Boolean(bookingData.pointsRedeemed > 0),
        paymentMethod: bookingMethod,
        idempotencyKey: getOrCreateIdempotencyKey(),
      });

      const serverBooking = created.booking;

      if (selectedMethod === "payathotel") {
        localStorage.removeItem("stayeasePendingBooking");
        if (onNotify) {
          onNotify({
            type: "success",
            title: "Booking Confirmed",
            message: `Reservation ${serverBooking.reference} confirmed!`,
          });
        }
        navigate(`/booking-confirmation?ref=${encodeURIComponent(serverBooking.reference)}`, {
          state: { booking: serverBooking },
        });
        return;
      }

      // Create order on backend (MOCK or RAZORPAY)
      const orderRes = await paymentAPI.createOrder({
        bookingId: serverBooking._id,
        idempotencyKey: `${getOrCreateIdempotencyKey()}-ord`,
      });

      if (orderRes.provider === "MOCK" || orderRes.isMock) {
        setMockModal({
          booking: serverBooking,
          orderId: orderRes.orderId,
          amount: orderRes.amount,
        });
        setIsProcessing(false);
        return;
      }

      if (!window.Razorpay) {
        throw new Error(
          "Razorpay Checkout SDK is not loaded in the browser. Please add checkout.razorpay.com/v1/checkout.js or use Pay upon Check-in."
        );
      }

      const rzp = new window.Razorpay({
        key: orderRes.keyId,
        amount: orderRes.amount,
        currency: orderRes.currency,
        name: "StayEase",
        description: `Reservation ${serverBooking.reference}`,
        order_id: orderRes.orderId,
        prefill: {
          name: serverBooking.guestDetails?.name || bookingData.guestName,
          email: serverBooking.guestDetails?.email || bookingData.email,
          contact: serverBooking.guestDetails?.phone || bookingData.phone,
        },
        handler: async (response) => {
          try {
            const verified = await paymentAPI.verify({
              bookingId: serverBooking._id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
              method: "razorpay",
            });
            localStorage.removeItem("stayeasePendingBooking");
            navigate(
              `/booking-confirmation?ref=${encodeURIComponent(verified.booking.reference)}`,
              { state: { booking: verified.booking } }
            );
          } catch (verifyErr) {
            setPaymentError(verifyErr.message || "Payment verification failed.");
          } finally {
            setIsProcessing(false);
          }
        },
        modal: {
          ondismiss: async () => {
            await paymentAPI.recordFailure({
              bookingId: serverBooking._id,
              razorpay_order_id: orderRes.orderId,
              reason: "Payment modal dismissed by user",
            });
            setPaymentError("Payment was cancelled. Your booking was not confirmed.");
            setIsProcessing(false);
          },
        },
      });

      rzp.on("payment.failed", async (resp) => {
        await paymentAPI.recordFailure({
          bookingId: serverBooking._id,
          razorpay_order_id: orderRes.orderId,
          reason: resp?.error?.description || "Payment failed",
        });
        setPaymentError(resp?.error?.description || "Payment failed. Booking remains unconfirmed.");
        setIsProcessing(false);
      });

      rzp.open();
    } catch (err) {
      const msg = err.message || "Unable to process booking. Please try again.";
      const isAuthErr =
        /expired|authentication token|unauthorized|authentication required/i.test(msg);
      if (isAuthErr) {
        const friendly = "Your session has expired. Please log in again to complete payment.";
        setPaymentError(friendly);
        if (onNotify) {
          onNotify({ type: "warning", title: "Session Expired", message: friendly });
        }
        navigate("/login", { state: { from: "/payment" } });
      } else {
        setPaymentError(msg);
        if (onNotify) {
          onNotify({ type: "error", title: "Booking Error", message: msg });
        }
      }
      setIsProcessing(false);
    }
  };

  return (
    <main className="min-h-screen bg-[#fcfbf8] pb-24 text-[#26382d] transition-colors duration-300 dark:bg-[#0c120e] dark:text-[#f0f4f0]">
      <div className="mx-auto max-w-[1100px] px-5 pt-8 sm:px-8">
        {/* Breadcrumb Navigation */}
        <nav className="flex items-center gap-2 text-xs text-[#85877f] dark:text-[#9ea8a1]">
          <Link to="/" className="hover:text-[#244b38] dark:hover:text-[#34d399]">
            Home
          </Link>
          <span>/</span>
          <Link to="/booking" className="hover:text-[#244b38] dark:hover:text-[#34d399]">
            Booking
          </Link>
          <span>/</span>
          <span className="text-[#244b38] dark:text-[#34d399]">Payment</span>
        </nav>

        {/* Payment Mode Banner */}
        {gatewayConfig.provider === "MOCK" ? (
          <div className="mt-6 rounded-2xl border border-[#34d399]/50 bg-[#edf3ec] p-4 text-xs text-[#1f3d2d] dark:border-[#2a4a38] dark:bg-[#132219] dark:text-[#b8e2cc]">
            <div className="flex items-start gap-2.5">
              <span className="text-base">🧪</span>
              <div>
                <strong className="font-semibold block text-sm">
                  Mock Payment Mode Active (Development &amp; Portfolio Demo)
                </strong>
                <p className="mt-1 leading-5">
                  No real money is charged and transactions are clearly recorded as <strong>Mock Demo</strong> (never as real Razorpay payments). You can simulate both successful and failed payments below.
                </p>
              </div>
            </div>
          </div>
        ) : !gatewayConfig.configured && (
          <div className="mt-6 rounded-2xl border border-[#fbbf24] bg-[#fef9ee] p-4 text-xs text-[#92400e] dark:border-[#78350f] dark:bg-[#231707] dark:text-[#fde68a]">
            <div className="flex items-start gap-2.5">
              <span className="text-base">ℹ️</span>
              <div>
                <strong className="font-semibold block text-sm">
                  Development / Test Mode — Online Razorpay Keys Not Configured
                </strong>
                <p className="mt-1 leading-5">
                  Online card/UPI payment requires valid Razorpay keys on the backend. You can complete a real reservation and receive a confirmation email right now using <strong>Pay upon Check-in</strong>.
                </p>
              </div>
            </div>
          </div>
        )}

        {paymentError && (
          <div role="alert" className="mt-4 rounded-2xl border border-red-300 bg-red-50 p-4 text-xs text-red-800 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300">
            {paymentError}
          </div>
        )}

        <div className="mt-8 grid gap-10 lg:grid-cols-[1.1fr_390px]">
          {/* Left Column: Payment Methods Presentation */}
          <div className="space-y-6">
            <div className="rounded-3xl border border-[#e9e6df] bg-white p-6 shadow-xs sm:p-8 dark:border-[#2a3c30] dark:bg-[#152019]">
              <h2 className="font-serif text-2xl font-medium text-[#244b38] dark:text-[#f0f4f0]">
                Select Payment Method
              </h2>
              <p className="mt-1 text-xs text-[#757b72] dark:text-[#9aa59d]">
                Supported transaction gateways for domestic and international reservations.
              </p>

              {/* Payment Methods Options */}
              <div className="mt-6 space-y-3">
                {/* Razorpay or Mock Payment Option */}
                {gatewayConfig.provider === "MOCK" ? (
                  <label
                    onClick={() => setSelectedMethod("mock")}
                    className={`flex cursor-pointer items-start justify-between rounded-2xl border p-4.5 transition-all ${
                      selectedMethod === "mock"
                        ? "border-[#244b38] bg-[#f8faf8] shadow-xs dark:border-[#34d399] dark:bg-[#1b2b21]"
                        : "border-[#e5e1d8] hover:bg-[#faf9f5] dark:border-[#2a3c30] dark:hover:bg-[#19241d]"
                    }`}
                  >
                    <div className="flex items-start gap-3.5">
                      <input
                        type="radio"
                        name="payment-method"
                        checked={selectedMethod === "mock"}
                        onChange={() => setSelectedMethod("mock")}
                        className="mt-1 accent-[#244b38] dark:accent-[#34d399]"
                      />
                      <div>
                        <div className="flex items-center gap-2">
                          <strong className="text-sm font-semibold">
                            Mock Payment Simulator (Demo Mode)
                          </strong>
                          <span className="rounded-full bg-[#edf3ec] px-2 py-0.5 text-[10px] font-bold text-[#244b38] dark:bg-[#1e3426] dark:text-[#34d399]">
                            Test Flow
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-[#757b72] dark:text-[#9aa59d]">
                          Simulate payment success or failure safely on the backend without Razorpay KYC.
                        </p>
                      </div>
                    </div>
                    <span className="text-lg">🧪</span>
                  </label>
                ) : (
                  <label
                    onClick={() => setSelectedMethod("razorpay")}
                    className={`flex cursor-pointer items-start justify-between rounded-2xl border p-4.5 transition-all ${
                      selectedMethod === "razorpay"
                        ? "border-[#244b38] bg-[#f8faf8] shadow-xs dark:border-[#34d399] dark:bg-[#1b2b21]"
                        : "border-[#e5e1d8] hover:bg-[#faf9f5] dark:border-[#2a3c30] dark:hover:bg-[#19241d]"
                    }`}
                  >
                    <div className="flex items-start gap-3.5">
                      <input
                        type="radio"
                        name="payment-method"
                        checked={selectedMethod === "razorpay"}
                        onChange={() => setSelectedMethod("razorpay")}
                        className="mt-1 accent-[#244b38] dark:accent-[#34d399]"
                      />
                      <div>
                        <div className="flex items-center gap-2">
                          <strong className="text-sm font-semibold">
                            Razorpay Secure Checkout
                          </strong>
                          <span className="rounded-full bg-[#edf3ec] px-2 py-0.5 text-[10px] font-bold text-[#244b38] dark:bg-[#1e3426] dark:text-[#34d399]">
                            Recommended
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-[#757b72] dark:text-[#9aa59d]">
                          UPI (GPay, PhonePe, Paytm), Credit / Debit Cards, NetBanking, and Wallets.
                        </p>
                      </div>
                    </div>
                    <span className="text-lg">💳</span>
                  </label>
                )}

                {/* NetBanking / Direct Bank Option */}
                <label
                  onClick={() => setSelectedMethod("netbanking")}
                  className={`flex cursor-pointer items-start justify-between rounded-2xl border p-4.5 transition-all ${
                    selectedMethod === "netbanking"
                      ? "border-[#244b38] bg-[#f8faf8] shadow-xs dark:border-[#34d399] dark:bg-[#1b2b21]"
                      : "border-[#e5e1d8] hover:bg-[#faf9f5] dark:border-[#2a3c30] dark:hover:bg-[#19241d]"
                  }`}
                >
                  <div className="flex items-start gap-3.5">
                    <input
                      type="radio"
                      name="payment-method"
                      checked={selectedMethod === "netbanking"}
                      onChange={() => setSelectedMethod("netbanking")}
                      className="mt-1 accent-[#244b38] dark:accent-[#34d399]"
                    />
                    <div>
                      <strong className="text-sm font-semibold">
                        Direct Corporate Bank Transfer / NEFT
                      </strong>
                      <p className="mt-1 text-xs text-[#757b72] dark:text-[#9aa59d]">
                        Available for long-stay bookings, event retreats, and corporate invoices.
                      </p>
                    </div>
                  </div>
                  <span className="text-lg">🏛️</span>
                </label>

                {/* Pay at Hotel Option */}
                <label
                  onClick={() => setSelectedMethod("payathotel")}
                  className={`flex cursor-pointer items-start justify-between rounded-2xl border p-4.5 transition-all ${
                    selectedMethod === "payathotel"
                      ? "border-[#244b38] bg-[#f8faf8] shadow-xs dark:border-[#34d399] dark:bg-[#1b2b21]"
                      : "border-[#e5e1d8] hover:bg-[#faf9f5] dark:border-[#2a3c30] dark:hover:bg-[#19241d]"
                  }`}
                >
                  <div className="flex items-start gap-3.5">
                    <input
                      type="radio"
                      name="payment-method"
                      checked={selectedMethod === "payathotel"}
                      onChange={() => setSelectedMethod("payathotel")}
                      className="mt-1 accent-[#244b38] dark:accent-[#34d399]"
                    />
                    <div>
                      <strong className="text-sm font-semibold">
                        Pay upon Check-in
                      </strong>
                      <p className="mt-1 text-xs text-[#757b72] dark:text-[#9aa59d]">
                        Guarantee with credit card; pay at the property front desk.
                      </p>
                    </div>
                  </div>
                  <span className="text-lg">🏨</span>
                </label>
              </div>

              {/* Pay Action Button */}
              <div className="mt-8 border-t border-[#eeece6] pt-6 dark:border-[#2a3c30]">
                <button
                  type="button"
                  disabled={isProcessing}
                  onClick={handleAttemptPayment}
                  className="w-full rounded-2xl bg-[#244b38] py-4 text-sm font-semibold text-white shadow-md transition hover:bg-[#183728] active:scale-99 dark:bg-[#34d399] dark:text-[#0b120e] dark:hover:bg-[#28b881]"
                >
                  {isProcessing
                    ? "Processing payment…"
                    : selectedMethod === "payathotel"
                    ? `Confirm Reservation (${formatPrice(bookingData.total)} Pay at Hotel)`
                    : `Pay Now (${formatPrice(bookingData.total)})`}
                </button>

                <p className="mt-3 text-center text-[11px] text-[#757b72] dark:text-[#88998d]">
                  By initiating this test transaction, you acknowledge this is a preview interface.
                </p>
              </div>
            </div>

            {/* Guest Summary Card */}
            <div className="rounded-3xl border border-[#e9e6df] bg-white p-6 shadow-xs dark:border-[#2a3c30] dark:bg-[#152019]">
              <h3 className="font-serif text-lg font-medium text-[#244b38] dark:text-[#f0f4f0]">
                Primary Guest Information
              </h3>
              <div className="mt-4 grid gap-4 sm:grid-cols-3 text-xs">
                <div>
                  <span className="text-[#858f87] block">Guest Name</span>
                  <strong className="mt-0.5 block">{bookingData.guestName}</strong>
                </div>
                <div>
                  <span className="text-[#858f87] block">Email</span>
                  <strong className="mt-0.5 block">{bookingData.email}</strong>
                </div>
                <div>
                  <span className="text-[#858f87] block">Phone Number</span>
                  <strong className="mt-0.5 block">{bookingData.phone}</strong>
                </div>
              </div>
            </div>
          </div>

          {/* Right Column: Reservation & Price Breakdown */}
          <aside className="h-fit rounded-3xl border border-[#e9e6df] bg-white p-6 shadow-xs dark:border-[#2a3c30] dark:bg-[#152019]">
            <h3 className="font-serif text-xl font-medium text-[#244b38] dark:text-[#f0f4f0]">
              Stay Summary
            </h3>

            {/* Hotel Thumbnail & Name */}
            <div className="mt-4 flex gap-3.5 border-b border-[#eeece6] pb-4 dark:border-[#2a3c30]">
              {bookingData.hotelImage && (
                <img
                  src={bookingData.hotelImage}
                  alt={bookingData.hotelName}
                  className="h-18 w-20 rounded-xl object-cover"
                />
              )}
              <div>
                <h4 className="font-serif text-sm font-semibold text-[#244b38] dark:text-[#f0f4f0]">
                  {bookingData.hotelName}
                </h4>
                <p className="text-[11px] text-[#757b72] dark:text-[#9aa59d]">
                  📍 {bookingData.hotelCity}
                </p>
                <p className="mt-1 text-[11px] font-medium text-[#b18a57] dark:text-[#fbbf24]">
                  {bookingData.roomName}
                </p>
              </div>
            </div>

            {/* Schedule Details */}
            <div className="mt-4 space-y-2.5 text-xs border-b border-[#eeece6] pb-4 dark:border-[#2a3c30]">
              <div className="flex justify-between">
                <span className="text-[#757b72] dark:text-[#9aa59d]">Check-in</span>
                <strong>{bookingData.checkIn} {bookingData.checkInTime ? `(${bookingData.checkInTime})` : ""}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-[#757b72] dark:text-[#9aa59d]">Check-out</span>
                <strong>{bookingData.checkOut} {bookingData.checkOutTime ? `(${bookingData.checkOutTime})` : ""}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-[#757b72] dark:text-[#9aa59d]">Duration</span>
                <strong>
                  {bookingData.isSameDay
                    ? "1 Day (Day-Use Stay)"
                    : `${bookingData.nights} Nights`}
                </strong>
              </div>
              <div className="flex justify-between">
                <span className="text-[#757b72] dark:text-[#9aa59d]">Guests & Rooms</span>
                <strong>
                  {bookingData.guests} Guests · {bookingData.rooms} Room
                </strong>
              </div>
            </div>

            {/* Price Calculations */}
            <div className="mt-4 space-y-2 text-xs">
              <div className="flex justify-between text-[#757b72] dark:text-[#9aa59d]">
                <span>
                  Room Rate ({bookingData.nights} {bookingData.isSameDay ? "day" : "nights"})
                </span>
                <span>{formatPrice(bookingData.subtotal)}</span>
              </div>
              <div className="flex justify-between text-[#757b72] dark:text-[#9aa59d]">
                <span>Taxes & GST (12%)</span>
                <span>{formatPrice(bookingData.taxes)}</span>
              </div>
              {bookingData.pointsDiscount > 0 && (
                <div className="flex justify-between font-semibold text-[#16a34a] dark:text-[#34d399]">
                  <span>✦ StayEase Points Website Discount</span>
                  <span>- {formatPrice(bookingData.pointsDiscount)}</span>
                </div>
              )}
              <div className="flex justify-between border-t border-[#eeece6] pt-3 text-base font-bold text-[#244b38] dark:border-[#2a3c30] dark:text-[#34d399]">
                <span>Total Due</span>
                <span>{formatPrice(bookingData.total)}</span>
              </div>
            </div>

            {/* Back action */}
            <div className="mt-6 border-t border-[#eeece6] pt-4 dark:border-[#2a3c30]">
              <button
                type="button"
                onClick={() => navigate(-1)}
                className="w-full text-center text-xs font-semibold text-[#244b38] hover:underline dark:text-[#34d399]"
              >
                ← Modify Reservation Details
              </button>
            </div>
          </aside>
        </div>
      </div>

      {/* Mock Payment Simulator Modal */}
      {mockModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-3xl border border-[#e9e6df] bg-white p-6 shadow-xl dark:border-[#2a3c30] dark:bg-[#152019]">
            <div className="flex items-center justify-between border-b border-[#eeece6] pb-3 dark:border-[#2a3c30]">
              <span className="rounded-full bg-[#edf3ec] px-2.5 py-1 text-[11px] font-bold text-[#244b38] dark:bg-[#1e3426] dark:text-[#34d399]">
                MOCK PAYMENT MODE
              </span>
              <span className="text-xs text-[#757b72]">{mockModal.booking.reference}</span>
            </div>

            <h3 className="mt-4 font-serif text-xl font-medium text-[#244b38] dark:text-[#f0f4f0]">
              Simulate Payment Outcome
            </h3>
            <p className="mt-1 text-xs text-[#757b72] dark:text-[#9aa59d]">
              Order ID: <code>{mockModal.orderId}</code>
            </p>
            <p className="mt-2 text-lg font-bold text-[#244b38] dark:text-[#34d399]">
              Amount: ₹{Number(mockModal.amount / 100).toLocaleString("en-IN")}
            </p>

            <div className="mt-6 space-y-2.5">
              <button
                type="button"
                disabled={isProcessing}
                onClick={async () => {
                  setIsProcessing(true);
                  try {
                    const res = await paymentAPI.mockComplete({
                      bookingId: mockModal.booking._id,
                      orderId: mockModal.orderId,
                      outcome: "success",
                    });
                    localStorage.removeItem("stayeasePendingBooking");
                    setMockModal(null);
                    navigate(
                      `/booking-confirmation?ref=${encodeURIComponent(res.booking.reference)}`,
                      { state: { booking: res.booking } }
                    );
                  } catch (err) {
                    setPaymentError(err.message);
                    setMockModal(null);
                  } finally {
                    setIsProcessing(false);
                  }
                }}
                className="w-full rounded-xl bg-[#244b38] py-3 text-xs font-semibold text-white hover:bg-[#183728] dark:bg-[#34d399] dark:text-[#0c120e]"
              >
                ✓ Simulate Successful Payment
              </button>

              <button
                type="button"
                disabled={isProcessing}
                onClick={async () => {
                  setIsProcessing(true);
                  try {
                    const res = await paymentAPI.mockComplete({
                      bookingId: mockModal.booking._id,
                      orderId: mockModal.orderId,
                      outcome: "failed",
                    });
                    setMockModal(null);
                    setPaymentError(res.message || "Mock payment failed. Booking remains pending.");
                  } catch (err) {
                    setPaymentError(err.message);
                    setMockModal(null);
                  } finally {
                    setIsProcessing(false);
                  }
                }}
                className="w-full rounded-xl border border-red-300 bg-red-50 py-3 text-xs font-semibold text-red-700 hover:bg-red-100 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300"
              >
                ✕ Simulate Failed Payment
              </button>

              <button
                type="button"
                disabled={isProcessing}
                onClick={async () => {
                  await paymentAPI.recordFailure({
                    bookingId: mockModal.booking._id,
                    razorpay_order_id: mockModal.orderId,
                    reason: "Mock checkout cancelled by user",
                  });
                  setMockModal(null);
                  setPaymentError("Payment was cancelled. Your booking was not confirmed.");
                }}
                className="w-full rounded-xl border border-[#e5e1d8] py-2.5 text-xs font-medium text-[#757b72] hover:bg-[#faf9f5] dark:border-[#2a3c30] dark:text-[#9aa59d]"
              >
                Cancel Checkout
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
