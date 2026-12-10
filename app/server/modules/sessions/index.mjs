import { effectiveKnowledgeMounts } from '../knowledge/mounts.mjs';
import { can } from '../hub/policy.mjs';
import { busyError } from "../runtimes/pool.mjs";
import { currentIdentity, runOwner } from "../accounts/context.mjs";
import { UsageService } from "../usage/index.mjs";
import { EventEmitter } from "node:events";
import { listProjectThreads, importLegacyThread, ensureThreadDirectory } from "./history.mjs";
import { AppError, requireId } from "../../../shared/errors.mjs";
import { SESSION_TURN_LIMIT } from "../../../shared/session-events.mjs";
import { MISSING_SESSION_MESSAGE } from '../replication/store.mjs';
import { resumeFailure } from '../replication/loss.mjs';

// 每个会话在内存里最多保留的轮次。快照只发最后 SESSION_TURN_LIMIT 轮；完成的轮次结果已持久化，完整历史在 Codex 原生记录里。
// 多留一些，给追加消息定位较早的目标轮次。
export const SESSION_TURN_MEMORY = 100;

const copyTurn = turn => ({ ...turn, answers: { ...turn.answers }, artifacts: { ...turn.artifacts }, revisions: { ...turn.revisions },
  tools: Object.fromEntries(Object.entries(turn.tools).map(([id, tool]) => [id, { ...tool }])), messages: [...turn.messages] });

export class SessionService extends EventEmitter {
  constructor({ rpc, config, runtime, hub, redact, tools, boundary, beforeTurn, permissionHub, repository, usage = new UsageService({ registry: config.registry, budget: config.budget }), publishInterval = 100 }) {
    super();
    Object.assign(this, { rpc, config, runtime, hub, redact, tools, boundary, beforeTurn, permissionHub, repository, usage, publishInterval });
    this.sessions = new Map();
    this.starting = new Map();
    this.turnUsage = new WeakMap();
    this.timers = new Map();
    // 每个会话尚未推送的回复增量：同一条回复在一个推送周期内合并成一段。
    this.deltas = new Map();
    // 每条回复各自的流式脱敏窗口；不挂在 turn 上，避免未脱敏的尾部进入快照。
    this.streams = new WeakMap();
    this.loading = new Map();
    this.onUsageRecovered = () => this.emit('usageRecovered');
    this.usage.on?.('recovered', this.onUsageRecovered);
    this.onNotification = message => {
      const session = this.sessions.get(message.params?.threadId), ownerId = session?.ownerId;
      if (message.runtimeOwner && message.runtimeOwner !== ownerId) return;
      if (message.runtimeAgent !== undefined && message.runtimeAgent !== session?.agentId) return;
      return ownerId ? runOwner(ownerId, () => this.handleNotification(message)) : this.handleNotification(message);
    };
    rpc.on("notification", this.onNotification);
  }

  // 按调用时的 Agent 取（多 Agent 时随运行环境租约变化）；单 Agent 下与启动时的值相同。
  get options() {
    const agent = this.config.agent;
    return {
      sandbox: agent?.execution.sandbox || "read-only",
      approvalPolicy: agent?.execution.approvalPolicy || "never",
      baseInstructions: agent?.instructions || "",
      ...(this.config.launch.model ? { model: this.config.launch.model } : {}),
      ...(this.config.launch.authMode === "apiKey" ? { modelProvider: "project_api" } : {})
    };
  }
  // run：协作流程的运行会话。原生搜索不经过权限门的工具调用检查，岗位收不住它，运行会话里一律关闭；
  // 岗位要查网页就用 read_webpage 工具（受岗位 tools 与权限门约束）。建会话与恢复会话都按这条。
  userOptions({ run = false } = {}) {
    if (!this.permissionHub) return this.options;
    let web = false;
    if (!run) try { this.permissionHub.checkTool('read_webpage', this.config.agent); web = true; } catch { /* Hub 不可见即禁用原生搜索。 */ }
    return { ...this.options, config: { web_search: web ? this.config.launch.webSearch : 'disabled' } };
  }
  // 协作流程的岗位任务建会话时给 runId 与 tools：会话记下所属运行（不进普通会话列表），模型只看到岗位允许的工具；
  // 运行会话不贡献记忆，一次岗位活的细节不进 Agent 的长期记忆。
  async create({ runId = null, tools = null } = {}) {
    return this.atBoundary(async () => {
      this.config.agent?.assertCurrent();
      this.permissionHub?.checkAgent(this.config.agent);
      const dynamicTools = this.tools?.gate ? this.tools.dynamicTools().filter(tool => !tools || tools.includes(tool.name)) : null;
      const result = await this.rpc.request("thread/start", { ...this.userOptions({ run: Boolean(runId) }), cwd: this.userRuntime().workspaceDir, ...(dynamicTools ? { dynamicTools } : {}) });
      if (this.config.agent) {
        await this.config.agent.bind(result.thread.id, runId ? { runId } : undefined);
        if (this.permissionHub) {
          const visible = new Set(this.permissionHub.visible().filter(r => r.type === 'knowledge').map(r => r.id));
          result.hubKnowledge = effectiveKnowledgeMounts(this.config.agent, this.permissionHub).map(m => m.kbId).filter(id => visible.has(id));
          await this.repository.query('UPDATE agent_data.conversations SET hub_knowledge=$4 WHERE instance_id=$1 AND owner_id=$2 AND id=$3', [result.thread.id, result.hubKnowledge]);
        }
        await this.rpc.request("thread/memoryMode/set", { threadId: result.thread.id, mode: !runId && (this.rpc.multi ? this.config.agent.memory : this.config.memory).contribute ? "enabled" : "disabled" });
      }
      return this.register(result);
    }, { allowBusy: true });
  }

