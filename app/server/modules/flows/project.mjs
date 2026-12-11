import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { PROJECTS_DIR } from "../../../shared/workspace.mjs";
import { validHtml, MAX_BYTES } from "../data/files.mjs";
import { NODE_ID, INPUTS_DIR } from "./definition.mjs";
import { covers } from "../data/paths.mjs";
import { WORKSPACE_GID } from "../runtimes/directories.mjs";
import { AppError } from "../../../shared/errors.mjs";

// 一次运行的项目工作区（相对运行主人的用户工作区）：
//   inputs/                    需求原文，运行开始时写入
//   steps/<节点>/<尝试>/<产物路径>  岗位 Agent 本次尝试的暂存区，只能新建；旧尝试原样保留，即历史版本
//   artifacts/<产物路径>          已发布产物，只由编排层改名写入
// 发布时的临时目录以点开头，文件工具拒绝点路径段，Agent 看不到也写不进。
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NODE = new RegExp(NODE_ID);
const LIMIT_LABEL = `${MAX_BYTES / 1024} KiB`;

export function projectPaths(runId) {
  if (!RUN_ID.test(runId || "")) throw new AppError("运行号无效。", 400);
  const root = `${PROJECTS_DIR}/${runId}`;
  return Object.freeze({ root, inputs: `${root}/${INPUTS_DIR}`, artifacts: `${root}/artifacts`,
    staging: (node, attempt) => {
      if (!NODE.test(node || "") || !Number.isInteger(attempt) || attempt < 1) throw new AppError("节点或尝试号无效。", 400);
      return `${root}/steps/${node}/${attempt}`;
    } });
}

const extension = file => path.extname(file).slice(1).toLowerCase();
// 岗位视图：岗位任务这一轮能看到的全部文件范围，替换岗位 Agent 自己的资料源与产物目录。
//   sources  inputs/ 与岗位 reads 下的已发布产物，只读；formats 是该目录下声明产物的扩展名，让 .json 等也能读
//   outputs  本次尝试的暂存目录，formats 是本节点产物的扩展名
//   tools、skills  岗位声明的收窄；没写就是 null，沿用 Agent 自己的上限
export function postView(flow, node, runId, attempt) {
  const paths = projectPaths(runId), post = flow.posts[node.post];
  if (!post) throw new AppError(`节点 ${node.id} 没有岗位。`, 409, "RUN_STATE");
  const formatsUnder = dir => [...new Set(Object.values(flow.artifacts).filter(file => covers(dir, file)).map(extension))];
  const sources = post.reads.map(dir => Object.freeze({ id: `flow:${dir}`, actions: Object.freeze(["read"]), readOnly: true,
    locator: covers(INPUTS_DIR, dir) ? `${paths.root}/${dir}` : `${paths.artifacts}/${dir}`, formats: Object.freeze(formatsUnder(dir)) }));
  return Object.freeze({ runId, node: node.id, attempt, sources: Object.freeze(sources),
    outputs: Object.freeze({ directory: paths.staging(node.id, attempt), formats: Object.freeze([...new Set(node.outputs.map(id => extension(flow.artifacts[id])))]) }),
    tools: post.tools ? Object.freeze([...post.tools]) : null, skills: post.skills ? Object.freeze([...post.skills]) : null });
}

// 在用户工作区下按路径段解析：拒绝绝对路径、空段、. 与 ..；任何一段是符号链接、或中间段不是目录都拒绝；不跟随链接。
function locate(workspaceDir, relative, { file = true } = {}) {
  let current = workspaceDir;
  const parts = String(relative).split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.includes("\\"))) throw new Error("路径不合法");
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const info = fs.lstatSync(current);
    if (info.isSymbolicLink()) throw new Error("路径上有符号链接");
    const last = index === parts.length - 1;
    if (!last && !info.isDirectory()) throw new Error("路径上有非目录");
    if (last && file && (!info.isFile() || info.nlink !== 1)) throw new Error("不是独立的普通文件");
  }
  return current;
}

