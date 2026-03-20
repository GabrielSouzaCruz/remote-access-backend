'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { v4: uuidv4 } = require('uuid');
const config = require('../../config');
const logger = require('../infrastructure/logger');
const metrics = require('../infrastructure/metrics');
const store = require('../infrastructure/store');
const { authService, AuthError } = require('../auth/service');
const { sessionManager, SessionState } = require('../session/manager');

// ── Message types (protocol) ──────────────────────────────────────────────────

const MSG = {
  // Host → Server
  REGISTER_HOST: 'REGISTER_HOST',
  HOST_READY: 'HOST_READY',

  // Client → Server
  REQUEST_CONNECTION: 'REQUEST_CONNECTION',

  // Server → Host
  INCOMING_CONNECTION: 'INCOMING_CONNECTION',

  // Host → Server (response)
  ACCEPT_CONNECTION: 'ACCEPT_CONNECTION',
  REJECT_CONNECTION: 'REJECT_CONNECTION',

  // Both directions (ICE/WebRTC)
  ICE_CANDIDATE: 'ICE_CANDIDATE',
  SDP_OFFER: 'SDP_OFFER',
  SDP_ANSWER: 'SDP_ANSWER',

  // Control
  HEARTBEAT: 'HEARTBEAT',
  HEARTBEAT_ACK: 'HEARTBEAT_ACK',
  SESSION_STATS: 'SESSION_STATS',
  ERROR: 'ERROR',
  DISCONNECT: 'DISCONNECT',

  // Auth
  AUTHENTICATE: 'AUTHENTICATE',
  AUTHENTICATED: 'AUTHENTICATED',
};

const KEY = {
  device: (id) => `ws_device:${id}`,
};

// ── Signaling Server ──────────────────────────────────────────────────────────

class SignalingServer {
  constructor() {
    this._wss = null;
    /** @type {Map<string, {ws: WebSocket, deviceId?: string, sessionIds: Set<string>, authenticated: boolean}>} */
    this._connections = new Map(); // connectionId → meta
    /** @type {Map<string, string>} deviceId → connectionId */
    this._deviceIndex = new Map();
  }

  /**
   * Attach the signaling server to an existing HTTP server.
   */
  attach(server) {
    this._wss = new WebSocketServer({ server, path: '/signal' });

    this._wss.on('connection', (ws, req) => {
      this._handleConnection(ws, req);
    });

    this._wss.on('error', (err) => {
      logger.error({ err }, 'SignalingServer: WSS error');
    });

    logger.info('SignalingServer: attached at /signal');
    this._startHeartbeatLoop();
  }

