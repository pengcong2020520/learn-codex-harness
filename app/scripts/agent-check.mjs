import fs from 'node:fs';
import path from 'node:path';
import { AgentDefinition } from '../server/modules/agents/index.mjs';
import { loadAgentRegistry, NON_DEFAULT_UI } from '../server/modules/agents/registry.mjs';
import { PROJECT_FILE } from '../server/modules/agents/selection.mjs';
import { validateDefinition } from '../server/modules/agents/schema.mjs';
import { roleProblems, skillProblems } from '../server/modules/agents/ontology.mjs';
import { validateUi } from '../server/modules/agents/ui.mjs';
import { loadRole } from '../server/modules/role/index.mjs';
import { loadModelRegistry } from '../server/modules/gateway/index.mjs';
import { createModelRouter, validateEffort } from '../server/modules/gateway/router.mjs';
import { PLACEHOLDER_ROLE, PLACEHOLDER_SKILL, PLACEHOLDER_DESCRIPTION, PLACEHOLDER_STARTERS } from './agent-new.mjs';
import { checkProjectFlows } from './flow-check.mjs';
import { PROJECT_ROOT, isMain } from './quickstart-lib.mjs';

// 仅检查约定的顶层字段是否存在，不解释 YAML，也不加载 Skill 内容为代码。
export function hasSkillMetadata(text) {
  const header = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  return header !== undefined && ['name', 'description'].every(key => {
    const value = header.match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'))?.[1]?.trim();
    return value && !/^(?:#.*|''|""|null|~)$/.test(value);
  });
}

function resourceFile(directory, relative) {
  const file = path.resolve(directory, relative);
  if (!file.startsWith(directory + path.sep)) throw new Error('资源必须在配置目录内。');
  let current = directory;
  for (const part of ['', ...path.relative(directory, file).split(path.sep)]) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('资源不能是符号链接。');
  }
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) throw new Error('资源文件无效。');
  return file;
}

