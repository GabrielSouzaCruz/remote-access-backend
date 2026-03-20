'use strict';

const config = require('../../config');
const logger = require('./logger');

/**
 * Abstraction over Redis (production) with an in-memory Map fallback (dev/test).
 * Exposes a minimal get/set/del/exists/keys/expire interface.
 */
class Store {
  constructor() {
    this._client = null;
    this._memory = new Map();
    this._ttls = new Map();
    this._useRedis = false;
  }

  async connect() {
    if (config.env === 'test') {
      logger.info('Store: using in-memory store (test mode)');
      this._startTTLCleaner();
      return;
    }

    try {
      const Redis = require('ioredis');
      this._client = new Redis({
        host: config.redis.host,
        port: config.redis.port,
        password: config.redis.password || undefined,
        db: config.redis.db,
        keyPrefix: config.redis.keyPrefix,
        lazyConnect: true,
        maxRetriesPerRequest: 3,
        enableReadyCheck: true,
      });

      await this._client.connect();
      this._useRedis = true;
      logger.info({ host: config.redis.host, port: config.redis.port }, 'Store: connected to Redis');
    } catch (err) {
      logger.warn({ err: err.message }, 'Store: Redis unavailable, falling back to in-memory store');
      this._client = null;
      this._useRedis = false;
      this._startTTLCleaner();
    }
  }

  async get(key) {
    if (this._useRedis) {
      const val = await this._client.get(key);
      return val ? JSON.parse(val) : null;
    }
    this._evictExpired(key);
    const val = this._memory.get(key);
    return val !== undefined ? JSON.parse(val) : null;
  }

  async set(key, value, ttlSeconds = null) {
    const serialized = JSON.stringify(value);
    if (this._useRedis) {
      if (ttlSeconds) {
        await this._client.setex(key, ttlSeconds, serialized);
      } else {
        await this._client.set(key, serialized);
      }
      return;
    }
    this._memory.set(key, serialized);
    if (ttlSeconds) {
      this._ttls.set(key, Date.now() + ttlSeconds * 1000);
    }
  }

  async del(...keys) {
    if (this._useRedis) return this._client.del(...keys);
    keys.forEach((k) => { this._memory.delete(k); this._ttls.delete(k); });
  }

  async exists(key) {
    if (this._useRedis) return (await this._client.exists(key)) === 1;
    this._evictExpired(key);
    return this._memory.has(key);
  }

  async keys(pattern) {
    if (this._useRedis) return this._client.keys(pattern);
    const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
    return [...this._memory.keys()].filter((k) => regex.test(k));
  }

  async expire(key, ttlSeconds) {
    if (this._useRedis) return this._client.expire(key, ttlSeconds);
    if (this._memory.has(key)) {
      this._ttls.set(key, Date.now() + ttlSeconds * 1000);
    }
  }

  async hset(key, field, value) {
    const hash = (await this.get(key)) || {};
    hash[field] = value;
    await this.set(key, hash);
  }

  async hget(key, field) {
    const hash = (await this.get(key)) || {};
    return hash[field] ?? null;
  }

  async hgetall(key) {
    return (await this.get(key)) || null;
  }

  async hdel(key, field) {
    const hash = (await this.get(key)) || {};
    delete hash[field];
    await this.set(key, hash);
  }

  async disconnect() {
    if (this._useRedis && this._client) {
      await this._client.quit();
      logger.info('Store: Redis connection closed');
    }
    if (this._cleaner) clearInterval(this._cleaner);
  }

  // ── Private ─────────────────────────────────────────────────────────────────

  _evictExpired(key) {
    const ttl = this._ttls.get(key);
    if (ttl && Date.now() > ttl) {
      this._memory.delete(key);
      this._ttls.delete(key);
    }
  }

  _startTTLCleaner() {
    this._cleaner = setInterval(() => {
      const now = Date.now();
      for (const [key, expiry] of this._ttls) {
        if (now > expiry) {
          this._memory.delete(key);
          this._ttls.delete(key);
        }
      }
    }, 10_000);
    this._cleaner.unref?.();
  }
}

const store = new Store();

module.exports = store;
