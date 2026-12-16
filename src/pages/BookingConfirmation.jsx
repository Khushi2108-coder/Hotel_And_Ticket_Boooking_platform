import { useEffect, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { bookingAPI } from "../services/api";

export default function BookingConfirmation() {
  const [searchParams] = useSearchParams();
  const { state } = useLocation();
  const [booking, setBooking] = useState(state?.booking || null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refOrId =
    searchParams.get("ref") ||
    searchParams.get("id") ||
    state?.booking?.reference ||
    state?.booking?._id;

  useEffect(() => {
    let active = true;
    async function loadBooking() {
      if (!refOrId) {
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        const res = await bookingAPI.getById(refOrId);
        if (active && res?.booking) {
          setBooking(res.booking);
        }
      } catch (err) {
        if (active && !state?.booking) {
          setError(err.message || "Could not load booking details.");
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    loadBooking();
    return () => {
      active = false;
    };
  }, [refOrId, state]);

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#fcfbf8] px-5">
        <p className="text-sm text-[#777b70]">Loading your reservation details...</p>
      </main>
    );
  }

  if (!booking) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#fcfbf8] px-5">
        <div className="max-w-md text-center">
          <h1 className="font-serif text-4xl text-[#26382d]">No booking found</h1>
          <p className="mt-4 text-sm leading-6 text-[#777b70]">
            {error || "Please choose a hotel and room to start your reservation."}
          </p>
          <Link
            to="/search"
            className="mt-6 inline-block bg-[#294c3a] px-6 py-3 text-sm text-white"
          >
            Explore stays
          </Link>
        </div>
      </main>
    );
  }

  const formatDate = (date) => {
    if (!date) return "Not selected";
    const d = new Date(date);
    if (Number.isNaN(d.getTime())) return String(date);
    return d.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  };

  const guestName = booking.guestDetails?.name || booking.guestName || "Guest";
  const guestEmail = booking.guestDetails?.email || booking.email || "";
  const guestPhone = booking.guestDetails?.phone || booking.phone || "";
  const subtotal = booking.pricing?.baseAmount ?? booking.subtotal ?? 0;
  const taxes = booking.pricing?.taxes ?? booking.taxes ?? 0;
  const pointsDiscount = booking.pricing?.pointsDiscount ?? booking.pointsDiscount ?? 0;
  const total = booking.pricing?.totalAmount ?? booking.total ?? 0;

  return (
    <main className="min-h-screen bg-[#fcfbf8] px-5 py-12 text-[#26382d] md:px-8">
      <div className="mx-auto max-w-3xl">
        <div className="border border-[#e9e6df] bg-white p-6 text-center sm:p-10">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-[#edf3ec] text-3xl text-[#294c3a]">
            ✓
          </div>

          <p className="mt-5 text-xs font-semibold uppercase tracking-[2px] text-[#9a8767]">
            StayEase Reservation · {booking.status || "confirmed"}
          </p>

          <h1 className="mt-3 font-serif text-4xl sm:text-5xl">
            {booking.status === "confirmed" ? "Booking confirmed!" : "Booking received"}
          </h1>

          <p className="mx-auto mt-4 max-w-lg text-sm leading-6 text-[#777b70]">
            Your reservation has been saved to StayEase. A confirmation email has been dispatched to{" "}
            <strong>{guestEmail}</strong> when SMTP is configured.
          </p>

          <div className="mt-8 border-y border-[#e9e6df] py-5">
            <p className="text-xs text-[#777b70]">Booking reference number</p>
            <p className="mt-2 text-xl font-semibold tracking-wider">{booking.reference}</p>
          </div>

          <div className="mt-8 text-left">
            <h2 className="font-serif text-2xl">Your stay summary</h2>

            <div className="mt-5 space-y-4">
              <div className="flex justify-between gap-4 border-b border-[#eeece6] pb-4">
                <span className="text-sm text-[#777b70]">Hotel</span>
                <span className="text-right text-sm font-medium">{booking.hotelName}</span>
              </div>

              <div className="flex justify-between gap-4 border-b border-[#eeece6] pb-4">
                <span className="text-sm text-[#777b70]">Room type</span>
                <span className="text-right text-sm font-medium">{booking.roomName}</span>
              </div>

              <div className="flex justify-between gap-4 border-b border-[#eeece6] pb-4">
                <span className="text-sm text-[#777b70]">Check-in</span>
                <span className="text-right text-sm font-medium">{formatDate(booking.checkIn)}</span>
              </div>

              <div className="flex justify-between gap-4 border-b border-[#eeece6] pb-4">
                <span className="text-sm text-[#777b70]">Check-out</span>
                <span className="text-right text-sm font-medium">{formatDate(booking.checkOut)}</span>
              </div>

              <div className="flex justify-between gap-4 border-b border-[#eeece6] pb-4">
                <span className="text-sm text-[#777b70]">Guests / rooms</span>
                <span className="text-right text-sm font-medium">
                  {booking.guests} guests · {booking.rooms} rooms
                </span>
              </div>

              <div className="flex justify-between gap-4 border-b border-[#eeece6] pb-4">
                <span className="text-sm text-[#777b70]">Payment status</span>
                <span className="text-right text-sm font-medium capitalize">
                  {(booking.paymentStatus || "pending").replace(/_/g, " ")}
                </span>
              </div>
            </div>
          </div>

          <div className="mt-8 bg-[#f7f6f1] p-5 text-left">
            <h2 className="font-serif text-xl">Guest details</h2>
            <p className="mt-3 text-sm">{guestName}</p>
            <p className="mt-1 text-sm text-[#777b70]">{guestEmail}</p>
            <p className="mt-1 text-sm text-[#777b70]">{guestPhone}</p>
          </div>

          <div className="mt-8 border-t border-[#e9e6df] pt-6">
            <div className="flex justify-between gap-4 text-sm">
              <span className="text-[#777b70]">Room subtotal</span>
              <span>₹{Number(subtotal).toLocaleString("en-IN")}</span>
            </div>

            <div className="mt-3 flex justify-between gap-4 text-sm">
              <span className="text-[#777b70]">Taxes & fees</span>
              <span>₹{Number(taxes).toLocaleString("en-IN")}</span>
            </div>

            {pointsDiscount > 0 && (
              <div className="mt-3 flex justify-between gap-4 text-sm text-[#2e7d32]">
                <span>Points discount</span>
                <span>-₹{Number(pointsDiscount).toLocaleString("en-IN")}</span>
              </div>
            )}

            <div className="mt-4 flex justify-between gap-4 border-t border-[#e9e6df] pt-5 text-lg font-semibold">
              <span>Total amount</span>
              <span>₹{Number(total).toLocaleString("en-IN")}</span>
            </div>
          </div>

          <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
            <Link
              to="/profile"
              className="bg-[#294c3a] px-6 py-3 text-sm font-semibold text-white hover:bg-[#1e392b]"
            >
              View my bookings
            </Link>

            <Link
              to="/search"
              className="border border-[#294c3a] px-6 py-3 text-sm font-semibold text-[#294c3a] hover:bg-[#f1f4ef]"
            >
              Explore more stays
            </Link>

            <button
              type="button"
              onClick={() => window.print()}
              className="border border-[#e9e6df] px-6 py-3 text-sm font-semibold hover:bg-[#f7f6f1]"
            >
              Print summary
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}
