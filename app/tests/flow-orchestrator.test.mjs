import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { loadAgentRegistry } from '../server/modules/agents/registry.mjs';
import { currentIdentity, runOwner } from '../server/modules/accounts/context.mjs';
import { FlowOrchestrator } from '../server/modules/flows/orchestrator.mjs';
import { MessageService } from '../server/modules/messages/index.mjs';
import { startRun } from '../server/modules/flows/engine.mjs';
import { checkStaging, prepareProject, prepareStaging, publish } from '../server/modules/flows/project.mjs';
import { FakeRpc, tempRoot, until } from './helpers.mjs';

const base = loadAgentRegistry(path.resolve(import.meta.dirname, '..'), { projectFile: 'examples/web-team/project.json' });
const flow = base.flows.get('web-squad');
const registry = { flows: base.flows, defaultAgent: base.defaultAgent,
  get: id => ({ definition: { expected: id } }) };
const OWNER = randomUUID(), FOREIGN = randomUUID();

class MemoryLedger {
  constructor() { this.pool = this; this.runs = new Map(); this.rows = new Map(); this.files = new Map(); this.votes = new Map(); }
  mine(id) { const run = this.runs.get(id); return run?.ownerId === currentIdentity()?.userId ? run : null; }
  async create({ id, flow, agentVersions, input, state }) {
    const now = new Date().toISOString();
    const run = { id, ownerId: currentIdentity().userId, flowId: flow.id, flowHash: flow.hash, agentVersions, input,
      ...state, createdAt: now, updatedAt: now, finishedAt: null };
    this.runs.set(id, run); this.rows.set(id, []); this.files.set(id, []); this.votes.set(id, []); return run;
  }
  async get(id) { return this.mine(id) || undefined; }
  async list() { return [...this.runs.values()].filter(run => run.ownerId === currentIdentity()?.userId).reverse(); }
  async recoverable() { return [...this.runs.values()].filter(run => run.status === 'running').map(({ id, ownerId }) => ({ id, ownerId })); }
  async transition(id, expected, state, client, guard) {
    const run = this.mine(id);
    if (!run || !expected.includes(run.status) || (guard && (guard.cursor !== run.cursor || guard.stepCount !== run.stepCount))) return null;
    Object.assign(run, state, { updatedAt: new Date().toISOString() }); return run;
  }
  async invalidate(id, reason) { const run = this.mine(id); if (!run) return null; Object.assign(run, { status: 'invalidated', reason }); return run; }
  async nextAttempt(id, node) { return Math.max(0, ...this.rows.get(id).filter(step => step.node === node).map(step => step.attempt)) + 1; }
  async startStep({ runId, node, attempt, lineage }) {
    const run = this.mine(runId); if (run?.status !== 'running' || run.cursor !== node) return null;
    const step = { node, attempt, lineage, status: 'running', taskId: null, threadId: null, publishStartedAt: null, publishFinishedAt: null,
      checks: null, verdict: null, createdAt: new Date().toISOString(), finishedAt: null };
    this.rows.get(runId).push(step); return step;
  }
  async bindStep(id, node, attempt, { taskId, threadId }) {
    const step = await this.step(id, node, attempt); if (!step || step.taskId) return null;
    Object.assign(step, { taskId, threadId }); return step;
  }
  async publishPhase(id, node, attempt, phase) {
    const step = await this.step(id, node, attempt); if (!step || step.status !== 'running') return null;
    if (phase === 'started') step.publishStartedAt = new Date().toISOString();
    else if (step.publishStartedAt) step.publishFinishedAt = new Date().toISOString();
    return step;
  }
  async finishStep(id, node, attempt, fields) {
    const step = await this.step(id, node, attempt); if (!step || step.status !== 'running') return null;
    Object.assign(step, fields, { finishedAt: new Date().toISOString() }); return step;
  }
  async halt(id, reason, step = null, checks = null) {
    const run = this.mine(id); if (!run || run.status !== 'running') return null;
    if (step) await this.finishStep(id, step.node, step.attempt, { status: 'needs-review', error: reason, checks });
    Object.assign(run, { status: 'needs-review', reason }); return run;
  }
  async cancel(id, expectedRun, state, step = null) {
    const updated = await this.transition(id, [expectedRun.status], state, this.pool, expectedRun);
    if (!updated) return null;
    if (step) await this.finishStep(id, step.node, step.attempt, { status: 'cancelled' });
    return updated;
  }
  async steps(id) { return this.mine(id) ? this.rows.get(id) : []; }
  async step(id, node, attempt) { return (await this.steps(id)).find(step => step.node === node && step.attempt === attempt) || null; }
  async bookmark(id, node, lineage) { return (await this.steps(id)).findLast(step => step.node === node && step.lineage === lineage && step.status === 'passed') || null; }
  async clearBookmarks(id, nodes) {
    let cleared = 0;
    for (const step of await this.steps(id)) if (nodes.includes(step.node) && step.status === 'passed') { step.status = 'cleared'; cleared++; }
    return cleared;
  }
  async recordArtifacts(id, node, attempt, files) {
    const rows = this.files.get(id);
    for (const file of files) if (!rows.some(row => row.artifact === file.artifact && row.node === node && row.attempt === attempt))
      rows.push({ artifact: file.artifact, sha256: file.sha256, node, attempt, version: 1 + Math.max(0, ...rows.filter(row => row.artifact === file.artifact).map(row => row.version)) });
    return rows;
  }
  async artifacts(id) {
    if (!this.mine(id)) return [];
    const rows = this.files.get(id); return [...new Map(rows.map(row => [row.artifact, row])).values()];
  }
  async decide({ id, runId, node, decision, comment, state, cleared }) {
    const run = this.mine(runId); if (run?.status !== 'waiting' || run.cursor !== node) return null;
    this.votes.get(runId).push({ id, node, decision, comment, decidedAt: new Date().toISOString() });
    for (const step of this.rows.get(runId)) if (cleared.includes(step.node) && step.status === 'passed') step.status = 'cleared';
    Object.assign(run, state); return run;
  }
  async decisions(id) { return this.mine(id) ? this.votes.get(id) : []; }
}

