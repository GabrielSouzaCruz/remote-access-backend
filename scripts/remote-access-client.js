/**
 * remote-access-client.js
 * 
 * Exemplo de SDK de cliente para o backend de acesso remoto.
 * Demonstra como conectar um HOST e um CLIENTE ao servidor de sinalização.
 * 
 * Uso:
 *   HOST:   node remote-access-client.js host
 *   CLIENT: node remote-access-client.js client <DEVICE_ID_DO_HOST>
 */

'use strict';

const WebSocket = require('ws');

const SERVER_URL = process.env.SERVER_URL || 'ws://localhost:3000/signal';
const API_URL = process.env.API_URL || 'http://localhost:3000';

// ── Utilidades HTTP ───────────────────────────────────────────────────────────

async function apiPost(path, body) {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(`API error ${res.status}: ${err.message || JSON.stringify(err)}`);
  }
  return res.json();
}

// ── Classe base de peer ───────────────────────────────────────────────────────

class RemoteAccessPeer extends require('events') {
  constructor(token) {
    super();
    this.token = token;
    this.ws = null;
    this._reconnectDelay = 1000;
    this._pingInterval = null;
  }

  connect() {
    console.log(`[WS] Connecting to ${SERVER_URL}...`);
    this.ws = new WebSocket(SERVER_URL);

    this.ws.on('open', () => {
      console.log('[WS] Connection established');
      this._reconnectDelay = 1000;
      this._startPing();
      this.emit('open');
    });

    this.ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        this._onMessage(msg);
      } catch (err) {
        console.error('[WS] Parse error:', err.message);
      }
    });

    this.ws.on('close', (code, reason) => {
      console.warn(`[WS] Disconnected (${code}): ${reason}`);
      this._stopPing();
      this.emit('disconnect', { code, reason: reason?.toString() });
      this._scheduleReconnect();
    });

    this.ws.on('error', (err) => {
      console.error('[WS] Error:', err.message);
    });
  }

  send(data) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  _onMessage(msg) {
    // Override in subclasses
  }

  _startPing() {
    this._pingInterval = setInterval(() => {
      this.send({ type: 'HEARTBEAT' });
    }, 25_000);
  }

  _stopPing() {
    clearInterval(this._pingInterval);
  }

  _scheduleReconnect() {
    setTimeout(() => {
      console.log(`[WS] Reconnecting in ${this._reconnectDelay}ms...`);
      this._reconnectDelay = Math.min(this._reconnectDelay * 2, 30_000);
      this.connect();
    }, this._reconnectDelay);
  }
}

// ── Host peer ─────────────────────────────────────────────────────────────────

class HostPeer extends RemoteAccessPeer {
  constructor(token, deviceId) {
    super(token);
    this.deviceId = deviceId;
    this.activeSessions = new Map();
  }

  connect() {
    super.connect();

    this.on('open', () => {
      // Register as host after WebSocket opens
      this.send({
        type: 'REGISTER_HOST',
        deviceId: this.deviceId,
        token: this.token,
      });
    });
  }

  _onMessage(msg) {
    console.log(`[HOST] ← ${msg.type}`, msg.sessionId || '');

    switch (msg.type) {
      case 'HOST_READY':
        console.log(`[HOST] ✅ Registered as ${msg.deviceId}`);
        console.log(`[HOST] ICE servers:`, msg.iceServers.map(s => s.urls));
        this.iceServers = msg.iceServers;
        this.emit('ready', { deviceId: msg.deviceId, iceServers: msg.iceServers });
        break;

      case 'INCOMING_CONNECTION':
        console.log(`[HOST] 📞 Incoming connection request — session ${msg.sessionId}`);
        console.log(`[HOST]    From client: ${msg.clientId} (${msg.clientMeta?.ip})`);

        // Auto-accept for demo purposes
        // In production: show UI prompt to the user
        this._acceptConnection(msg.sessionId);
        break;

      case 'ICE_CANDIDATE':
        console.log(`[HOST] 🧊 ICE candidate for session ${msg.sessionId}`);
        // Forward to WebRTC peer connection
        this.emit('iceCandidate', { sessionId: msg.sessionId, candidate: msg.candidate });
        break;

      case 'SDP_OFFER':
        console.log(`[HOST] 📡 SDP offer for session ${msg.sessionId}`);
        // In production: feed into RTCPeerConnection.setRemoteDescription()
        this.emit('sdpOffer', { sessionId: msg.sessionId, sdp: msg.sdp });
        // Demo: send fake SDP answer
        setTimeout(() => {
          this.send({
            type: 'SDP_ANSWER',
            sessionId: msg.sessionId,
            sdp: { type: 'answer', sdp: 'v=0\r\n[DEMO ANSWER SDP]' },
          });
        }, 100);
        break;

      case 'DISCONNECT':
        console.log(`[HOST] 🔴 Session ${msg.sessionId} ended: ${msg.reason}`);
        this.activeSessions.delete(msg.sessionId);
        this.emit('sessionEnded', { sessionId: msg.sessionId, reason: msg.reason });
        break;

      case 'HEARTBEAT_ACK':
        break; // silent

      case 'ERROR':
        console.error(`[HOST] ⚠️ Error ${msg.code}: ${msg.message}`);
        this.emit('error', msg);
        break;

      default:
        console.log('[HOST] Unknown message type:', msg.type);
    }
  }