export function checkAgent(requested, { root = PROJECT_ROOT, project = true } = {}) {
  // project=false：注册表里逐项检查 Agent 时不再按 project.json 展开，避免引用自身时无限递归。
  if (project && path.basename(requested || '') === 'project.json') {
    try {
      const project = JSON.parse(fs.readFileSync(path.resolve(root, requested), 'utf8'));
      if (project && Object.hasOwn(project, 'agentDefinitions')) return checkAgentProject(project, { root, projectFile: requested });
    } catch { /* 单个 Agent 的旧检查路径仍按原格式报告不可读文件。 */ }
  }
  const rows = [], file = path.resolve(root, requested || ''), directory = path.dirname(file);
  const label = path.relative(root, file) || 'agent.json';
  const add = (level, field, detail, fix) => rows.push({ id: `agent-${rows.length}`, level, title: `${label} · ${field}`, detail, fix });
  let definition;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error();
    definition = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    add('error', '/', '无法读取 Agent 定义。', '提供普通的 agent.json 文件，检查路径、读取权限和 JSON 语法。');
    return rows;
  }
  try { validateDefinition(definition); }
  catch (error) {
    // 位置来自现有 schema 的诊断，不复制字段规则，也不回显无效字段的值。
    const fields = [...new Set(error.message.match(/\/[A-Za-z0-9_/-]+/g) || ['/'])];
    for (const field of fields) add('error', field, '字段不符合 AgentDefinition 结构规则。', field.includes('/outputs/formats')
      ? 'outputs.formats 请使用 md、txt、html、json、js、css、png、jpeg、webp、mp4 中的格式。'
      : '对照 README「做你自己的 Agent」及 examples/writing-assistant/agent.json 修正此字段的类型、必填项和取值。');
    return rows;
  }
  const { agent, bindings } = definition;
  const ontology = definition.schemaVersion === '1.3';
  if (!ontology) for (const field of ['identity', 'exits', 'delegates']) {
    if (Object.hasOwn(agent, field)) add('error', `agent.${field}`, `${field} 需要 schemaVersion 1.3。`, '将 schemaVersion 设为 1.3，或删除该字段。');
  }
  if (agent.delegates?.includes(agent.id)) add('error', 'agent.delegates', 'delegates 不能包含 Agent 自己的 id。', '从 delegates 中移除自己的 agent.id。');
  try { validateUi(directory, agent.ui, path.resolve(directory, bindings.workspaceDir)); }
  catch { add('error', 'agent.ui.entry', '前端入口不存在、路径不安全、类型不支持、超过 2 MiB 或与工作区重叠。', '在 Agent 包的 ui/ 内提供独立普通静态文件，移除符号链接和硬链接，并把工作区放在 ui/ 之外。'); }
  if (!agent.description) add('warning', 'agent.description', '缺少 Agent 简介。', '补一句话说明，网页首页会显示');
  else if (agent.description === PLACEHOLDER_DESCRIPTION) add('warning', 'agent.description', '简介仍是占位文字。', '填写这个 Agent 为谁服务、完成什么任务，网页首页会显示。');
  if (agent.starters?.some(text => PLACEHOLDER_STARTERS.includes(text))) add('warning', 'agent.starters', '示例请求仍是占位文字。', '替换成贴合角色与已授权能力的示例请求，网页首页会显示。');
  try {
    const role = loadRole(resourceFile(directory, agent.instructions));
    if (role === PLACEHOLDER_ROLE.trim()) add('warning', 'agent.instructions', '角色仍是占位文字。', '编辑角色文件，填写服务对象、任务范围和交付要求。');
    if (ontology) for (const problem of roleProblems(role)) add('error', 'agent.instructions', problem,
      "在 role.md 写'## 立场'（为谁服务、坚持什么、不做什么）和'## 规程'（做事的固定步骤与交付要求）两节，并填写正文。");
  } catch { add('error', 'agent.instructions', '角色文件不存在、为空或不是有效的独立文本文件。', '在 Agent 包内创建非空角色文件，并修正 instructions 的相对路径。'); }
  const available = new Set();
  for (const skill of agent.skills) {
    const field = `bindings.skills.${skill.id}.path`, binding = bindings.skills?.[skill.id];
    if (!binding) {
      add(ontology && !skill.required ? 'warning' : 'error', field, 'Skill 文件不存在或路径无效。', '在绑定路径创建 SKILL.md 普通文件，并同时核对 agent.skills 与 bindings.skills。');
      continue;
    }
    try {
      if (path.basename(binding.path) !== 'SKILL.md') throw new Error();
      const base = ['1.2', '1.3'].includes(definition.schemaVersion) ? directory : path.resolve(directory, bindings.workspaceDir);
      const skillFile = resourceFile(base, binding.path);
      const skillText = fs.readFileSync(skillFile, 'utf8');
      if (!hasSkillMetadata(skillText)) {
        add('error', `${field} · SKILL.md frontmatter`, 'Skill 缺少名称或描述。', '在 SKILL.md 开头的 --- frontmatter 中填写非空 name 和 description。');
      } else available.add(skill.id);
      if (skillText === PLACEHOLDER_SKILL) add('warning', field, 'Skill 仍是 agent:new 生成的通用方法。', '按业务改写触发条件、执行步骤、正反例和验收清单四节。');
      if (ontology) for (const problem of skillProblems(skillText)) add('error', field, problem,
        '在 SKILL.md 写 ## 触发条件、## 执行步骤、## 正反例、## 验收清单四节及各节正文；正文至少 500 个非空白字符（不计 frontmatter、HTML 注释与空白），清除 TODO 与待补充标记。');
    } catch (error) { add(ontology && !skill.required && error.code === 'ENOENT' ? 'warning' : 'error', field, 'Skill 文件不存在或路径无效。', '在绑定路径创建 SKILL.md 普通文件，并同时核对 agent.skills 与 bindings.skills。'); }
  }
  let router;
  try {
    const registry = loadModelRegistry(root);
    if (!registry) throw new Error();
    // 静态检查不读密钥；只验证清单声明的用途与能力，不代表服务商可用。
    router = createModelRouter(registry, { AGENT_ENABLED_PROVIDERS: Object.keys(registry.providers).join(',') });
  } catch { add('error', 'config/models.json', '模型目录缺失或无效。', '修正 config/models.json 的结构与模型引用后重新检查。'); }
  for (const [index, workflow] of (agent.workflows || []).entries()) {
    const field = `agent.workflows[${index}]`;
    if (workflow.skill && !available.has(workflow.skill)) add('error', `${field}.skill`, '工作流引用的 Skill 不可用。', '把 Skill 同时登记到 agent.skills 和 bindings.skills，并补齐有效的 SKILL.md。');
    for (const [stepIndex, step] of (workflow.steps || []).entries()) {
      if (!router || (!step.model && !step.needs && !step.effort)) continue;
      try { validateEffort(router.resolve({ model: step.model, needs: step.needs }), step.effort); }
      catch { add('error', `${field}.steps[${stepIndex}].model`, '步骤模型或所需能力不可用。', '在 config/models.json 中选择用途含 chat 的模型或场景；看图要求 inputs 含 image，同时核对 needs 与 effort。'); }
    }
  }
  for (const [index, binding] of agent.dataBindings.entries()) {
    const source = bindings.sources[binding.sourceRef];
    if (!source) continue;
    try {
      if (!fs.statSync(path.resolve(directory, bindings.workspaceDir, source.root)).isDirectory()) throw new Error();
    } catch { add('warning', `agent.dataBindings[${index}] · bindings.sources.${binding.sourceRef}.root`, '资料目录不存在或不可读取，可能尚未部署资料。', '核对相对于 workspaceDir 的目录，在部署或导入资料后重新检查。'); }
  }
  // 保留运行时的全部权限、路径、工作流与依赖校验；语义检查仅补充定位信息。
  try { new AgentDefinition(root, file); }
  catch {
    if (!rows.some(row => row.level === 'error')) add('error', 'agent / bindings', 'AgentDefinition 装配校验失败。', '对照 README「做你自己的 Agent」核对绑定、资源路径、工具与写入范围、Skill 依赖和工作流定义。');
  }
  return rows;
}