class StepMessages extends EventEmitter {
  constructor(rpc) { super(); this.rpc = rpc; this.jobs = new Map(); this.submissions = 0; }
  async job(id) { const job = this.jobs.get(id); return job?.userId === currentIdentity()?.userId ? job : null; }
  async submitStep({ threadId, clientMessageId, text, params }) {
    const old = await this.job(clientMessageId); if (old) return old;
    this.submissions++;
    const job = { id: clientMessageId, threadId, params, text, userId: currentIdentity().userId, status: 'queued' };
    this.jobs.set(job.id, job);
    const response = await this.rpc.request('turn/start', { threadId, clientUserMessageId: clientMessageId, input: [{ type: 'text', text }] });
    Object.assign(job, { status: 'running', turnId: response.turn.id }); return job;
  }
  async wake() {}
  async stopStep({ taskId }) { const job = await this.job(taskId); if (job?.status === 'queued') job.status = 'cancelled'; }
  finish(job, status = 'completed') {
    this.rpc.finish(job.threadId, status === 'completed' ? 'completed' : 'failed');
    job.status = status;
    this.emit('stepOutcome', { userId: job.userId, params: job.params, taskId: job.id, status });
  }
}

function rig(t) {
  const root = tempRoot(t), workspace = path.join(root, 'workspace/users', OWNER);
  const ledger = new MemoryLedger(), rpc = new FakeRpc(), messages = new StepMessages(rpc), agents = [];
  rpc.withAgent = (owner, agent, operation) => runOwner(owner, async () => {
    agents.push(agent); fs.mkdirSync(path.join(root, 'workspace/users', owner), { recursive: true }); return operation();
  });
  const sessions = { create: async () => {
    const result = await rpc.request('thread/start', { cwd: workspace }); return { id: result.thread.id };
  } };
  const service = () => new FlowOrchestrator({ ledger, registry, messages, sessions, rpc,
    workspaceFor: owner => path.join(root, 'workspace/users', owner) });
  return { root, workspace, ledger, rpc, messages, agents, service };
}
const runAs = (owner, operation) => runOwner(owner, operation);
const current = (r, id) => runAs(OWNER, () => r.ledger.get(id));
async function jobAt(r, index) {
  await until(() => [...r.messages.jobs.values()][index]?.status === 'running');
  return [...r.messages.jobs.values()][index];
}
function stage(r, job, content) {
  const node = flow.nodes.find(item => item.id === job.params.node), artifact = node.outputs[0];
  const file = path.join(r.workspace, `projects/${job.params.runId}/steps/${node.id}/${job.params.attempt}`, flow.artifacts[artifact]);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content);
}

