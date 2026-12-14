// 由 npm run test:data 启动的临时 PostgreSQL 运行；不读取任何真实 .env。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabase, migrate, identity } from '../server/modules/data/database.mjs';
import { Repository } from '../server/modules/data/repository.mjs';
import { RunLedger } from '../server/modules/flows/ledger.mjs';
import { loadAgentRegistry } from '../server/modules/agents/registry.mjs';
import { startRun, afterStep, decide } from '../server/modules/flows/engine.mjs';

const url = process.env.DATA_TEST_DATABASE_URL;
if (!url) throw new Error('请通过 npm run test:data 启动隔离服务。');
const appRoot = path.resolve(import.meta.dirname, '..');
const flow = loadAgentRegistry(appRoot, { projectFile: 'examples/web-team/project.json' }).flows.get('web-squad');

async function setup(t) {
  const pool = await openDatabase(url); t.after(() => pool.end());
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-runs-pg-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await migrate(pool);
  const scope = identity(root);
  await new Repository(pool, scope).initialize();
  const ledger = new RunLedger(pool, scope);
  const versions = { product: 'a'.repeat(64), designer: 'b'.repeat(64), developer: 'c'.repeat(64) };
  const create = async () => { const id = randomUUID(); return ledger.create({ id, flow, agentVersions: versions, input: '读书会报名页', state: startRun(flow).state }); };
  return { pool, scope, ledger, create, versions };
}

test('运行：创建、读取、列表只看自己的；状态迁移带期望状态，并发推进只生效一次', async t => {
  const { pool, scope, ledger, create, versions } = await setup(t);
  const run = await create();
  assert.deepEqual([run.status, run.cursor, run.stepCount, run.flowId, run.flowHash], ['running', 'write_prd', 1, 'web-squad', flow.hash]);
  assert.deepEqual(run.agentVersions, versions);
  assert.equal((await ledger.get(run.id)).input, '读书会报名页');
  assert.deepEqual((await ledger.list()).map(item => item.id), [run.id]);
  assert.deepEqual(await ledger.recoverable(), [{ ownerId: scope.ownerId, id: run.id }]);
  const foreign = new RunLedger(pool, { ...scope, ownerId: randomUUID() });
  assert.equal(await foreign.get(run.id), undefined);
  assert.deepEqual(await foreign.list(), []);
  assert.equal(await foreign.transition(run.id, ['running'], { ...run, status: 'cancelled' }), null);
  const next = afterStep(flow, run, { passed: true }).state;
  const results = await Promise.all([ledger.transition(run.id, ['running'], next), ledger.transition(run.id, ['running'], next)]);
  assert.equal(results.filter(Boolean).length, 1);
  const waiting = await ledger.get(run.id);
  assert.deepEqual([waiting.status, waiting.cursor, waiting.finishedAt], ['waiting', 'confirm_prd', null]);
  assert.deepEqual(await ledger.recoverable(), [], '等待主人拍板的关口不重新派发');
  const invalid = await ledger.invalidate(run.id, 'Agent product 的版本已变化，请重新开始运行。');
  assert.deepEqual([invalid.status, invalid.reason], ['invalidated', 'Agent product 的版本已变化，请重新开始运行。']);
  assert.ok(invalid.finishedAt);
  assert.equal(await ledger.invalidate(run.id, '再作废一次'), null);
});

