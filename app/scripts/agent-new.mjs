import fs from 'node:fs';
import path from 'node:path';
import { AgentDefinition } from '../server/modules/agents/index.mjs';
import { PROJECT_ROOT, isMain } from './quickstart-lib.mjs';

export const PLACEHOLDER_DESCRIPTION = '请填写这个 Agent 为谁服务、完成什么任务。';
export const PLACEHOLDER_STARTERS = ['请替换为用户常见的第一个请求。', '请替换为用户常见的第二个请求。'];

export const PLACEHOLDER_ROLE = `# 通用助手

<!-- 把标题和下面两节改成你的 Agent：为谁服务、坚持什么、不做什么，以及做事的固定步骤。不要写密钥，也不要用角色文字扩大工具权限。 -->

## 立场

**为谁服务。**面向提出任务的用户，用普通中文交流，先弄清目标和验收要求再动手。

**坚持什么。**

- 以用户提供的资料和明确说过的话为准；缺少事实时说明不确定之处，不编造。
- 需要多步产物时先用 propose_task 提议 solve-task，用户确认后再执行。

**不做什么。**

- 不覆盖已有文件，不越过有效资源规则读写。
- 产物里不写密钥、口令和真实联系方式。

## 规程

1. 用 list_files、read_file 查看资料源里与任务相关的文件。
2. 动手前用 skill_read 读 task-guide，按其中的步骤和验收清单执行。
3. 用 write_file 把需要保存的结果写入产物目录（见下方有效资源规则里的 outputs）；只能新建文件，修订另存为新文件名。
4. 保存后告诉用户文件路径和需要确认的事项；工具报错就如实转述。
`;

// 骨架 Skill 满足 1.3 反空壳检查，但仍是通用方法；agent:check 发现未改动时给建议。
export const PLACEHOLDER_SKILL = `---
name: task-guide
description: 明确目标、整理资料、完成任务并检查交付结果；请按业务改写成这个 Agent 的具体方法。
---

<!-- agent:new 生成的通用方法。请按业务改写四节：什么时候用、具体怎么做、正反例子、交付前逐条核对什么。不要在 Skill 中保存口令或声明额外执行权限。 -->

# 完成任务的通用方法

## 触发条件

- 用户提出需要产出文件或多步处理的任务，例如整理资料、起草文档、检查内容。
- 用户要求按已确认的计划继续执行，或修改上一版产物。
- 不适用：简单问答直接回复；超出本 Agent 资料范围或工具能力的请求，说明原因并建议其他做法。

## 执行步骤

1. 复述目标：用一两句话说明要交付什么、给谁用、做到什么算完成；有歧义时一次列出最多三个问题请用户确认。
2. 收集资料：列出资料源里相关的文件并读取，记下每个结论出自哪份资料；资料不足时说明缺什么。
3. 区分事实与待确认事项：有资料依据的写成结论，推断和假设单独标为"待确认"。
4. 完成产物：按用户要求的格式写，结构清楚、标题明确；需要保存时写入产物目录，用新文件名，不覆盖旧文件。
5. 自查：对照下方验收清单逐条检查，不合格的先改再交付。
6. 回复用户：给出文件路径、三句话以内的摘要和待确认事项。

## 正反例

- 正例：用户要"整理会议要点"，先确认是给参会者还是给领导看，再按决定、待办、风险三部分整理，并注明每条出自哪份记录。
- 反例：资料里没有的数字凭印象补上——缺少依据时应写成"待确认"。
- 正例：上一版已保存为 summary.md，用户要求修改时另存为 summary-v2.md，并说明改了什么。
- 反例：直接覆盖用户原有的文件，或把结果写到产物目录以外的位置。

## 验收清单

- [ ] 产物满足用户确认过的目标和格式。
- [ ] 每个结论都有资料依据，推断和假设已单独标出。
- [ ] 文件已用 write_file 保存成功，回复里给出的路径与工具返回的一致。
- [ ] 没有覆盖已有文件，没有写入密钥、口令和真实联系方式。
`;

