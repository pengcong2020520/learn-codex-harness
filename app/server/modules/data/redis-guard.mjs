import { createHash, randomUUID } from 'node:crypto';

const LIMIT = `
local now, window, token = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3]
local retry = 0
for i, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
  if redis.call('ZCARD', key) >= tonumber(ARGV[i + 3]) then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    retry = math.max(retry, tonumber(oldest[2]) + window - now)
  end
end
if retry > 0 then return {0, retry} end
for _, key in ipairs(KEYS) do
  redis.call('ZADD', key, now, token)
  redis.call('PEXPIRE', key, window)
end
return {1, 0}
`;
const RELEASE = `
for _, key in ipairs(KEYS) do redis.call('ZREM', key, ARGV[1]) end
return 1
`;
const RELEASE_KEY = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

const digestKey = (namespace, value) => `${namespace}:${createHash('sha256').update(String(value)).digest('hex')}`;

// Redis 失联时退回有上限的本机表；只检查当前键和固定数量的旧键，不随总键数线性扫描。
export class RedisGuard {
  constructor({ client = null, now = Date.now, maxEntries = 10000, namespace = 'default' } = {}) {
    Object.assign(this, { client, now, maxEntries, namespace });
    this.limits = new Map(); this.keys = new Map(); this.cache = new Map();
  }
  prune(store, now) {
    let checked = 0;
    for (const [key, value] of store) {
      if (checked++ === 8) break;
      if (value.expiresAt <= now) store.delete(key);
    }
    while (store.size > this.maxEntries) store.delete(store.keys().next().value);
  }
  touch(store, key, value, now) {
    store.delete(key); store.set(key, value); this.prune(store, now);
  }
  available() { return this.client && this.client.isReady !== false; }
  checkLimit(items, windowMs) {
    const now = this.now(), token = randomUUID();
    const keys = items.map(({ key }) => digestKey('agent:limit', `${this.namespace}:${key}`));
    const memory = () => {
      let retryAfterMs = 0;
      const buckets = keys.map(key => {
        const bucket = this.limits.get(key) || { rows: [], expiresAt: 0 };
        bucket.rows = bucket.rows.filter(row => row.time > now - windowMs);
        return bucket;
      });
      for (let i = 0; i < items.length; i++) if (buckets[i].rows.length >= items[i].limit)
        retryAfterMs = Math.max(retryAfterMs, buckets[i].rows[0].time + windowMs - now);
      if (retryAfterMs) return { allowed: false, retryAfterMs };
      keys.forEach((key, i) => { buckets[i].rows.push({ token, time: now }); buckets[i].expiresAt = now + windowMs; this.touch(this.limits, key, buckets[i], now); });
      return { allowed: true, retryAfterMs: 0, release: () => keys.forEach(key => {
        const bucket = this.limits.get(key);
        if (bucket) bucket.rows = bucket.rows.filter(row => row.token !== token);
      }) };
    };
    if (!this.available()) return memory();
    return this.client.eval(LIMIT, { keys, arguments: [String(now), String(windowMs), token, ...items.map(item => String(item.limit))] })
      .then(([allowed, retryAfterMs]) => ({ allowed: Number(allowed) === 1, retryAfterMs: Number(retryAfterMs),
        release: () => this.client.eval(RELEASE, { keys, arguments: [token] }).catch(() => {}) }))
      .catch(memory);
  }
  acquireIdempotencyKey(key, ttlMs) {
    const now = this.now(), redisKey = digestKey('agent:once', `${this.namespace}:${key}`), token = randomUUID();
    const active = this.keys.get(redisKey);
    if (active && active.expiresAt > now) {
      // 断线期间取得的本机键在 Redis 恢复后仍有效；补写剩余 TTL，避免同节点重新取得。
      if (this.available() && !active.synced && !active.syncing) active.syncing = this.client.set(redisKey, active.token, { NX: true, PX: active.expiresAt - now })
        .then(() => {
          active.synced = true;
          if (active.released) return this.client.eval(RELEASE_KEY, { keys: [redisKey], arguments: [active.token] }).catch(() => {});
        }).catch(() => {}).finally(() => { active.syncing = null; });
      if (active.syncing) return active.syncing.then(() => null);
      return null;
    }
    const release = entry => () => {
      entry.released = true;
      if (this.keys.get(redisKey)?.token === entry.token) this.keys.delete(redisKey);
      if (entry.syncing) return entry.syncing;
      if (entry.synced && this.available()) return this.client.eval(RELEASE_KEY, { keys: [redisKey], arguments: [entry.token] }).catch(() => {});
    };
    const memory = () => {
      const existing = this.keys.get(redisKey);
      if (existing && existing.expiresAt > now) return null;
      const entry = { token, expiresAt: now + ttlMs, synced: false };
      this.touch(this.keys, redisKey, entry, now);
      return release(entry);
    };
    if (!this.available()) return memory();
    return this.client.set(redisKey, token, { NX: true, PX: ttlMs })
      .then(result => {
        if (result !== 'OK') return null;
        const entry = { token, expiresAt: now + ttlMs, synced: true };
        this.touch(this.keys, redisKey, entry, now);
        return release(entry);
      })
      .catch(memory);
  }
  getJson(key) {
    const now = this.now(), redisKey = digestKey('agent:cache', `${this.namespace}:${key}`);
    const memory = () => {
      const entry = this.cache.get(redisKey);
      if (!entry || entry.expiresAt <= now) { this.cache.delete(redisKey); return null; }
      return entry.value;
    };
    if (!this.available()) return memory();
    return this.client.get(redisKey).then(value => {
      try { return value == null ? null : JSON.parse(value); } catch { return null; }
    }).catch(memory);
  }
  setJson(key, value, ttlMs) {
    const now = this.now(), redisKey = digestKey('agent:cache', `${this.namespace}:${key}`), encoded = JSON.stringify(value);
    const memory = () => { this.touch(this.cache, redisKey, { value, expiresAt: now + ttlMs }, now); };
    if (!this.available()) return memory();
    return this.client.set(redisKey, encoded, { PX: ttlMs }).catch(memory);
  }
}
