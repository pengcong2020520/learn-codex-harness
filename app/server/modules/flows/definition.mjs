import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import { digest } from "../agents/contracts.mjs";
import { resourcePath, covers } from "../data/paths.mjs";

// 协作流程（Flow）只声明谁在哪个岗位、读写哪些目录、产出什么、按什么顺序走；
// 每一步怎么做仍由岗位 Agent 的 Codex 执行循环决定。执行、暂存与发布见编排执行（不在本模块）。
// 检查只读暂存目录里的文件：轮次记录类检查（sources-cited、wiki-effective）不适用于流程。
export const FLOW_CHECKS = Object.freeze(["file-exists", "format"]);
// 项目工作区里放需求原文的目录：岗位可以读它，但不能写，产物也不能放在里面。
export const INPUTS_DIR = "inputs";
// 教程够用的上限：步数沿用设计稿的 50；文件大小与 Agent 包内资源一致。
export const FLOW_LIMITS = Object.freeze({ flows: 8, maxSteps: 50, nodes: 50, posts: 16, artifacts: 50, fileBytes: 128 * 1024 });
export const NODE_TYPES = Object.freeze(["task", "review", "gate", "done"]);
const VERDICTS = Object.freeze({ pass: "pass", fail: "fail" });

export const NODE_ID = "^[a-z][a-z0-9_-]{0,47}$";
const text = (max = 500) => ({ type: "string", minLength: 1, maxLength: max });
const list = (items, max = 12) => ({ type: "array", items, uniqueItems: true, maxItems: max });
const nodeId = { type: "string", pattern: NODE_ID };
const schema = {
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "id", "name", "maxSteps", "posts", "artifacts", "entry", "nodes"],
  properties: {
    schemaVersion: { const: "1.0" },
    id: { type: "string", pattern: "^[a-z][a-z0-9-]{1,47}$" },
    name: text(100), description: text(),
    maxSteps: { type: "integer", minimum: 1, maximum: FLOW_LIMITS.maxSteps },
    posts: { type: "object", minProperties: 1, maxProperties: FLOW_LIMITS.posts, propertyNames: { pattern: "^[a-z][a-z0-9_-]{0,31}$" },
      additionalProperties: { type: "object", additionalProperties: false, required: ["agent", "reads", "writes"],
        properties: { agent: { type: "string", pattern: "^(?:[a-zA-Z][a-zA-Z0-9_-]{0,63}|[a-z0-9-]{2,32})$" },
          reads: list(text()), writes: list(text()), tools: list(text(100), 50), skills: list(text(100), 50) } } },
    artifacts: { type: "object", minProperties: 1, maxProperties: FLOW_LIMITS.artifacts, propertyNames: { pattern: NODE_ID }, additionalProperties: text() },
    entry: nodeId,
    nodes: { type: "array", minItems: 2, maxItems: FLOW_LIMITS.nodes, items: { type: "object", additionalProperties: false, required: ["id", "type"], properties: {
      id: nodeId, type: { enum: NODE_TYPES }, label: text(100), post: { type: "string", minLength: 1, maxLength: 32 },
      goal: text(4000), task: text(200), inputs: list(nodeId, FLOW_LIMITS.artifacts), outputs: list(nodeId, FLOW_LIMITS.artifacts),
      checks: list({ enum: FLOW_CHECKS }, FLOW_CHECKS.length), next: nodeId, pass: nodeId, fail: nodeId, reject: nodeId,
      maxRetries: { type: "integer", minimum: 1, maximum: 3 },
      verdict: { type: "object", additionalProperties: false, required: ["artifact", "field"],
        properties: { artifact: nodeId, field: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$" } } } } } },
  },
};
const validate = new Ajv({ strict: true, allErrors: true }).compile(schema);

// 每类节点必须有、可以有的字段；其他字段写了就报错，避免写了却不生效。
const FIELDS = {
  task: { required: ["post", "outputs", "next"], allowed: ["label", "goal", "task", "inputs", "checks"] },
  review: { required: ["post", "outputs", "pass", "fail", "maxRetries", "verdict"], allowed: ["label", "goal", "task", "inputs", "checks"] },
  gate: { required: ["next", "reject"], allowed: ["label", "goal"] },
  done: { required: [], allowed: ["label"] },
};
const WORK = new Set(["task", "review"]);
const edges = node => ["next", "pass", "fail", "reject"].filter(key => node[key]).map(key => [key, node[key]]);
const extension = file => path.extname(file).slice(1).toLowerCase();
// 产物是否同一文件按大小写不敏感、NFC 规范化比较：macOS 默认文件系统里 docs/A.md 与 docs/a.md 是同一个文件。
const sameKey = file => file.normalize("NFC").toLowerCase();

// 包内文件：在流程目录内、流程目录本身和路径上都没有符号链接、独立普通文件、不超过上限。
// 目录不先 realpath：解开链接后会以链接目标为根读模板，等于跟随了链接。
function packageFile(directory, relative) {
  const file = path.resolve(directory, relative);
  if (!file.startsWith(directory + path.sep)) throw new Error("必须在流程目录内");
  let current = directory;
  for (const part of ["", ...path.relative(directory, file).split(path.sep)]) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error("不能是符号链接");
  }
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error("必须是独立的普通文件");
  if (info.size > FLOW_LIMITS.fileBytes) throw new Error("超过 128 KiB");
  const content = fs.readFileSync(file, "utf8");
  if (!content.trim()) throw new Error("内容为空");
  return content;
}

// 返回流程的全部问题，便于 flow:check 一次列完；agents 是注册表（get(id) → { id, definition, exits }）。
// 每个问题：{ level: error|warning, field, detail, fix }。tasks 收集任务模板正文，供装载时计算哈希。
export function flowProblems(flow, { directory, agents }) {
  const problems = [], tasks = {};
  const add = (field, detail, fix, level = "error") => problems.push({ level, field, detail, fix });
  if (!validate(flow)) {
    for (const error of validate.errors) add(error.instancePath || "/", `格式不符合流程定义：${error.message}`, "对照 docs/flows.md 修正字段名、类型与取值范围。");
    return { problems, tasks };
  }
  const nodes = new Map();
  for (const [index, node] of flow.nodes.entries()) {
    const field = `nodes[${index}]（${node.id}）`;
    if (nodes.has(node.id)) add(field, `节点 id ${node.id} 重复。`, "每个节点使用不同的 id。");
    nodes.set(node.id, node);
    const rule = FIELDS[node.type];
    for (const key of rule.required) if (node[key] === undefined) add(field, `${node.type} 节点缺少 ${key}。`, `补上 ${key}，或改为合适的节点类型。`);
    for (const key of Object.keys(node)) if (!["id", "type", ...rule.required, ...rule.allowed].includes(key))
      add(field, `${node.type} 节点不使用 ${key}。`, `删除 ${key}；各类节点可用的字段见 docs/flows.md。`);
    if (WORK.has(node.type)) {
      if (node.goal === undefined && node.task === undefined) add(field, "缺少任务说明。", "写 goal（一段话），或用 task 指向流程目录里的 .md 模板。");
      if (node.goal !== undefined && node.task !== undefined) add(field, "goal 与 task 只能写一个。", "保留其中一个，避免两处说明不一致。");
      if (node.outputs?.length === 0) add(field, "outputs 为空。", "至少声明一个本节点产出的产物。");
    }
  }
  if (!nodes.has(flow.entry)) add("entry", `入口节点 ${flow.entry} 不存在。`, "把 entry 改成 nodes 里的一个节点 id。");
  if (![...nodes.values()].some(node => node.type === "done")) add("nodes", "没有 done 节点。", "加一个 type 为 done 的结束节点。");
  if (nodes.get(flow.entry)?.type === "done") add("entry", "入口不能是 done 节点。", "把 entry 指向第一个干活或拍板的节点。");

  // 岗位：Agent 在注册表里且开放岗位出口；工具与 Skill 只能是该 Agent 已有的子集。
  const used = new Set([...nodes.values()].map(node => node.post).filter(Boolean));
  for (const [id, post] of Object.entries(flow.posts)) {
    const field = `posts.${id}`, entry = agents.get(post.agent);
    for (const [kind, values] of [["reads", post.reads], ["writes", post.writes]]) for (const value of values) {
      try { resourcePath(value); } catch { add(`${field}.${kind}`, `目录 ${value} 不是项目工作区内的相对路径。`, "使用不含 ..、隐藏目录、反斜杠和冒号的相对目录。"); continue; }
      if (kind === "writes" && covers(INPUTS_DIR, sameKey(value)))
        add(`${field}.writes`, `目录 ${value} 在 ${INPUTS_DIR}/ 里，那里只放需求原文，岗位不能写。`, `把可写目录换成 ${INPUTS_DIR}/ 以外的目录。`);
    }
    if (!entry) { add(`${field}.agent`, `Agent ${post.agent} 不在注册表里。`, "把这个 Agent 加进 project.json 的 agentDefinitions，或换成已注册的 Agent。"); continue; }
    if (!entry.exits.post) add(`${field}.agent`, `Agent ${post.agent} 没有开放岗位出口（exits.post）。`, "在该 Agent 的 agent.json 里开启 exits.post（需要 schemaVersion 1.3），或换一个 Agent。");
    const agent = entry.definition.definition.agent;
    for (const tool of post.tools || []) if (!agent.tools.allow.includes(tool))
      add(`${field}.tools`, `工具 ${tool} 不在 Agent ${post.agent} 的 tools.allow 里。`, "岗位只能收窄 Agent 已有的工具；删掉它，或先在 Agent 定义里授权。");
    for (const skill of post.skills || []) if (!agent.skills.some(item => item.id === skill))
      add(`${field}.skills`, `Skill ${skill} 不在 Agent ${post.agent} 的 Skill 白名单里。`, "岗位只能收窄 Agent 已有的 Skill；删掉它，或先在 Agent 定义里登记。");
    if (!used.has(id)) add(field, `岗位 ${id} 没有被任何节点使用。`, "删除这个岗位，或让某个节点使用它。", "warning");
  }

  // 产物：合法相对路径、带扩展名、互不相同且互不嵌套。
  const paths = new Map();
  for (const [id, file] of Object.entries(flow.artifacts)) {
    const field = `artifacts.${id}`;
    try { resourcePath(file); } catch { add(field, `路径 ${file} 不是项目工作区内的相对路径。`, "使用不含 ..、隐藏目录、反斜杠和冒号的相对文件路径。"); continue; }
    if (!/^[a-z0-9]{1,8}$/.test(extension(file))) add(field, `路径 ${file} 没有扩展名。`, "产物写成带扩展名的文件路径，例如 docs/prd.md。");
    if (covers(INPUTS_DIR, sameKey(file))) add(field, `路径 ${file} 在 ${INPUTS_DIR}/ 里，那里只放需求原文。`, `把产物放到 ${INPUTS_DIR}/ 以外的目录，例如 docs/。`);
    for (const [other, otherFile] of paths) if (covers(sameKey(file), sameKey(otherFile)) || covers(sameKey(otherFile), sameKey(file)))
      add(field, `路径 ${file} 与产物 ${other} 的 ${otherFile} 相同或互相包含。`, "每个产物使用独立的文件路径。");
    paths.set(id, file);
  }

  // 工作节点：读写方向、单一产出者、产物格式与岗位 Agent 一致。
  const producers = new Map();
  for (const node of nodes.values()) {
    if (!WORK.has(node.type) || !node.post) continue;
    const field = `nodes（${node.id}）`, post = flow.posts[node.post];
    if (!post) { add(`${field}.post`, `岗位 ${node.post} 不存在。`, "把 post 改成 posts 里的一个岗位。"); continue; }
    const formats = agents.get(post.agent)?.definition.outputs.formats || [];
    for (const id of node.outputs || []) {
      const file = paths.get(id);
      if (!Object.hasOwn(flow.artifacts, id)) { add(`${field}.outputs`, `产物 ${id} 没有在 artifacts 里声明。`, "先在 artifacts 里声明它的路径。"); continue; }
      producers.set(id, [...(producers.get(id) || []), node.id]);
      if (!file) continue;
      if (!post.writes.some(root => covers(root, file))) add(`${field}.outputs`, `产物 ${id}（${file}）不在岗位 ${node.post} 的 writes 里。`, "把产物所在目录加进岗位的 writes，或换成能写这个目录的岗位。");
      if (agents.get(post.agent) && !formats.includes(extension(file)))
        add(`${field}.outputs`, `产物 ${id} 是 .${extension(file)}，岗位 Agent ${post.agent} 的 outputs.formats 不含它。`, "换一个该 Agent 能产出的格式，或在 Agent 定义的 outputs.formats 里加上它。");
    }
    for (const id of node.inputs || []) {
      const file = paths.get(id);
      if (!Object.hasOwn(flow.artifacts, id)) { add(`${field}.inputs`, `产物 ${id} 没有在 artifacts 里声明。`, "先在 artifacts 里声明它的路径。"); continue; }
      if (file && !post.reads.some(root => covers(root, file))) add(`${field}.inputs`, `产物 ${id}（${file}）不在岗位 ${node.post} 的 reads 里。`, "把产物所在目录加进岗位的 reads。");
    }
    if (node.type === "review" && node.verdict) {
      const file = paths.get(node.verdict.artifact);
      if (!(node.outputs || []).includes(node.verdict.artifact) || (file && extension(file) !== "json"))
        add(`${field}.verdict`, `结论产物 ${node.verdict.artifact} 必须是本节点 outputs 里的 .json 文件。`, `让本节点产出一个 JSON 文件，用字段 ${node.verdict.field} 写 "${VERDICTS.pass}" 或 "${VERDICTS.fail}"。`);
    }
    if (node.task) {
      if (extension(node.task) !== "md") add(`${field}.task`, `任务模板 ${node.task} 不是 .md 文件。`, "任务模板写成流程目录里的 Markdown 文件。");
      else try { tasks[node.id] = packageFile(directory, node.task); }
      catch (error) { add(`${field}.task`, `任务模板 ${node.task} 不可用：${error.code === "ENOENT" ? "文件不存在" : error.message}。`, "在流程目录内放一个非空的独立 .md 文件，不使用符号链接或硬链接。"); }
    }
  }
  for (const [id, by] of producers) if (by.length > 1) add(`artifacts.${id}`, `产物 ${id} 由多个节点产出：${by.join("、")}。`, "每个产物只由一个节点产出；需要返工时让流程回到这个节点。");
  for (const id of Object.keys(flow.artifacts)) if (!producers.has(id)) add(`artifacts.${id}`, `产物 ${id} 没有节点产出。`, "让某个节点在 outputs 里产出它，或删除这条声明。");

  // 跳转：目标存在；打回与返工只能回到干活的节点。
  let broken = false;
  for (const node of nodes.values()) for (const [key, target] of edges(node)) {
    const field = `nodes（${node.id}）.${key}`, destination = nodes.get(target);
    if (!destination) { broken = true; add(field, `跳转目标 ${target} 不存在。`, "改成 nodes 里的一个节点 id。"); continue; }
    if ((key === "reject" || key === "fail") && (!WORK.has(destination.type) || target === node.id))
      add(field, `${key === "reject" ? "打回" : "返工"}目标 ${target} 必须是另一个 task 或 review 节点。`, "指向需要重做的那个干活节点。");
  }
  // 可达性：从入口走得到每个节点；每个节点都走得到结束；最短路径不超过 maxSteps（done 不计步，打回与返工也算路径）。
  // 工具、路径、格式等错误不影响图，照样检查；入口缺失、节点 id 重复或跳转目标不存在时图本身不确定，
  // 再查只会把下游节点都报成走不到，所以跳过，修好后再报。
  if (broken || !nodes.has(flow.entry) || nodes.size !== flow.nodes.length) return { problems, tasks };
  const reach = (starts, next) => { const seen = new Set(starts), queue = [...starts]; while (queue.length) for (const id of next(queue.shift())) if (!seen.has(id)) { seen.add(id); queue.push(id); } return seen; };
  const forward = id => edges(nodes.get(id)).map(([, target]) => target);
  const from = reach([flow.entry], forward);
  for (const id of nodes.keys()) if (!from.has(id)) add(`nodes（${id}）`, `从入口 ${flow.entry} 走不到节点 ${id}。`, "让某个节点跳转到它，或删除这个节点。");
  const done = [...nodes.values()].filter(node => node.type === "done").map(node => node.id);
  const back = reach(done, id => [...nodes.values()].filter(node => forward(node.id).includes(id)).map(node => node.id));
  if (done.length) for (const id of nodes.keys()) if (!back.has(id)) add(`nodes（${id}）`, `节点 ${id} 走不到任何 done 节点，流程会卡住。`, "给它的后续加一条通往 done 的路径。");
  const distance = new Map([[flow.entry, 0]]), queue = [flow.entry];
  while (queue.length) { const id = queue.shift(); for (const target of forward(id)) if (!distance.has(target)) { distance.set(target, distance.get(id) + 1); queue.push(target); } }
  const shortest = Math.min(...done.filter(id => distance.has(id)).map(id => distance.get(id)));
  if (Number.isFinite(shortest) && shortest > flow.maxSteps) add("maxSteps", `从入口到结束最少要走 ${shortest} 步，超过 maxSteps=${flow.maxSteps}。`, `把 maxSteps 调到至少 ${shortest}（上限 ${FLOW_LIMITS.maxSteps}），并给返工留出余量。`);
  return { problems, tasks };
}

// 读流程文件：独立普通文件、不是链接、不超过上限、是 JSON 对象。
export function readFlowFile(file) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error("流程文件必须是独立的普通文件，不能是符号链接或硬链接。");
  if (info.size > FLOW_LIMITS.fileBytes) throw new Error("流程文件超过 128 KiB。");
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("流程文件必须是 JSON 对象。");
  return value;
}

const freeze = value => { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };

// 装载一个流程；有任何错误就拒绝（与 Agent 定义一致），只留建议在 warnings 里。
// 哈希覆盖 flow.json 与引用的任务模板，供编排执行钉住版本。
export function loadFlow(root, requested, agents) {
  const file = path.resolve(root, requested), label = path.relative(root, file);
  let flow;
  try { flow = readFlowFile(file); }
  catch (error) { throw new Error(`流程 ${label} 无法读取：${error.code === "ENOENT" ? "文件不存在" : error instanceof SyntaxError ? "不是有效 JSON" : error.message} 请修正路径与内容。`); }
  const directory = path.dirname(file);
  const { problems, tasks } = flowProblems(flow, { directory, agents });
  const errors = problems.filter(problem => problem.level === "error");
  if (errors.length) throw new Error(`流程 ${label} 有 ${errors.length} 处错误，例如 ${errors[0].field}：${errors[0].detail} 运行 npm run flow:check -- ${label} 查看全部。`);
  const nodes = flow.nodes.map(node => ({ ...node, ...(node.task ? { message: tasks[node.id] } : node.goal ? { message: node.goal } : {}) }));
  return freeze({ id: flow.id, name: flow.name, description: flow.description || "", file, directory, hash: digest({ flow, tasks }),
    maxSteps: flow.maxSteps, entry: flow.entry, posts: structuredClone(flow.posts), artifacts: { ...flow.artifacts }, nodes,
    warnings: problems.filter(problem => problem.level === "warning").map(problem => `${problem.field}：${problem.detail}`) });
}

// project.json 的 flows：最多 FLOW_LIMITS.flows 个路径，流程 id 不能重复。
export function loadFlows(root, files, agents, configFile) {
  if (files === undefined) files = [];
  if (!Array.isArray(files) || files.length > FLOW_LIMITS.flows || files.some(file => typeof file !== "string" || !file.trim()))
    throw new Error(`${configFile} 的 flows 必须是最多 ${FLOW_LIMITS.flows} 个流程文件路径的列表，请修正。`);
  const byId = new Map();
  for (const requested of files) {
    const flow = loadFlow(root, requested, agents);
    if (byId.has(flow.id)) throw new Error(`${configFile} 中流程 id ${flow.id} 重复，请为每个流程使用不同 id。`);
    byId.set(flow.id, flow);
  }
  return Object.freeze({ get: id => byId.get(id), list: () => [...byId.values()] });
}