  _acceptConnection(sessionId) {
    this.activeSessions.set(sessionId, { state: 'ACCEPTING' });
    this.send({ type: 'ACCEPT_CONNECTION', sessionId });
    console.log(`[HOST] ✅ Accepted session ${sessionId}`);
  }

  rejectConnection(sessionId, reason = 'USER_DECLINED') {
    this.send({ type: 'REJECT_CONNECTION', sessionId, reason });
    console.log(`[HOST] ❌ Rejected session ${sessionId}`);
  }

  sendIceCandidate(sessionId, candidate) {
    this.send({ type: 'ICE_CANDIDATE', sessionId, candidate });
  }

  disconnect(sessionId) {
    this.send({ type: 'DISCONNECT', sessionId, reason: 'HOST_CLOSED' });
    this.activeSessions.delete(sessionId);
  }
}

// ── Client peer ───────────────────────────────────────────────────────────────

class ClientPeer extends RemoteAccessPeer {
  constructor(token, deviceId) {
    super(token);
    this.deviceId = deviceId;
    this.currentSession = null;
  }

  requestConnection(targetDeviceId) {
    console.log(`[CLIENT] 📡 Requesting connection to ${targetDeviceId}...`);
    this.send({
      type: 'REQUEST_CONNECTION',
      targetDeviceId,
      token: this.token,
    });
  }

  _onMessage(msg) {
    console.log(`[CLIENT] ← ${msg.type}`, msg.sessionId || '');

    switch (msg.type) {
      case 'HELLO':
        console.log(`[CLIENT] Connected (connection ID: ${msg.connectionId})`);
        break;

      case 'WAITING_FOR_HOST':
        console.log(`[CLIENT] ⏳ Waiting for host to accept — session ${msg.sessionId}`);
        this.currentSession = { id: msg.sessionId, state: 'WAITING' };
        this.emit('waiting', msg);
        break;

      case 'CONNECTION_ACCEPTED':
        console.log(`[CLIENT] ✅ Host accepted — session ${msg.sessionId}`);
        this.currentSession = { id: msg.sessionId, state: 'CONNECTING', iceServers: msg.iceServers };
        this.emit('accepted', { sessionId: msg.sessionId, iceServers: msg.iceServers });
        // In production: start WebRTC negotiation here
        this._startNegotiation(msg.sessionId);
        break;

      case 'CONNECTION_REJECTED':
        console.log(`[CLIENT] ❌ Connection rejected: ${msg.reason}`);
        this.currentSession = null;
        this.emit('rejected', { sessionId: msg.sessionId, reason: msg.reason });
        break;

      case 'ICE_CANDIDATE':
        console.log(`[CLIENT] 🧊 ICE candidate received`);
        this.emit('iceCandidate', { sessionId: msg.sessionId, candidate: msg.candidate });
        break;

      case 'SDP_ANSWER':
        console.log(`[CLIENT] 📡 SDP answer received`);
        this.emit('sdpAnswer', { sessionId: msg.sessionId, sdp: msg.sdp });
        break;

      case 'DISCONNECT':
        console.log(`[CLIENT] 🔴 Session ended: ${msg.reason}`);
        this.currentSession = null;
        this.emit('sessionEnded', { sessionId: msg.sessionId, reason: msg.reason });
        break;

      case 'HEARTBEAT_ACK':
        break;

      case 'ERROR':
        console.error(`[CLIENT] ⚠️ Error ${msg.code}: ${msg.message}`);
        this.emit('error', msg);
        break;

      default:
        console.log('[CLIENT] Unknown message type:', msg.type);
    }
  }

