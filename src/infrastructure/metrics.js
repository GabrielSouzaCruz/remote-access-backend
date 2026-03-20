'use strict';

const logger = require('./logger');

/**
 * Lightweight in-memory metrics system.
 * Exposes a /metrics endpoint compatible with Prometheus text format.
 */
class MetricsCollector {
  constructor() {
    this._counters = new Map();
    this._gauges = new Map();
    this._histograms = new Map();
    this._startTime = Date.now();
  }

  // ── Counters ────────────────────────────────────────────────────────────────

  increment(name, labels = {}, value = 1) {
    const key = this._key(name, labels);
    this._counters.set(key, (this._counters.get(key) || 0) + value);
  }

  // ── Gauges ──────────────────────────────────────────────────────────────────

  set(name, value, labels = {}) {
    const key = this._key(name, labels);
    this._gauges.set(key, value);
  }

  gauge(name, labels = {}) {
    return this._gauges.get(this._key(name, labels)) || 0;
  }

  // ── Histograms (simplified — tracks sum + count + buckets) ──────────────────

  observe(name, value, labels = {}) {
    const key = this._key(name, labels);
    if (!this._histograms.has(key)) {
      this._histograms.set(key, { sum: 0, count: 0, min: Infinity, max: -Infinity });
    }
    const h = this._histograms.get(key);
    h.sum += value;
    h.count += 1;
    if (value < h.min) h.min = value;
    if (value > h.max) h.max = value;
  }

  // ── Prometheus text format export ───────────────────────────────────────────

  export() {
    const lines = [];
    const uptime = (Date.now() - this._startTime) / 1000;

    lines.push('# HELP process_uptime_seconds Process uptime in seconds');
    lines.push('# TYPE process_uptime_seconds gauge');
    lines.push(`process_uptime_seconds ${uptime.toFixed(2)}`);
    lines.push('');

    for (const [key, value] of this._counters) {
      const { name, labelStr } = this._parseKey(key);
      lines.push(`# TYPE ${name} counter`);
      lines.push(`${name}${labelStr} ${value}`);
    }

    for (const [key, value] of this._gauges) {
      const { name, labelStr } = this._parseKey(key);
      lines.push(`# TYPE ${name} gauge`);
      lines.push(`${name}${labelStr} ${value}`);
    }

    for (const [key, h] of this._histograms) {
      const { name, labelStr } = this._parseKey(key);
      const avg = h.count > 0 ? (h.sum / h.count).toFixed(4) : 0;
      lines.push(`# TYPE ${name} summary`);
      lines.push(`${name}_sum${labelStr} ${h.sum.toFixed(4)}`);
      lines.push(`${name}_count${labelStr} ${h.count}`);
      lines.push(`${name}_avg${labelStr} ${avg}`);
      lines.push(`${name}_min${labelStr} ${h.min === Infinity ? 0 : h.min.toFixed(4)}`);
      lines.push(`${name}_max${labelStr} ${h.max === -Infinity ? 0 : h.max.toFixed(4)}`);
    }

    return lines.join('\n');
  }

  summary() {
    return {
      uptime_seconds: ((Date.now() - this._startTime) / 1000).toFixed(1),
      connections: {
        ws_active: this.gauge('ws_connections_active'),
        relay_active: this.gauge('relay_connections_active'),
      },
      sessions: {
        active: this.gauge('sessions_active'),
        total: this._counters.get('sessions_created_total||') || 0,
      },
      auth: {
        success: this._counters.get('auth_success_total||') || 0,
        failure: this._counters.get('auth_failure_total||') || 0,
      },
    };
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  _key(name, labels) {
    const labelStr = Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}="${v}"`)
      .join(',');
    return `${name}||${labelStr}`;
  }

  _parseKey(key) {
    const [name, labelStr] = key.split('||');
    const formattedLabel = labelStr ? `{${labelStr}}` : '';
    return { name, labelStr: formattedLabel };
  }
}

const metrics = new MetricsCollector();

module.exports = metrics;
