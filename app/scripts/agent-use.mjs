import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { updateSelection } from './selection-env.mjs';
import { selectAgentFile, PROJECT_FILE } from '../server/modules/agents/selection.mjs';
import { checkAgent, checkAgentProject, formatAgentChecks } from './agent-check.mjs';
import { PROJECT_ROOT, isMain } from './quickstart-lib.mjs';

const USAGE = '用法：npm run agent:use -- <id 或 agent.json 路径>；多个 Agent 依次列出（第一个是默认 Agent），或给出含 agentDefinitions 的 project.json 路径。';
const agentFile = requested => /^[a-z0-9-]{2,32}$/.test(requested) ? `agents/${requested}/agent.json` : requested;

export function useAgent(requested, { root = PROJECT_ROOT, log = console.log } = {}) {
  if (!requested) throw new Error(USAGE);
  const selected = path.relative(root, selectAgentFile(root, agentFile(requested)));
  if (!selected || /['\r\n\0]/.test(selected)) throw new Error('Agent 路径含不支持的字符。');
  if (checkAgent(selected, { root }).some(row => row.level === 'error')) throw new Error('Agent 校验失败，未修改配置。请运行 npm run agent:check -- <agent.json 路径> 查看定位和改法。');
  updateSelection(path.join(root, '.env'), 'AGENT_DEFINITION', selected);
  log('Agent 已切换；下一步运行 npm run up，并新建会话验证。');
}

// 读不出注册表就返回 null，交给单 Agent 路径按原来的方式报错。
function readProject(root, requested) {
  try {
    const value = JSON.parse(fs.readFileSync(path.resolve(root, requested), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'agentDefinitions') ? value : null;
  } catch { return null; }
}

// 与 .env 一样只改独立的普通文件：是链接时换掉的只是这个目录项，链接另一端仍是旧注册表。
function projectMode(file) {
  let info;
  try { info = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return 0o644; throw error; }
  if (!info.isFile() || info.nlink !== 1) throw new Error(`${PROJECT_FILE} 必须是独立的普通文件（不能是符号链接或硬链接），未修改配置。`);
  return info.mode & 0o777;
}

function writeProject(file, mode, project) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', mode);
    try {
      fs.writeFileSync(fd, JSON.stringify(project, null, 2) + '\n');
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

// 一个参数仍按单 Agent 写 .env；多个参数或注册表文件写 project.json，并清空 AGENT_DEFINITION 让注册表生效。
export function useAgents(requested, { root = PROJECT_ROOT, log = console.log } = {}) {
  if (!Array.isArray(requested) || !requested.length) throw new Error(USAGE);
  const listed = requested.length === 1 ? readProject(root, requested[0]) : null;
  if (requested.length === 1 && !listed) return useAgent(requested[0], { root, log });
  let project = listed;
  if (!project) {
    const files = requested.map(value => path.relative(root, selectAgentFile(root, agentFile(value))));
    let defaultAgent = '';
    try { defaultAgent = JSON.parse(fs.readFileSync(path.resolve(root, files[0]), 'utf8')).agent?.id || ''; }
    catch { /* 第一个文件的问题由下面的检查定位。 */ }
    project = { agentDefinitions: files, defaultAgent };
    // 只换 Agent 列表时保留部署里已声明的协作流程，并和新列表一起检查。
    const current = readProject(root, PROJECT_FILE);
    if (current?.flows !== undefined) project.flows = current.flows;
  }
  // 还没初始化就写注册表，之后 setup 生成的 .env 会带上单 Agent 选择，注册表不生效。
  if (!fs.existsSync(path.join(root, '.env'))) throw new Error('缺少 .env，未修改配置。请先按 README「快速开始」运行 npm run setup，再运行本命令。');
  const target = path.join(root, PROJECT_FILE), mode = projectMode(target);
  // 注册表文件按它自己的路径定位问题；由参数拼出的列表还没有文件，按将要写入的位置定位。
  const rows = checkAgentProject(project, { root, projectFile: listed ? requested[0] : PROJECT_FILE });
  if (rows.some(row => row.level === 'error')) {
    if (!listed) log(`以下是按命令参数生成、将写入 ${PROJECT_FILE} 的注册表的检查结果：`);
    log(formatAgentChecks(rows));
    throw new Error('Agent 校验失败，未修改配置。按上面的定位和改法修正后再运行。');
  }
  // 先写注册表：.env 没能清空时服务仍按原来的单 Agent 运行，不会落到别的默认 Agent。
  writeProject(target, mode, project);
  updateSelection(path.join(root, '.env'), 'AGENT_DEFINITION', '');
  const flows = Array.isArray(project.flows) && project.flows.length ? `，协作流程 ${project.flows.length} 个` : '';
  log(`已启用 ${project.agentDefinitions.length} 个 Agent${flows}，默认 Agent 为 ${project.defaultAgent}。默认 Agent 继承现有会话与文件，第一次以多 Agent 启动后不能再换。下一步运行 npm run up，并新建会话验证。`);
}

if (isMain(import.meta.url)) {
  try { useAgents(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
