'use strict';

const net = require('net');
const dgram = require('dgram');
const { v4: uuidv4 } = require('uuid');
const config = require('../../config');
const logger = require('../infrastructure/logger');
const metrics = require('../infrastructure/metrics');

// ── Buffer pool for zero-copy forwarding ──────────────────────────────────────

class BufferPool {
  constructor(size = 65536, poolSize = 64) {
    this._pool = Array.from({ length: poolSize }, () => Buffer.allocUnsafe(size));
    this._size = size;
  }

  acquire() {
    return this._pool.pop() || Buffer.allocUnsafe(this._size);
  }

  release(buf) {
    if (this._pool.length < 128) {
      this._pool.push(buf);
    }
  }
}

const pool = new BufferPool();

// ── Relay Session ─────────────────────────────────────────────────────────────

class RelaySession {
  constructor(sessionId) {
    this.sessionId = sessionId;
    this.peers = new Map(); // peerId → { socket, address? (UDP) }
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.byteForwarded = 0;
    this.packetCount = 0;
  }

  addPeer(peerId, socket, address = null) {
    this.peers.set(peerId, { socket, address });
    logger.info({ sessionId: this.sessionId, peerId, peerCount: this.peers.size }, 'RelaySession: peer joined');
  }

  removePeer(peerId) {
    this.peers.delete(peerId);
    logger.info({ sessionId: this.sessionId, peerId }, 'RelaySession: peer left');
  }

  forward(fromPeerId, data) {
    const size = data.length;
    this.lastActivity = Date.now();
    this.byteForwarded += size;
    this.packetCount += 1;

    for (const [peerId, peer] of this.peers) {
      if (peerId === fromPeerId) continue;
      try {
        if (peer.socket.writable) {
          peer.socket.write(data);
          metrics.increment('relay_bytes_forwarded_total', {}, size);
        }
      } catch (err) {
        logger.warn({ sessionId: this.sessionId, peerId, err: err.message }, 'RelaySession: forward error');
      }
    }
  }

  forwardUdp(fromPeerId, server, data) {
    this.lastActivity = Date.now();
    this.byteForwarded += data.length;
    this.packetCount += 1;

    for (const [peerId, peer] of this.peers) {
      if (peerId === fromPeerId || !peer.address) continue;
      server.send(data, peer.address.port, peer.address.address);
      metrics.increment('relay_bytes_forwarded_total', {}, data.length);
    }
  }

  get peerCount() {
    return this.peers.size;
  }

  isIdle(maxIdleMs) {
    return Date.now() - this.lastActivity > maxIdleMs;
  }
}

// ── TCP Relay Server ──────────────────────────────────────────────────────────

class TcpRelayServer {
  constructor() {
    this._server = null;
    /** @type {Map<string, RelaySession>} sessionId → session */
    this._sessions = new Map();
  }

  listen(port) {
    this._server = net.createServer((socket) => this._handleSocket(socket));

    this._server.on('error', (err) => {
      logger.error({ err }, 'TcpRelayServer: server error');
    });

    this._server.listen(port, () => {
      logger.info({ port }, 'TcpRelayServer: listening');
    });

    this._startCleanupLoop();
    return this;
  }

  _handleSocket(socket) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.setTimeout(120000);

    let peerId = null;
    let sessionId = null;
    let handshakeComplete = false;
    let headerBuf = Buffer.alloc(0);

    metrics.increment('relay_tcp_connections_total');
    metrics.set('relay_connections_active', this._activePeers());

    socket.on('data', (chunk) => {
      if (!handshakeComplete) {
        headerBuf = Buffer.concat([headerBuf, chunk]);

        // Handshake protocol: JSON header terminated by \n
        const nlIdx = headerBuf.indexOf(0x0a); // '\n'
        if (nlIdx === -1) return;

        let header;
        try {
          header = JSON.parse(headerBuf.slice(0, nlIdx).toString('utf8'));
        } catch {
          socket.destroy(new Error('Invalid relay handshake'));
          return;
        }

        sessionId = header.sessionId;
        peerId = header.peerId || uuidv4();

        if (!sessionId) {
          socket.destroy(new Error('Missing sessionId in handshake'));
          return;
        }

        if (!this._sessions.has(sessionId)) {
          this._sessions.set(sessionId, new RelaySession(sessionId));
        }

        const session = this._sessions.get(sessionId);
        if (session.peerCount >= 2) {
          socket.write(JSON.stringify({ ok: false, reason: 'SESSION_FULL' }) + '\n');
          socket.destroy();
          return;
        }

        session.addPeer(peerId, socket);
        handshakeComplete = true;

        // Send ACK
        socket.write(JSON.stringify({ ok: true, peerId, sessionId }) + '\n');

        // Notify the other peer (if present)
        if (session.peerCount === 2) {
          for (const [pid, peer] of session.peers) {
            if (pid !== peerId) {
              try {
                peer.socket.write(JSON.stringify({ type: 'PEER_JOINED', peerId }) + '\n');
              } catch (_) {}
            }
          }
        }

        // Any remaining data after handshake
        const remaining = headerBuf.slice(nlIdx + 1);
        if (remaining.length > 0) {
          session.forward(peerId, remaining);
        }

        headerBuf = null;
        return;
      }

      // Normal forwarding
      const session = this._sessions.get(sessionId);
      if (session) {
        session.forward(peerId, chunk);
      }
    });

