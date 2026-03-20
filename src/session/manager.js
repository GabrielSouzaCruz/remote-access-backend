'use strict';

const { v4: uuidv4 } = require('uuid');
const store = require('../infrastructure/store');
const logger = require('../infrastructure/logger');
const metrics = require('../infrastructure/metrics');
const config = require('../../config');

// ── Session States ────────────────────────────────────────────────────────────

const SessionState = {
  INIT: 'INIT',
  AUTHENTICATING: 'AUTHENTICATING',
  CONNECTING: 'CONNECTING',
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  TERMINATED: 'TERMINATED',
};

// ── Key helpers ───────────────────────────────────────────────────────────────

const KEY = {
  session: (id) => `session:${id}`,
  hostSessions: (hostId) => `host_sessions:${hostId}`,
};

// ── Session Manager ───────────────────────────────────────────────────────────

class SessionManager extends require('events') {
  constructor() {
    super();
    this._activeSessions = new Map(); // in-memory fast lookup
    this._timeouts = new Map();
  }

  /**
   * Create a new session between host and client.
   */
  async createSession(hostId, clientId, clientMeta = {}) {
    // Check max sessions per host
    const existing = await this._getHostSessionIds(hostId);
    const activeSessions = existing.filter((sid) => {
      const s = this._activeSessions.get(sid);
      return s && s.status !== SessionState.TERMINATED;
    });

    if (activeSessions.length >= config.session.maxPerHost) {
      throw new SessionError('MAX_SESSIONS', `Host has reached max concurrent sessions (${config.session.maxPerHost})`);
    }

    const sessionId = uuidv4();
    const now = new Date().toISOString();

    const session = {
      id: sessionId,
      hostId,
      clientId,
      status: SessionState.INIT,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      terminatedAt: null,
      terminationReason: null,
      clientMeta,
      stats: {
        bytesSent: 0,
        bytesReceived: 0,
        packetsLost: 0,
        latencyMs: null,
      },
      connectionType: null, // 'p2p' | 'relay'
      relayServerId: null,
    };

    this._activeSessions.set(sessionId, session);
    await this._persistSession(session);
    await this._addToHostSessions(hostId, sessionId);
    this._startIdleTimer(sessionId);

    metrics.increment('sessions_created_total');
    metrics.set('sessions_active', this._activeSessions.size);
    logger.info({ sessionId, hostId, clientId }, 'SessionManager: session created');

    this.emit('created', session);
    return session;
  }

  /**
   * Transition session to a new state.
   */
  async transition(sessionId, newState, extra = {}) {
    const session = await this.getSession(sessionId);
    if (!session) throw new SessionError('NOT_FOUND', 'Session not found');
    if (session.status === SessionState.TERMINATED) {
      throw new SessionError('ALREADY_TERMINATED', 'Session already terminated');
    }

    const allowed = this._allowedTransitions(session.status);
    if (!allowed.includes(newState)) {
      throw new SessionError(
        'INVALID_TRANSITION',
        `Cannot transition from ${session.status} to ${newState}`
      );
    }

    session.status = newState;
    session.updatedAt = new Date().toISOString();
    Object.assign(session, extra);

    if (newState === SessionState.TERMINATED) {
      session.terminatedAt = new Date().toISOString();
      this._clearIdleTimer(sessionId);
      metrics.set('sessions_active', Math.max(0, this._activeSessions.size - 1));
    }

    this._activeSessions.set(sessionId, session);
    await this._persistSession(session);

    logger.info({ sessionId, newState }, 'SessionManager: state transition');
    this.emit('stateChange', session);

    if (newState === SessionState.TERMINATED) {
      this.emit('terminated', session);
    }

    return session;
  }

  /**
   * Get session by ID (checks memory first, falls back to store).
   */
  async getSession(sessionId) {
    const mem = this._activeSessions.get(sessionId);
    if (mem) return mem;
    const persisted = await store.get(KEY.session(sessionId));
    if (persisted) {
      this._activeSessions.set(sessionId, persisted);
    }
    return persisted;
  }

