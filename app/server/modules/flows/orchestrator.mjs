import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { currentIdentity, runOwner } from "../accounts/context.mjs";
import { AppError, requireText } from "../../../shared/errors.mjs";
import { afterStep, cancelRun, COMMENT_LIMIT, decide, reworkPath, startRun } from "./engine.mjs";
import { checkStaging, prepareProject, prepareStaging, projectPaths, publish, publishedMatches, readStagedArtifact } from "./project.mjs";

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = () => new AppError("资源不存在。", 404);
const stateOf = run => ({ status: run.status, cursor: run.cursor, stepCount: run.stepCount, retries: run.retries, reason: run.reason });
const publicRun = run => ({ id: run.id, flowId: run.flowId, status: run.status, cursor: run.cursor, stepCount: run.stepCount,
  retries: run.retries, reason: run.reason, createdAt: run.createdAt, updatedAt: run.updatedAt, finishedAt: run.finishedAt });
const publicStep = step => ({ node: step.node, attempt: step.attempt, status: step.status,
  checks: step.checks?.map(({ id, label, passed }) => ({ id, label, passed })) || null,
  verdict: ["pass", "fail"].includes(step.verdict) ? step.verdict : null,
  createdAt: step.createdAt, finishedAt: step.finishedAt });

// 单游标 Flow 编排：账本先记录尝试与任务 ID，任务管线只提交绑定过的 ID；
// 重启后先核对任务状态和发布标记，不能确定是否发送或发布时停下给主人核对。
export class FlowOrchestrator {
  constructor({ ledger, registry, messages, sessions, rpc, workspaceFor, permissionHub = null, sharding = null, log = () => {} }) {
    Object.assign(this, { ledger, registry, messages, sessions, rpc, workspaceFor, permissionHub, sharding, log });
    this.locks = new Map();
    this.closed = false;
    this.onOutcome = ({ userId, params }) => { if (params?.runId && userId) this.kick(userId, params.runId); };
    this.onOwnerLost = owner => { void this.recoverOwner(owner); };
  }
  async open() {
    this.messages.on("stepOutcome", this.onOutcome);
    this.messages.on("ownerLost", this.onOwnerLost);
    const rows = await this.ledger.recoverable();
    for (const row of this.sharding ? await this.sharding.filter(rows, "ownerId") : rows) this.kick(row.ownerId, row.id);
    return this;
  }
  async close() {
    this.closed = true;
    this.messages.off("stepOutcome", this.onOutcome);
    this.messages.off("ownerLost", this.onOwnerLost);
    await Promise.allSettled([...this.locks.values()]);
  }
  serial(id, operation) {
    const next = (this.locks.get(id) || Promise.resolve()).catch(() => {}).then(operation);
    this.locks.set(id, next);
    next.finally(() => { if (this.locks.get(id) === next) this.locks.delete(id); }).catch(() => {});
    return next;
  }
  kick(owner, id) {
    if (this.closed) return;
    void this.serial(id, () => runOwner(owner, async () => {
      try {
        const run = () => this.drive(id);
        if (this.permissionHub) await this.permissionHub.withUser(owner, run);
        else await run();
      } catch {
        this.log(`协作流程 ${id} 推进失败，已停下待核对。`);
        const run = await this.ledger.get(id);
        const step = run && (await this.ledger.steps(id)).filter(item => item.node === run.cursor && item.status === "running").at(-1);
        await this.halt(id, "流程推进未完成，请核对运行记录与暂存产物。", step);
      }
    })).catch(() => this.log(`协作流程 ${id} 状态无法写入，请检查数据库后核对。`));
  }
  async recoverOwner(owner) {
    try {
      const rows = await this.ledger.recoverable();
      for (const row of this.sharding ? await this.sharding.filter(rows, "ownerId") : rows)
        if (row.ownerId === owner) this.kick(owner, row.id);
    } catch { this.log("用户运行环境退出后无法核对 Flow 账本，请检查数据库。"); }
  }
  flowOf(run) {
    const flow = this.registry.flows.get(run.flowId);
    if (!flow) return null;
    return flow;
  }
  versions(flow) {
    return Object.fromEntries([...new Set(Object.values(flow.posts).map(post => post.agent))].sort().map(id => [id, this.registry.get(id)?.definition.expected]));
  }
  async currentFlow(run) {
    const flow = this.flowOf(run);
    const versions = flow && this.versions(flow);
    if (!flow || flow.hash !== run.flowHash || Object.keys(versions).length !== Object.keys(run.agentVersions).length ||
      Object.entries(versions).some(([id, version]) => !version || run.agentVersions[id] !== version)) {
      await this.ledger.invalidate(run.id, "流程或岗位 Agent 的版本已变化，请新建运行。");
      return null;
    }
    return flow;
  }
  async create(body) {
    if (!body || Object.keys(body).sort().join() !== "flowId,input") throw new AppError("创建运行只接受 flowId 和 input。", 400);
    const flow = typeof body.flowId === "string" ? this.registry.flows.get(body.flowId) : null;
    if (!flow) throw missing();
    const input = requireText(body.input, "运行需求");
    for (const agentId of new Set(Object.values(flow.posts).map(post => post.agent))) this.permissionHub?.checkResource("agent", agentId, "use");
    const owner = currentIdentity()?.userId;
    if (!owner) throw new AppError("请重新登录。", 401);
    const id = randomUUID(), first = flow.nodes.find(node => node.id === flow.entry);
    const agentId = first?.post ? flow.posts[first.post].agent : Object.values(flow.posts)[0].agent;
    // 先准备属于该用户 uid 的工作区；若建目录后进程退出，只留下不可见的孤儿目录，不会产生可派发的运行。
    await this.rpc.withAgent(owner, agentId, async () => {
      const workspace = this.workspaceFor(owner);
      prepareProject(workspace, id, input, { uid: fs.statSync(workspace).uid });
    });
    const state = startRun(flow).state;
    const run = await this.ledger.create({ id, flow, agentVersions: this.versions(flow), input, state });
    if (run.status === "running") this.kick(owner, id);
    return publicRun(run);
  }
  async owned(id) {
    if (typeof id !== "string" || !RUN_ID.test(id)) throw new AppError("运行号无效。", 400);
    const run = await this.ledger.get(id);
    if (!run) throw missing();
    return run;
  }
  async list() { return { runs: (await this.ledger.list()).map(publicRun) }; }
  async get(id) {
    const run = await this.owned(id);
    return { run: publicRun(run), steps: (await this.ledger.steps(id)).map(publicStep), artifacts: await this.ledger.artifacts(id),
      decisions: (await this.ledger.decisions(id)).map(({ id, node, decision, comment, decidedAt }) => ({ id, node, decision, comment, decidedAt })) };
  }
  async steps(id) { await this.owned(id); return { steps: (await this.ledger.steps(id)).map(publicStep) }; }
  async step(id, node, attempt) {
    await this.owned(id);
    const n = Number(attempt);
    if (!Number.isSafeInteger(n) || n < 1 || String(n) !== String(attempt)) throw new AppError("尝试号无效。", 400);
    const row = await this.ledger.step(id, node, n);
    if (!row) throw missing();
    return { step: publicStep(row) };
  }
  async staged(id, nodeId, attempt, artifact) {
    const run = await this.owned(id), flow = this.flowOf(run);
    if (!flow || flow.hash !== run.flowHash) throw new AppError("流程版本已变化，不能按旧声明读取暂存产物。", 409, "RUN_STATE");
    const node = flow?.nodes.find(item => item.id === nodeId && ["task", "review"].includes(item.type));
    if (!node) throw missing();
    const n = Number(attempt);
    if (!Number.isSafeInteger(n) || n < 1 || String(n) !== String(attempt) || !await this.ledger.step(id, nodeId, n)) throw missing();
    return readStagedArtifact(this.workspaceFor(currentIdentity().userId), id, flow, node, n, artifact);
  }
  async decision(id, body) {
    if (!body || Object.keys(body).some(key => !["decision", "comment"].includes(key)) || typeof body.decision !== "string" ||
      !["approve", "reject"].includes(body.decision) ||
      (body.comment !== undefined && (typeof body.comment !== "string" || body.comment.length > COMMENT_LIMIT)))
      throw new AppError("拍板只接受 approve 或 reject，comment 最多 4000 个字符。", 400);
    const result = await this.serial(id, async () => {
      const run = await this.owned(id), flow = await this.currentFlow(run);
      if (!flow) throw new AppError("流程版本已变化，请新建运行。", 409, "RUN_STATE");
      const change = decide(flow, stateOf(run), body);
      const updated = await this.ledger.decide({ id: randomUUID(), runId: id, node: run.cursor, expectedCursor: run.cursor,
        decision: body.decision, comment: body.comment, decidedBy: currentIdentity().userId, state: change.state, cleared: change.cleared });
      if (!updated) throw new AppError("关口状态已变化，请刷新运行记录。", 409, "RUN_STATE");
      return updated;
    });
    if (result.status === "running") this.kick(currentIdentity().userId, id);
    return { run: publicRun(result) };
  }
  async cancel(id, body) {
    if (!body || Object.keys(body).length) throw new AppError("结束运行不接受额外字段。", 400);
    return this.serial(id, async () => {
      const run = await this.owned(id), change = cancelRun(stateOf(run));
      const step = (await this.ledger.steps(id)).filter(item => item.node === run.cursor && item.status === "running").at(-1);
      const updated = await this.ledger.cancel(id, run, change.state, step);
      if (!updated) throw new AppError("运行状态已变化，请刷新后再试。", 409, "RUN_STATE");
      if (step) {
        try { await this.messages.stopStep(step); } catch { /* 运行已取消，迟到结果只能留在暂存区。 */ }
      }
      return { run: publicRun(updated) };
    });
  }
  async halt(id, reason, step = null, checks = null) { await this.ledger.halt(id, reason, step?.status === "running" ? step : null, checks); }
  async lineage(run, flow, node) {
    const latest = await this.ledger.artifacts(run.id), visible = flow.posts[node.post].reads;
    const inputs = latest.filter(item => visible.some(dir => flow.artifacts[item.artifact] === dir || flow.artifacts[item.artifact].startsWith(`${dir}/`)))
      .map(({ artifact, version, sha256 }) => ({ artifact, version, sha256 }));
    return hash({ flow: run.flowHash, agent: run.agentVersions[flow.posts[node.post].agent], requirement: hash(run.input), inputs });
  }
  async drive(id) {
    for (let count = 0; count <= 51 && !this.closed; count++) {
      const run = await this.ledger.get(id);
      if (!run || run.status !== "running") return;
      const flow = await this.currentFlow(run);
      if (!flow) return;
      const node = flow.nodes.find(item => item.id === run.cursor);
      if (!node || !["task", "review"].includes(node.type)) { await this.halt(id, "流程游标无效，请新建运行。"); return; }
      const lineage = await this.lineage(run, flow, node);
      const steps = await this.ledger.steps(id);
      let step = steps.filter(item => item.node === node.id && item.status === "running").at(-1);
      if (!step) {
        const saved = await this.ledger.bookmark(id, node.id, lineage);
        if (saved) {
          const change = afterStep(flow, stateOf(run), { passed: true, verdict: saved.verdict });
          if (!await this.ledger.transition(id, ["running"], change.state, this.ledger.pool, run)) return;
          continue;
        }
        const attempt = await this.ledger.nextAttempt(id, node.id);
        step = await this.ledger.startStep({ runId: id, node: node.id, attempt, lineage });
        if (!step) return;
      } else if (step.lineage !== lineage) { await this.halt(id, "步骤输入血缘已变化，请核对。", step); return; }
      const job = step.taskId ? await this.messages.job(step.taskId) : null;
      if (job?.status === "completed") {
        await this.complete(run, flow, node, step);
        continue;
      }
      if (job && ["failed", "interrupted", "needs-review", "unconfirmed", "replica_missing", "cancelled"].includes(job.status)) {
        await this.halt(id, "岗位任务未正常完成，请核对任务与暂存产物。", step); return;
      }
      if (job && ["queued", "starting", "running", "steering"].includes(job.status)) {
        if (job.status === "queued") await this.messages.wake(step.threadId);
        return;
      }
      if (job) { await this.halt(id, "岗位任务状态无法确认，请核对。", step); return; }
      await this.dispatch(run, flow, node, step);
      return;
    }
    await this.halt(id, "流程连续推进超过上限，请核对运行记录。");
  }
  async dispatch(run, flow, node, step) {
    const owner = currentIdentity().userId, post = flow.posts[node.post], agentId = post.agent;
    this.permissionHub?.checkResource("agent", agentId, "use");
    await this.rpc.withAgent(owner, agentId, async () => {
      const workspace = this.workspaceFor(owner), staging = path.join(workspace, projectPaths(run.id).staging(node.id, step.attempt));
      if (!step.taskId) {
        if (!fs.existsSync(staging)) prepareStaging(workspace, run.id, node.id, step.attempt, { uid: fs.statSync(workspace).uid });
        else if (!fs.lstatSync(staging).isDirectory() || fs.lstatSync(staging).isSymbolicLink()) throw new Error("暂存目录不可用。");
        const session = await this.sessions.create({ runId: run.id, tools: post.tools });
        const bound = await this.ledger.bindStep(run.id, node.id, step.attempt, { taskId: randomUUID(), threadId: session.id });
        if (!bound) throw new Error("步骤绑定已变化。");
        step = bound;
      } else if (!fs.existsSync(staging)) throw new Error("已绑定任务的暂存目录不存在。");
      await this.messages.submitStep({ threadId: step.threadId, clientMessageId: step.taskId, text: node.message,
        params: { flowId: flow.id, runId: run.id, node: node.id, attempt: step.attempt } });
    });
  }
  async complete(run, flow, node, step) {
    const workspace = this.workspaceFor(currentIdentity().userId);
    const checked = checkStaging(workspace, run.id, flow, node, step.attempt);
    if (!checked.passed) {
      await this.halt(run.id, "暂存产物检查未通过，请核对这次尝试。", step, checked.checks); return;
    }
    const change = afterStep(flow, stateOf(run), { passed: true, verdict: checked.verdict });
    if (node.type === "review" && !["pass", "fail"].includes(checked.verdict)) {
      await this.halt(run.id, "审查结论不是 pass 或 fail，请核对暂存产物。", step, checked.checks); return;
    }
    if (step.publishStartedAt) {
      if (!publishedMatches(workspace, run.id, flow, checked.files)) { await this.halt(run.id, "发布结果无法确认，请核对项目目录和暂存产物。", step); return; }
    } else {
      step = await this.ledger.publishPhase(run.id, node.id, step.attempt, "started");
      if (!step) return;
      publish(workspace, run.id, flow, checked.files, { uid: fs.statSync(workspace).uid });
    }
    if (!step.publishFinishedAt) await this.ledger.publishPhase(run.id, node.id, step.attempt, "finished");
    await this.ledger.recordArtifacts(run.id, node.id, step.attempt, checked.files);
    // 审查打回的路径必须重做；清书签先于步骤完成，进程中断后重放仍是幂等的。
    if (node.type === "review" && checked.verdict === "fail" && change.state.status === "running")
      await this.ledger.clearBookmarks(run.id, reworkPath(flow, node.fail, node.id));
    await this.ledger.finishStep(run.id, node.id, step.attempt, { status: "passed", checks: checked.checks, verdict: checked.verdict });
    await this.ledger.transition(run.id, ["running"], change.state, this.ledger.pool, run);
  }
}