  userRuntime() {
    if (!this.rpc.pool) return this.runtime;
    const runtime = this.rpc.current()?.runtime;
    if (!runtime && this.rpc.isolated) throw busyError();
    return runtime || this.runtime;
  }
  atBoundary(operation, options) {
    const fresh = () => this.permissionHub ? this.permissionHub.withUser(currentIdentity().userId, operation) : operation();
    const run = () => this.boundary ? this.boundary.run(fresh, options) : fresh();
    return this.rpc.pool ? this.rpc.pool.withOwner(currentIdentity().userId, run) : run();
  }

  assertCompatible(threadId, jobHash) { return this.config.agent?.assertCompatible(threadId, jobHash); }
  async prepareInput(threadId, text, jobHash, workflow = null, step = 0) {
    this.permissionHub?.checkAgent(this.config.agent);
    await this.assertCompatible(threadId, jobHash);
    await this.beforeTurn?.();
    if (this.permissionHub) {
      const row = await this.repository.conversation(threadId);
      for (const id of row.hub_knowledge || []) this.permissionHub.checkResource('knowledge', id, 'read');
      const visible = new Set(this.permissionHub.visible().filter(r => r.type === 'knowledge').map(r => r.id));
      const mounted = effectiveKnowledgeMounts(this.config.agent, this.permissionHub).map(m => m.kbId).filter(id => visible.has(id));
      const next = [...new Set([...(row.hub_knowledge || []), ...mounted])];
      if (next.length !== (row.hub_knowledge || []).length)
        await this.repository.query('UPDATE agent_data.conversations SET hub_knowledge=$4 WHERE instance_id=$1 AND owner_id=$2 AND id=$3', [threadId, next]);
    }
    return this.config.agent?.input(text, workflow, step) || [{ type: "text", text, text_elements: [] }];
  }

  register(result, missingTurns = []) {
    const thread = result.thread;
    const session = { ownerId: currentIdentity()?.userId || this.repository?.ownerId, agentId: this.rpc.currentAgentId?.() ?? null, id: thread.id, cwd: thread.cwd || this.runtime.workspaceDir,
      name: thread.name || thread.preview || "新会话", model: result.model,
      modelProvider: result.modelProvider, activeTurnId: null, lastTurnId: null, missingTurns, turns: new Map() };
    this.sessions.set(session.id, session);
    for (const turn of thread.turns || []) this.recordTurn(session.id, turn);
    this.publish(session.id);
    return this.snapshot(session.id);
  }

  async list(keyword = "") {
    if (this.repository) return this.repository.listConversations(keyword);
    const stored = await listProjectThreads(this.rpc.request.bind(this.rpc), this.config.root, keyword, this.runtime.workspaceDir);
    const found = new Map(stored.map(thread => [thread.id, thread]));
    const query = keyword.toLocaleLowerCase();
    for (const session of this.sessions.values()) {
      if (!found.has(session.id) && `${session.id} ${session.name}`.toLocaleLowerCase().includes(query)) {
        found.set(session.id, { id: session.id, name: session.name, cwd: session.cwd });
      }
    }
    return [...found.values()].map(({ id, name, preview, updatedAt, cwd }) => ({ id, name, preview, updatedAt, cwd }));
  }

