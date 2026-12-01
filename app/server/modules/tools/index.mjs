import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createToolService, readToolSources } from "./loader.mjs";
import { createMcpToolServer } from "./mcp-server.mjs";
import { codexPaths } from "../codex/config.mjs";
import { ExecutionBoundary } from "../agents/boundary.mjs";

export { createToolService, readToolSources } from "./loader.mjs";
export { runWebCommand } from "./web-tools.mjs";

const MCP_NAME = "project_tools";

// 刷新会影响多个 Thread；全项目共用一个更新边界，不在任务中途换工具。
// 多 Agent（agents 多于一个）时每个 Agent 一份按白名单构建的注册表；registry 始终是默认 Agent 的。
export class ToolManager {
  constructor({ config, runtime, log, redact, files, agent, agents = agent ? [agent] : [], gate, knowledge, tasks, skills, media, boundary = new ExecutionBoundary() }) {
    Object.assign(this, { config, runtime, log, redact, files, agent, agents, gate, knowledge, tasks, skills, media, boundary });
    this.configFile = codexPaths(config.root).configFile;
    this.token = randomBytes(32).toString("hex");
    this.status = "loading"; this.error = null;
    Object.assign(boundary, { pending: () => Boolean(this.pending), unavailable: () => this.closed || this.broken,
      refresh: async () => { try { this.scan(); } catch (error) { this.pending = null; this.report(error); } }, apply: () => this.apply() });
  }
  get multi() { return this.agents?.length > 1; }
  idOf(agent) { return agent.definition.agent.id; }
  agentOf(agentId) { return (agentId != null && this.agents.find(agent => this.idOf(agent) === agentId)) || this.agent; }
  registryFor(agentId) { return (agentId != null && this.registries?.get(agentId)) || this.registry; }
  // 当前租约的 Agent；租约之外（广播、轮询）用默认 Agent。
  currentId() { return this.multi ? this.rpc?.currentAgentId?.() ?? null : null; }
  async open() {
    const source = readToolSources(this.config.root);
    this.registry = await this.build(source);
    if (this.multi) {
      this.registries = new Map([[this.idOf(this.agent), this.registry]]);
      for (const agent of this.agents) if (agent !== this.agent) this.registries.set(this.idOf(agent), await this.build(source, agent));
    }
    if (!this.gate) {
      this.server = await createMcpToolServer({ token: this.token, redact: this.redact });
      this.server.registries.set(this.registry.version, this.registry);
      this.config.launch.env = { ...this.config.launch.env, PROJECT_MCP_TOKEN: this.token };
    }
    this.status = "ready";
    return this;
  }
  configuration() { return this.gate ? {} : { [MCP_NAME]: this.connection(this.registry) }; }
  dynamicTools() {
    const id = this.multi ? this.currentId() : null, agent = this.multi ? this.agentOf(id) : this.agent;
    return this.gate ? (this.multi ? this.registryFor(id) : this.registry).specs.filter(spec => { try { this.gate.permissionHub?.checkTool(spec.name, agent); return true; } catch { return false; } }).map(({ name, description, inputSchema }) => ({ type: 'function', name, description, inputSchema })) : undefined;
  }
  async build(source, agent = this.agent) {
    const snapshotDir = fs.mkdtempSync(path.join(this.runtime.runDir, "tools-"));
    return createToolService(this.config.root, { source, snapshotDir, files: this.files, agent, gate: this.gate, knowledge: this.knowledge, tasks: this.tasks, skills: this.skills, media: this.media,
      workspaceDir: this.runtime.workspaceDir, nodeEnv: this.config.launch.env.NODE_ENV || "development" });
  }
  connection(registry) {
    return { url: `${this.server.url}/${registry.version}`, bearer_token_env_var: "PROJECT_MCP_TOKEN",
      required: true, enabled: true, startup_timeout_sec: 15, tool_timeout_sec: registry.specs.some(tool => tool.name === 'check_design') ? 60 : 30, default_tools_approval_mode: "approve" };
  }
  attach({ rpc, isBusy = () => false, hub, owners = () => [] }) {
    Object.assign(this, { rpc, hub, owners });
    this.boundary.isBusy = () => (this.server?.activeCalls || 0) > 0 || isBusy();
    this.timer = setInterval(() => { void this.poll().catch(error => this.report(error)); }, 1000);
    this.timer.unref();
  }
  busy() { return this.boundary.isBusy(); }
  serial(operation) {
    return this.boundary.serial(operation);
  }
  snapshot() {
    let specs = [];
    const id = this.multi ? this.currentId() : null, agent = this.multi ? this.agentOf(id) : this.agent, registry = this.multi ? this.registryFor(id) : this.registry;
    try { specs = registry?.specs || [];
      if (this.gate?.permissionHub?.context.getStore()) specs = specs.filter(spec => { try { this.gate.permissionHub.checkTool(spec.name, agent); return true; } catch { return false; } }); } catch { /* 配置撤销后不展示旧能力；report 仍须可用。 */ }
    return { status: this.status, version: registry?.version, pending: Boolean(this.pending), error: this.error,
      tools: specs.map(tool => ({ name: tool.name, label: tool.title })),
      groups: (registry?.groups || []).map(group => ({ ...group, tools: group.tools.filter(name => specs.some(tool => tool.name === name)) })).filter(group => group.tools.length) };
  }
  publish() {
    const value = this.snapshot(), serialized = JSON.stringify(value);
    if (serialized === this.lastPublished) return;
    this.lastPublished = serialized;
    for (const ownerId of new Set(this.owners?.() || [])) if (ownerId) {
      const hub = this.gate?.permissionHub;
      if (hub) void hub.withUser(ownerId, () => this.hub?.publish('tools', this.snapshot(), null, ownerId)).catch(error => this.log(this.redact(error.message)));
      else this.hub?.publish('tools', value, null, ownerId);
    }
  }
  report(error) {
    const message = this.redact(error.message);
    if (this.error !== message) this.log(`工具更新失败，保留上一版：${message}`);
    this.error = message; this.status = this.broken ? "unavailable" : "degraded"; this.publish();
  }
  scan() {
    // 多 Agent 时某个 Agent 作废只停它自己的会话，工具目录照常为其他 Agent 刷新。
    if (!this.multi) this.agent?.assertCurrent();
    const source = readToolSources(this.config.root);
    if (source.version === this.registry.version) {
      this.pending = null; this.rejected = null;
      if (!this.broken) { this.error = null; this.status = "ready"; }
    } else if (source.version !== this.rejected) { this.pending = source; this.status = "pending"; }
    else this.pending = null;
  }
  async poll() {
    if (this.closed) return;
    return this.serial(async () => {
      if (this.closed) return;
      try { this.scan(); } catch (error) { this.pending = null; this.report(error); return; }
      if (this.pending && !this.busy()) await this.apply();
      this.publish();
    });
  }
  // turn/start 和目录刷新共用短锁，避免检查空闲后另一个窗口启动新轮。
  atBoundary(operation, options) { return this.boundary.run(operation, options); }
  async configure(registry) {
    if (this.gate) return;
    await this.rpc.request("config/value/write", { keyPath: `mcp_servers.${MCP_NAME}`, value: this.connection(registry),
      mergeStrategy: "replace", filePath: this.configFile });
    await this.rpc.request("config/mcpServer/reload");
  }
  async verify(registry = this.registry, threadId, connection = this.rpc) {
    if (connection.pool) {
      for (const entry of connection.pool.entries.values()) if (entry.state === 'ready') await this.verify(registry, threadId, entry.value.rpc);
      return;
    }
    // 全局 inventory 证明发现成功，不冒充正在运行的 turn 的工具快照。
    const data = [], seen = new Set();
    let cursor;
    do {
      const page = await connection.request("mcpServerStatus/list", { detail: "toolsAndAuthOnly", ...(threadId ? { threadId } : {}), ...(cursor ? { cursor } : {}) });
      data.push(...page.data); cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("工具状态分页游标重复。");
      seen.add(cursor);
    } while (cursor);
    if (data.some(item => item.name !== MCP_NAME && Object.keys(item.tools || {}).length)) throw new Error("检测到项目之外的 MCP 工具，已拒绝继续。");
    if (this.gate) {
      if (data.some(item => Object.keys(item.tools || {}).length)) throw new Error('门禁模式不能同时暴露无任务身份的 MCP 工具。');
      return;
    }
    const found = data.find(item => item.name === MCP_NAME);
    const names = Object.values(found?.tools || {}).map(tool => tool.name).sort();
    if (!found || found.toolsError || JSON.stringify(names) !== JSON.stringify(registry.specs.map(tool => tool.name).sort())) throw new Error("Codex 工具发现尚未成功或工具目录不一致。");
    return found;
  }
  async apply() {
    const source = this.pending, previous = this.registry;
    if (!source) return;
    this.status = "loading"; this.publish();
    let candidate, changed = false;
    const candidates = new Map();
    try {
      if (this.multi) {
        // 作废的 Agent 保留旧注册表（它的调用会因作废被拒），不拖累其他 Agent。
        for (const agent of this.agents) {
          try { agent.assertCurrent(); } catch { continue; }
          candidates.set(this.idOf(agent), await this.build(source, agent));
        }
        candidate = candidates.get(this.idOf(this.agent)) || [...candidates.values()][0];
        if (!candidate) throw new Error("所有 Agent 都已作废，请受控重启服务。");
      } else candidate = await this.build(source);
      this.server?.registries.set(candidate.version, candidate);
      changed = true;
      await this.configure(candidate);
      await this.verify(candidate);
      if (this.multi) for (const [id, registry] of candidates) await this.agentOf(id).activate(registry.compatibilityVersion);
      else await this.agent?.activate(candidate.compatibilityVersion);
      if (this.rpc.pool) for (const entry of this.rpc.pool.entries.values()) {
        const registry = this.multi ? candidates.get(entry.agentId) : candidate;
        if (entry.state === 'ready' && registry) await entry.value.agent.activate(registry.compatibilityVersion);
      }
      if (this.multi) this.registries = new Map([...this.registries, ...candidates]);
      this.registry = this.multi ? this.registries.get(this.idOf(this.agent)) : candidate;
      this.pending = null; this.rejected = null; this.error = null; this.status = "ready";
      this.server?.registries.delete(previous.version);
      this.log(`工具目录已更新：${candidate.specs.map(tool => tool.name).join("、")}；后续轮次使用新版本。`);
      this.publish();
    } catch (error) {
      this.rejected = source.version; this.pending = null;
      if (changed) {
        try { await this.configure(previous); await this.verify(previous); }
        catch { this.broken = true; }
      }
      if (candidate) this.server?.registries.delete(candidate.version);
      this.report(error);
    }
  }
  label(name) { return this.registry.label(name); }
  async close() {
    this.closed = true; clearInterval(this.timer);
    await this.boundary.chain.catch(() => {});
    await this.server?.close();
  }
}