  /**
   * Stand-alone WebSocket server (for WS_PORT).
   */
  listen(port) {
    this._wss = new WebSocketServer({ port, path: '/signal' });
    this._wss.on('connection', (ws, req) => this._handleConnection(ws, req));
    this._wss.on('listening', () => logger.info({ port }, 'SignalingServer: listening'));
    this._startHeartbeatLoop();
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  _handleConnection(ws, req) {
    const connectionId = uuidv4();
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;

    const meta = {
      connectionId,
      ws,
      ip,
      deviceId: null,
      sessionIds: new Set(),
      authenticated: false,
      isAlive: true,
      connectedAt: Date.now(),
    };

    this._connections.set(connectionId, meta);
    metrics.increment('ws_connections_total');
    metrics.set('ws_connections_active', this._connections.size);
    logger.info({ connectionId, ip }, 'SignalingServer: client connected');

    ws.on('message', (raw) => this._handleMessage(connectionId, raw));
    ws.on('close', (code, reason) => this._handleClose(connectionId, code, reason?.toString()));
    ws.on('error', (err) => logger.warn({ connectionId, err: err.message }, 'SignalingServer: ws error'));
    ws.on('pong', () => { meta.isAlive = true; });

    // Send hello
    this._send(connectionId, { type: 'HELLO', connectionId, timestamp: Date.now() });
  }

  async _handleClose(connectionId, code, reason) {
    const meta = this._connections.get(connectionId);
    if (!meta) return;

    logger.info({ connectionId, deviceId: meta.deviceId, code, reason }, 'SignalingServer: client disconnected');

    if (meta.deviceId) {
      this._deviceIndex.delete(meta.deviceId);
      await store.del(KEY.device(meta.deviceId));
      // Terminate all active sessions for this device
      await sessionManager.terminateHostSessions(meta.deviceId, 'HOST_DISCONNECTED');
    }

    this._connections.delete(connectionId);
    metrics.set('ws_connections_active', this._connections.size);
  }

  // ── Message dispatch ──────────────────────────────────────────────────────

  async _handleMessage(connectionId, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      this._sendError(connectionId, 'PARSE_ERROR', 'Invalid JSON');
      return;
    }

    if (!msg.type) {
      this._sendError(connectionId, 'MISSING_TYPE', 'Message type required');
      return;
    }

    const meta = this._connections.get(connectionId);
    if (!meta) return;

    // Heartbeat is always allowed
    if (msg.type === MSG.HEARTBEAT) {
      meta.isAlive = true;
      this._send(connectionId, { type: MSG.HEARTBEAT_ACK, timestamp: Date.now() });
      return;
    }

    logger.debug({ connectionId, type: msg.type }, 'SignalingServer: message received');

    try {
      switch (msg.type) {
        case MSG.AUTHENTICATE:       await this._onAuthenticate(connectionId, msg); break;
        case MSG.REGISTER_HOST:      await this._onRegisterHost(connectionId, msg); break;
        case MSG.REQUEST_CONNECTION: await this._onRequestConnection(connectionId, msg); break;
        case MSG.ACCEPT_CONNECTION:  await this._onAcceptConnection(connectionId, msg); break;
        case MSG.REJECT_CONNECTION:  await this._onRejectConnection(connectionId, msg); break;
        case MSG.ICE_CANDIDATE:      await this._onIceCandidate(connectionId, msg); break;
        case MSG.SDP_OFFER:          await this._onSdpForward(connectionId, msg, MSG.SDP_OFFER); break;
        case MSG.SDP_ANSWER:         await this._onSdpForward(connectionId, msg, MSG.SDP_ANSWER); break;
        case MSG.SESSION_STATS:      await this._onSessionStats(connectionId, msg); break;
        case MSG.DISCONNECT:         await this._onDisconnect(connectionId, msg); break;
        default:
          this._sendError(connectionId, 'UNKNOWN_TYPE', `Unknown message type: ${msg.type}`);
      }
    } catch (err) {
      logger.error({ connectionId, type: msg.type, err: err.message }, 'SignalingServer: handler error');
      this._sendError(connectionId, 'HANDLER_ERROR', err.message);
    }
  }

  // ── Event handlers ────────────────────────────────────────────────────────

  /**
   * AUTHENTICATE — validate JWT and mark connection as authenticated.
   */
  async _onAuthenticate(connectionId, msg) {
    const { token } = msg;
    if (!token) return this._sendError(connectionId, 'NO_TOKEN', 'Token required');

    try {
      const payload = await authService.verifyToken(token);
      const meta = this._connections.get(connectionId);
      meta.authenticated = true;
      meta.tokenPayload = payload;
      this._send(connectionId, {
        type: MSG.AUTHENTICATED,
        deviceId: payload.sub,
        permissions: payload.permissions,
      });
    } catch (err) {
      this._sendError(connectionId, 'AUTH_FAILED', err.message);
    }
  }

