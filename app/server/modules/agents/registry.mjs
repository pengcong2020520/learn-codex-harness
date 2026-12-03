import fs from "node:fs";
import path from "node:path";
import { AgentDefinition } from "./index.mjs";
import { readAgentSelection, selectAgentFile, PROJECT_FILE, PROJECT_KEYS } from "./selection.mjs";
import { loadFlows } from "../flows/definition.mjs";
import { AGENT_HOMES, agentPathPrefix } from "../runtimes/directories.mjs";
import { PROJECTS_DIR } from "../../../shared/workspace.mjs";
export { hasMultiAgentSelection } from "./selection.mjs";

const defaultConfigFile = PROJECT_FILE;
const agentLabel = (root, file, id) => `${path.relative(root, file)}（Agent ${id || "未识别"}）`;
// 保留目录：其他 Agent 的家园和协作流程的项目工作区，默认 Agent 与共享知识库都不能覆盖。
const RESERVED = Object.freeze([AGENT_HOMES, PROJECTS_DIR]);
// 按路径段比较且不区分大小写：macOS 默认文件系统里 Agents 与 agents 是同一个目录。返回被覆盖的保留目录名。
const coveredReserved = (workspace, value) => {
  const relative = path.relative(workspace, path.resolve(workspace, value));
  const parts = relative ? relative.split(path.sep) : [];
  if (!parts.length || parts.every(part => part === "..")) return RESERVED[0];
  return RESERVED.find(name => parts[0].toLowerCase() === name) || null;
};

// 节点只在 /app/ 提供默认 Agent 的自带前端；其他 Agent 的前端不知道请求该带哪个 Agent，暂不提供入口。
export const NON_DEFAULT_UI = "自带前端只对默认 Agent 提供入口；这个 Agent 在网页里使用通用对话页。";

function registryEntry(definition) {
  const ontology = definition.definition.schemaVersion === "1.3";
  return Object.freeze({ id: definition.definition.agent.id, definition,
    exits: Object.freeze(ontology ? { ...definition.exits } : { chat: true, post: false }),
    delegates: Object.freeze(ontology ? [...definition.delegates] : []) });
}

function loadEntry(root, requested, index, defaultId, configFile) {
  if (typeof requested !== "string" || !requested.trim())
    throw new Error(`${configFile} 的 agentDefinitions[${index}] 必须是非空的 Agent 文件路径，请修正。`);
  const file = path.resolve(root, requested);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error(`${configFile} 的 agentDefinitions[${index}] 指向 ${path.relative(root, file)}，文件不存在或 JSON 无效，请修正路径和内容。`); }
  const id = raw?.agent?.id;
  const workspace = path.resolve(path.dirname(file), raw?.bindings?.workspaceDir || "");
  // 知识库为多个 Agent 共享，不加家园前缀；因此每个绑定都不能覆盖保留目录。
  for (const [kbId, binding] of Object.entries(raw?.bindings?.knowledgeBases || {})) for (const field of ["sourceRoot", "wikiRoot"]) {
    const value = binding?.[field];
    const reserved = typeof value === "string" && coveredReserved(workspace, value);
    if (reserved) throw new Error(`${agentLabel(root, file, id)} 的知识库 ${kbId} 的 ${field}=${value} 覆盖 ${reserved}/，请改用不包含 ${RESERVED.map(name => `${name}/`).join("、")} 的知识库目录。`);
  }
  // 默认家园直接包含 agents/ 与 projects/；宽泛资料目录会把其他 Agent 的家园和流程项目暴露给默认 Agent。
  if (id === defaultId) for (const [field, value] of [
    ...Object.entries(raw?.bindings?.sources || {}).map(([name, source]) => [`bindings.sources.${name}.root`, source?.root]),
    ["agent.outputs.directory", raw?.agent?.outputs?.directory],
  ]) {
    const reserved = typeof value === "string" && coveredReserved(workspace, value);
    if (reserved) throw new Error(`${agentLabel(root, file, id)} 的 ${field}=${value} 覆盖 ${reserved}/，请改用不包含 ${RESERVED.map(name => `${name}/`).join("、")} 的资料或产物目录。`);
  }
  try {
    // 默认 Agent 沿用用户工作区原有路径；其他 Agent 的资料与产物都在 agents/<id>/ 下（M2）。
    const definition = new AgentDefinition(root, file, { pathPrefix: id === defaultId ? null : agentPathPrefix(id) });
    if (id !== defaultId && definition.definition.agent.ui) definition.warnings.push(NON_DEFAULT_UI);
    return registryEntry(definition);
  } catch (error) { throw new Error(`${agentLabel(root, file, id)} 装载失败：${error.message} 请修正该 Agent 定义。`); }
}

// 知识库后台任务（如 RAG 索引）在挂载了该库的 Agent 的运行环境里执行，默认 Agent 优先。
export function knowledgeAgent(registry, kbId) {
  const mounts = definition => (definition.definition.agent.knowledge || []).some(mount => mount.kbId === kbId);
  const found = mounts(registry.defaultAgent) ? registry.defaultAgent : registry.list().map(entry => entry.definition).find(mounts);
  return (found || registry.defaultAgent).definition.agent.id;
}

