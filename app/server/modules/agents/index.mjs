import { readAsUser } from '../runtimes/user-files.mjs';
import { validateUi } from './ui.mjs';
import fs from "node:fs";
import { validateEffort } from "../gateway/router.mjs";
import { readCompatibility } from "./upgrade.mjs";
import { selectAgentFile } from "./selection.mjs";
import { CONTRACTS, digest, modelContract, knowledgeModeContract, compatibleRecordedV2 } from "./contracts.mjs";
import { resourcePath, covers, validateKnowledgeBindings, scopedPath } from "../data/paths.mjs";
export { resourcePath } from "../data/paths.mjs";
import path from "node:path";
import { loadRole } from "../role/index.mjs";
import { validateDefinition } from "./schema.mjs";
import { roleProblems, skillProblems } from "./ontology.mjs";
import { defineWorkflows, describe } from "../workflows/index.mjs";
import { readJson, writeJson } from "../storage/index.mjs";
import { AppError } from "../../../shared/errors.mjs";
import { FileStamps } from '../data/file-stamps.mjs';

export { digest } from "./contracts.mjs";
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
const freeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };

// 受信 Agent 包只同步约定目录下的文本资源；脚本与二进制不进入运行时，Hub 上传白名单独立维护。
export function skillFiles(directory) {
  const files = [];
  const directories = new Set(["references", "themes", "schemas", "examples", "resources"]);
  const allowed = name => name === "SKILL.md" || /^(?:NOTICE\.md|LICENSE(?:-[a-zA-Z0-9-]+)?\.txt)$/.test(name)
    || /^references\/.+\.(md|txt)$/.test(name) || /^themes\/.+\.md$/.test(name)
    || /^(schemas|examples|resources)\/.+\.json$/.test(name);
  const walk = relative => {
    for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      // 按码点排序：Skill 指纹不能随系统语言环境变化。
      if (entry.name.startsWith(".")) continue;
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Skill 不能包含符号链接：${name}`);
      if (entry.isDirectory() && directories.has(name.split("/")[0])) { walk(name); continue; }
      if (!entry.isFile() || !allowed(name))
        throw new Error(`Skill 只能包含 SKILL.md、根目录 NOTICE.md/LICENSE*.txt、references/ 下的 .md/.txt、themes/ 下的 .md，以及 schemas/examples/resources 下的 .json：${name}`);
      const info = fs.lstatSync(path.join(directory, name));
      if (info.nlink !== 1) throw new Error(`Skill 不能包含硬链接：${name}`);
      if (info.size > 128 * 1024) throw new Error(`Skill 文件超过 128 KiB：${name}`);
      files.push(name);
    }
  };
  walk("");
  if (files.length > 50) throw new Error("Skill 文件过多。");
  return files;
}
const skillDigest = (directory, files) => digest(files.map(name => [name, digest(fs.readFileSync(path.join(directory, name)))]));

function trustedFile(file, root, boundary = root, expectedRoot = fs.realpathSync(root)) {
  if (!inside(root, file) || !inside(boundary, root)) throw new Error("角色路径必须位于 Agent 配置目录内。");
  let current = boundary;
  for (const part of ["", ...path.relative(boundary, file).split(path.sep)]) {
    current = part ? path.join(current, part) : current;
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error("Agent 配置资源不能使用符号链接。");
  }
  if (fs.realpathSync(root) !== expectedRoot || !inside(expectedRoot, fs.realpathSync(file)))
    throw new Error("Agent 配置资源已离开受信目录。");
  return file;
}

// 只装配定义、策略与版本；不持有 RPC、HTTP、消息队列或模型循环。
export class AgentDefinition {
  // pathPrefix 只给多 Agent 的非默认 Agent：资料源、产物与工作流写入范围都放在用户工作区的 agents/<id>/ 下。
  constructor(root, file = selectAgentFile(root), { pathPrefix = null } = {}) {
    this.root = root; this.file = path.resolve(file);
    this.revocation = new AbortController();
    const directory = path.dirname(this.file);
    this.agentBoundary = inside(path.resolve(root), directory) ? path.resolve(root) : directory;
    this.agentRealDirectory = fs.realpathSync(directory);
    this.agentAncestors = [this.agentBoundary];
    let ancestor = this.agentBoundary;
    for (const part of path.relative(this.agentBoundary, directory).split(path.sep).filter(Boolean)) {
      ancestor = path.join(ancestor, part); this.agentAncestors.push(ancestor);
    }
    if (fs.lstatSync(this.file).size > 1024 * 1024) throw new Error("Agent 定义超过 1 MiB。");
    this.raw = fs.readFileSync(trustedFile(this.file, directory, this.agentBoundary, this.agentRealDirectory), "utf8");
    const definition = validateDefinition(JSON.parse(this.raw));
    this.definition = freeze(definition);
    const { agent, bindings } = definition;
    const ontology = definition.schemaVersion === "1.3";
    if (!ontology && ["identity", "exits", "delegates"].some(field => Object.hasOwn(agent, field)))
      throw new Error("identity、exits、delegates 需要 schemaVersion 1.3。");
    if (agent.delegates?.includes(agent.id)) throw new Error("delegates 不能包含 Agent 自己的 id。");
    Object.defineProperties(this, {
      identity: { value: agent.identity || null, enumerable: true },
      exits: { value: freeze({ chat: agent.exits?.chat !== false, post: agent.exits?.post !== false }), enumerable: true },
      delegates: { value: freeze([...(agent.delegates || [])]), enumerable: true }
    });
    validateKnowledgeBindings(bindings.knowledgeBases);
    const mounted = new Set();
    for (const mount of agent.knowledge || []) {
      if (!Object.hasOwn(bindings.knowledgeBases || {}, mount.kbId) || mounted.has(mount.kbId) || !mount.actions.includes('read')) throw new Error('知识库绑定缺失、重复或没有 read 权限。');
      mounted.add(mount.kbId);
    }
    this.roleFile = trustedFile(path.resolve(directory, agent.instructions), directory, this.agentBoundary, this.agentRealDirectory);
    this.workspacePath = path.resolve(directory, bindings.workspaceDir);
    validateUi(directory, agent.ui, this.workspacePath);
    // 角色与 Skill 是受信配置，不能放在用户和模型可写的工作区里。
    if (inside(this.workspacePath, this.roleFile)) throw new Error("角色文件不能放在工作区里。");
    this.role = loadRole(this.roleFile);
    if (ontology) {
      const problems = roleProblems(this.role);
      if (problems.length) throw new Error(`角色文件未通过本体检查：${problems.join("；")}`);
    }
    // 1.2 起 Skill 放在 Agent 包里（相对 agent.json），启动时同步到 CODEX_HOME；1.1 及以前仍相对工作区。
    const packaged = ["1.2", "1.3"].includes(definition.schemaVersion);
    this.execution = Object.hasOwn(bindings.executions, agent.executionRef) ? bindings.executions[agent.executionRef] : null;
    if (!this.execution) throw new Error(`缺少执行策略：${agent.executionRef}`);
    this.pathPrefix = pathPrefix;
    const scoped = value => this.scope(value);
    this.warnings = []; this.skills = []; this.sources = [];
    for (const binding of agent.dataBindings) {
      const source = Object.hasOwn(bindings.sources, binding.sourceRef) ? bindings.sources[binding.sourceRef] : null;
      if (!source) {
        if (binding.required) throw new Error(`缺少必需资料源：${binding.sourceRef}`);
        this.warnings.push(`可选资料源不可用：${binding.sourceRef}`); continue;
      }
      const locator = scoped(source.root);
      if (!binding.methods.includes("files") || !binding.actions.length) throw new Error(`资料源缺少可执行的文件方法或动作：${binding.sourceRef}`);
      if (source.readOnly && binding.actions.includes("create")) throw new Error("只读资料源不能声明 create 权限。");
      this.sources.push({ id: binding.sourceRef, locator, actions: binding.actions, revision: source.revision || "content-sha256", readOnly: source.readOnly === true });
    }
    if (new Set(this.sources.map(source => source.id)).size !== this.sources.length) throw new Error("资料源不能重复绑定。");
    this.outputs = pathPrefix ? freeze({ ...agent.outputs, directory: scoped(agent.outputs.directory) }) : agent.outputs;
    resourcePath(this.outputs.directory);
    if (!this.outputs.formats.length) throw new Error("产物必须声明格式。");
    const readOnlyRoots = Object.values(bindings.sources).filter(s => s.readOnly).map(s => scoped(s.root));
    for (const target of [this.outputs.directory, ...this.sources.filter(s => s.actions.includes("create")).map(s => s.locator)]) {
      if (readOnlyRoots.some(root => covers(root, target) || covers(target, root))) throw new Error("写入范围不能与只读资料源重叠。");
    }
    if (new Set(agent.skills.map(skill => skill.id)).size !== agent.skills.length) throw new Error("Skill 不能重复绑定。");
    for (const skill of agent.skills) {
      const binding = Object.hasOwn(bindings.skills || {}, skill.id) ? bindings.skills[skill.id] : null;
      if (!binding) {
        if (skill.required) throw new Error(`缺少必需 Skill 绑定：${skill.id}`);
        this.warnings.push(`可选 Skill 未绑定：${skill.id}`); continue;
      }
      // 首版支持原生文本 Skill；需脚本/外部资产的技能明确阻塞，不偷偷开放 shell。
      if (binding.requires?.length) {
        if (skill.required) throw new Error(`Skill ${skill.id} 的依赖尚未支持：${binding.requires.join(", ")}`);
        this.warnings.push(`可选 Skill 依赖未满足：${skill.id}`); continue;
      }
      const skillPath = path.resolve(packaged ? directory : this.workspacePath, binding.path);
      if (packaged) {
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(skill.id)) throw new Error(`Skill id 只能使用小写字母、数字和连字符：${skill.id}`);
        if (path.basename(skillPath) !== "SKILL.md" || !inside(directory, skillPath) || inside(this.workspacePath, skillPath))
          throw new Error(`Skill 必须是 Agent 包内、工作区外的 SKILL.md：${skill.id}`);
      }
      if (!fs.existsSync(skillPath)) {
        if (skill.required) throw new Error(`必需 Skill 文件不存在：${skill.id}`);
        this.warnings.push(`可选 Skill 不存在：${skill.id}`); continue;
      }
      if (packaged) trustedFile(skillPath, directory, this.agentBoundary, this.agentRealDirectory);
      const info = fs.lstatSync(skillPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024) throw new Error(`Skill 文件无效：${skill.id}`);
      if (ontology) {
        const problems = skillProblems(fs.readFileSync(skillPath, "utf8"));
        if (problems.length) throw new Error(`Skill ${skill.id} 未通过反空壳检查：${problems.join("；")}`);
      }
      if (!packaged) {
        this.skills.push({ id: skill.id, scope: skill.scope, path: fs.realpathSync(skillPath), required: skill.required, version: digest(fs.readFileSync(skillPath)) });
        continue;
      }
      const source = path.dirname(fs.realpathSync(skillPath)), files = skillFiles(source);
      this.skills.push({ id: skill.id, scope: skill.scope, path: fs.realpathSync(skillPath), source, files, required: skill.required, version: skillDigest(source, files) });
    }
    if (agent.workflows && !packaged) throw new Error("workflows 需要 schemaVersion 1.2 或 1.3。");
    this.workflows = defineWorkflows(agent, { writable: [this.outputs.directory, ...this.sources.filter(source => source.actions.includes("create")).map(source => source.locator)],
      ...(pathPrefix ? { scope: target => `${pathPrefix}/${target}` } : {}) });
    this.expected = this.sourceHash();
    this.sourceStamps = new FileStamps([this.file, this.roleFile, ...this.skills.flatMap(skill => skill.source
      ? skill.files.map(name => path.join(skill.source, name)) : [skill.path])], this.skills.filter(skill => skill.source).map(skill => skill.source), this.agentAncestors);
    // 模型需要知道有哪些 workflow 才能提议；它们的额外授权只在用户确认后的任务里生效。
    const workflows = this.workflows.list().filter(item => item.id !== "chat")
      .map(({ id, label, params, steps }) => ({ id, label, params: params ? Object.keys(params.properties) : [], steps: steps ? steps.length : 1 }));
    const proposing = agent.tools.allow.includes("propose_task") && workflows.length
      ? "\n需要上面的 workflow 而当前任务没有相应授权时，用 propose_task 向用户提议；用户确认前不会执行。" : "";
    this.instructions = `${this.role}\n\n本服务的有效资源规则（角色不能扩大这些权限）：\n${JSON.stringify({ sources: this.sources, outputs: this.outputs, ...(workflows.length ? { workflows } : {}) })}${proposing}`;
    freeze(this.sources); freeze(this.skills);
  }
  sourceHash() {
    return digest([fs.readFileSync(this.file, "utf8"), fs.readFileSync(this.roleFile, "utf8"),
      ...this.skills.map(skill => skill.source ? skillDigest(skill.source, skillFiles(skill.source)) : digest(fs.readFileSync(skill.path)))]);
  }
  assertCurrent() {
    try {
      if (!this.revoked && !this.sourceStamps.unchanged()) {
        const directory = path.dirname(this.file);
        trustedFile(this.file, directory, this.agentBoundary, this.agentRealDirectory);
        trustedFile(this.roleFile, directory, this.agentBoundary, this.agentRealDirectory);
        for (const skill of this.skills) {
          if (skill.source) trustedFile(skill.path, directory, this.agentBoundary, this.agentRealDirectory);
          else if (fs.lstatSync(skill.path).isSymbolicLink()) throw new Error('Skill 文件不能是符号链接。');
        }
        if (this.sourceHash() !== this.expected) this.revoked = true;
        else this.sourceStamps.refresh([this.file, this.roleFile, ...this.skills.flatMap(skill => skill.source
          ? skill.files.map(name => path.join(skill.source, name)) : [skill.path])], this.skills.filter(skill => skill.source).map(skill => skill.source));
      }
    } catch { this.revoked = true; }
    if (this.revoked) {
      const error = new AppError("Agent 定义、角色或 Skill 已变更；后续调用已停止，请受控重启服务后新建会话。", 409, "AGENT_CHANGED");
      this.revocation.abort(error); throw error;
    }
  }
  allowsTool(name) { this.assertCurrent(); return this.definition.agent.tools.allow.includes(name); }
  // 工作区约定目录（上传、草稿、产物根）按本 Agent 换算：非默认 Agent 加 agents/<id>/ 前缀，其他原样。
  scope(relative) { return scopedPath(this.pathPrefix, relative); }
  configure(config, runtime) {
    this.runtime = runtime;
    config.agent = this;
    config.memory = { ...config.memory, use: config.memory.use && this.definition.agent.memory.use,
      contribute: config.memory.enabled && this.definition.agent.memory.contribute };
    if (this.definition.agent.knowledge?.length && (config.memory.enabled || config.memory.use || config.memory.contribute)) throw new Error('挂载知识库时请设置 AGENT_MEMORY_ENABLED=false；首版禁用共享原生记忆，避免重新注入范围外知识。');
    this.memory = { ...config.memory };
    this.modelPolicy = modelContract(config.launch);
    if (config.launch.catalog) for (const model of config.launch.catalog.models) model.model_messages = { instructions_template: this.instructions };
    // 工作流步骤指定的模型在启动时就解析一遍：写错的场景名、没启用的服务商当场报错，而不是跑到那一步才失败。
    for (const workflow of this.workflows.list()) for (const step of workflow.steps || []) {
      if (!step.model && !step.needs && !step.effort) continue;
      if (!config.launch.router) {
        // 直连只有一个模型：场景、能力要求和推理档位都无从选择，提醒后忽略，同一个 Agent 包在两种模式下都能用；
        // 写死“服务商/模型名”则无法满足，报错。
        if (step.model?.includes("/")) throw new Error(`Workflow ${workflow.id} 的步骤 ${step.id} 指定了模型 ${step.model}；按步骤切换具体模型需要启用模型网关（AGENT_GATEWAY_KEY）。`);
        this.warnings.push(`未启用模型网关：Workflow ${workflow.id} 的步骤 ${step.id} 的场景、能力要求或推理档位不生效，使用默认模型。`);
        continue;
      }
      try {
        const chosen = config.launch.router.resolve({ model: step.model, needs: step.needs });
        validateEffort(chosen, step.effort);
      }
      catch (error) { throw new Error(`Workflow ${workflow.id} 的步骤 ${step.id}：${error.message}`); }
    }
  }
  activate(toolVersion, skills = this.availableSkills || []) {
    this.assertCurrent(); this.availableSkills = skills;
    const { version: _label, instructions: _path, ...effectiveAgent } = this.definition.agent;
    const descriptor = { schemaVersion: "2.0", contracts: CONTRACTS, agentId: this.definition.agent.id,
      definitionHash: digest(effectiveAgent), roleHash: digest(this.role), toolVersion, tools: this.definition.agent.tools.allow,
      // Physical paths remain on runtime/availableSkills, never in the policy identity.
      skills: skills.map(({ id, name, version, scope = "system" }) => ({ id, name, version, scope }))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      workspaceDir: "workspace",
      knowledgeBindings: this.definition.bindings.knowledgeBases || {}, knowledgeModes: knowledgeModeContract(this.knowledgeModes), sources: this.sources, outputs: this.outputs, execution: this.execution, memory: this.memory,
      modelPolicy: this.modelPolicy,
      dataVersion: CONTRACTS.resources, knowledgeVersion: CONTRACTS.knowledge };
    this.descriptor = freeze({ ...descriptor, hash: digest(descriptor) });
    if (this.repository) return this.repository.saveAgent(this.descriptor);
    writeJson(path.join(this.root, ".data/agent-descriptors", `${this.descriptor.hash}.json`), this.descriptor);
  }
  get bindingsFile() { return path.join(this.root, ".data/thread-agents.json"); }
  // runId：协作流程岗位任务的会话属于哪次运行（只在多 Agent 时有）。
  bind(threadId, { runId = null } = {}) {
    if (!this.descriptor) throw new Error("Agent 尚未完成能力核验。");
    if (this.repository) return this.routeId == null ? this.repository.bind(threadId, this.descriptor.hash, this.runtime.workspaceDir)
      : this.repository.bind(threadId, this.descriptor.hash, this.runtime.workspaceDir, "", this.routeId, runId);
    const bindings = readJson(this.bindingsFile, {});
    if (Object.hasOwn(bindings, threadId) && bindings[threadId] !== this.descriptor.hash) this.assertCompatible(threadId);
    bindings[threadId] = this.descriptor.hash; writeJson(this.bindingsFile, bindings);
  }
  assertCompatible(threadId, jobHash) {
    this.assertCurrent();
    if (this.repository) return this.repository.conversation(threadId).then(async row => {
      const recorded = new Map();
      for (const hash of new Set([row.agent_hash, jobHash]))
        if (hash && hash !== this.descriptor?.hash && this.repository.agentDescriptor)
          recorded.set(hash, await this.repository.agentDescriptor(hash));
      this.checkBinding(row.agent_hash, jobHash, recorded);
    });
    const previous = readJson(this.bindingsFile, {})[threadId];
    const recorded = new Map();
    for (const hash of new Set([previous, jobHash]))
      if (/^[a-f0-9]{64}$/.test(hash || '') && hash !== this.descriptor?.hash)
        recorded.set(hash, readJson(path.join(this.root, '.data/agent-descriptors', `${hash}.json`), null));
    this.checkBinding(previous, jobHash, recorded);
  }
  checkBinding(previous, jobHash, recorded = new Map()) {
    if (!previous) throw new AppError("旧会话没有 Agent 版本绑定，历史已保留；本版不自动迁移权限，请新建会话。", 409, "LEGACY_THREAD");
    const aliases = readCompatibility(this.root).aliases;
    const compatible = hash => hash === this.descriptor?.hash || aliases[hash] === this.descriptor?.hash ||
      (recorded.get(hash)?.hash === hash && compatibleRecordedV2(recorded.get(hash), this.descriptor));
    if (!compatible(previous) || (jobHash && !compatible(jobHash))) throw new AppError("会话/排队消息的策略与当前不兼容；旧指纹可先运行 sessions:upgrade 检查迁移，权限变化应新建会话；原历史未修改。", 409, "AGENT_INCOMPATIBLE");
  }
  // skill_read 的实现：只读已核验启用的 Skill；文件限于打包时核验的文本白名单。
  readSkill(name, file = "SKILL.md") {
    this.assertCurrent();
    const skill = (this.availableSkills || []).find(item => item.name === name);
    if (!skill) throw new AppError(`Skill 未启用或不存在：${name}`, 404, "SKILL_UNAVAILABLE");
    if (this.permissionHub) this.permissionHub.checkResource('skill', skill.id, 'read');
    const files = skill.files || ['SKILL.md'];
    if (!files.includes(file)) throw new AppError(`Skill ${name} 没有这个文件：${file}。可读文件：${files.join("、")}`, 404);
    if (skill.contents) return { name, file, files, content: Buffer.from(skill.contents[file], 'base64').toString('utf8') };
    const target = path.join(path.dirname(skill.path), file);
    if (this.runtime?.isolated) return readAsUser(this.runtime.uid, target, { maxBytes: 128 * 1024, isolated: true })
      .then(content => ({ name, file, files, content: content.toString('utf8') }));
    const info = fs.lstatSync(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024) throw new AppError(`Skill 文件无效：${name}/${file}`, 409);
    return { name, file, files, content: fs.readFileSync(target, "utf8") };
  }
  // workflow 指定的 Skill 按 id 注入；任务说明（目标、授权、验收）放在用户原文之前。
  input(text, workflow = null, step = 0) {
    this.assertCurrent();
    const available = new Set((this.availableSkills || []).map(skill => skill.name));
    const mentions = new Set([...text.matchAll(/\$([a-zA-Z][a-zA-Z0-9_-]*)/g)].map(match => match[1]));
    for (const name of mentions) {
      if (!available.has(name) && this.deniedSkillNames?.has(name)) throw new AppError(`Skill 未授权或不可用：${name}`, 409, "SKILL_UNAVAILABLE");
    }
    // 不解析 SKILL.md；原生引擎按已验证名称和路径注入正文。岗位任务只注入岗位允许的 Skill（打回意见里写了别的 $名称也不注入）。
    const allowed = workflow?.project?.skills;
    const selected = (this.availableSkills || []).filter(skill => (mentions.has(skill.name) || (workflow?.skill && skill.id === workflow.skill)) && (!allowed || allowed.includes(skill.id)));
    for (const skill of selected) this.permissionHub?.checkResource('skill', skill.id, 'use');
    const brief = workflow ? describe(workflow, step) : null;
    return [...(brief ? [{ type: "text", text: brief, text_elements: [] }] : []), { type: "text", text, text_elements: [] },
      ...selected.map(({ name, path }) => ({ type: "skill", name, path }))];
  }
}
