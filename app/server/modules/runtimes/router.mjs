import { can } from '../hub/policy.mjs';
import { EventEmitter } from 'node:events';
import { currentIdentity, requireIdentity, runOwner } from '../accounts/context.mjs';
import { busyError, runtimeKey } from './pool.mjs';
import { AppError } from '../../../shared/errors.mjs';

export function assertToolOwner(connectionOwner, task, session, agentId = null) {
  if (!task || task.userId !== connectionOwner || session?.ownerId !== connectionOwner)
    throw new AppError('工具回调的连接用户与任务 owner 不一致。', 403, 'RUNTIME_OWNER_MISMATCH');
  if ((session.agentId ?? null) !== agentId)
    throw new AppError('工具回调的运行环境与会话所属 Agent 不一致。', 403, 'RUNTIME_AGENT_MISMATCH');
}
// 保留既有 RPC 接口，身份只能来自认证上下文或持久化记录；没有默认 admin 回退。
// 多 Agent 时（multi）运行环境按"用户 × Agent"取；会话所属 Agent 只来自持久化的会话记录。
export class RuntimeRouter extends EventEmitter {
  constructor(pool, { isolated = false, defaultAgentId = null } = {}) {
    super(); this.pool = pool; this.isolated = isolated;
    this.multi = defaultAgentId != null; this.defaultAgentId = defaultAgentId; pool.defaultAgentId = defaultAgentId;
  }
  current() { return this.pool.current(requireIdentity().userId); }
  currentAgentId() {
    const entry = this.pool.context.getStore();
    return entry && entry.owner === currentIdentity()?.userId ? entry.agentId ?? null : null;
  }
  withOwner(owner, operation) { return runOwner(owner, () => this.pool.withOwner(owner, operation)); }
  withAgent(owner, agentId, operation) { return runOwner(owner, () => this.pool.withRuntime(owner, this.multi ? agentId ?? this.defaultAgentId : null, operation)); }
  // 旧会话（agent_id 为空）归家园主人，即默认 Agent；无效或不存在的 id 交给后续原有校验报错。
  async agentOf(threadId) {
    if (!this.multi || typeof threadId !== 'string' || !threadId || !this.conversationOf) return this.defaultAgentId;
    try { return (await this.conversationOf(threadId)).agent_id || this.defaultAgentId; }
    catch (error) { if (error.status === 404) return this.defaultAgentId; throw error; }
  }
  // 当前租约已是该会话所属 Agent 的运行环境；没有会话 id 时沿用当前租约（由调用方的原有校验处理）。
  async onThread(threadId) {
    if (threadId === undefined) return true;
    const current = this.currentAgentId();
    return current !== null && current === await this.agentOf(threadId);
  }
  async withThread(threadId, operation, owner = requireIdentity().userId) {
    if (!this.multi) return this.withOwner(owner, operation);
    return this.withAgent(owner, await runOwner(owner, () => this.agentOf(threadId)), operation);
  }
  async request(method, params, { onSent } = {}) {
    this.generation?.assert();
    const owner = requireIdentity().userId;
    if (params?.threadId && this.ownerOf) {
      const recorded = await this.ownerOf(params.threadId);
      can({ id: owner }, 'use', { type: 'personal', owner_id: recorded });
    }
    // 带 threadId 的请求一定发往该会话 Agent 的进程，不论调用方当前持有哪个租约。
    const agentId = this.multi && params?.threadId ? await this.agentOf(params.threadId) : undefined;
    const send = value => {
      if (value.rpc.closing) throw busyError();
      // 只有原生连接实际写出请求才标记 sent；owner 校验、租约和 closing 都是发送前检查。
      return value.rpc.request(method, params, { onSent });
    };
    return agentId === undefined ? this.pool.withOwner(owner, send) : this.pool.withRuntime(owner, agentId, send);
  }
  attach(value, owner, agentId = null) {
    value.rpc.on('notification', message => {
      if (this.accepting === false) return;
      try { this.generation?.assert(); } catch { return; }
      if (value.rpc.closing || this.pool.entries.get(runtimeKey(owner, agentId))?.state !== 'ready') return;
      const thread = message.params?.threadId;
      // thread/start 的早到通知没有会话记录，SessionService 原本也会忽略。
      const session = thread && this.sessions?.sessions.get(thread);
      if (session && (session.ownerId !== owner || (session.agentId ?? null) !== agentId)) return;
      runOwner(owner, () => this.emit('notification', { ...message, runtimeOwner: owner, ...(agentId == null ? {} : { runtimeAgent: agentId }) }));
    });
  }
  // view：可选的视图函数，由装配处设置（协作流程的岗位任务里把 Agent 换成岗位视图）；返回 null 表示不换。
  agent(base) {
    const router = this;
    return new Proxy(base, { get(target, key) {
      const owner = currentIdentity()?.userId;
      const current = owner && router.pool.current(owner)?.agent;
      if (!current && router.isolated) throw busyError();
      const agent = router.view?.(current || target) || current || target;
      const value = Reflect.get(agent, key);
      return typeof value === 'function' ? value.bind(agent) : value;
    } });
  }
  close() { return this.pool.close(); }
}