  async ensure(threadId) {
    // 多 Agent：会话只在它所属 Agent 的运行环境里恢复，调用方持有别的租约时改取该 Agent 的租约后重入。
    if (this.rpc.multi && !await this.rpc.onThread(threadId)) return this.rpc.withThread(threadId, () => this.ensure(threadId));
    if (this.rpc.pool && !this.rpc.current()) return this.rpc.pool.withOwner(currentIdentity().userId, () => this.ensure(threadId));
    requireId(threadId, "会话 ID");
    const selected = await this.repository?.conversation(threadId);
    if (selected?.replica_missing)
      throw new AppError(MISSING_SESSION_MESSAGE, 409, 'REPLICA_MISSING');
    if (this.sessions.has(threadId)) { this.sessions.get(threadId).missingTurns = selected?.missingTurns || []; await this.assertCompatible(threadId); return this.snapshot(threadId); }
    if (!this.loading.has(threadId)) {
      const promise = this.load(threadId).finally(() => this.loading.delete(threadId));
      this.loading.set(threadId, promise);
    }
    return this.loading.get(threadId);
  }

  async load(threadId) {
    const selected = this.repository ? await this.repository.conversation(threadId) :
      (await listProjectThreads(this.rpc.request.bind(this.rpc), this.config.root, "", this.runtime.workspaceDir)).find(thread => thread.id === threadId);
    if (!selected) throw new AppError("未找到本项目的这个会话。", 404, "THREAD_NOT_FOUND");
    if (selected.replica_missing) throw new AppError(MISSING_SESSION_MESSAGE, 409, 'REPLICA_MISSING');
    return this.atBoundary(async () => {
      await this.assertCompatible(threadId);
      const legacyPath = this.tools && !this.repository ? await importLegacyThread(this.config.root, selected) : undefined;
      const cwd = this.rpc.pool ? this.userRuntime().workspaceDir : selected.cwd;
      await ensureThreadDirectory(this.config.root, cwd, this.userRuntime().workspaceDir);
      let result;
      try {
        result = await this.rpc.request("thread/resume", {
          ...this.userOptions({ run: Boolean(selected.run_id) }), threadId, cwd, excludeTurns: false,
          ...(legacyPath ? { path: legacyPath } : {})
        });
      } catch (error) {
        if (resumeFailure(error) && await this.repository?.markReplicaMissingAfterResume?.(threadId))
          throw new AppError(MISSING_SESSION_MESSAGE, 409, 'REPLICA_MISSING');
        throw error;
      }
      if (result.thread.id !== threadId) throw new AppError("历史文件与 Thread id 不一致。", 409);
      return this.register(result, selected.missingTurns || []);
    }, { allowBusy: true });
  }

  getTurn(threadId, turnId) { return this.sessions.get(threadId)?.turns.get(turnId); }
  persistTurn(threadId, turn) { return this.repository?.recordArtifacts(threadId, turn); }

  // 在 RPC 前绑定，覆盖 turn/started、用量通知先于 RPC 响应的情况。
  prepareUsage(threadId, context) { this.starting.set(threadId, context); }
  finishUsageStart(threadId) { this.starting.delete(threadId); }

  recordTurn(threadId, turn) {
    const session = this.sessions.get(threadId);
    if (!session || !turn?.id) return;
    let record = session.turns.get(turn.id);
    if (!record) {
      record = { id: turn.id, status: turn.status || "inProgress", answers: {}, tools: {}, artifacts: {}, revisions: {}, messages: [], error: null };
      const context = this.starting.get(threadId);
      if (context && (!context.turnId || context.turnId === turn.id)) {
        context.turnId = turn.id;
        this.turnUsage.set(record, { model: context.model, taskId: context.taskId });
      }
      session.turns.set(turn.id, record);
      this.forgetOldTurns(session);
    }
    // 早到的 completed 不能被随后到达的 turn/start RPC 响应覆盖成执行中。
    const terminal = ["completed", "failed", "interrupted"].includes(record.status);
    if (!(terminal && turn.status === "inProgress")) record.status = turn.status || record.status;
    if (turn.error) record.error = this.redact(turn.error.message || JSON.stringify(turn.error));
    for (const item of turn.items || []) this.applyItem(record, item);
    if (record.status === "inProgress") session.activeTurnId = record.id;
    else if (session.activeTurnId === record.id) session.activeTurnId = null;
    // 不让旧轮次迟到的完成事件覆盖最新轮次的定位。
    session.lastTurnId = [...session.turns.keys()].at(-1) || null;
    return record;
  }

