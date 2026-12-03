import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadAgentRegistry } from '../server/modules/agents/registry.mjs';
import { startRun, afterStep, decide, resume, cancelRun, reworkPath } from '../server/modules/flows/engine.mjs';

const appRoot = path.resolve(import.meta.dirname, '..');
const flow = loadAgentRegistry(appRoot, { projectFile: 'examples/web-team/project.json' }).flows.get('web-squad');
const pass = { passed: true };

test('顺利走完：task → 关口批准 → task → task → 巡查通过 → 验收批准 → 完成', () => {
  let step = startRun(flow);
  assert.deepEqual(step.action, { type: 'step', node: 'write_prd' });
  assert.equal(step.state.stepCount, 1);
  step = afterStep(flow, step.state, pass);
  assert.deepEqual([step.state.status, step.action], ['waiting', { type: 'gate', node: 'confirm_prd' }]);
  step = decide(flow, step.state, { decision: 'approve' });
  assert.deepEqual(step.cleared, []);
  assert.equal(step.action.node, 'wireframe');
  step = afterStep(flow, step.state, pass);
  step = afterStep(flow, step.state, pass);
  assert.equal(step.action.node, 'walkthrough');
  step = afterStep(flow, step.state, { passed: true, verdict: 'pass' });
  assert.deepEqual(step.action, { type: 'gate', node: 'accept' });
  step = decide(flow, step.state, { decision: 'approve' });
  assert.deepEqual([step.state.status, step.action.type, step.state.stepCount], ['completed', 'done', 6]);
});

test('巡查不通过在 maxRetries 内自动返工，超出后停在返工节点待核对；主人可以继续', () => {
  let step = startRun(flow);
  step = afterStep(flow, step.state, pass);
  step = decide(flow, step.state, { decision: 'approve' });
  step = afterStep(flow, step.state, pass); // wireframe
  step = afterStep(flow, step.state, pass); // build
  for (const round of [1, 2]) {
    step = afterStep(flow, step.state, { passed: true, verdict: 'fail' });
    assert.deepEqual(step.action, { type: 'step', node: 'build' }, `第 ${round} 次返工`);
    assert.equal(step.state.retries.walkthrough, round);
    step = afterStep(flow, step.state, pass);
  }
  step = afterStep(flow, step.state, { passed: true, verdict: 'fail' });
  assert.equal(step.state.status, 'needs-review');
  assert.equal(step.state.cursor, 'build');
  assert.match(step.state.reason, /已返工 2 次/);
  step = resume(flow, step.state);
  assert.deepEqual([step.state.status, step.action], ['running', { type: 'step', node: 'build' }]);
});

test('检查不通过、结论字段不是 pass/fail：停下待核对，不自动重试', () => {
  let step = startRun(flow);
  const failed = afterStep(flow, step.state, { passed: false, reason: '产物 prd 不存在。' });
  assert.deepEqual([failed.state.status, failed.state.cursor, failed.state.reason], ['needs-review', 'write_prd', '产物 prd 不存在。']);
  assert.throws(() => afterStep(flow, failed.state, pass), /不能记录步骤结果/);
  step = afterStep(flow, step.state, pass);
  step = decide(flow, step.state, { decision: 'approve' });
  step = afterStep(flow, step.state, pass);
  step = afterStep(flow, step.state, pass);
  for (const verdict of ['PASS', undefined, 1]) {
    const odd = afterStep(flow, step.state, { passed: true, verdict });
    assert.equal(odd.state.status, 'needs-review');
    assert.match(odd.state.reason, /只接受 "pass" 或 "fail"/);
  }
});

test('关口打回：必须写意见，作废返工路径上的书签，返工计数清零', () => {
  let step = startRun(flow);
  step = afterStep(flow, step.state, pass);
  assert.throws(() => decide(flow, step.state, { decision: 'reject' }), /必须写意见/);
  assert.throws(() => decide(flow, step.state, { decision: 'reject', comment: 'x'.repeat(4001) }), /必须写意见/);
  assert.throws(() => decide(flow, step.state, { decision: 'maybe' }), /approve 或 reject/);
  const rejected = decide(flow, step.state, { decision: 'reject', comment: '补上报名截止时间' });
  assert.deepEqual(rejected.action, { type: 'step', node: 'write_prd' });
  assert.deepEqual(rejected.cleared, ['write_prd']);
  // 验收打回到开发：开发与巡查都要重做，计数清零。
  step = afterStep(flow, rejected.state, pass);
  step = decide(flow, step.state, { decision: 'approve' });
  step = afterStep(flow, step.state, pass);
  step = afterStep(flow, step.state, pass);
  step = afterStep(flow, step.state, { passed: true, verdict: 'fail' });
  step = afterStep(flow, step.state, pass);
  step = afterStep(flow, step.state, { passed: true, verdict: 'pass' });
  assert.equal(step.state.retries.walkthrough, 1);
  const back = decide(flow, step.state, { decision: 'reject', comment: '手机上按钮太小' });
  assert.deepEqual(back.cleared, ['build', 'walkthrough']);
  assert.deepEqual(back.state.retries, {});
  assert.equal(back.action.node, 'build');
  assert.deepEqual(reworkPath(flow, 'write_prd', 'accept'), ['write_prd', 'confirm_prd', 'wireframe', 'build', 'walkthrough']);
  // 打回目标走不回这个关口时，也必须重做它本身，不能按书签跳过。
  const branch = { id: 'branch', nodes: [{ id: 'draft', type: 'task', next: 'check' }, { id: 'check', type: 'gate', next: 'done', reject: 'fix' },
    { id: 'fix', type: 'task', next: 'done' }, { id: 'done', type: 'done' }] };
  assert.deepEqual(reworkPath(branch, 'fix', 'check'), ['fix']);
});

test('maxSteps：进入第 maxSteps+1 个节点前停下待核对，继续时不再拦这一次；状态不对时拒绝操作', () => {
  const small = { ...flow, maxSteps: 2 };
  let step = startRun(small);
  step = afterStep(small, step.state, pass); // 进入 confirm_prd，第 2 步
  step = decide(small, step.state, { decision: 'approve' });
  assert.deepEqual([step.state.status, step.state.cursor, step.state.stepCount], ['needs-review', 'wireframe', 2]);
  assert.match(step.state.reason, /maxSteps=2/);
  step = resume(small, step.state);
  assert.deepEqual([step.action, step.state.stepCount], [{ type: 'step', node: 'wireframe' }, 3]);
  assert.throws(() => decide(small, step.state, { decision: 'approve' }), /不能拍板/);
  assert.throws(() => resume(small, step.state), /不能继续/);
  const cancelled = cancelRun(step.state);
  assert.equal(cancelled.state.status, 'cancelled');
  assert.throws(() => cancelRun(cancelled.state), /不能再结束/);
});
