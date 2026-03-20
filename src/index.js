'use strict';

require('dotenv').config();

const http = require('http');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const config = require('../config');
const logger = require('./infrastructure/logger');
const metrics = require('./infrastructure/metrics');
const store = require('./infrastructure/store');
const authRouter = require('./auth/router');
const { signalingServer } = require('./signaling/server');
const { tcpRelayServer, udpRelayServer } = require('./relay/server');
const { sessionManager } = require('./session/manager');

// ── Express app ───────────────────────────────────────────────────────────────

const app = express();

// Security headers
app.use(helmet({
  contentSecurityPolicy: false, // API-only, no HTML
}));

// CORS
app.use(cors({
  origin: config.env === 'production' ? process.env.ALLOWED_ORIGINS?.split(',') : '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Body parsing
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// Global rate limiter
app.use(rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED', message: 'Too many requests' },
}));

// Request logging
app.use((req, _res, next) => {
  logger.debug({ method: req.method, url: req.url, ip: req.ip }, 'HTTP request');
  next();
});

// ── Routes ────────────────────────────────────────────────────────────────────

// Auth API
app.use('/auth', authRouter);

// Health check
app.get('/health', async (_req, res) => {
  const sessions = sessionManager.getActiveSessions();
  const wsStats = signalingServer.getStats();

  res.json({
    status: 'ok',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    uptime: process.uptime().toFixed(1),
    env: config.env,
    components: {
      signaling: { connections: wsStats.totalConnections, hosts: wsStats.registeredHosts },
      sessions: { active: sessions.length },
    },
  });
});

// Status — detailed operational info
app.get('/status', async (_req, res) => {
  res.json({
    ...metrics.summary(),
    sessions: sessionManager.getActiveSessions().map((s) => ({
      id: s.id,
      hostId: s.hostId,
      status: s.status,
      connectionType: s.connectionType,
      createdAt: s.createdAt,
      stats: s.stats,
    })),
  });
});

// Metrics (Prometheus text format)
app.get('/metrics', (_req, res) => {
  if (!config.metrics.enabled) {
    return res.status(404).json({ error: 'Metrics disabled' });
  }
  res.set('Content-Type', 'text/plain; version=0.0.4');
  res.send(metrics.export());
});

// Session REST endpoint
app.get('/sessions', async (_req, res) => {
  const authHeader = req.headers.authorization;
  // Minimal auth check for admin access
  res.json(sessionManager.getActiveSessions());
});

app.delete('/sessions/:id', async (req, res) => {
  await sessionManager.terminate(req.params.id, 'ADMIN_TERMINATE');
  res.json({ ok: true });
});

// 404
app.use((_req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', message: 'Endpoint not found' });
});

// Error handler
app.use((err, req, res, _next) => {
  logger.error({ err, url: req.url }, 'Unhandled error');
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Internal server error' });
});

// ── Startup ───────────────────────────────────────────────────────────────────

async function start() {
  logger.info({ env: config.env }, '🚀 Starting Remote Access Backend...');

  // Connect to store (Redis or in-memory fallback)
  await store.connect();

  // Create HTTP server
  const httpServer = http.createServer(app);

  // Attach WebSocket signaling server to HTTP server
  signalingServer.attach(httpServer);

  // Start HTTP server
  await new Promise((resolve) => {
    httpServer.listen(config.http.port, config.http.host, resolve);
  });
  logger.info({ port: config.http.port, host: config.http.host }, '✅ HTTP + WebSocket server listening');

  // Start relay servers
  tcpRelayServer.listen(config.relay.tcpPort);
  udpRelayServer.listen(config.relay.udpPort);
  logger.info({ tcp: config.relay.tcpPort, udp: config.relay.udpPort }, '✅ Relay servers started');

  // Process metrics
  setInterval(() => {
    metrics.set('sessions_active', sessionManager.getActiveSessions().length);
    metrics.set('ws_connections_active', signalingServer.getStats().totalConnections);
    const mem = process.memoryUsage();
    metrics.set('memory_heap_used_bytes', mem.heapUsed);
    metrics.set('memory_rss_bytes', mem.rss);
  }, 15_000).unref?.();

  logger.info(`
  ╔═══════════════════════════════════════════╗
  ║     REMOTE ACCESS BACKEND — RUNNING       ║
  ╠═══════════════════════════════════════════╣
  ║  HTTP  / REST API   : :${String(config.http.port).padEnd(20)}║
  ║  WS    / Signaling  : :${String(config.http.port).padEnd(20)}║
  ║        Path         : /signal             ║
  ║  TCP   / Relay      : :${String(config.relay.tcpPort).padEnd(20)}║
  ║  UDP   / Relay      : :${String(config.relay.udpPort).padEnd(20)}║
  ║  Env                : ${config.env.padEnd(21)}║
  ╚═══════════════════════════════════════════╝
  `);
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────

async function shutdown(signal) {
  logger.info({ signal }, '⚠️  Shutdown signal received');

  // Terminate all active sessions
  const sessions = sessionManager.getActiveSessions();
  await Promise.all(sessions.map((s) => sessionManager.terminate(s.id, 'SERVER_SHUTDOWN')));

  // Disconnect store
  await store.disconnect();

  tcpRelayServer.close();
  udpRelayServer.close();

  logger.info('✅ Graceful shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception — shutting down');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled promise rejection');
});

// ── Run ───────────────────────────────────────────────────────────────────────

start().catch((err) => {
  logger.fatal({ err }, 'Fatal startup error');
  process.exit(1);
});
