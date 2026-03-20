'use strict';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const config = require('../../config');
const store = require('../infrastructure/store');
const logger = require('../infrastructure/logger');
const metrics = require('../infrastructure/metrics');

// ── Key helpers ─────────────────────────────────────────────────────────────

const KEY = {
  device: (id) => `device:${id}`,
  tokenDenylist: (jti) => `token_deny:${jti}`,
  bruteForce: (ip) => `bf:${ip}`,
};

// ── Auth Service ─────────────────────────────────────────────────────────────

class AuthService {
  /**
   * Register a new device/host.
   * Returns the device record + short-lived access password.
   */
  async registerDevice(options = {}) {
    const deviceId = options.deviceId || this._generateDeviceId();
    const rawPassword = options.password || this._generatePassword();
    const passwordHash = await bcrypt.hash(rawPassword, config.auth.bcryptRounds);

    const device = {
      id: deviceId,
      passwordHash,
      alias: options.alias || null,
      createdAt: new Date().toISOString(),
      lastSeen: new Date().toISOString(),
      permissions: options.permissions || { allowControl: true, allowView: true },
    };

    await store.set(KEY.device(deviceId), device, 86400 * 30); // 30 days TTL
    logger.info({ deviceId }, 'AuthService: device registered');
    metrics.increment('auth_devices_registered_total');

    return { deviceId, password: rawPassword, device };
  }

  /**
   * Authenticate a client connecting to a host.
   * Returns a signed JWT on success.
   */
  async authenticate(deviceId, password, clientMeta = {}) {
    const device = await store.get(KEY.device(deviceId));

    if (!device) {
      logger.warn({ deviceId }, 'AuthService: device not found');
      metrics.increment('auth_failure_total', { reason: 'device_not_found' });
      throw new AuthError('INVALID_CREDENTIALS', 'Invalid device ID or password');
    }

    const match = await bcrypt.compare(password, device.passwordHash);
    if (!match) {
      logger.warn({ deviceId }, 'AuthService: bad password');
      metrics.increment('auth_failure_total', { reason: 'bad_password' });
      throw new AuthError('INVALID_CREDENTIALS', 'Invalid device ID or password');
    }

    // Update last seen
    device.lastSeen = new Date().toISOString();
    await store.set(KEY.device(deviceId), device, 86400 * 30);

    const jti = uuidv4();
    const token = jwt.sign(
      {
        sub: deviceId,
        jti,
        type: 'access',
        permissions: device.permissions,
        clientMeta,
      },
      config.auth.jwtSecret,
      { expiresIn: config.auth.jwtExpiresIn }
    );

    logger.info({ deviceId, jti }, 'AuthService: authentication successful');
    metrics.increment('auth_success_total');

    return { token, deviceId, permissions: device.permissions };
  }

  /**
   * Verify a JWT token. Returns the decoded payload.
   */
  async verifyToken(token) {
    let payload;
    try {
      payload = jwt.verify(token, config.auth.jwtSecret);
    } catch (err) {
      metrics.increment('auth_token_invalid_total');
      throw new AuthError('TOKEN_INVALID', err.message);
    }

    // Check denylist
    const denied = await store.exists(KEY.tokenDenylist(payload.jti));
    if (denied) {
      throw new AuthError('TOKEN_REVOKED', 'Token has been revoked');
    }

    return payload;
  }

  /**
   * Revoke a JWT token (add to denylist until expiry).
   */
  async revokeToken(token) {
    try {
      const payload = jwt.decode(token);
      if (payload?.jti && payload?.exp) {
        const ttl = payload.exp - Math.floor(Date.now() / 1000);
        if (ttl > 0) {
          await store.set(KEY.tokenDenylist(payload.jti), 1, ttl);
        }
      }
    } catch (_) { /* ignore */ }
  }

  /**
   * Check & increment brute-force counter for an IP.
   */
  async checkBruteForce(ip) {
    const key = KEY.bruteForce(ip);
    const attempts = (await store.get(key)) || 0;
    if (attempts >= config.rateLimit.authMax) {
      throw new AuthError('BRUTE_FORCE', 'Too many failed attempts. Try again later.');
    }
    await store.set(key, attempts + 1, Math.floor(config.rateLimit.windowMs / 1000));
  }

  async resetBruteForce(ip) {
    await store.del(KEY.bruteForce(ip));
  }

  /**
   * Get device info (without sensitive fields).
   */
  async getDevice(deviceId) {
    const device = await store.get(KEY.device(deviceId));
    if (!device) return null;
    const { passwordHash: _, ...safe } = device;
    return safe;
  }

  /**
   * Update device password.
   */
  async changePassword(deviceId, newPassword) {
    const device = await store.get(KEY.device(deviceId));
    if (!device) throw new AuthError('NOT_FOUND', 'Device not found');
    device.passwordHash = await bcrypt.hash(newPassword, config.auth.bcryptRounds);
    await store.set(KEY.device(deviceId), device, 86400 * 30);
  }

  // ── ICE/TURN credentials (time-limited HMAC) ─────────────────────────────

  generateIceServers(deviceId) {
    const iceServers = [{ urls: config.ice.stunServer }];

    if (config.ice.turnServer) {
      const timestamp = Math.floor(Date.now() / 1000) + 3600; // 1h validity
      const username = `${timestamp}:${deviceId}`;
      const crypto = require('crypto');
      const credential = crypto
        .createHmac('sha1', config.ice.turnCredential || 'secret')
        .update(username)
        .digest('base64');

      iceServers.push({
        urls: config.ice.turnServer,
        username,
        credential,
      });
    }

    return iceServers;
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  _generateDeviceId() {
    // Format: XXX-XXX-XXX (similar to AnyDesk)
    const rand = () => Math.floor(100 + Math.random() * 900).toString();
    return `${rand()}-${rand()}-${rand()}`;
  }

  _generatePassword() {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    return Array.from({ length: 8 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  }
}

// ── Custom error ─────────────────────────────────────────────────────────────

class AuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

const authService = new AuthService();

module.exports = { authService, AuthError };