test('示例流程：岗位运行时依次派发，暂存检查后发布，审查通过且关口批准后完成', async t => {
  const r = rig(t), service = await r.service().open(); t.after(() => service.close());
  const { id } = await runAs(OWNER, () => service.create({ flowId: flow.id, input: '做一个读书会报名页' }));
  let job = await jobAt(r, 0); assert.equal(job.params.node, 'write_prd');
  stage(r, job, '# 读书会报名页\n'); r.messages.finish(job);
  await until(async () => (await current(r, id)).status === 'waiting');
  assert.equal(fs.readFileSync(path.join(r.workspace, `projects/${id}/artifacts/docs/prd.md`), 'utf8'), '# 读书会报名页\n');
  await runAs(OWNER, () => service.decision(id, { decision: 'approve' }));
  job = await jobAt(r, 1); assert.equal(job.params.node, 'wireframe');
  stage(r, job, '<html><body>线框</body></html>'); r.messages.finish(job);
  job = await jobAt(r, 2); assert.equal(job.params.node, 'build');
  stage(r, job, '<html><body>报名页</body></html>'); r.messages.finish(job);
  job = await jobAt(r, 3); assert.equal(job.params.node, 'walkthrough');
  stage(r, job, '{"verdict":"pass"}'); r.messages.finish(job);
  await until(async () => (await current(r, id)).status === 'waiting');
  await runAs(OWNER, () => service.decision(id, { decision: 'approve' }));
  await until(async () => (await current(r, id)).status === 'completed');
  assert.deepEqual(r.agents, ['product', 'product', 'designer', 'developer', 'designer']);
  assert.equal(r.messages.submissions, 4);
  assert.deepEqual((await runAs(OWNER, () => service.get(id))).artifacts.map(item => item.artifact), ['prd', 'wireframe', 'site', 'review']);
  assert.equal((await runAs(OWNER, () => service.staged(id, 'build', '1', 'site'))).content, '<html><body>报名页</body></html>');
  await assert.rejects(runAs(FOREIGN, () => service.get(id)), error => error.status === 404);
  await assert.rejects(runAs(OWNER, () => service.staged(id, 'build', '1', 'prd')), error => error.status === 404);
});

test('恢复：步骤已记账但尚未派发，以及绑定任务后尚未提交，都只提交一次', async t => {
  const r = rig(t), service = r.service();
  await r.rpc.withAgent(OWNER, 'product', () => prepareProject(r.workspace, randomUUID(), '占位'));
  const id = randomUUID();
  await runAs(OWNER, async () => {
    prepareProject(r.workspace, id, '需求');
    const run = await r.ledger.create({ id, flow, agentVersions: service.versions(flow), input: '需求', state: startRun(flow).state });
    await r.ledger.startStep({ runId: id, node: 'write_prd', attempt: 1, lineage: await service.lineage(run, flow, flow.nodes[0]) });
  });
  const first = await service.open();
  await jobAt(r, 0); assert.equal(r.messages.submissions, 1);
  await first.close();
  const second = await r.service().open(); t.after(() => second.close());
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(r.messages.submissions, 1);
  const id2 = randomUUID();
  await runAs(OWNER, async () => {
    prepareProject(r.workspace, id2, '需求二');
    const run = await r.ledger.create({ id: id2, flow, agentVersions: service.versions(flow), input: '需求二', state: startRun(flow).state });
    const step = await r.ledger.startStep({ runId: id2, node: 'write_prd', attempt: 1, lineage: await service.lineage(run, flow, flow.nodes[0]) });
    prepareStaging(r.workspace, id2, 'write_prd', 1);
    const session = await r.sessions?.create?.() || await r.rpc.request('thread/start', { cwd: r.workspace });
    await r.ledger.bindStep(id2, 'write_prd', step.attempt, { taskId: randomUUID(), threadId: session.id || session.thread.id });
  });
  second.kick(OWNER, id2);
  await jobAt(r, 1); assert.equal(r.messages.submissions, 2);
  second.kick(OWNER, id2);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(r.messages.submissions, 2);
});