test('步骤：尝试号递增，绑定任务与会话，结束带期望状态；书签按血缘命中，打回后作废', async t => {
  const { ledger, create } = await setup(t);
  const run = await create();
  assert.equal(await ledger.nextAttempt(run.id, 'write_prd'), 1);
  const step = await ledger.startStep({ runId: run.id, node: 'write_prd', attempt: 1, lineage: 'L1' });
  assert.deepEqual([step.status, step.attempt], ['running', 1]);
  await assert.rejects(() => ledger.startStep({ runId: run.id, node: 'write_prd', attempt: 1, lineage: 'L1' }), /duplicate key/);
  assert.equal(await ledger.nextAttempt(run.id, 'write_prd'), 2);
  assert.equal((await ledger.bindStep(run.id, 'write_prd', 1, { taskId: 'task-1', threadId: 'thread-1' })).taskId, 'task-1');
  assert.equal(await ledger.bindStep(run.id, 'write_prd', 1, { taskId: 'task-2', threadId: 'thread-2' }), null, '绑定后不能换任务 ID');
  const started = await ledger.publishPhase(run.id, 'write_prd', 1, 'started');
  assert.ok(started.publishStartedAt && !started.publishFinishedAt);
  assert.equal(await ledger.publishPhase(run.id, 'write_prd', 1, 'started'), null, '发布起点只记录一次');
  assert.ok((await ledger.publishPhase(run.id, 'write_prd', 1, 'finished')).publishFinishedAt);
  const checks = [{ id: 'file-exists', passed: true, detail: '1 个产物' }];
  const passed = await ledger.finishStep(run.id, 'write_prd', 1, { status: 'passed', checks });
  assert.deepEqual([passed.status, passed.checks], ['passed', checks]);
  assert.equal(await ledger.finishStep(run.id, 'write_prd', 1, { status: 'failed' }), null, '已结束的步骤不能再改');
  assert.equal((await ledger.bookmark(run.id, 'write_prd', 'L1')).attempt, 1);
  assert.equal(await ledger.bookmark(run.id, 'write_prd', 'L2'), null);
  assert.equal(await ledger.clearBookmarks(run.id, ['write_prd', 'wireframe']), 1);
  assert.equal(await ledger.bookmark(run.id, 'write_prd', 'L1'), null);
  assert.equal((await ledger.steps(run.id))[0].status, 'cleared');
  const foreign = new RunLedger(ledger.pool, { ...ledger.scope, ownerId: randomUUID() });
  assert.equal(await foreign.startStep({ runId: run.id, node: 'build', attempt: 1, lineage: 'x' }), null, '别人的运行不能写步骤');
});

test('待核对：步骤和运行在同一事务停下，恢复列表不再派发', async t => {
  const { ledger, create } = await setup(t);
  const run = await create();
  const step = await ledger.startStep({ runId: run.id, node: 'write_prd', attempt: 1, lineage: 'L1' });
  const checks = [{ id: 'file-exists', label: '产物文件存在', passed: false }];
  const stopped = await ledger.halt(run.id, '暂存产物检查未通过。', step, checks);
  assert.equal(stopped.status, 'needs-review');
  assert.deepEqual((await ledger.step(run.id, 'write_prd', 1)).checks, checks);
  assert.equal((await ledger.step(run.id, 'write_prd', 1)).status, 'needs-review');
  assert.deepEqual(await ledger.recoverable(), []);
  assert.equal(await ledger.halt(run.id, '重复停下。', step, checks), null);
});

test('取消：运行与正在执行的尝试同时落账', async t => {
  const { ledger, create } = await setup(t);
  const run = await create();
  const step = await ledger.startStep({ runId: run.id, node: 'write_prd', attempt: 1, lineage: 'L1' });
  const cancelled = await ledger.cancel(run.id, run, { ...run, status: 'cancelled' }, step);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await ledger.step(run.id, 'write_prd', 1)).status, 'cancelled');
  assert.deepEqual(await ledger.recoverable(), []);
});