  // 从最早的轮次开始丢，直到不超过上限；执行中的轮次不丢，工具请求和完成事件还要找它。
  forgetOldTurns(session) {
    for (const [id, turn] of session.turns) {
      if (session.turns.size <= SESSION_TURN_MEMORY) break;
      if (turn.status !== "inProgress" && id !== session.activeTurnId) session.turns.delete(id);
    }
  }

  applyItem(turn, item) {
    if (["dynamicToolCall", "mcpToolCall"].includes(item.type)) {
      const failed = item.status === "failed" || item.success === false || item.result?.isError === true || Boolean(item.error);
      let error = null;
      if (failed) {
        error = item.error?.message;
        try { error ||= JSON.parse(item.contentItems?.find(part => part.type === "inputText")?.text || item.result?.content?.find(part => part.type === "text")?.text || "{}").error; } catch { /* 不向界面打印原始工具输出。 */ }
      }
      turn.tools[item.id] = { name: item.tool, label: this.tools?.label(item.tool) || item.tool, status: failed ? "failed" : item.status,
        error: error ? this.redact(String(error)).slice(0, 300) : null };
      // 只记录工具真实返回的结果，供 workflow 验收使用；不从模型回复中猜测文件或修订。
      if (!failed && item.status === "completed" && ["write_file", "build_prototype", "kb_submit_revision"].includes(item.tool)) {
        try {
          const output = JSON.parse(item.result?.content?.find(part => part.type === "text")?.text || item.contentItems?.find(part => part.type === "inputText")?.text || "null");
          const sources = Array.isArray(item.arguments?.source_versions) ? item.arguments.source_versions.length : 0;
          if (["write_file", "build_prototype"].includes(item.tool) && output?.created === true && output.artifact) turn.artifacts[item.id] = { ...output.artifact, sources };
          if (item.tool === "kb_submit_revision" && output?.effective === true)
            turn.revisions[item.id] = { kbId: output.kbId, slug: output.slug, versionId: output.versionId, effective: true };
        } catch { /* 工具错误不算产物或修订。 */ }
      }
    }
    if (item.type === "agentMessage" && typeof item.text === "string") {
      // 整段文本是权威结果，覆盖增量拼接的内容，并丢弃这条回复的流式窗口。
      turn.answers[item.id] = this.redact(item.text);
      this.streams.get(turn)?.delete(item.id);
    }
    if (item.type === "userMessage" && !turn.messages.some(message => message.id === item.id)) {
      turn.messages.push({ id: item.id, clientId: item.clientId,
        text: this.redact((item.content || []).filter(part => part.type === "text").map(part => part.text).join("\n")) });
    }
  }

  handleNotification(message) {
    const params = message.params || {};
    const threadId = params.threadId;
    if (!this.sessions.has(threadId)) return;
    const turnId = params.turnId || params.turn?.id;
    if (!turnId) return;
    let turn = this.getTurn(threadId, turnId);
    const known = Boolean(turn);
    let rewritten = false;
    if (message.method === "turn/started" || message.method === "turn/completed") {
      turn = this.recordTurn(threadId, params.turn);
    } else {
      turn ||= this.recordTurn(threadId, { id: turnId, status: "inProgress" });
      if (message.method === "item/agentMessage/delta") rewritten = this.appendDelta(threadId, turn, params.itemId, params.delta);
      if (["item/started", "item/completed"].includes(message.method) && params.item) this.applyItem(turn, params.item);
    }
    if (message.method === "thread/tokenUsage/updated") {
      const session = this.sessions.get(threadId);
      const context = this.turnUsage.get(turn);
      const selected = context?.model || session.model || this.config.launch.model || "unknown";
      const model = selected.includes("/") ? selected : `direct/${selected}`;
      // 同步排入写入链；写入失败由预算门禁暂时阻断派发，健康写入后再唤醒队列。
      try {
        void this.usage.recordChat(params, { model, taskId: context?.taskId || null })
          .catch(error => this.emit("usageError", error));
      } catch (error) { this.emit("usageError", error); }
      return;
    }
    if (message.method === "turn/completed") this.flushStreams(turn);
    // 增量只追加一条回复的文字，合并到下一个推送周期；其他状态变化立即推送这一轮。
    if (message.method === "item/agentMessage/delta" && known && !rewritten) this.schedule(threadId);
    else this.publish(threadId, turn);
    if (message.method === "turn/completed") this.emit("turnCompleted", { threadId, turn });
  }