    socket.on('close', () => {
      if (sessionId && peerId) {
        const session = this._sessions.get(sessionId);
        if (session) {
          session.removePeer(peerId);
          // Notify remaining peer
          for (const [, peer] of session.peers) {
            try {
              peer.socket.write(JSON.stringify({ type: 'PEER_LEFT', peerId }) + '\n');
            } catch (_) {}
          }
          if (session.peerCount === 0) {
            this._sessions.delete(sessionId);
          }
        }
      }
      metrics.set('relay_connections_active', this._activePeers());
    });

    socket.on('error', (err) => {
      logger.warn({ sessionId, peerId, err: err.message }, 'TcpRelayServer: socket error');
    });

    socket.on('timeout', () => {
      logger.warn({ sessionId, peerId }, 'TcpRelayServer: socket timeout');
      socket.destroy();
    });
  }

  _activePeers() {
    let count = 0;
    for (const s of this._sessions.values()) count += s.peerCount;
    return count;
  }

  _startCleanupLoop() {
    const interval = setInterval(() => {
      for (const [sid, session] of this._sessions) {
        if (session.isIdle(config.relay.sessionTimeout)) {
          logger.info({ sessionId: sid }, 'TcpRelayServer: evicting idle session');
          for (const [, peer] of session.peers) {
            peer.socket.destroy();
          }
          this._sessions.delete(sid);
        }
      }
    }, 60_000);
    interval.unref?.();
  }

  getStats() {
    return {
      sessions: this._sessions.size,
      peers: this._activePeers(),
    };
  }

  close() {
    this._server?.close();
  }
}

// ── UDP Relay Server ──────────────────────────────────────────────────────────

class UdpRelayServer {
  constructor() {
    this._server = null;
    /** @type {Map<string, RelaySession>} */
    this._sessions = new Map();
    /** @type {Map<string, {sessionId: string, peerId: string}>} "ip:port" → session info */
    this._peerIndex = new Map();
  }

  listen(port) {
    this._server = dgram.createSocket('udp4');

    this._server.on('message', (msg, rinfo) => this._handleMessage(msg, rinfo));
    this._server.on('error', (err) => logger.error({ err }, 'UdpRelayServer: error'));
    this._server.on('listening', () => logger.info({ port }, 'UdpRelayServer: listening'));

    this._server.bind(port);
    return this;
  }

  _handleMessage(msg, rinfo) {
    const peerKey = `${rinfo.address}:${rinfo.port}`;

    // Check if it's a JOIN packet
    if (msg.length > 1 && msg[0] === 0x01) {
      // JOIN: 0x01 + JSON payload
      try {
        const header = JSON.parse(msg.slice(1).toString('utf8'));
        const { sessionId, peerId } = header;

        if (!sessionId) return;

        if (!this._sessions.has(sessionId)) {
          this._sessions.set(sessionId, new RelaySession(sessionId));
        }

        const session = this._sessions.get(sessionId);
        const resolvedPeerId = peerId || uuidv4();
        session.addPeer(resolvedPeerId, this._server, { address: rinfo.address, port: rinfo.port });
        this._peerIndex.set(peerKey, { sessionId, peerId: resolvedPeerId });

        // ACK
        const ack = Buffer.from('\x02' + JSON.stringify({ ok: true, peerId: resolvedPeerId }));
        this._server.send(ack, rinfo.port, rinfo.address);
      } catch (err) {
        logger.warn({ err: err.message }, 'UdpRelayServer: bad JOIN packet');
      }
      return;
    }

    // DATA packet — forward to peer
    const info = this._peerIndex.get(peerKey);
    if (!info) return;

    const session = this._sessions.get(info.sessionId);
    if (session) {
      session.forwardUdp(info.peerId, this._server, msg);
    }
  }

  close() {
    this._server?.close();
  }
}

const tcpRelayServer = new TcpRelayServer();
const udpRelayServer = new UdpRelayServer();

module.exports = { tcpRelayServer, udpRelayServer, TcpRelayServer, UdpRelayServer, RelaySession };