test('恢复：暂存完成后继续发布；发布标记已写只核对哈希，不重复发布', async t => {
  const r = rig(t), seed = r.service();
  await r.rpc.withAgent(OWNER, 'product', () => {});
  async function prepared({ marked, published }) {
    const id = randomUUID(), taskId = randomUUID();
    await runAs(OWNER, async () => {
      prepareProject(r.workspace, id, '需求');
      const run = await r.ledger.create({ id, flow, agentVersions: seed.versions(flow), input: '需求', state: startRun(flow).state });
      const step = await r.ledger.startStep({ runId: id, node: 'write_prd', attempt: 1, lineage: await seed.lineage(run, flow, flow.nodes[0]) });
      prepareStaging(r.workspace, id, 'write_prd', 1);
      const thread = await r.rpc.request('thread/start', { cwd: r.workspace });
      await r.ledger.bindStep(id, 'write_prd', step.attempt, { taskId, threadId: thread.thread.id });
      fs.mkdirSync(path.join(r.workspace, `projects/${id}/steps/write_prd/1/docs`), { recursive: true });
      fs.writeFileSync(path.join(r.workspace, `projects/${id}/steps/write_prd/1/docs/prd.md`), '# 已写入\n');
      if (marked) await r.ledger.publishPhase(id, 'write_prd', 1, 'started');
      if (published) publish(r.workspace, id, flow, checkStaging(r.workspace, id, flow, flow.nodes[0], 1).files);
      r.messages.jobs.set(taskId, { id: taskId, userId: OWNER, threadId: thread.thread.id, status: 'completed', params: { flowId: flow.id, runId: id, node: 'write_prd', attempt: 1 } });
    });
    return id;
  }
  const normal = await prepared({ marked: false, published: false });
  const resumed = await prepared({ marked: true, published: true });
  const uncertain = await prepared({ marked: true, published: false });
  const service = await r.service().open(); t.after(() => service.close());
  await until(async () => (await current(r, normal)).status === 'waiting' && (await current(r, resumed)).status === 'waiting'
    && (await current(r, uncertain)).status === 'needs-review');
  assert.equal((await runAs(OWNER, () => r.ledger.artifacts(resumed))).length, 1);
  service.kick(OWNER, resumed);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await runAs(OWNER, () => r.ledger.artifacts(resumed))).length, 1);
  assert.match((await current(r, uncertain)).reason, /无法确认/);
});

test('检查失败：步骤与运行同时停下，重启不会派发下一次尝试', async t => {
  const r = rig(t), service = await r.service().open();
  const { id } = await runAs(OWNER, () => service.create({ flowId: flow.id, input: '需求' }));
  const job = await jobAt(r, 0);
  r.messages.finish(job);
  await until(async () => (await current(r, id)).status === 'needs-review');
  assert.equal((await runAs(OWNER, () => r.ledger.step(id, 'write_prd', 1))).status, 'needs-review');
  await service.close();
  const recovered = await r.service().open(); t.after(() => recovered.close());
  assert.equal(r.messages.submissions, 1);
  assert.equal((await runAs(OWNER, () => r.ledger.steps(id))).length, 1);
});

