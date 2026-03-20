'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const Joi = require('joi');
const { authService, AuthError } = require('./service');
const logger = require('../infrastructure/logger');
const config = require('../../config');

const router = express.Router();

// ── Rate limiters ─────────────────────────────────────────────────────────────

const authLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.authMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS', message: 'Too many attempts. Try again later.' },
  keyGenerator: (req) => req.ip,
});

// ── Validation schemas ────────────────────────────────────────────────────────

const registerSchema = Joi.object({
  alias: Joi.string().max(64).optional(),
  password: Joi.string().min(6).max(128).optional(),
  permissions: Joi.object({
    allowControl: Joi.boolean().default(true),
    allowView: Joi.boolean().default(true),
  }).optional(),
});

const authenticateSchema = Joi.object({
  deviceId: Joi.string().pattern(/^\d{3}-\d{3}-\d{3}$/).required(),
  password: Joi.string().required(),
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function validate(schema) {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body, { abortEarly: false });
    if (error) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        details: error.details.map((d) => d.message),
      });
    }
    req.validated = value;
    next();
  };
}

function handleError(err, res) {
  if (err instanceof AuthError) {
    const statusMap = {
      INVALID_CREDENTIALS: 401,
      TOKEN_INVALID: 401,
      TOKEN_REVOKED: 401,
      BRUTE_FORCE: 429,
      NOT_FOUND: 404,
    };
    return res.status(statusMap[err.code] || 400).json({ error: err.code, message: err.message });
  }
  logger.error({ err }, 'Auth router unhandled error');
  return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Internal server error' });
}

// ── Routes ────────────────────────────────────────────────────────────────────

/**
 * POST /auth/register
 * Register a new device. Returns deviceId + one-time display password.
 */
router.post('/register', validate(registerSchema), async (req, res) => {
  try {
    const result = await authService.registerDevice(req.validated);
    logger.info({ deviceId: result.deviceId }, 'HTTP: device registered');
    res.status(201).json({
      deviceId: result.deviceId,
      password: result.device.passwordHash ? '[set]' : result.password,
      // Return raw password ONLY at registration — user must save it
      temporaryPassword: result.password,
      message: 'Save your password — it will not be shown again.',
    });
  } catch (err) {
    handleError(err, res);
  }
});

/**
 * POST /auth/authenticate
 * Validate device credentials → return JWT.
 */
router.post('/authenticate', authLimiter, validate(authenticateSchema), async (req, res) => {
  try {
    await authService.checkBruteForce(req.ip);
    const { deviceId, password } = req.validated;
    const result = await authService.authenticate(deviceId, password, { ip: req.ip });
    await authService.resetBruteForce(req.ip);
    res.json({ token: result.token, deviceId: result.deviceId, permissions: result.permissions });
  } catch (err) {
    handleError(err, res);
  }
});

/**
 * POST /auth/logout
 * Revoke current JWT.
 */
router.post('/logout', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    await authService.revokeToken(authHeader.slice(7));
  }
  res.json({ message: 'Logged out successfully' });
});

/**
 * GET /auth/device/:id
 * Get device info (requires valid token).
 */
router.get('/device/:id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'NO_TOKEN', message: 'Authorization required' });
    }
    await authService.verifyToken(authHeader.slice(7));
    const device = await authService.getDevice(req.params.id);
    if (!device) return res.status(404).json({ error: 'NOT_FOUND', message: 'Device not found' });
    res.json(device);
  } catch (err) {
    handleError(err, res);
  }
});

/**
 * GET /auth/ice-servers
 * Return ICE servers configuration (STUN/TURN).
 */
router.get('/ice-servers', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'NO_TOKEN' });
    }
    const payload = await authService.verifyToken(authHeader.slice(7));
    const iceServers = authService.generateIceServers(payload.sub);
    res.json({ iceServers });
  } catch (err) {
    handleError(err, res);
  }
});

module.exports = router;