  _startNegotiation(sessionId) {
    console.log(`[CLIENT] 🤝 Starting WebRTC negotiation for session ${sessionId}`);
    // Demo: send fake SDP offer
    setTimeout(() => {
      this.send({
        type: 'SDP_OFFER',
        sessionId,
        sdp: { type: 'offer', sdp: 'v=0\r\n[DEMO OFFER SDP]' },
      });
      console.log(`[CLIENT] 📤 SDP offer sent`);

      // Report stats periodically (demo)
      const statsInterval = setInterval(() => {
        if (!this.currentSession) { clearInterval(statsInterval); return; }
        this.send({
          type: 'SESSION_STATS',
          sessionId,
          stats: { bytesSent: 1024, bytesReceived: 2048, latencyMs: 25 + Math.random() * 10 },
        });
      }, 5000);
    }, 200);
  }

  sendIceCandidate(sessionId, candidate) {
    this.send({ type: 'ICE_CANDIDATE', sessionId, candidate });
  }

  disconnect() {
    if (this.currentSession) {
      this.send({ type: 'DISCONNECT', sessionId: this.currentSession.id, reason: 'CLIENT_CLOSED' });
      this.currentSession = null;
    }
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const mode = process.argv[2]; // 'host' | 'client'
  const targetId = process.argv[3]; // for client mode

  if (!mode) {
    console.log('Usage:');
    console.log('  HOST:   node remote-access-client.js host');
    console.log('  CLIENT: node remote-access-client.js client <HOST_DEVICE_ID>');
    process.exit(1);
  }

  console.log(`\n${'='.repeat(55)}`);
  console.log(`  Remote Access Backend — ${mode.toUpperCase()} Demo`);
  console.log(`${'='.repeat(55)}\n`);

  if (mode === 'host') {
    // --- HOST mode ---
    console.log('[SETUP] Registering new device...');
    const { deviceId, temporaryPassword } = await apiPost('/auth/register', { alias: 'Demo Host' });
    console.log(`[SETUP] Device registered:`);
    console.log(`        ID:       ${deviceId}`);
    console.log(`        Password: ${temporaryPassword}\n`);

    const { token } = await apiPost('/auth/authenticate', { deviceId, password: temporaryPassword });
    console.log('[SETUP] Token obtained ✅\n');

    const host = new HostPeer(token, deviceId);
    host.on('ready', () => {
      console.log('\n[HOST] 🟢 Ready to receive connections.');
      console.log(`[HOST] Share this Device ID with the client: ${deviceId}\n`);
    });
    host.connect();

  } else if (mode === 'client') {
    if (!targetId) {
      console.error('ERROR: Provide the host Device ID as argument.');
      process.exit(1);
    }

    console.log('[SETUP] Registering client device...');
    const { deviceId, temporaryPassword } = await apiPost('/auth/register', { alias: 'Demo Client' });
    const { token } = await apiPost('/auth/authenticate', { deviceId, password: temporaryPassword });
    console.log(`[SETUP] Client device: ${deviceId} ✅\n`);

    const client = new ClientPeer(token, deviceId);

    client.on('open', () => {
      setTimeout(() => {
        client.requestConnection(targetId);
      }, 500);
    });

    client.on('accepted', ({ sessionId }) => {
      console.log(`\n[CLIENT] 🟢 SESSION ACTIVE: ${sessionId}`);
      console.log('[CLIENT] Screen capture and input streaming would begin here.\n');

      // Demo: disconnect after 15 seconds
      setTimeout(() => {
        console.log('[CLIENT] Demo complete — disconnecting...');
        client.disconnect();
        process.exit(0);
      }, 15_000);
    });

    client.connect();

  } else {
    console.error(`Unknown mode: ${mode}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