export function newAgent(name, { root = PROJECT_ROOT, log = console.log } = {}) {
  if (typeof name !== 'string' || !/^[a-z0-9-]{2,32}$/.test(name)) throw new Error('Agent 名称只允许 2–32 位小写字母、数字和连字符。');
  const directory = path.join(root, 'agents', name);
  if (fs.existsSync(directory)) throw new Error('Agent 目录已存在，请换一个名称。');
  const original = JSON.parse(fs.readFileSync(path.join(root, 'examples/writing-assistant/agent.json'), 'utf8'));
  const workflow = { id: 'solve-task', label: '完成任务', skill: 'task-guide', steps: [
    { id: 'clarify', goal: '明确目标与验收要求，向用户确认执行计划', confirm: true },
    { id: 'deliver', goal: '按已确认的要求完成任务，把需要保存的结果写入产物目录', writes: ['outputs'], checks: ['file-exists', 'format'] },
  ] };
  // 1.3 本体：两个出口都开放，既能直接对话，也能被协作流程雇用。
  const definition = { schemaVersion: '1.3', agent: {
    id: name, name: '通用助手', description: PLACEHOLDER_DESCRIPTION, exits: { chat: true, post: true }, starters: [...PLACEHOLDER_STARTERS], version: '1.0.0', instructions: 'role.md',
    skills: [{ id: 'task-guide', required: true }],
    tools: { allow: ['list_files', 'read_file', 'write_file', 'skill_read', 'propose_task'] },
    dataBindings: [{ sourceRef: 'inputs', actions: ['read'], methods: ['files'], required: true }],
    executionRef: original.agent.executionRef, memory: { use: false, contribute: false },
    outputs: { directory: 'outputs', formats: ['md', 'txt'], writeMode: 'create-only', requiredChecks: ['file-exists', 'format'] },
    workflows: [workflow],
  }, bindings: {
    workspaceDir: original.bindings.workspaceDir,
    sources: { inputs: { type: 'files', root: 'inputs', readOnly: true } },
    skills: { 'task-guide': { path: 'skills/task-guide/SKILL.md' } },
    executions: { [original.agent.executionRef]: original.bindings.executions[original.agent.executionRef] },
  } };
  fs.mkdirSync(directory);
  fs.mkdirSync(path.join(directory, 'skills/task-guide'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'workflows'));
  fs.writeFileSync(path.join(directory, 'agent.json'), JSON.stringify(definition, null, 2) + '\n');
  fs.writeFileSync(path.join(directory, 'role.md'), PLACEHOLDER_ROLE);
  fs.writeFileSync(path.join(directory, 'skills/task-guide/SKILL.md'), PLACEHOLDER_SKILL);
  fs.writeFileSync(path.join(directory, 'workflows/README.md'), '# 最小工作流示例\n\n<!-- 工作流执行定义在 agent.json 的 agent.workflows；本文件用于说明，不会自动加载。 -->\n\n请替换 agent.json 中 description 和 starters 的占位内容，网页首页会展示；填写一句服务说明和贴合业务的示例请求。\n\nsolve-task 先澄清并确认计划，再按 task-guide 完成任务，并检查写入产物目录的文件（非默认 Agent 的产物目录在 agents/<id>/ 下）。修改步骤请编辑 agent.json；writes 只能收窄已有可写范围。\n');
  new AgentDefinition(root, path.join(directory, 'agent.json'));
  log(`Agent 已生成并通过校验。\n单独使用：npm run agent:use -- ${name}；和现有 Agent 一起提供：npm run agent:use -- <现在的默认 Agent> ${name}（第一个是默认 Agent）。然后运行 npm run up。`);
  return definition;
}
if (isMain(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('用法：npm run agent:new -- <name>。');
    newAgent(process.argv[2]);
  } catch (error) { console.error(error.code ? '生成失败，请检查 Agent 目录权限。' : error.message); process.exitCode = 1; }
}
