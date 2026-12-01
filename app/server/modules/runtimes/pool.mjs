import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { AppError } from '../../../shared/errors.mjs';
import { signalUserProcess, userEnvironment } from '../codex/launch.mjs';

export const RUNTIME_LIMIT = Number(process.env.AGENT_RUNTIME_LIMIT || 4);
// 单个空闲 App Server 实测约 64 MiB；8 个约 512 MiB，2 GB 单节点仍有余量。
if (!Number.isInteger(RUNTIME_LIMIT) || RUNTIME_LIMIT < 1 || RUNTIME_LIMIT > 8) throw new Error('AGENT_RUNTIME_LIMIT 必须在 1–8 之间。');
// 默认 3：协作流程单游标 + 委派最多同时用到两个 Agent，再留一个给对话。整机上限更低时取整机上限，
// 与原来"整机名额先用完"的实际效果相同；显式配置不能超过整机上限。
export const USER_RUNTIME_LIMIT = process.env.AGENT_USER_RUNTIME_LIMIT ? Number(process.env.AGENT_USER_RUNTIME_LIMIT) : Math.min(3, RUNTIME_LIMIT);
if (!Number.isInteger(USER_RUNTIME_LIMIT) || USER_RUNTIME_LIMIT < 1 || USER_RUNTIME_LIMIT > RUNTIME_LIMIT)
  throw new Error(`AGENT_USER_RUNTIME_LIMIT 必须在 1–${RUNTIME_LIMIT} 之间（不超过 AGENT_RUNTIME_LIMIT）。`);
export const IDLE_MS = 10 * 60 * 1000;
export const START_TIMEOUT_MS = 30 * 1000;
export const CLOSE_TIMEOUT_MS = 10 * 1000;
export const busyError = () => Object.assign(new AppError('用户运行环境繁忙，请稍后重试。', 503, 'RUNTIME_BUSY'), { retryAfter: 10 });
// 单 Agent 部署不带 agentId，键仍是用户 id，分片迁移与副本按用户取条目的旧路径不变。
export const runtimeKey = (owner, agentId = null) => agentId == null ? owner : `${owner}/${agentId}`;

