'use strict';

require('dotenv').config();

const config = {
  env: process.env.NODE_ENV || 'development',

  http: {
    port: parseInt(process.env.PORT, 10) || 3000,
    host: process.env.HOST || '0.0.0.0',
  },

  ws: {
    port: parseInt(process.env.WS_PORT, 10) || 3001,
    heartbeatInterval: parseInt(process.env.WS_HEARTBEAT_INTERVAL, 10) || 30_000,
    heartbeatTimeout: parseInt(process.env.WS_HEARTBEAT_TIMEOUT, 10) || 60_000,
  },

  relay: {
    tcpPort: parseInt(process.env.RELAY_TCP_PORT, 10) || 3002,
    udpPort: parseInt(process.env.RELAY_UDP_PORT, 10) || 3003,
    maxBuffer: parseInt(process.env.RELAY_MAX_BUFFER, 10) || 65_536,
    sessionTimeout: parseInt(process.env.RELAY_SESSION_TIMEOUT, 10) || 3_600_000,
  },

  auth: {
    jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-in-production',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
    jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
    bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS, 10) || 12,
  },

  session: {
    maxDuration: parseInt(process.env.SESSION_MAX_DURATION, 10) || 28_800_000,
    idleTimeout: parseInt(process.env.SESSION_IDLE_TIMEOUT, 10) || 900_000,
    maxPerHost: parseInt(process.env.SESSION_MAX_PER_HOST, 10) || 10,
  },

  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT, 10) || 6379,
    password: process.env.REDIS_PASSWORD || undefined,
    db: parseInt(process.env.REDIS_DB, 10) || 0,
    keyPrefix: process.env.REDIS_KEY_PREFIX || 'ras:',
  },

  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW, 10) || 900_000,
    max: parseInt(process.env.RATE_LIMIT_MAX, 10) || 100,
    authMax: parseInt(process.env.RATE_LIMIT_AUTH_MAX, 10) || 10,
  },

  ice: {
    stunServer: process.env.STUN_SERVER || 'stun:stun.l.google.com:19302',
    turnServer: process.env.TURN_SERVER || null,
    turnUsername: process.env.TURN_USERNAME || null,
    turnCredential: process.env.TURN_CREDENTIAL || null,
  },

  log: {
    level: process.env.LOG_LEVEL || 'info',
    pretty: process.env.LOG_PRETTY === 'true',
  },

  metrics: {
    enabled: process.env.METRICS_ENABLED === 'true',
    port: parseInt(process.env.METRICS_PORT, 10) || 9090,
  },
};

module.exports = config;