test('关口打回会清除书签；审查 fail 按 maxRetries 返工，超出后停下待核对', async t => {
  const r = rig(t), service = await r.service().open(); t.after(() => service.close());
  const { id } = await runAs(OWNER, () => service.create({ flowId: flow.id, input: '需求' }));
  let job = await jobAt(r, 0); stage(r, job, '# 第一版\n'); r.messages.finish(job);
  await until(async () => (await current(r, id)).status === 'waiting');
  await runAs(OWNER, () => service.decision(id, { decision: 'reject', comment: '补充验收标准' }));
  job = await jobAt(r, 1); assert.deepEqual([job.params.node, job.params.attempt], ['write_prd', 2]);
  stage(r, job, '# 第二版\n'); r.messages.finish(job);
  await until(async () => (await current(r, id)).status === 'waiting');
  await runAs(OWNER, () => service.decision(id, { decision: 'approve' }));
  job = await jobAt(r, 2); stage(r, job, '<html><body>线框</body></html>'); r.messages.finish(job);
  for (let n = 1; n <= 3; n++) {
    job = await jobAt(r, 2 * n + 1);
    assert.deepEqual([job.params.node, job.params.attempt], ['build', n]);
    stage(r, job, `<html><body>第 ${n} 版</body></html>`); r.messages.finish(job);
    job = await jobAt(r, 2 * n + 2);
    assert.deepEqual([job.params.node, job.params.attempt], ['walkthrough', n]);
    stage(r, job, '{"verdict":"fail"}'); r.messages.finish(job);
    if (n < 3) {
      await jobAt(r, 2 * n + 3);
      assert.equal((await runAs(OWNER, () => r.ledger.step(id, 'build', n))).status, 'cleared', '审查打回的旧书签不能跳过返工');
    }
  }
  await until(async () => (await current(r, id)).status === 'needs-review');
  assert.equal((await current(r, id)).retries.walkthrough, 3);
  assert.equal(r.messages.submissions, 9);
  assert.equal((await runAs(OWNER, () => service.get(id))).decisions[0].comment, '补充验收标准');
});

test('取消与版本变化：终态不再派发；重启时流程版本不匹配即作废', async t => {
  const r = rig(t), service = await r.service().open(); t.after(() => service.close());
  const { id } = await runAs(OWNER, () => service.create({ flowId: flow.id, input: '需求' }));
  await jobAt(r, 0);
  assert.equal((await runAs(OWNER, () => service.cancel(id, {}))).run.status, 'cancelled');
  assert.equal((await runAs(OWNER, () => r.ledger.step(id, 'write_prd', 1))).status, 'cancelled');
  await assert.rejects(runAs(OWNER, () => service.cancel(id, {})), error => error.status === 409);
  const count = r.messages.submissions;
  r.messages.finish([...r.messages.jobs.values()][0]);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(r.messages.submissions, count);
  const wrong = randomUUID();
  await runAs(OWNER, async () => {
    const state = startRun(flow).state;
    await r.ledger.create({ id: wrong, flow, agentVersions: { product: 'old' }, input: '旧版本', state });
  });
  service.kick(OWNER, wrong);
  await until(async () => (await current(r, wrong)).status === 'invalidated');
  const stale = randomUUID();
  await runAs(OWNER, () => r.ledger.create({ id: stale, flow: { ...flow, hash: 'old' }, agentVersions: service.versions(flow),
    input: '旧声明', state: startRun(flow).state }));
  await assert.rejects(runAs(OWNER, () => service.staged(stale, 'write_prd', '1', 'prd')), error => error.status === 409);
});

test('流程取消：在会话所属运行环境中结束排队任务或中断已发送 Turn', async () => {
  let leased = false;
  const calls = [];
  const job = { id: randomUUID(), threadId: randomUUID(), workflow: 'flow-step', status: 'queued' };
  const service = Object.create(MessageService.prototype);
  service.rpc = { multi: true, onThread: async () => leased, withThread: async (id, operation) => {
    assert.equal(id, job.threadId); leased = true;
    try { return await operation(); } finally { leased = false; }
  }, request: async (method, params) => { calls.push([method, params]); } };
  service.serial = async (id, operation) => { assert.equal(id, job.threadId); return operation(); };
  service.job = async id => id === job.id ? job : null;
  service.store = { patch: async (id, fields, expected) => { calls.push(['patch', id, fields, expected]); } };
  await service.stopStep({ taskId: job.id, threadId: job.threadId });
  assert.deepEqual(calls.shift(), ['patch', job.id, { status: 'cancelled' }, ['queued']]);
  job.status = 'running'; job.turnId = randomUUID();
  await service.stopStep({ taskId: job.id, threadId: job.threadId });
  assert.deepEqual(calls.shift(), ['turn/interrupt', { threadId: job.threadId, turnId: job.turnId }]);
  assert.equal(leased, false);
});