function directory(target, uid) {
  try { fs.mkdirSync(target, { mode: uid === undefined ? 0o700 : 0o2770 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = fs.lstatSync(target);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("项目目录必须是真实目录，不能是符号链接。");
  if (uid !== undefined && process.getuid?.() === 0) fs.chownSync(target, uid, WORKSPACE_GID);
  if (uid !== undefined) fs.chmodSync(target, 0o2770);
}
// 逐段创建，每段都核对不是链接；uid 与文件工具一致：用户属主、共享组。
function directories(workspaceDir, relative, uid) {
  let current = workspaceDir;
  for (const part of relative.split("/")) { current = path.join(current, part); directory(current, uid); }
  return current;
}

// 运行开始：建项目目录并写入需求原文。需求是用户输入，按普通文本保存，只能新建。
export function prepareProject(workspaceDir, runId, input, { uid } = {}) {
  const paths = projectPaths(runId);
  const inputs = directories(workspaceDir, paths.inputs, uid);
  directories(workspaceDir, paths.artifacts, uid);
  const file = path.join(inputs, "requirement.md");
  fs.writeFileSync(file, input, { flag: "wx", mode: uid === undefined ? 0o600 : 0o660 });
  if (uid !== undefined && process.getuid?.() === 0) fs.chownSync(file, uid, WORKSPACE_GID);
  return { requirement: `${paths.inputs}/requirement.md` };
}

// 本次尝试的暂存目录：每次尝试一个新目录，已存在就说明尝试号重复，停下核对。
export function prepareStaging(workspaceDir, runId, node, attempt, { uid } = {}) {
  const staging = projectPaths(runId).staging(node, attempt);
  const parent = staging.slice(0, staging.lastIndexOf("/"));
  directories(workspaceDir, parent, uid);
  try { fs.mkdirSync(path.join(workspaceDir, staging), { mode: uid === undefined ? 0o700 : 0o2770 }); }
  catch (error) { if (error.code === "EEXIST") throw new AppError(`节点 ${node} 第 ${attempt} 次尝试的暂存目录已存在，请核对，不会覆盖。`, 409, "RUN_STATE"); throw error; }
  directory(path.join(workspaceDir, staging), uid);
  return staging;
}

// 打开时不跟随链接，打开后再核对是独立普通文件，最多读上限加一个字节：检查之后文件被换掉或变大都读不进来。
function readCapped(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error("不是独立的普通文件");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0, read;
    while (length < buffer.length && (read = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += read;
    if (length > MAX_BYTES) throw Object.assign(new Error(`超过 ${LIMIT_LABEL}`), { code: "TOO_LARGE" });
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

const LABELS = { "file-exists": "产物文件存在", format: "产物格式合规", verdict: "结论可读取" };
const sha256 = content => createHash("sha256").update(content).digest("hex");

// 只读检查暂存区：声明的产物都必须存在、是独立普通文件、不超过文件工具的文本上限（发布的前提，不论 checks 写没写）；
// format 再查 UTF-8、HTML 的 html/body、JSON 可解析。review 节点必须能读出结论文件，不信模型口头说法。
export function checkStaging(workspaceDir, runId, flow, node, attempt) {
  const staging = projectPaths(runId).staging(node.id, attempt);
  const files = [], missing = [], wrong = [];
  let verdict, verdictProblem = node.type === "review" ? "结论文件不存在" : null;
  for (const artifact of node.outputs) {
    const relative = `${staging}/${flow.artifacts[artifact]}`;
    let content;
    try { content = readCapped(locate(workspaceDir, relative)); }
    catch (error) {
      missing.push(error.code === "TOO_LARGE" ? `${artifact}（${error.message}）` : `${artifact}（${relative}${error.code === "ENOENT" ? "" : `：${error.message}`}）`);
      continue;
    }
    files.push({ artifact, path: relative, sha256: sha256(content), size: content.length });
    const format = extension(relative);
    let text, json;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(content); } catch { wrong.push(`${artifact}（不是合法 UTF-8）`); continue; }
    if (format === "html" && !validHtml(text)) wrong.push(`${artifact}（HTML 无法解析或缺少 html/body 元素）`);
    if (format === "json") {
      try { json = JSON.parse(text); } catch { wrong.push(`${artifact}（JSON 无法解析）`); }
    }
    if (node.type === "review" && artifact === node.verdict.artifact) {
      const object = json && typeof json === "object" && !Array.isArray(json);
      verdictProblem = object ? null : "结论文件不是 JSON 对象";
      if (object) verdict = json[node.verdict.field];
    }
  }
  const checks = [{ id: "file-exists", label: LABELS["file-exists"], passed: !missing.length, detail: missing.length ? `缺少或不可用：${missing.join("、")}` : `${files.length} 个产物` }];
  if ((node.checks || []).includes("format")) checks.push({ id: "format", label: LABELS.format, passed: !wrong.length, detail: wrong.length ? `格式不对：${wrong.join("、")}` : "格式合规" });
  if (node.type === "review") checks.push({ id: "verdict", label: LABELS.verdict, passed: !verdictProblem, detail: verdictProblem || `${node.verdict.field}=${JSON.stringify(verdict ?? null)}` });
  const passed = checks.every(check => check.passed);
  return { passed, checks, files, verdict, reason: passed ? null : checks.filter(check => !check.passed).map(check => check.detail).join("；") };
}

// 只从岗位本次输出视图读取已声明产物；HTTP 不接收文件路径，也不暴露服务器路径。
export function readStagedArtifact(workspaceDir, runId, flow, node, attempt, artifact) {
  if (!node.outputs.includes(artifact)) throw new AppError("产物不存在。", 404);
  const view = postView(flow, node, runId, attempt);
  const relative = `${view.outputs.directory}/${flow.artifacts[artifact]}`;
  let content;
  try { content = readCapped(locate(workspaceDir, relative)); }
  catch { throw new AppError("产物不存在或无法读取，请核对这次尝试。", 404); }
  const format = extension(relative), binary = ["png", "jpeg", "webp", "mp4"].includes(format);
  if (binary) return { artifact, format, encoding: "base64", content: content.toString("base64") };
  try { return { artifact, format, encoding: "utf8", content: new TextDecoder("utf-8", { fatal: true }).decode(content) }; }
  catch { throw new AppError("产物不是合法 UTF-8，请核对这次尝试。", 404); }
}

// 发布标记已写而进程退出时只比较目标文件；全部匹配才能补记账本，任何不一致都留给人核对。
export function publishedMatches(workspaceDir, runId, flow, files) {
  const root = projectPaths(runId).artifacts;
  return files.every(item => {
    try { return sha256(readCapped(locate(workspaceDir, `${root}/${flow.artifacts[item.artifact]}`))) === item.sha256; }
    catch { return false; }
  });
}

// 发布：先把暂存文件读出、核对哈希后写进运行目录里的临时目录，再逐个原子改名到 artifacts/。
// 被替换的旧文件先挪进临时目录；任何一步失败都把已改名的换回去，换不回去就抛出，由调用方标"待核对"。
// 旧版本不另存：每次尝试的暂存目录原样保留，就是按尝试号留档的历史版本。
export function publish(workspaceDir, runId, flow, files, { uid } = {}) {
  const paths = projectPaths(runId);
  const scratch = path.join(directories(workspaceDir, paths.root, uid), `.publish-${randomUUID()}`);
  directory(scratch, uid);
  const moved = [];
  let keep = false;
  try {
    const staged = files.map((item, index) => {
      const content = readCapped(locate(workspaceDir, item.path));
      if (sha256(content) !== item.sha256) throw new Error(`产物 ${item.artifact} 在检查之后被改动`);
      const copy = path.join(scratch, `new-${index}`);
      fs.writeFileSync(copy, content, { flag: "wx", mode: uid === undefined ? 0o600 : 0o660 });
      if (uid !== undefined && process.getuid?.() === 0) fs.chownSync(copy, uid, WORKSPACE_GID);
      fs.chmodSync(copy, uid === undefined ? 0o600 : 0o660);
      const relative = `${paths.artifacts}/${flow.artifacts[item.artifact]}`;
      directories(workspaceDir, relative.slice(0, relative.lastIndexOf("/")), uid);
      return { copy, target: path.join(workspaceDir, relative), old: path.join(scratch, `old-${index}`), relative };
    });
    for (const item of staged) {
      let existed = false;
      try { locate(workspaceDir, item.relative); existed = true; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const record = { ...item, oldMoved: false, done: false };
      moved.push(record);
      if (existed) { fs.renameSync(item.target, item.old); record.oldMoved = true; }
      fs.renameSync(item.copy, item.target);
      record.done = true;
    }
  } catch (error) {
    // 每一项都尝试还原，不因一项失败就放弃后面的；还原不了时保留临时目录，被替换的旧文件还在里面。
    const stuck = [];
    for (const item of moved.reverse()) {
      try {
        if (item.done) fs.rmSync(item.target, { force: true });
        if (item.oldMoved) fs.renameSync(item.old, item.target);
      } catch { stuck.push(item.relative); }
    }
    if (stuck.length) {
      keep = true;
      throw Object.assign(new AppError(`发布产物失败且没能还原 ${stuck.join("、")}，旧文件留在 ${path.relative(workspaceDir, scratch)}，请核对项目目录。`, 500, "PUBLISH_UNCERTAIN"), { cause: error });
    }
    throw Object.assign(new AppError(`发布产物失败，已还原：${error.message}`, 500, "PUBLISH_FAILED"), { cause: error });
  } finally {
    if (!keep) fs.rmSync(scratch, { recursive: true, force: true });
  }
  return files.map(item => ({ artifact: item.artifact, sha256: item.sha256, path: `${paths.artifacts}/${flow.artifacts[item.artifact]}` }));
}