// config：直接检查传入的注册表对象（agent:use 写入前校验候选列表），报错仍以 projectFile 定位。
// flows=false：只装载 Agent，流程由调用方逐个检查（agent:check、flow:check 要列出全部问题）。
const NO_FLOWS = Object.freeze({ get: () => undefined, list: () => [] });
export function loadAgentRegistry(root, { requested, projectFile, config: provided, flows: withFlows = true } = {}) {
  const configFile = projectFile ? path.relative(root, path.resolve(root, projectFile)) : defaultConfigFile;
  // 环境选择仍沿用旧选择器，优先级高于 project.json 的多 Agent 声明。
  if (requested?.trim()) {
    const definition = new AgentDefinition(root, selectAgentFile(root, requested));
    const entry = registryEntry(definition);
    return Object.freeze({ isMulti: false, defaultAgent: definition, get: id => id === entry.id ? entry : undefined, list: () => [entry], flows: NO_FLOWS });
  }
  let config = provided;
  if (config === undefined) {
    try { config = projectFile ? JSON.parse(fs.readFileSync(path.resolve(root, projectFile), "utf8")) : readAgentSelection(root); }
    catch { throw new Error(`${configFile} 无法读取或不是有效 JSON，请检查路径、权限和 JSON 语法。`); }
  }
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error(`${configFile} 必须是配置对象，请声明 agentDefinition 或 agentDefinitions。`);
  if (!Object.hasOwn(config, "agentDefinitions")) {
    const definition = new AgentDefinition(root, selectAgentFile(root));
    const entry = registryEntry(definition);
    return Object.freeze({ isMulti: false, defaultAgent: definition, get: id => id === entry.id ? entry : undefined, list: () => [entry], flows: NO_FLOWS });
  }
  const unknown = Object.keys(config).filter(key => !PROJECT_KEYS.includes(key));
  if (unknown.length) throw new Error(`${configFile} 的多 Agent 配置含未知或冲突字段 ${unknown.join("、")}，请只保留 ${PROJECT_KEYS.join("、")}。`);
  if (!Array.isArray(config.agentDefinitions) || config.agentDefinitions.length < 1 || config.agentDefinitions.length > 8)
    throw new Error(`${configFile} 的 agentDefinitions 必须包含 1–8 个 Agent 文件路径，请修正列表。`);
  if (typeof config.defaultAgent !== "string" || !config.defaultAgent.trim())
    throw new Error(`${configFile} 缺少有效的 defaultAgent，请填写列表中一个 Agent 的 id。`);
  const entries = config.agentDefinitions.map((file, index) => loadEntry(root, file, index, config.defaultAgent, configFile));
  const byId = new Map();
  for (const entry of entries) {
    if (byId.has(entry.id)) throw new Error(`${configFile} 中 Agent ${entry.id} 的 id 重复，请为每个 Agent 使用不同 id。`);
    byId.set(entry.id, entry);
  }
  const selected = byId.get(config.defaultAgent);
  if (!selected) throw new Error(`${configFile} 的 defaultAgent ${config.defaultAgent} 不在 agentDefinitions 中，请填写已列出的 Agent id。`);
  // 默认 Agent 是不点名请求的去处，必须能直接对话；只开放岗位出口的 Agent 不能做默认。
  if (!selected.exits.chat) throw new Error(`${configFile} 的 defaultAgent ${config.defaultAgent} 关闭了对话出口（exits.chat=false），请选一个开放对话的 Agent 作为默认。`);
  for (const entry of entries) for (const target of entry.delegates) {
    const destination = byId.get(target);
    if (!destination) throw new Error(`${configFile} 中 Agent ${entry.id} 委派目标 ${target} 不存在，请把目标加入 agentDefinitions 或移除委派。`);
    if (!destination.exits.post) throw new Error(`${configFile} 中 Agent ${entry.id} 委派目标 ${target} 的有效 exits.post=false，请启用目标的 post 出口或移除委派。`);
  }
  let workspace;
  for (const entry of entries) {
    let physical;
    // 静态校验不创建目录；目录由服务启动时的 resolveWorkspace 准备。
    try {
      physical = fs.existsSync(entry.definition.workspacePath)
        ? fs.realpathSync(entry.definition.workspacePath) : path.resolve(entry.definition.workspacePath);
    }
    catch { throw new Error(`${agentLabel(root, entry.definition.file, entry.id)} 的 bindings.workspaceDir 不可读取，请修正路径与权限。`); }
    try { if (fs.existsSync(physical) && !fs.statSync(physical).isDirectory()) throw new Error(); }
    catch { throw new Error(`${agentLabel(root, entry.definition.file, entry.id)} 的 bindings.workspaceDir 不是可用目录，请修正路径与权限。`); }
    if (workspace && workspace !== physical) throw new Error(`${configFile} 中 Agent ${entry.id} 的 bindings.workspaceDir 与其他 Agent 不在同一物理工作区根，请统一工作区。`);
    workspace = physical;
  }
  const knowledge = new Map();
  for (const entry of entries) for (const [kbId, binding] of Object.entries(entry.definition.definition.bindings.knowledgeBases || {})) {
    const prior = knowledge.get(kbId);
    if (prior && (prior.binding.sourceRoot !== binding.sourceRoot || prior.binding.wikiRoot !== binding.wikiRoot))
      throw new Error(`${configFile} 中 Agent ${entry.id} 与 Agent ${prior.id} 对知识库 ${kbId} 的 sourceRoot/wikiRoot 绑定不同，请统一绑定或使用不同 kbId。`);
    if (!prior) knowledge.set(kbId, { id: entry.id, binding });
  }
  // 流程引用的岗位 Agent 要在同一份注册表里，所以在 Agent 全部装好之后装载。
  const flows = withFlows ? loadFlows(root, config.flows, byId, configFile) : NO_FLOWS;
  return Object.freeze({ isMulti: true, defaultAgent: selected.definition, get: id => byId.get(id), list: () => [...entries], flows });
}
