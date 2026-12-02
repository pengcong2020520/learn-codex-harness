import fs from 'node:fs';
import path from 'node:path';
import { loadAgentRegistry } from '../server/modules/agents/registry.mjs';
import { PROJECT_FILE } from '../server/modules/agents/selection.mjs';
import { flowProblems, readFlowFile, FLOW_LIMITS } from '../server/modules/flows/definition.mjs';
import { formatChecks } from './agent-check.mjs';
import { PROJECT_ROOT, isMain } from './quickstart-lib.mjs';

const USAGE = '用法：npm run flow:check -- <flow.json 路径> [project.json 路径]，或 npm run flow:check -- <project.json 路径>。';
const row = (level, title, detail, fix) => ({ id: `${title}-${detail}`, level, title, detail, fix });

// 逐条列出一个流程的问题；agents 是注册表（get(id)），流程里的岗位按它核对。
export function checkFlowFile(requested, { root = PROJECT_ROOT, agents }) {
  const file = path.resolve(root, requested), label = path.relative(root, file);
  let flow;
  try { flow = readFlowFile(file); }
  catch (error) {
    return { id: null, rows: [row('error', `流程 ${label}`, error.code === 'ENOENT' ? '文件不存在。' : error instanceof SyntaxError ? '不是有效 JSON。' : error.message,
      '核对路径，确认它是流程目录里的 flow.json 普通文件。')] };
  }
  const { problems } = flowProblems(flow, { directory: path.dirname(file), agents });
  return { id: flow.id, rows: problems.map(problem => row(problem.level, `流程 ${label} · ${problem.field}`, problem.detail, problem.fix)) };
}

// 注册表里的全部流程：列表格式、每个流程的问题、流程 id 不重复。
export function checkProjectFlows(project, { root = PROJECT_ROOT, projectFile = PROJECT_FILE, agents }) {
  // 只有省略才算没有流程；null 与装载时一样按格式错误处理。
  const files = project.flows === undefined ? [] : project.flows;
  if (!Array.isArray(files) || files.length > FLOW_LIMITS.flows || files.some(file => typeof file !== 'string' || !file.trim()))
    return [row('error', `${projectFile} · flows`, `flows 必须是最多 ${FLOW_LIMITS.flows} 个流程文件路径的列表。`, '每项写一个 flow.json 的路径（相对 app/）。')];
  const rows = [], ids = new Map();
  for (const requested of files) {
    const result = checkFlowFile(requested, { root, agents });
    rows.push(...result.rows);
    if (result.id && ids.has(result.id))
      rows.push(row('error', `${projectFile} · flows`, `流程 id ${result.id} 同时出现在 ${ids.get(result.id)} 和 ${requested}。`, '为每个流程使用不同的 id。'));
    if (result.id) ids.set(result.id, requested);
  }
  return rows;
}

function readProject(root, requested) {
  try {
    const value = JSON.parse(fs.readFileSync(path.resolve(root, requested), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'agentDefinitions') ? value : null;
  } catch { return null; }
}

// 给注册表文件：检查其中全部流程；给流程文件：按另一份注册表（默认部署当前的）核对岗位 Agent。
export function checkFlows(target, projectArg, { root = PROJECT_ROOT } = {}) {
  const listed = readProject(root, target);
  const projectFile = listed ? target : projectArg || PROJECT_FILE;
  let registry;
  try { registry = loadAgentRegistry(root, { projectFile, ...(listed ? { config: listed } : {}), flows: false }); }
  catch (error) {
    return [row('error', `${projectFile} · 注册表`, error.message, '先用 npm run agent:check -- <project.json 路径> 修正 Agent 注册表，再检查流程。')];
  }
  if (listed) {
    const rows = checkProjectFlows(listed, { root, projectFile, agents: registry });
    return listed.flows === undefined || (Array.isArray(listed.flows) && !listed.flows.length)
      ? [...rows, row('warning', `${projectFile} · flows`, '注册表里没有声明流程。', '在 flows 里列出 flow.json 的路径。')] : rows;
  }
  const rows = checkFlowFile(target, { root, agents: registry }).rows;
  if (!registry.isMulti) rows.push(row('warning', `${projectFile} · 注册表`, '这份注册表不是多 Agent 写法，流程不会生效。',
    '在 project.json 里用 agentDefinitions、defaultAgent，并把流程加进 flows，见 docs/flows.md。'));
  return rows;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2) { console.error(USAGE); process.exitCode = 1; }
  else {
    const rows = checkFlows(args[0], args[1]);
    process.stdout.write(formatChecks(rows, '流程') + '\n');
    if (rows.some(item => item.level === 'error')) process.exitCode = 1;
  }
}
