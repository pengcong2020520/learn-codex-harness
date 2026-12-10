import { createClient } from "redis";
import { boundedMs } from "./database.mjs";
// Same-host default 2s; a cross-region node gets a wider value from deploy/remote-env.mjs.
export const redisTimeout = (env = process.env) => boundedMs(env, "AGENT_REDIS_TIMEOUT_MS", 2000, 1000, 30000);

// Redis contains only wake-up IDs. PostgreSQL owns ordering, payload and claims.
// A lost/duplicate Redis entry is harmless: the outbox republishes until claimed.
export class RedisQueue {
  constructor(url, instanceId, jobs, { timeout = redisTimeout(), pollInterval = 200, maxPollInterval = pollInterval === 200 ? 2000 : pollInterval,
    wakeChannel = `agent:${instanceId}:wake` } = {}) {
    if (!url) throw new Error("缺少 REDIS_URL；不会回退为进程内生产队列。");
    this.timeout = timeout;
    this.client = createClient({
      url,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: timeout,
        reconnectStrategy: (retries) => Math.min(200 + retries * 200, 2000),
      },
    });
    this.client.on("error", () => {
      this.healthy = false;
    });
    this.commands = this.client.withCommandOptions({ timeout });
    this.key = `agent:${instanceId}:ready`;
    this.wakeChannel = wakeChannel;
    this.jobs = jobs;
    this.healthy = false;
    this.pollInterval = pollInterval;
    this.maxPollInterval = Math.max(pollInterval, maxPollInterval);
    this.nextDelay = pollInterval / 2;
  }
  async open() {
    try {
      await Promise.race([
        this.client.connect(),
        new Promise((_, reject) => {
          this.openTimer = setTimeout(() => reject(new Error("timeout")), this.timeout + 1000);
        }),
      ]);
    } catch {
      this.client.destroy();
      throw new Error("无法连接 Redis；请检查 REDIS_URL 和服务状态。");
    } finally {
      clearTimeout(this.openTimer);
    }
  }
  start(deliver, onFatal) {
    this.deliver = deliver;
    this.onFatal = onFatal;
    this.started = true;
    if (this.client.isOpen) {
      this.subscriber = this.client.duplicate();
      this.subscriber.on('error', () => { this.healthy = false; });
      this.subscription = this.subscriber.connect().then(() => this.subscriber.subscribe(this.wakeChannel, () => this.wake()))
        .catch(() => { this.healthy = false; });
    }
    void this.tick();
  }
  scheduleNext() {
    if (!this.started || this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.tick(); }, this.nextDelay);
    this.timer.unref();
  }
  wake(threadId) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.nextDelay = this.pollInterval;
    if (this.running) this.wakePending = true;
    else if (this.started) {
      this.timer = setTimeout(() => { void this.tick(); }, 0);
      this.timer.unref();
    }
    if (threadId && this.client.isReady) return this.commands.publish(this.wakeChannel, threadId).catch(() => { this.healthy = false; });
  }
  tick() {
    if (this.closed || this.running) return this.running;
    clearTimeout(this.timer);
    this.running = this.poll()
      .then(work => { this.nextDelay = work ? this.pollInterval : Math.min(this.maxPollInterval, this.nextDelay * 2); })
      .catch((error) => this.onFatal(error))
      .finally(() => {
        this.running = null;
        if (this.wakePending) { this.wakePending = false; this.nextDelay = this.pollInterval; this.wake(); }
        else this.scheduleNext();
      });
    return this.running;
  }
  async poll() {
    const rows = await this.jobs.deliveries(); // Database failure stops execution, Redis failure only delays dispatch.
    for (const row of rows) {
      try {
        await this.commands.sAdd(this.key, row.thread_id);
      } catch {
        this.healthy = false;
        return false;
      }
      await this.jobs.delivered(row);
    }
    let ids;
    try {
      ids = await this.commands.sPop(this.key, 50);
      this.healthy = true;
    } catch {
      this.healthy = false;
      return false;
    }
    const popped = Array.isArray(ids) ? ids : ids ? [ids] : [];
    for (const id of popped)
      this.deliver(id);
    return rows.length > 0 || popped.length > 0;
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    // Destroy first so a disconnected command cannot indefinitely hold shutdown.
    if (this.subscriber?.isOpen) this.subscriber.destroy();
    if (this.client.isOpen) this.client.destroy();
    await this.subscription;
    await this.running;
  }
}