export function checkAgentProject(project, { root = PROJECT_ROOT, projectFile = PROJECT_FILE } = {}) {
  const rows = [];
  for (const [index, requested] of (Array.isArray(project.agentDefinitions) ? project.agentDefinitions : []).entries()) {
    if (typeof requested !== 'string' || !requested.trim()) continue;
    let id = `第 ${index + 1} 项`;
    try { id = JSON.parse(fs.readFileSync(path.resolve(root, requested), 'utf8')).agent?.id || id; }
    catch { /* 文件错误由 checkAgent 定位。 */ }
    rows.push(...checkAgent(requested, { root, project: false }).map(row => ({ ...row, title: `Agent ${id} · ${row.title}` })));
  }
  try {
    const registry = loadAgentRegistry(root, { projectFile, config: project, flows: false });
    for (const { id, definition } of registry.list()) if (definition.warnings.includes(NON_DEFAULT_UI))
      rows.push({ id: `ui-${id}`, level: 'warning', title: `Agent ${id} · agent.ui`, detail: NON_DEFAULT_UI,
        fix: '需要自带前端时把它设为 defaultAgent；否则可删除 agent.ui。' });
    // 流程的岗位要对照同一份注册表；Agent 注册表本身有错时不再检查流程，避免重复报错。
    rows.push(...checkProjectFlows(project, { root, projectFile, agents: registry }));
  } catch (error) {
    rows.push({ id: `registry-${rows.length}`, level: 'error', title: `${projectFile} · 注册表`,
      detail: error.message, fix: '按错误提示修正 project.json 或对应 Agent 定义，再运行 agent:check。' });
  }
  return rows;
}

export function formatChecks(rows, subject) {
  return [...rows.map(row => `${row.level === 'error' ? '错误' : '建议'}：${row.title}\n  ${row.detail} 怎么改：${row.fix}`),
    rows.some(row => row.level === 'error') ? `${subject}检查未通过。` : `${subject}错误级检查通过。`,
    '仅做静态检查；未连接数据库、Codex 或模型服务。'].join('\n');
}
export const formatAgentChecks = rows => formatChecks(rows, 'Agent ');

if (isMain(import.meta.url)) {
  if (process.argv.length !== 3) { console.error('用法：npm run agent:check -- <agent.json 路径>。'); process.exitCode = 1; }
  else {
    const rows = checkAgent(process.argv[2]);
    console.log(formatAgentChecks(rows));
    if (rows.some(row => row.level === 'error')) process.exitCode = 1;
  }
}
