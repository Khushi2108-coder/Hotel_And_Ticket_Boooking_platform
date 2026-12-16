import { Router } from "express";
import {
  getMyBookings,
  getAllBookings,
  getBookingById,
  createBooking,
  updateBooking,
  cancelBooking,
  resendBookingConfirmation,
} from "../controllers/bookingController.js";
import { protect, optionalAuth, authorizeRoles } from "../middleware/authMiddleware.js";
import { validateBooking } from "../middleware/validationMiddleware.js";

const router = Router();

router.get("/my", protect, getMyBookings);
router.get("/", protect, authorizeRoles("admin"), getAllBookings);
router.get("/:id", optionalAuth, getBookingById);
router.post("/", optionalAuth, validateBooking, createBooking);
router.post("/:id/resend-confirmation", protect, resendBookingConfirmation);
router.put("/:id", protect, updateBooking);
router.delete("/:id", protect, cancelBooking);

export default router;