// admission 只保护名额与租约；启动在锁外进行，不阻塞其他用户。
export class RuntimePool extends EventEmitter {
  constructor({ create, isBusy = async () => false, assertEnabled = async () => {}, onLost = async () => {}, onRemoved = () => {}, shouldRestart = async () => false, now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout, log = console.warn, signalProcess = signalUserProcess }) {
    super();
    Object.assign(this, { create, isBusy, assertEnabled, onLost, onRemoved, shouldRestart, now, setTimer, clearTimer, log, signalProcess });
    this.closingValues = new WeakMap();
    this.entries = new Map(); this.context = new AsyncLocalStorage(); this.chain = Promise.resolve(); this.disabled = new Set(); this.blocked = new Set();
  }
  serial(operation) {
    const next = this.chain.catch(() => {}).then(operation); this.chain = next; return next;
  }
  // 不给 agentId 时取该用户当前租约（任一 Agent）；给出时只认这个"用户 × Agent"。
  current(owner, agentId) {
    const entry = this.context.getStore();
    if (!entry || entry.owner !== owner || entry.state !== 'ready') return null;
    return agentId === undefined || entry.key === runtimeKey(owner, agentId) ? entry.value : null;
  }
  entriesOf(owner) { return [...this.entries.values()].filter(entry => entry.owner === owner); }
  async evictIdle(candidates) {
    for (const candidate of candidates.sort((a, b) => a.lastUsed - b.lastUsed)) {
      if (await this.idle(candidate)) { await this.remove(candidate); return true; }
    }
    return false;
  }
  async idle(entry) {
    if (entry.state !== 'ready' || entry.refs) return false;
    try { return !await this.isBusy(entry.owner, entry.agentId); }
    catch (error) {
      this.log(`运行环境 ${entry.key} 忙碌查询失败，本轮跳过回收：${error.message}`);
      return false;
    }
  }
  closeValue(value) {
    if (this.closingValues.has(value)) return this.closingValues.get(value);
    const closing = (async () => {
      let timer;
      try {
        const timeout = new Promise(resolve => { timer = this.setTimer(() => resolve(true), CLOSE_TIMEOUT_MS); });
        // close 抛错也应强杀；所有入口共享同一次清理和超时。
        const stopped = Promise.resolve().then(() => value.close()).then(() => false, error => {
          this.log(`运行环境关闭失败：${error.message}`); return true;
        });
        if (await Promise.race([stopped, timeout])) {
          const child = value.rpc.child;
          if (child?.pid && child.exitCode == null && child.signalCode == null) {
            if (value.runtime?.isolated) await this.signalProcess(child.pid, 'SIGKILL', {
              ...value.runtime, env: userEnvironment(value.rpc.launch?.env || {}, value.runtime.codexHome),
            });
            else child.kill('SIGKILL');
          }
        }
        const child = value.rpc?.child;
        if (child?.pid && child.exitCode == null && child.signalCode == null) {
          await new Promise(resolve => child.once('exit', resolve));
        }
      } finally { this.clearTimer(timer); }
    })();
    this.closingValues.set(value, closing);
    return closing;
  }
  // 已在该用户某个 Agent 的租约里就沿用它（"当前 Agent"由租约决定）；否则取默认 Agent。单 Agent 部署默认为 null。
  withOwner(owner, operation) {
    const nested = this.context.getStore();
    return this.withRuntime(owner, nested?.owner === owner ? nested.agentId : this.defaultAgentId ?? null, operation);
  }
  // agentId 为空表示单 Agent 部署；多 Agent 时每个"用户 × Agent"一个进程，系统账号仍按用户。
  async withRuntime(owner, agentId, operation) {
    if (!owner) throw new Error('运行环境缺少可信 owner。');
    const key = runtimeKey(owner, agentId);
    if (this.blocked.has(owner)) throw busyError();
    const nested = this.context.getStore();
    if (nested?.key === key && nested.state === 'ready' && !this.disabled.has(owner) && !this.closed)
      return operation(nested.value);
    const entry = await this.serial(async () => {
      if (this.blocked.has(owner)) throw busyError();
      if (this.closed) throw new AppError('运行环境池已关闭。', 503);
      if (this.disabled.has(owner)) throw new AppError('账号已禁用。', 403, 'ACCOUNT_DISABLED');
      await this.assertEnabled(owner);
      let entry = this.entries.get(key);
      if (entry?.state === 'closing') throw busyError();
      if (entry?.state === 'ready' && !entry.refs && await this.shouldRestart(owner, entry.value, agentId)) { await this.remove(entry); entry = null; }
      if (!entry) {
        // 先在该用户自己的进程里腾位置，再按整机上限回收全局最久未用的空闲进程。
        if (this.entriesOf(owner).length >= USER_RUNTIME_LIMIT && !await this.evictIdle(this.entriesOf(owner))) throw busyError();
        if (this.entries.size >= RUNTIME_LIMIT && !await this.evictIdle([...this.entries.values()])) throw busyError();
        entry = { owner, agentId, key, refs: 0, lastUsed: this.now(), state: 'starting', controller: new AbortController() };
        this.entries.set(key, entry);
        entry.ready = this.start(entry);
        entry.ready.catch(() => {});
      }
      entry.refs++; entry.lastUsed = this.now();
      return entry;
    });
    try {
      const value = await entry.ready;
      if (entry.state !== 'ready') throw busyError();
      return await this.context.run(entry, () => operation(value));
    } finally {
      entry.refs--; entry.lastUsed = this.now();
      if (this.sweeping && entry.state === 'ready') {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(() => { void this.sweep().catch(error => this.emit('error', error)); }, IDLE_MS);
        entry.idleTimer.unref();
      }
    }
  }
  async start(entry) {
    let timer;
    // create 必须响应 signal，且在 publish 前检查 abort；晚到的进程也必须关闭。
    const creating = Promise.resolve().then(() => this.create(entry.owner, entry.controller.signal, entry.agentId));
    entry.creating = creating;
    const aborted = new Promise((_, reject) => {
      entry.controller.signal.addEventListener('abort', () => reject(entry.controller.signal.reason), { once: true });
      timer = this.setTimer(() => entry.controller.abort(new AppError('用户运行环境启动超时。', 503, 'RUNTIME_START_TIMEOUT')), START_TIMEOUT_MS);
    });
    try {
      const value = await Promise.race([creating, aborted]);
      entry.controller.signal.throwIfAborted();
      entry.value = value;
      value.rpc.on('fatal', error => { void this.crash(entry, error).catch(error => this.emit('error', error)); });
      if (value.rpc.failure) throw value.rpc.failure;
      entry.state = 'ready';
      return value;
    } catch (error) {
      entry.state = 'closing';
      entry.controller.abort(error);
      // 请求在期限到达时失败；尚未完成的清理仍占名额，绝不能短暂超过上限。
      entry.cleanup = creating.then(value => this.closeValue(value), () => {});
      void entry.cleanup.then(() => {
        if (!entry.removing && this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      }).catch(error => this.emit('error', error));
      throw error;
    } finally { this.clearTimer(timer); }
  }
  async remove(entry, error) {
    if (entry.removing) return entry.removing;
    entry.state = 'closing';
    clearTimeout(entry.idleTimer);
    entry.controller.abort(error || new Error('运行环境已回收。'));
    entry.removing = (async () => {
      // 先停止进程与工具；确认任务状态后才释放名额，防止迟到通知与新进程交叉。
      if (entry.value) await this.closeValue(entry.value);
      else await entry.creating?.then(value => this.closeValue(value), () => {});
      if (error) await this.onLost(entry.owner, error, entry.agentId);
      await this.onRemoved(entry.owner, entry.agentId);
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    })();
    return entry.removing;
  }
  crash(entry, error) { return this.serial(() => this.entries.get(entry.key) === entry ? this.remove(entry, error) : undefined); }
  disable(owner) {
    this.disabled.add(owner);
    const entries = this.entriesOf(owner);
    // 不等待 admission：立即中止该用户全部 Agent 的启动与进程；持久化在串行链上收尾。
    for (const entry of entries) {
      entry.controller.abort(new Error('账号已禁用，执行结果待核对。'));
      if (entry.value) void this.closeValue(entry.value).catch(error => this.emit('error', error));
    }
    return this.serial(async () => {
      if (!entries.length) return this.onLost(owner, new Error('账号已禁用。'));
      for (const entry of entries) await this.remove(entry, new Error('账号已禁用，执行结果待核对。'));
      // 多 Agent：此刻不在池里的 Agent 也属于这个用户，一并交给恢复流程，不等下次派发。
      if (this.defaultAgentId != null) await this.onLost(owner, new Error('账号已禁用。'));
    });
  }
  sweep() {
    return this.serial(async () => {
      for (const entry of this.entries.values()) {
        if (this.now() - entry.lastUsed >= IDLE_MS && await this.idle(entry)) await this.remove(entry);
      }
    });
  }
  startSweeper() {
    this.sweeping = true;
    this.timer = setInterval(() => { void this.sweep().catch(error => this.emit('error', error)); }, IDLE_MS);
    this.timer.unref();
  }
  close() {
    this.closed = true; clearInterval(this.timer);
    for (const entry of this.entries.values()) {
      entry.controller.abort(new Error('服务正在关闭。'));
      if (entry.value) void this.closeValue(entry.value).catch(error => this.emit('error', error));
    }
    return this.serial(async () => { for (const entry of this.entries.values()) await this.remove(entry); });
  }
}
