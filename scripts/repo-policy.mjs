// 仓库入口规则：日常检查核对两套 Skill；PR 另核对冻结快照、历史报告和提交格式。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const branchPattern = /^(feat|fix|docs|refactor|test|chore)\/.+$/;
const commitPattern = /^(feat|fix|docs|refactor|test|chore|perf)(\([^)]+\))?: .*[\p{Script=Han}]/u;
const frozenStagePattern = /^stages\/s\d{2}-[^/]+\//;
const stageCorrectionPattern = /^教学正确性修复：[ \t]*\S.*$/m;

function files(directory) {
  if (!fs.existsSync(directory)) return null;
  const found = new Map();
  const walk = (folder, relative = "") => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(path.join(folder, entry.name), name);
      else if (entry.isFile()) found.set(name, fs.readFileSync(path.join(folder, entry.name)));
      else found.set(name, null);
    }
  };
  walk(directory);
  return found;
}

export function checkSkillMirrors(directory = root) {
  const left = files(path.join(directory, ".agents/skills"));
  const right = files(path.join(directory, ".claude/skills"));
  if (!left || !right) return ["缺少 .agents/skills 或 .claude/skills；两种助手都需要自己的 Skill 入口。"];
  const problems = [];
  for (const name of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    if (!left.has(name) || !right.has(name) || !left.get(name)?.equals(right.get(name)))
      problems.push(`Skill 副本不一致：${name}；请同步 .agents/skills 与 .claude/skills。`);
  }
  return problems;
}

function git(directory, args) {
  try { return execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch { throw new Error("无法读取 Git 历史；请核对基线、目标提交及工作区状态。"); }
}

export function checkChanges(directory, base, { head, branch, prBody = "", stageCorrection = false } = {}) {
  const problems = [];
  git(directory, ["cat-file", "-e", `${base}^{commit}`]);
  if (head) git(directory, ["cat-file", "-e", `${head}^{commit}`]);
  const target = head || "HEAD";
  const mergeBase = git(directory, ["merge-base", base, target]).trim();
  const changes = git(directory, ["diff", "--name-status", "-z", "--no-renames", mergeBase, ...(head ? [head] : []), "--"]).split("\0");
  const hasStageCorrection = stageCorrection || stageCorrectionPattern.test(prBody.replace(/\r\n/g, "\n"));
  for (let index = 0; index + 1 < changes.length; index += 2) {
    const status = changes[index], name = changes[index + 1];
    if (frozenStagePattern.test(name) && !hasStageCorrection)
      problems.push(`教学快照默认冻结：${name}；确需修复教学正确性时，请在 PR 正文写“教学正确性修复：原因”，运行 course:build，并经人工复核。`);
    if (name.startsWith("docs/reports/") && status !== "A")
      problems.push(`历史报告不可改写：${name}；请新增带日期的报告。`);
  }
  for (const name of head ? [] : git(directory, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean)) {
    if (frozenStagePattern.test(name) && !hasStageCorrection)
      problems.push(`教学快照默认冻结：${name}；确需修复教学正确性时，请在 PR 正文写“教学正确性修复：原因”，运行 course:build，并经人工复核。`);
  }
  if (branch && !branchPattern.test(branch))
    problems.push("分支名不符合前缀约定；使用 feat/、fix/、docs/、refactor/、test/ 或 chore/。");
  const commits = git(directory, ["log", "--no-merges", "--format=%h:%s", `${base}..${target}`]).split("\n").filter(Boolean);
  for (const commit of commits) {
    const separator = commit.indexOf(":"), subject = commit.slice(separator + 1);
    if (!commitPattern.test(subject)) problems.push(`提交 ${commit.slice(0, separator)} 的标题不符合中文 Conventional Commits。`);
  }
  return problems;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const options = {};
  let valid = true;
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!["--base", "--head", "--branch"].includes(key) || !value || value.startsWith("--") || key in options) {
      valid = false;
      break;
    }
    options[key] = value;
  }
  if ((options["--head"] || options["--branch"]) && !options["--base"]) valid = false;
  if (!valid) { console.error("用法：node scripts/repo-policy.mjs [--base <提交> [--head <提交>] [--branch <分支>]]"); process.exit(2); }
  try {
    const problems = [...checkSkillMirrors(root), ...(!options["--base"] ? [] : checkChanges(root, options["--base"], {
      head: options["--head"], branch: options["--branch"], prBody: process.env.REPO_PR_BODY,
      stageCorrection: process.env.REPO_STAGE_CORRECTION === "true",
    }))];
    if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1; }
    else console.log(!options["--base"] ? "仓库规则检查通过：Skill 副本一致；冻结范围与提交约束需提供 --base 核对。"
      : "仓库规则检查通过：Skill 副本一致，冻结范围与提交约束符合要求。");
  } catch (error) {
    console.error(`仓库规则检查失败：${error.message}`);
    process.exitCode = 1;
  }
}
