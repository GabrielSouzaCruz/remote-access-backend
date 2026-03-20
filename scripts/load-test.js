#!/usr/bin/env node
/**
 * load-test.js
 * Simula N hosts registrando + M clientes tentando conectar simultaneamente.
 * 
 * Uso: node scripts/load-test.js [hosts=50] [clients=100] [duration=30]
 */

'use strict';

const http = require('http');

const HOSTS = parseInt(process.argv[2], 10) || 50;
const CLIENTS = parseInt(process.argv[3], 10) || 100;
const DURATION_S = parseInt(process.argv[4], 10) || 30;
const API_BASE = process.env.API_URL || 'http://localhost:3000';
const WS_URL = process.env.WS_URL || 'ws://localhost:3000/signal';

// Stats
const stats = {
  registered: 0,
  connected: 0,
  errors: 0,
  latencies: [],
  startTime: Date.now(),
};

function apiPost(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const url = new URL(API_BASE + path);
    const req = http.request(
      { hostname: url.hostname, port: url.port || 3000, path: url.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try { resolve(JSON.parse(buf)); } catch { reject(new Error('Parse error')); }
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function registerAndGetToken() {
  const reg = await apiPost('/auth/register', {});
  const auth = await apiPost('/auth/authenticate', { deviceId: reg.deviceId, password: reg.temporaryPassword });
  return { deviceId: reg.deviceId, token: auth.token };
}

function connectWs(token, deviceId, role, targetDeviceId = null) {
  return new Promise((resolve, reject) => {
    // Use built-in WebSocket if available (Node 22+), else skip
    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch {
      // WebSocket not available globally in this Node version without ws package
      resolve({ skip: true });
      return;
    }

    const t0 = Date.now();

    ws.onopen = () => {
      stats.connected++;
      if (role === 'host') {
        ws.send(JSON.stringify({ type: 'REGISTER_HOST', deviceId, token }));
      } else {
        setTimeout(() => {
          ws.send(JSON.stringify({ type: 'REQUEST_CONNECTION', targetDeviceId, token }));
        }, 200);
      }
    };

    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'HOST_READY' || msg.type === 'WAITING_FOR_HOST') {
        stats.latencies.push(Date.now() - t0);
        resolve(ws);
      }
    };

    ws.onerror = (err) => { stats.errors++; reject(err); };
    setTimeout(() => { ws.close(); }, DURATION_S * 1000);
  });
}

function printStats() {
  const elapsed = ((Date.now() - stats.startTime) / 1000).toFixed(1);
  const avgLatency = stats.latencies.length
    ? (stats.latencies.reduce((a, b) => a + b, 0) / stats.latencies.length).toFixed(0)
    : 'N/A';
  const maxLatency = stats.latencies.length ? Math.max(...stats.latencies) : 'N/A';

  console.log('\n' + '═'.repeat(50));
  console.log('  LOAD TEST RESULTS');
  console.log('═'.repeat(50));
  console.log(`  Duration      : ${elapsed}s`);
  console.log(`  Hosts planned : ${HOSTS}`);
  console.log(`  Clients planned: ${CLIENTS}`);
  console.log(`  Registered    : ${stats.registered}`);
  console.log(`  WS Connected  : ${stats.connected}`);
  console.log(`  Errors        : ${stats.errors}`);
  console.log(`  Avg latency   : ${avgLatency}ms`);
  console.log(`  Max latency   : ${maxLatency}ms`);
  console.log('═'.repeat(50) + '\n');
}

async function run() {
  console.log(`\n🚀 Load test: ${HOSTS} hosts + ${CLIENTS} clients — ${DURATION_S}s\n`);

  // Phase 1: register all devices
  console.log('Phase 1: Registering devices...');
  const hostPromises = Array.from({ length: HOSTS }, () =>
    registerAndGetToken().then((r) => { stats.registered++; return r; }).catch(() => { stats.errors++; return null; })
  );
  const hosts = (await Promise.all(hostPromises)).filter(Boolean);
  console.log(`  ✅ ${hosts.length} hosts registered`);

  const clientPromises = Array.from({ length: CLIENTS }, () =>
    registerAndGetToken().then((r) => { stats.registered++; return r; }).catch(() => { stats.errors++; return null; })
  );
  const clients = (await Promise.all(clientPromises)).filter(Boolean);
  console.log(`  ✅ ${clients.length} clients registered`);

  // Phase 2: connect WebSockets
  console.log('\nPhase 2: Connecting WebSockets...');
  const wsConnections = [];

  await Promise.allSettled([
    ...hosts.map((h) => connectWs(h.token, h.deviceId, 'host').then((ws) => wsConnections.push(ws))),
    ...clients.map((c, i) => {
      const target = hosts[i % hosts.length]?.deviceId;
      return target ? connectWs(c.token, c.deviceId, 'client', target).then((ws) => wsConnections.push(ws)) : Promise.resolve();
    }),
  ]);

  console.log(`  ✅ ${stats.connected} WebSocket connections established`);

  // Wait for session duration
  console.log(`\nPhase 3: Holding connections for ${DURATION_S}s...`);
  await new Promise((r) => setTimeout(r, DURATION_S * 1000));

  printStats();
}

run().catch((err) => {
  console.error('Load test failed:', err.message);
  printStats();
  process.exit(1);
});