  /**
   * REGISTER_HOST — host registers presence; gets/keeps its device ID.
   */
  async _onRegisterHost(connectionId, msg) {
    const meta = this._connections.get(connectionId);
    const { deviceId, token } = msg;

    // Verify token
    if (!token) return this._sendError(connectionId, 'NO_TOKEN', 'Token required for host registration');
    let payload;
    try {
      payload = await authService.verifyToken(token);
    } catch {
      return this._sendError(connectionId, 'AUTH_FAILED', 'Invalid token');
    }

    const resolvedDeviceId = deviceId || payload.sub;

    // If another connection is using this deviceId, close the old one
    const existingConnId = this._deviceIndex.get(resolvedDeviceId);
    if (existingConnId && existingConnId !== connectionId) {
      this._send(existingConnId, { type: MSG.DISCONNECT, reason: 'REPLACED_BY_NEW_CONNECTION' });
      const existingMeta = this._connections.get(existingConnId);
      existingMeta?.ws?.close(1000, 'replaced');
    }

    meta.deviceId = resolvedDeviceId;
    meta.authenticated = true;
    this._deviceIndex.set(resolvedDeviceId, connectionId);
    await store.set(KEY.device(resolvedDeviceId), { connectionId, ip: meta.ip, registeredAt: Date.now() }, 3600);

    const iceServers = authService.generateIceServers(resolvedDeviceId);

    this._send(connectionId, {
      type: MSG.HOST_READY,
      deviceId: resolvedDeviceId,
      iceServers,
    });

    logger.info({ connectionId, deviceId: resolvedDeviceId }, 'SignalingServer: host registered');
    metrics.increment('host_registrations_total');
  }

  /**
   * REQUEST_CONNECTION — client wants to connect to a host.
   */
  async _onRequestConnection(connectionId, msg) {
    const { targetDeviceId, token } = msg;
    if (!targetDeviceId) return this._sendError(connectionId, 'MISSING_FIELD', 'targetDeviceId required');

    // Verify client token
    let payload;
    try {
      payload = await authService.verifyToken(token);
    } catch {
      return this._sendError(connectionId, 'AUTH_FAILED', 'Invalid token');
    }

    const meta = this._connections.get(connectionId);
    meta.authenticated = true;
    meta.tokenPayload = payload;

    // Find host
    const hostConnId = this._deviceIndex.get(targetDeviceId);
    if (!hostConnId) {
      return this._sendError(connectionId, 'HOST_UNAVAILABLE', 'Target host is not online');
    }

    // Create session
    const session = await sessionManager.createSession(targetDeviceId, payload.sub, { ip: meta.ip });
    meta.sessionIds.add(session.id);
    await sessionManager.transition(session.id, SessionState.AUTHENTICATING);

    const iceServers = authService.generateIceServers(targetDeviceId);

    // Notify host of incoming connection
    this._send(hostConnId, {
      type: MSG.INCOMING_CONNECTION,
      sessionId: session.id,
      clientId: payload.sub,
      clientMeta: { ip: meta.ip },
      iceServers,
    });

    // Acknowledge to client — waiting for host accept
    this._send(connectionId, {
      type: 'WAITING_FOR_HOST',
      sessionId: session.id,
      targetDeviceId,
    });

    logger.info({ sessionId: session.id, targetDeviceId, clientId: payload.sub }, 'SignalingServer: connection requested');
    metrics.increment('connection_requests_total');
  }

  /**
   * ACCEPT_CONNECTION — host accepts an incoming connection request.
   */
  async _onAcceptConnection(connectionId, msg) {
    const { sessionId } = msg;
    const session = await sessionManager.getSession(sessionId);
    if (!session) return this._sendError(connectionId, 'SESSION_NOT_FOUND', 'Session not found');

    await sessionManager.transition(sessionId, SessionState.CONNECTING);

    // Find client connection
    const clientConnId = this._findConnectionByDeviceId(session.clientId);

    if (clientConnId) {
      const iceServers = authService.generateIceServers(session.hostId);
      this._send(clientConnId, {
        type: 'CONNECTION_ACCEPTED',
        sessionId,
        iceServers,
      });
    }

    logger.info({ sessionId }, 'SignalingServer: connection accepted by host');
    metrics.increment('connections_accepted_total');
  }

  /**
   * REJECT_CONNECTION — host rejects the connection.
   */
  async _onRejectConnection(connectionId, msg) {
    const { sessionId, reason } = msg;
    const session = await sessionManager.getSession(sessionId);
    if (!session) return;

    await sessionManager.terminate(sessionId, reason || 'HOST_REJECTED');

    const clientConnId = this._findConnectionByDeviceId(session.clientId);
    if (clientConnId) {
      this._send(clientConnId, { type: 'CONNECTION_REJECTED', sessionId, reason: reason || 'HOST_REJECTED' });
    }

    logger.info({ sessionId, reason }, 'SignalingServer: connection rejected by host');
    metrics.increment('connections_rejected_total');
  }

