import { Router } from "express";
import {
  getPaymentConfig,
  createPaymentOrder,
  verifyPayment,
  recordPaymentFailure,
  mockCompletePayment,
} from "../controllers/paymentController.js";
import { protect } from "../middleware/authMiddleware.js";

const router = Router();

router.get("/config", getPaymentConfig);
router.post("/create-order", protect, createPaymentOrder);
router.post("/verify", protect, verifyPayment);
router.post("/failure", protect, recordPaymentFailure);
router.post("/mock-complete", protect, mockCompletePayment);

export default router;