  /**
   * Record activity — resets idle timer.
   */
  async touch(sessionId, stats = {}) {
    const session = this._activeSessions.get(sessionId);
    if (!session || session.status === SessionState.TERMINATED) return;

    session.lastActivityAt = new Date().toISOString();
    if (stats.bytesSent) session.stats.bytesSent += stats.bytesSent;
    if (stats.bytesReceived) session.stats.bytesReceived += stats.bytesReceived;
    if (stats.latencyMs !== undefined) session.stats.latencyMs = stats.latencyMs;

    this._resetIdleTimer(sessionId);
    // Persist periodically (not on every packet — debounce in production)
  }

  /**
   * Terminate a session gracefully.
   */
  async terminate(sessionId, reason = 'NORMAL') {
    try {
      const session = await this.getSession(sessionId);
      if (!session || session.status === SessionState.TERMINATED) return;
      await this.transition(sessionId, SessionState.TERMINATED, { terminationReason: reason });
    } catch (err) {
      logger.warn({ sessionId, err: err.message }, 'SessionManager: terminate error');
    }
  }

  /**
   * Get all active sessions.
   */
  getActiveSessions() {
    return [...this._activeSessions.values()].filter(
      (s) => s.status !== SessionState.TERMINATED
    );
  }

  /**
   * Terminate all sessions for a disconnected host.
   */
  async terminateHostSessions(hostId, reason = 'HOST_DISCONNECTED') {
    const sessionIds = await this._getHostSessionIds(hostId);
    await Promise.all(sessionIds.map((id) => this.terminate(id, reason)));
    logger.info({ hostId, count: sessionIds.length }, 'SessionManager: host sessions terminated');
  }

  // ── Idle timer management ─────────────────────────────────────────────────

  _startIdleTimer(sessionId) {
    this._clearIdleTimer(sessionId);
    const timer = setTimeout(async () => {
      logger.warn({ sessionId }, 'SessionManager: session idle timeout');
      await this.terminate(sessionId, 'IDLE_TIMEOUT');
    }, config.session.idleTimeout);
    timer.unref?.();
    this._timeouts.set(sessionId, timer);
  }

  _resetIdleTimer(sessionId) {
    this._startIdleTimer(sessionId);
  }

  _clearIdleTimer(sessionId) {
    const t = this._timeouts.get(sessionId);
    if (t) {
      clearTimeout(t);
      this._timeouts.delete(sessionId);
    }
  }

  // ── State machine ─────────────────────────────────────────────────────────

  _allowedTransitions(current) {
    const map = {
      [SessionState.INIT]: [SessionState.AUTHENTICATING, SessionState.TERMINATED],
      [SessionState.AUTHENTICATING]: [SessionState.CONNECTING, SessionState.TERMINATED],
      [SessionState.CONNECTING]: [SessionState.ACTIVE, SessionState.TERMINATED],
      [SessionState.ACTIVE]: [SessionState.PAUSED, SessionState.TERMINATED],
      [SessionState.PAUSED]: [SessionState.ACTIVE, SessionState.TERMINATED],
      [SessionState.TERMINATED]: [],
    };
    return map[current] || [];
  }

  // ── Persistence helpers ───────────────────────────────────────────────────

  async _persistSession(session) {
    const ttl = Math.floor(config.session.maxDuration / 1000) + 3600;
    await store.set(KEY.session(session.id), session, ttl);
  }

  async _addToHostSessions(hostId, sessionId) {
    const ids = await this._getHostSessionIds(hostId);
    if (!ids.includes(sessionId)) {
      ids.push(sessionId);
      await store.set(KEY.hostSessions(hostId), ids, 86400);
    }
  }

  async _getHostSessionIds(hostId) {
    return (await store.get(KEY.hostSessions(hostId))) || [];
  }
}

// ── Custom error ──────────────────────────────────────────────────────────────

class SessionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

const sessionManager = new SessionManager();

module.exports = { sessionManager, SessionManager, SessionState, SessionError };