  // 每段增量只脱敏新到的文字，不再对整条回复反复脱敏。放行的文字记为待推送增量；
  // 返回 true 表示回复被整段改写，不能用增量表达，需要推送整轮。
  appendDelta(threadId, turn, itemId, delta) {
    const before = turn.answers[itemId] || "";
    let released;
    if (this.redact.stream) {
      let streams = this.streams.get(turn);
      if (!streams) this.streams.set(turn, streams = new Map());
      if (!streams.has(itemId)) streams.set(itemId, this.redact.stream());
      released = streams.get(itemId).push(delta);
    } else {
      const text = this.redact(before + delta);
      if (!text.startsWith(before)) { turn.answers[itemId] = text; return true; }
      released = text.slice(before.length);
    }
    if (!released) return false;
    turn.answers[itemId] = before + released;
    let pending = this.deltas.get(threadId);
    if (!pending) this.deltas.set(threadId, pending = new Map());
    const key = `${turn.id}\n${itemId}`;
    if (pending.has(key)) pending.get(key).text += released;
    else pending.set(key, { turnId: turn.id, itemId, offset: before.length, text: released });
    return false;
  }

  // 轮次结束时，放行没有等到 item/completed 的回复仍被扣住的尾部。
  flushStreams(turn) {
    for (const [itemId, stream] of this.streams.get(turn) || []) {
      const rest = stream.end();
      if (rest) turn.answers[itemId] = (turn.answers[itemId] || "") + rest;
    }
    this.streams.delete(turn);
  }

  schedule(threadId) {
    if (this.timers.has(threadId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      this.flushDeltas(threadId);
    }, this.publishInterval);
    timer.unref?.();
    this.timers.set(threadId, timer);
  }

  flushDeltas(threadId, exceptTurnId) {
    const pending = this.deltas.get(threadId);
    this.deltas.delete(threadId);
    for (const delta of pending?.values() || []) if (delta.turnId !== exceptTurnId) this.hub.publish("delta", delta, threadId, this.sessions.get(threadId)?.ownerId);
  }

  // 给出 turn 时只推这一轮的完整状态，否则推整个会话。完整状态已含待推送的文字，对应增量不再单独推；
  // 其他轮次的增量先推出，保持发生顺序。
  publish(threadId, turn) {
    clearTimeout(this.timers.get(threadId));
    this.timers.delete(threadId);
    if (!turn) { this.deltas.delete(threadId); return this.hub.publish("session", this.snapshot(threadId), threadId, this.sessions.get(threadId)?.ownerId); }
    this.flushDeltas(threadId, turn.id);
    const session = this.sessions.get(threadId);
    this.hub.publish("turn", { name: session.name, activeTurnId: session.activeTurnId, lastTurnId: session.lastTurnId, missingTurns: session.missingTurns || [], turn: copyTurn(turn) }, threadId, session.ownerId);
  }

  snapshot(threadId) {
    const session = this.sessions.get(threadId);
    if (!session) throw new AppError('会话不存在。', 404);
    if (currentIdentity()) can(currentIdentity(), 'read', { ...session, type: 'personal' });
    return { id: session.id, ...(session.agentId ? { agentId: session.agentId } : {}), name: session.name, model: session.model, modelProvider: session.modelProvider,
      activeTurnId: session.activeTurnId, lastTurnId: session.lastTurnId, missingTurns: session.missingTurns || [],
      turns: [...session.turns.values()].slice(-SESSION_TURN_LIMIT).map(copyTurn) };
  }

  // agentId 只在多 Agent 时给出：一个 Agent 的进程回收只清它自己的会话缓存。
  invalidateOwner(owner, agentId) {
    for (const [id, session] of this.sessions) if (session.ownerId === owner && (agentId === undefined || session.agentId === agentId)) {
      clearTimeout(this.timers.get(id)); this.timers.delete(id); this.deltas.delete(id);
      this.starting.delete(id); this.sessions.delete(id);
    }
  }
  close() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.deltas.clear();
    this.rpc.off("notification", this.onNotification);
    this.usage.off?.('recovered', this.onUsageRecovered);
    this.usage.close?.();
  }
}