  /**
   * ICE_CANDIDATE — forward ICE candidate to the other peer.
   */
  async _onIceCandidate(connectionId, msg) {
    const { sessionId, candidate } = msg;
    const session = await sessionManager.getSession(sessionId);
    if (!session) return;

    const meta = this._connections.get(connectionId);
    const isHost = meta?.deviceId === session.hostId;
    const peerId = isHost ? session.clientId : session.hostId;

    const peerConnId = isHost
      ? this._findConnectionByDeviceId(peerId)
      : this._deviceIndex.get(session.hostId);

    if (peerConnId) {
      this._send(peerConnId, { type: MSG.ICE_CANDIDATE, sessionId, candidate });
    }
  }

  /**
   * SDP_OFFER / SDP_ANSWER — forward SDP between peers.
   */
  async _onSdpForward(connectionId, msg, type) {
    const { sessionId, sdp } = msg;
    const session = await sessionManager.getSession(sessionId);
    if (!session) return;

    const meta = this._connections.get(connectionId);
    const isHost = meta?.deviceId === session.hostId;
    const peerConnId = isHost
      ? this._findConnectionByDeviceId(session.clientId)
      : this._deviceIndex.get(session.hostId);

    if (peerConnId) {
      this._send(peerConnId, { type, sessionId, sdp });
    }

    if (type === MSG.SDP_OFFER) {
      await sessionManager.transition(sessionId, SessionState.CONNECTING).catch(() => {});
    } else if (type === MSG.SDP_ANSWER) {
      await sessionManager.transition(sessionId, SessionState.ACTIVE).catch(() => {});
      metrics.increment('sessions_active_total');
    }
  }

  /**
   * SESSION_STATS — client/host reports bandwidth/latency stats.
   */
  async _onSessionStats(connectionId, msg) {
    const { sessionId, stats } = msg;
    if (sessionId && stats) {
      await sessionManager.touch(sessionId, stats);
      metrics.observe('session_latency_ms', stats.latencyMs || 0);
    }
  }

  /**
   * DISCONNECT — explicit disconnect request.
   */
  async _onDisconnect(connectionId, msg) {
    const { sessionId, reason } = msg;
    if (sessionId) {
      await sessionManager.terminate(sessionId, reason || 'CLIENT_DISCONNECT');
      const session = await sessionManager.getSession(sessionId);
      if (session) {
        const peerId = session.hostId;
        const peerConnId = this._deviceIndex.get(peerId);
        if (peerConnId) {
          this._send(peerConnId, { type: MSG.DISCONNECT, sessionId, reason });
        }
      }
    }
  }

  // ── Send helpers ──────────────────────────────────────────────────────────

  _send(connectionId, data) {
    const meta = this._connections.get(connectionId);
    if (!meta || meta.ws.readyState !== WebSocket.OPEN) return false;
    try {
      meta.ws.send(JSON.stringify(data));
      return true;
    } catch (err) {
      logger.warn({ connectionId, err: err.message }, 'SignalingServer: send failed');
      return false;
    }
  }

  _sendError(connectionId, code, message) {
    this._send(connectionId, { type: MSG.ERROR, code, message });
  }

  // ── Heartbeat loop ────────────────────────────────────────────────────────

  _startHeartbeatLoop() {
    const interval = setInterval(() => {
      for (const [connId, meta] of this._connections) {
        if (!meta.isAlive) {
          logger.warn({ connId }, 'SignalingServer: terminating zombie connection');
          meta.ws.terminate();
          continue;
        }
        meta.isAlive = false;
        if (meta.ws.readyState === WebSocket.OPEN) {
          meta.ws.ping();
        }
      }
    }, config.ws.heartbeatInterval);
    interval.unref?.();
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  _findConnectionByDeviceId(deviceId) {
    if (!deviceId) return null;
    return this._deviceIndex.get(deviceId) || null;
  }

  getStats() {
    return {
      totalConnections: this._connections.size,
      registeredHosts: this._deviceIndex.size,
      activeSessions: sessionManager.getActiveSessions().length,
    };
  }
}

const signalingServer = new SignalingServer();

module.exports = { signalingServer, SignalingServer, MSG };
