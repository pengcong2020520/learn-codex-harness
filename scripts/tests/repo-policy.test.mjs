import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const source = new URL("../repo-policy.mjs", import.meta.url);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "repo-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, content) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const commit = subject => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", subject);
    return git("rev-parse", "HEAD");
  };
  write("scripts/repo-policy.mjs", fs.readFileSync(source));
  write(".agents/skills/outline/SKILL.md", "---\nname: outline\n---\n提纲\n");
  write(".claude/skills/outline/SKILL.md", "---\nname: outline\n---\n提纲\n");
  write("stages/s00-sdk-quickstart/README.md", "# 教学快照\n");
  write("stages/README.md", "# 导航\n");
  write("stages/introduction.md", "# 独立文档\n");
  write("stages/verify.mjs", "// 校验器\n");
  write("course/README.md", "# 课程\n");
  write("docs/reports/2026-12-01/REPORT.md", "# 历史报告\n");
  git("init", "-q", "-b", "main");
  const base = commit("docs: 建立测试基线");
  const checkEnvironment = { ...process.env };
  delete checkEnvironment.REPO_PR_BODY;
  delete checkEnvironment.REPO_STAGE_CORRECTION;
  const checkWithEnv = (env, ...args) => spawnSync(process.execPath, [path.join(root, "scripts/repo-policy.mjs"), ...args], {
    cwd: root, encoding: "utf8", env: { ...checkEnvironment, ...env },
  });
  const check = (...args) => checkWithEnv({}, ...args);
  return { root, write, git, commit, base, check, checkWithEnv };
}

test("两套 Skill 入口一致时通过，单侧改动会报出具体文件", t => {
  const f = fixture(t);
  assert.equal(f.check().status, 0);
  assert.equal(f.check("--base", f.base, "--branch", "docs/课程-更新").status, 0);
  f.write(".claude/skills/outline/SKILL.md", "不同的正文\n");
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Skill 副本不一致：outline\/SKILL.md/);
});

test("冻结目录的新增、修改、删除和移出都需声明教学修复", async t => {
  for (const [name, change] of [
    ["新增", f => f.write("stages/s00-sdk-quickstart/new.md", "# 新增\n")],
    ["修改", f => f.write("stages/s00-sdk-quickstart/README.md", "# 修改\n")],
    ["删除", f => f.git("rm", "stages/s00-sdk-quickstart/README.md")],
    ["移出", f => f.git("mv", "stages/s00-sdk-quickstart/README.md", "moved.md")],
  ]) {
    await t.test(name, inner => {
      const f = fixture(inner);
      change(f);
      const blocked = f.check("--base", f.base, "--branch", "docs/teaching-fix");
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /教学快照默认冻结：stages\/s00-sdk-quickstart\//);
      assert.equal(f.checkWithEnv({ REPO_PR_BODY: "教学正确性修复：代码示例有误" }, "--base", f.base).status, 0);
      assert.equal(f.checkWithEnv({ REPO_STAGE_CORRECTION: "true" }, "--base", f.base).status, 0);
    });
  }
});

test("共享工具与导航不属于冻结快照，空泛声明仍不能放行快照", t => {
  const f = fixture(t);
  f.write("stages/README.md", "# 新导航\n");
  f.write("stages/introduction.md", "# 新独立文档\n");
  f.write("stages/verify.mjs", "// 新校验器\n");
  f.write("stages/shared.md", "# 共享说明\n");
  f.write("course/README.md", "# 新课程说明\n");
  assert.equal(f.check("--base", f.base).status, 0);
  f.write("stages/s00-sdk-quickstart/README.md", "# 修改\n");
  for (const body of ["", "教学正确性修复：", "背景：教学正确性修复：代码示例有误"]) {
    const blocked = f.checkWithEnv({ REPO_PR_BODY: body }, "--base", f.base);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /教学快照默认冻结/);
  }
});

test("PR 合并态从 head SHA 核对，跳过自动合并提交和合并态附带文件", t => {
  const f = fixture(t);
  f.git("checkout", "-qb", "docs/teaching-fix");
  f.write("README.md", "# PR 变更\n");
  const head = f.commit("docs: 修正说明");
  f.git("checkout", "-q", "main");
  f.write("stages/README.md", "# 主线导航\n");
  const base = f.commit("update main docs");
  f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "-q", "--no-ff", "--no-commit", "docs/teaching-fix");
  f.write("stages/s00-sdk-quickstart/merge-only.md", "# 合并态附带文件\n");
  f.commit("Merge pull request #1 from docs/teaching-fix");
  assert.equal(f.check("--base", base, "--head", head, "--branch", "docs/teaching-fix").status, 0);
  assert.match(f.check("--base", base).stderr, /教学快照默认冻结：stages\/s00-sdk-quickstart\/merge-only.md/);
  f.git("checkout", "-q", "docs/teaching-fix");
  f.write("stages/s00-sdk-quickstart/README.md", "# PR 教学改动\n");
  const newHead = f.commit("docs: 修复教学错误");
  assert.match(f.check("--base", base, "--head", newHead).stderr, /教学快照默认冻结/);
});

test("同步主线的合并提交可保留原题目，人工普通提交仍需中文标题", t => {
  const f = fixture(t);
  f.git("checkout", "-qb", "docs/topic");
  f.write("README.md", "# PR 变更\n");
  f.commit("docs: 修正说明");
  f.git("checkout", "-q", "main");
  f.write("stages/README.md", "# 主线导航\n");
  const base = f.commit("update main docs");
  f.git("checkout", "-q", "docs/topic");
  f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "-q", "--no-ff", "main", "-m", "Merge branch main");
  const head = f.git("rev-parse", "HEAD");
  assert.equal(f.check("--base", base, "--head", head, "--branch", "docs/topic").status, 0);
  f.write("README.md", "# 人工改动\n");
  const badHead = f.commit("update docs");
  assert.match(f.check("--base", base, "--head", badHead).stderr, /标题不符合中文 Conventional Commits/);
});

test("历史报告、分支和人工提交标题按贡献约定检查", t => {
  const f = fixture(t);
  f.write("docs/reports/2026-12-01/REPORT.md", "# 覆写历史\n");
  assert.match(f.check("--base", f.base).stderr, /历史报告不可改写/);
  f.write("docs/reports/2026-12-01/REPORT.md", "# 历史报告\n");
  assert.match(f.check("--base", f.base, "--branch", "work-in-progress").stderr, /分支名不符合前缀约定/);
  f.write("README.md", "# 新内容\n");
  f.commit("update docs");
  const result = f.check("--base", f.base, "--branch", "docs/new-report");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /提交 [0-9a-f]+ 的标题不符合中文 Conventional Commits/);
  assert.doesNotMatch(result.stderr, /update docs/);
});

test("缺参、重复和未知参数返回用法错误", t => {
  const f = fixture(t);
  for (const args of [
    ["extra"], ["--base"], ["--base", "--branch", "docs/x"], ["--branch", "docs/x"],
    ["--head", f.base], ["--base", f.base, "--base", f.base],
    ["--base", f.base, "--unknown", "x"], ["--base", f.base, "extra"],
    ["--base", f.base, "--allow-stage-correction"],
  ]) {
    const result = f.check(...args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /用法：/);
  }
  const missingBase = f.check("--base", "不存在的提交");
  assert.equal(missingBase.status, 1);
  assert.match(missingBase.stderr, /无法读取 Git 历史/);
  assert.doesNotMatch(missingBase.stderr, /不存在的提交/);
});
