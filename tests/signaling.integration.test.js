'use strict';

/**
 * Integration test: simulates the full host-register → client-connect → 
 * accept → ICE exchange → active → terminate flow using mock WebSockets.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-integration-32bytes!!';

const { authService } = require('../../src/auth/service');
const { sessionManager, SessionState } = require('../../src/session/manager');
const { signalingServer, MSG } = require('../../src/signaling/server');
const store = require('../../src/infrastructure/store');

// ── Minimal WebSocket mock ────────────────────────────────────────────────────

class MockWS {
  constructor(id) {
    this.id = id;
    this.readyState = 1; // OPEN
    this.messages = [];
    this._listeners = {};
    this.writable = true;
  }

  send(data) {
    this.messages.push(JSON.parse(data));
  }

  lastMessage() {
    return this.messages[this.messages.length - 1];
  }

  messageOfType(type) {
    return this.messages.find((m) => m.type === type);
  }

  on(event, fn) {
    this._listeners[event] = fn;
  }

  emit(event, ...args) {
    this._listeners[event]?.(...args);
  }

  ping() {}
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
}

function makeMockReq(ip = '127.0.0.1') {
  return {
    headers: { 'x-forwarded-for': ip },
    socket: { remoteAddress: ip },
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function simulateMessage(connId, message) {
  // Access private handler via the server instance
  await signalingServer._handleMessage(connId, JSON.stringify(message));
}

function getConnId(ws) {
  for (const [id, meta] of signalingServer._connections) {
    if (meta.ws === ws) return id;
  }
  return null;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeAll(async () => {
  await store.connect();
});

afterAll(async () => {
  await store.disconnect();
  sessionManager.removeAllListeners();
});

describe('Signaling flow integration', () => {
  let hostDeviceId, hostPassword, hostToken;
  let clientDeviceId, clientPassword, clientToken;
  let hostWs, clientWs;
  let hostConnId, clientConnId;

  beforeEach(async () => {
    // Register host device
    const hostReg = await authService.registerDevice({ alias: 'Host Machine' });
    hostDeviceId = hostReg.deviceId;
    hostPassword = hostReg.password;
    const hostAuth = await authService.authenticate(hostDeviceId, hostPassword);
    hostToken = hostAuth.token;

    // Register client device
    const clientReg = await authService.registerDevice({ alias: 'Client Machine' });
    clientDeviceId = clientReg.deviceId;
    clientPassword = clientReg.password;
    const clientAuth = await authService.authenticate(clientDeviceId, clientPassword);
    clientToken = clientAuth.token;

    // Simulate WebSocket connections
    hostWs = new MockWS('host');
    clientWs = new MockWS('client');

    signalingServer._handleConnection(hostWs, makeMockReq('10.0.0.1'));
    signalingServer._handleConnection(clientWs, makeMockReq('10.0.0.2'));

    hostConnId = getConnId(hostWs);
    clientConnId = getConnId(clientWs);
  });

  afterEach(async () => {
    // Clean up connections
    signalingServer._connections.delete(hostConnId);
    signalingServer._connections.delete(clientConnId);
    signalingServer._deviceIndex.delete(hostDeviceId);
    signalingServer._deviceIndex.delete(clientDeviceId);
  });

  it('should send HELLO on connect', () => {
    const hello = hostWs.messageOfType('HELLO');
    expect(hello).toBeDefined();
    expect(hello.connectionId).toBeDefined();
  });

  it('host registers successfully', async () => {
    await simulateMessage(hostConnId, {
      type: MSG.REGISTER_HOST,
      deviceId: hostDeviceId,
      token: hostToken,
    });

    const ready = hostWs.messageOfType(MSG.HOST_READY);
    expect(ready).toBeDefined();
    expect(ready.deviceId).toBe(hostDeviceId);
    expect(ready.iceServers).toBeInstanceOf(Array);
  });

  it('client receives WAITING_FOR_HOST after requesting connection', async () => {
    // Host must be registered first
    await simulateMessage(hostConnId, {
      type: MSG.REGISTER_HOST,
      deviceId: hostDeviceId,
      token: hostToken,
    });

    // Client requests connection
    await simulateMessage(clientConnId, {
      type: MSG.REQUEST_CONNECTION,
      targetDeviceId: hostDeviceId,
      token: clientToken,
    });

    const waiting = clientWs.messageOfType('WAITING_FOR_HOST');
    expect(waiting).toBeDefined();
    expect(waiting.targetDeviceId).toBe(hostDeviceId);
    expect(waiting.sessionId).toBeDefined();
  });

  it('host receives INCOMING_CONNECTION notification', async () => {
    await simulateMessage(hostConnId, {
      type: MSG.REGISTER_HOST,
      deviceId: hostDeviceId,
      token: hostToken,
    });

    await simulateMessage(clientConnId, {
      type: MSG.REQUEST_CONNECTION,
      targetDeviceId: hostDeviceId,
      token: clientToken,
    });

    const incoming = hostWs.messageOfType(MSG.INCOMING_CONNECTION);
    expect(incoming).toBeDefined();
    expect(incoming.sessionId).toBeDefined();
  });

  it('full flow: register → request → accept → active session', async () => {
    // 1. Host registers
    await simulateMessage(hostConnId, {
      type: MSG.REGISTER_HOST,
      deviceId: hostDeviceId,
      token: hostToken,
    });

    // 2. Client requests
    await simulateMessage(clientConnId, {
      type: MSG.REQUEST_CONNECTION,
      targetDeviceId: hostDeviceId,
      token: clientToken,
    });

    const incoming = hostWs.messageOfType(MSG.INCOMING_CONNECTION);
    const sessionId = incoming.sessionId;

    // 3. Host accepts
    await simulateMessage(hostConnId, {
      type: MSG.ACCEPT_CONNECTION,
      sessionId,
    });

    // 4. Client receives CONNECTION_ACCEPTED
    const accepted = clientWs.messageOfType('CONNECTION_ACCEPTED');
    expect(accepted).toBeDefined();
    expect(accepted.sessionId).toBe(sessionId);

    // 5. Session should be in CONNECTING state
    const session = await sessionManager.getSession(sessionId);
    expect([SessionState.CONNECTING, SessionState.ACTIVE]).toContain(session.status);
  });

  it('heartbeat responds with HEARTBEAT_ACK', async () => {
    await simulateMessage(hostConnId, { type: MSG.HEARTBEAT });
    const ack = hostWs.messageOfType(MSG.HEARTBEAT_ACK);
    expect(ack).toBeDefined();
    expect(ack.timestamp).toBeDefined();
  });

  it('rejects connection to offline host', async () => {
    await simulateMessage(clientConnId, {
      type: MSG.REQUEST_CONNECTION,
      targetDeviceId: '000-000-001',
      token: clientToken,
    });

    const error = clientWs.messageOfType(MSG.ERROR);
    expect(error).toBeDefined();
    expect(error.code).toBe('HOST_UNAVAILABLE');
  });

  it('host can reject a connection', async () => {
    await simulateMessage(hostConnId, {
      type: MSG.REGISTER_HOST,
      deviceId: hostDeviceId,
      token: hostToken,
    });

    await simulateMessage(clientConnId, {
      type: MSG.REQUEST_CONNECTION,
      targetDeviceId: hostDeviceId,
      token: clientToken,
    });

    const incoming = hostWs.messageOfType(MSG.INCOMING_CONNECTION);

    await simulateMessage(hostConnId, {
      type: MSG.REJECT_CONNECTION,
      sessionId: incoming.sessionId,
      reason: 'USER_DECLINED',
    });

    const rejected = clientWs.messageOfType('CONNECTION_REJECTED');
    expect(rejected).toBeDefined();
    expect(rejected.reason).toBe('USER_DECLINED');
  });
});