test('产物：每次发布版本递增，最新版本按产物取；决议与状态同一事务，过期的拍板不写入', async t => {
  const { ledger, create } = await setup(t);
  const run = await create();
  const sha = n => String(n).repeat(64);
  assert.deepEqual((await ledger.recordArtifacts(run.id, 'write_prd', 1, [{ artifact: 'prd', sha256: sha(1) }])).map(item => item.version), [1]);
  assert.deepEqual((await ledger.recordArtifacts(run.id, 'write_prd', 1, [{ artifact: 'prd', sha256: sha(1) }])).map(item => item.version), [1], '重启补记同一尝试不增加版本');
  await assert.rejects(() => ledger.recordArtifacts(run.id, 'write_prd', 1, [{ artifact: 'prd', sha256: sha(3) }]), error => error.status === 409);
  await ledger.recordArtifacts(run.id, 'write_prd', 2, [{ artifact: 'prd', sha256: sha(2) }]);
  const latest = await ledger.artifacts(run.id);
  assert.deepEqual(latest.map(item => [item.artifact, item.version, item.sha256, item.attempt]), [['prd', 2, sha(2), 2]]);
  await assert.rejects(() => ledger.recordArtifacts(run.id, 'write_prd', 3, [{ artifact: 'prd', sha256: 'not-a-hash' }]), /run_artifacts_sha256_check/);
  // 别人的运行：锁不到就不写，版本也不会记到别人名下。
  const foreign = new RunLedger(ledger.pool, { ...ledger.scope, ownerId: randomUUID() });
  await assert.rejects(() => foreign.recordArtifacts(run.id, 'write_prd', 3, [{ artifact: 'prd', sha256: sha(3) }]), error => error.status === 404);
  assert.equal((await ledger.artifacts(run.id))[0].version, 2);

  const waiting = await ledger.transition(run.id, ['running'], afterStep(flow, run, { passed: true }).state);
  const rejected = decide(flow, waiting, { decision: 'reject', comment: '补上截止时间' });
  const owner = ledger.scope.ownerId;
  // node 与游标不符：张冠李戴的决议不写。
  assert.equal(await ledger.decide({ id: randomUUID(), runId: run.id, node: 'accept', decision: 'approve', decidedBy: owner,
    expectedCursor: 'confirm_prd', state: decide(flow, waiting, { decision: 'approve' }).state }), null);
  const decided = await ledger.decide({ id: randomUUID(), runId: run.id, node: 'confirm_prd', decision: 'reject', comment: '补上截止时间',
    decidedBy: owner, expectedCursor: 'confirm_prd', state: rejected.state, cleared: rejected.cleared });
  assert.deepEqual([decided.status, decided.cursor], ['running', 'write_prd']);
  assert.equal(await ledger.decide({ id: randomUUID(), runId: run.id, node: 'confirm_prd', decision: 'approve', decidedBy: owner,
    expectedCursor: 'confirm_prd', state: decide(flow, waiting, { decision: 'approve' }).state }), null, '运行已不在等这个关口');
  const decisions = await ledger.decisions(run.id);
  assert.deepEqual(decisions.map(item => [item.node, item.decision, item.comment]), [['confirm_prd', 'reject', '补上截止时间']]);
  // 数据库约束兜底：打回必须带意见。
  await assert.rejects(() => ledger.pool.query(`INSERT INTO agent_data.run_decisions(instance_id,id,run_id,owner_id,node,decision,comment,decided_by)
    VALUES($1,$2,$3,$4,'confirm_prd','reject','  ',$4)`, [ledger.instanceId, randomUUID(), run.id, owner]), /run_decisions_check/);
});

test('运行会话：绑定时记下所属运行，普通会话列表看不到，按 id 仍能读取；运行号不能改绑', async t => {
  const { ledger, create } = await setup(t);
  const run = await create();
  const repository = new Repository(ledger.pool, ledger.scope);
  const step = randomUUID(), chat = randomUUID();
  await repository.saveAgent({ hash: 'h'.repeat(64) });
  await repository.bind(step, 'h'.repeat(64), '/w', '', 'developer', run.id);
  await repository.bind(chat, 'h'.repeat(64), '/w', '', 'developer');
  assert.deepEqual((await repository.listConversations()).map(item => item.id), [chat]);
  assert.equal((await repository.conversation(step)).run_id, run.id);
  await assert.rejects(() => repository.bind(step, 'h'.repeat(64), '/w', '', 'developer'), /会话归属或 Agent 版本冲突/);
  await assert.rejects(() => repository.bind(chat, 'h'.repeat(64), '/w', '', 'developer', run.id), /会话归属或 Agent 版本冲突/);
});
