import { Router } from "express";
import rateLimit from "express-rate-limit";
import {
  register,
  login,
  refreshToken,
  logout,
  forgotPassword,
  resetPassword,
  getMe,
  googleLogin,
} from "../controllers/authController.js";
import { protect } from "../middleware/authMiddleware.js";
import {
  validateRegister,
  validateLogin,
  validateForgotPassword,
  validateResetPassword,
} from "../middleware/validationMiddleware.js";

const router = Router();

const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === "production" ? 5 : 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many password reset requests. Please try again in 15 minutes.",
  },
});

/**
 * Authentication Routes
 */

// POST /api/auth/register
router.post("/register", validateRegister, register);

// POST /api/auth/login
router.post("/login", validateLogin, login);

// POST /api/auth/refresh
router.post("/refresh", refreshToken);

// POST /api/auth/logout
router.post("/logout", logout);

// POST /api/auth/forgot-password
router.post("/forgot-password", passwordResetLimiter, validateForgotPassword, forgotPassword);

// POST /api/auth/reset-password/:token
router.post("/reset-password/:token", passwordResetLimiter, validateResetPassword, resetPassword);

// POST /api/auth/google (Google OAuth)
router.post("/google", googleLogin);

// GET /api/auth/me (Protected route)
router.get("/me", protect, getMe);

export default router;
