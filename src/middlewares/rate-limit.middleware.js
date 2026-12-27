import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

// PIN à six chiffres : la limite par adresse IP ne suffit pas quand un même
// compte est visé depuis plusieurs réseaux. Seuls les échecs comptent.
export const pinRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `pin:${String(req.body?.identifier ?? req.body?.phone ?? '').toLowerCase().replace(/\s+/g, '')}`,
  message: {
    success: false,
    message: 'Trop d’essais sur ce compte. Réessayez dans 15 minutes.',
    error: { code: 'RATE_LIMITED', details: [] }
  }
});

export const authRateLimit = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Trop de tentatives',
    error: { code: 'RATE_LIMITED', details: [] }
  }
});
