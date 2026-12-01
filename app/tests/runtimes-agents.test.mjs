import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { RuntimePool, RUNTIME_LIMIT, USER_RUNTIME_LIMIT, runtimeKey } from '../server/modules/runtimes/pool.mjs';
import { RuntimeRouter } from '../server/modules/runtimes/router.mjs';
import { prepareDirectories, prepareAgentDirectories } from '../server/modules/runtimes/directories.mjs';
import { OWNER_A as A, OWNER_B as B } from './accounts-fixture.mjs';
import { runOwner } from '../server/modules/accounts/context.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t) {
  const created = [], closed = [], lost = [], removed = [], busy = new Set(); let now = 0;
  const pool = new RuntimePool({ now: () => now,
    isBusy: async (owner, agentId) => busy.has(runtimeKey(owner, agentId)),
    onLost: async (owner, error, agentId) => lost.push(runtimeKey(owner, agentId)),
    onRemoved: (owner, agentId) => removed.push(runtimeKey(owner, agentId)),
    create: async (owner, signal, agentId) => {
      const key = runtimeKey(owner, agentId); created.push(key);
      const rpc = new EventEmitter();
      return { rpc, key, async close() { closed.push(key); rpc.closing = true; } };
    } });
  pool.on('error', error => { throw error; });
  t.after(() => pool.close());
  let clock = 0;
  const get = (owner, agentId) => { now = ++clock; return pool.withRuntime(owner, agentId, value => value); };
  return { pool, created, closed, lost, removed, busy, get };
}

test('pool 键：单 Agent 仍以用户 id 为键，多 Agent 为"用户/Agent"', async t => {
  const f = fixture(t);
  assert.equal(runtimeKey(A), A); assert.equal(runtimeKey(A, null), A); assert.equal(runtimeKey(A, 'alpha'), `${A}/alpha`);
  await f.pool.withOwner(A, value => value);
  await f.get(A, 'alpha');
  assert.deepEqual([...f.pool.entries.keys()], [A, `${A}/alpha`]);
  assert.deepEqual(f.pool.entriesOf(A).map(entry => entry.agentId), [null, 'alpha']);
});

test('pool：同一用户的不同 Agent 各起一个进程；同一 Agent 复用；current 与嵌套租约按 Agent 区分', async t => {
  const f = fixture(t);
  const alpha = await f.get(A, 'alpha'), beta = await f.get(A, 'beta');
  assert.notStrictEqual(alpha, beta);
  assert.strictEqual(await f.get(A, 'alpha'), alpha);
  assert.deepEqual(f.created, [`${A}/alpha`, `${A}/beta`]);
  await f.pool.withRuntime(A, 'alpha', async value => {
    assert.strictEqual(f.pool.current(A, 'alpha'), value);
    assert.equal(f.pool.current(A, 'beta'), null);
    assert.equal(f.pool.current(A, null), null, '单 Agent 的键（用户 id）不匹配 Agent 租约');
    assert.strictEqual(f.pool.current(A), value, '不指定 Agent 时取该用户当前租约');
    assert.equal(f.pool.current(B), null);
    // 嵌套请求另一个 Agent 不能复用当前租约。
    assert.strictEqual(await f.pool.withRuntime(A, 'beta', inner => inner), beta);
  });
});

test(`pool：每用户最多 ${USER_RUNTIME_LIMIT} 个，先回收该用户最久未用的空闲 Agent；都忙则 RUNTIME_BUSY`, async t => {
  assert.equal(USER_RUNTIME_LIMIT, 3);
  const f = fixture(t);
  await f.get(B, 'alpha');
  for (const agent of ['alpha', 'beta', 'gamma']) await f.get(A, agent);
  await f.get(A, 'delta');
  assert.deepEqual(f.closed, [`${A}/alpha`]);
  assert.deepEqual(f.pool.entriesOf(A).map(entry => entry.agentId).sort(), ['beta', 'delta', 'gamma']);
  assert.ok(f.pool.entries.has(`${B}/alpha`), '其他用户的进程不因该用户满额被回收');
  for (const agent of ['beta', 'gamma', 'delta']) f.busy.add(runtimeKey(A, agent));
  await assert.rejects(() => f.get(A, 'alpha'), error => error.status === 503 && error.code === 'RUNTIME_BUSY' && error.retryAfter === 10);
  assert.equal(f.pool.entriesOf(A).length, 3);
});

test('pool：整机满额时回收全局最久未用的空闲进程，与用户上限同时生效', async t => {
  const f = fixture(t);
  assert.equal(RUNTIME_LIMIT, 4);
  await f.get(B, 'alpha'); await f.get(A, 'alpha'); await f.get(A, 'beta'); await f.get(B, 'beta');
  await f.get(A, 'gamma');
  assert.deepEqual(f.closed, [`${B}/alpha`]);
  assert.equal(f.pool.entries.size, RUNTIME_LIMIT);
  for (const key of f.pool.entries.keys()) f.busy.add(key);
  await assert.rejects(() => f.get(B, 'gamma'), error => error.code === 'RUNTIME_BUSY');
});

test('pool：一个 Agent 崩溃只移除它自己；账号禁用关闭该用户全部 Agent', async t => {
  const f = fixture(t);
  const alpha = await f.get(A, 'alpha'); const beta = await f.get(A, 'beta'); await f.get(B, 'alpha');
  alpha.rpc.emit('fatal', new Error('crashed')); await f.pool.chain;
  assert.deepEqual(f.lost, [`${A}/alpha`]);
  assert.strictEqual(await f.get(A, 'beta'), beta);
  await f.pool.disable(A); await tick();
  assert.deepEqual(f.lost.sort(), [`${A}/alpha`, `${A}/beta`].sort());
  assert.equal(f.pool.entriesOf(A).length, 0);
  assert.ok(f.pool.entries.has(`${B}/alpha`));
  await assert.rejects(() => f.get(A, 'gamma'), error => error.code === 'ACCOUNT_DISABLED');
});

test('pool：多 Agent 禁用账号时，此刻不在池里的 Agent 也交给恢复流程；单 Agent 只按池里的进程收尾', async t => {
  const multi = fixture(t); multi.pool.defaultAgentId = 'alpha';
  await multi.get(A, 'beta');
  await multi.pool.disable(A); await tick();
  // 不带 Agent 的 onLost 让恢复流程覆盖该用户全部会话与任务，包括 alpha 这类已被回收的进程。
  assert.deepEqual(multi.lost, [`${A}/beta`, A]);
  const single = fixture(t);
  await single.pool.withOwner(A, value => value);
  await single.pool.disable(A); await tick();
  assert.deepEqual(single.lost, [A]);
});

test('pool：shouldRestart 收到 Agent；路由只把对应 Agent 的通知标给该用户', async t => {
  const seen = [];
  const pool = new RuntimePool({ shouldRestart: async (owner, value, agentId) => { seen.push(runtimeKey(owner, agentId)); return false; },
    create: async () => ({ rpc: new EventEmitter(), close: async () => {} }) });
  t.after(() => pool.close());
  const router = new RuntimeRouter(pool), events = [];
  router.on('notification', message => events.push(message));
  const value = await pool.withRuntime(A, 'alpha', item => item);
  await pool.withRuntime(A, 'alpha', item => item);
  assert.deepEqual(seen, [`${A}/alpha`]);
  router.attach(value, A, 'alpha');
  value.rpc.emit('notification', { method: 'turn/started', params: {} });
  assert.equal(events.length, 1); assert.equal(events[0].runtimeOwner, A);
});

test('AGENT_USER_RUNTIME_LIMIT 默认 3、整机上限更低时取整机上限；显式值须在 1 到整机上限之间', () => {
  const load = env => spawnSync(process.execPath, ['--input-type=module', '-e', `import('${new URL('../server/modules/runtimes/pool.mjs', import.meta.url).href}').then(m => process.stdout.write(String(m.USER_RUNTIME_LIMIT)))`],
    { env: { ...process.env, AGENT_RUNTIME_LIMIT: '', AGENT_USER_RUNTIME_LIMIT: '', ...env }, encoding: 'utf8' });
  for (const [env, expected] of [[{}, '3'], [{ AGENT_RUNTIME_LIMIT: '2' }, '2'], [{ AGENT_USER_RUNTIME_LIMIT: '5', AGENT_RUNTIME_LIMIT: '8' }, '5'], [{ AGENT_USER_RUNTIME_LIMIT: '1' }, '1']]) {
    const result = load(env); assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, expected);
  }
  for (const value of ['0', '5', '2.5', 'many']) {
    const result = load({ AGENT_USER_RUNTIME_LIMIT: value });
    assert.notEqual(result.status, 0, value); assert.match(result.stderr, /AGENT_USER_RUNTIME_LIMIT 必须在 1–4 之间/);
  }
});

test('AGENT_RUNTIME_LIMIT 允许 1–8，超出范围启动即报错', () => {
  const load = value => spawnSync(process.execPath, ['--input-type=module', '-e', `import('${new URL('../server/modules/runtimes/pool.mjs', import.meta.url).href}').then(m => process.stdout.write(String(m.RUNTIME_LIMIT)))`],
    { env: { ...process.env, AGENT_RUNTIME_LIMIT: value }, encoding: 'utf8' });
  assert.equal(load('8').stdout, '8');
  assert.equal(load('1').stdout, '1');
  for (const value of ['0', '9', '2.5']) {
    const result = load(value);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /AGENT_RUNTIME_LIMIT 必须在 1–8 之间/);
  }
});

test('家园目录：非默认 Agent 有独立 CODEX_HOME、工作区与运行日志；默认 Agent 的用户目录不变', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-homes-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = { user_id: A, uid: process.getuid(), codex_home: path.join(root, '.data/users', A, 'codex') };
  const base = prepareDirectories(root, record, { isolated: false });
  const alpha = prepareAgentDirectories(root, record, 'alpha', { isolated: false });
  assert.deepEqual(alpha, {
    codexHome: path.join(root, '.data/users', A, 'agents/alpha/codex'),
    workspaceDir: path.join(base.workspaceDir, 'agents/alpha'),
    runsDir: path.join(base.runsDir, 'agents/alpha'),
  });
  assert.deepEqual(prepareDirectories(root, record, { isolated: false }), base, '用户目录与单 Agent 布局一致');
  assert.deepEqual(prepareAgentDirectories(root, record, 'alpha', { isolated: false }), alpha, '重复准备幂等');
  for (const target of Object.values(alpha)) assert.equal(fs.statSync(target).mode & 0o7777, 0o2770);
  assert.notEqual(prepareAgentDirectories(root, record, 'beta', { isolated: false }).codexHome, alpha.codexHome);
});

test('家园目录：拒绝不合法的 Agent id 与中间符号链接', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-homes-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = { user_id: A, uid: process.getuid(), codex_home: path.join(root, '.data/users', A, 'codex') };
  for (const id of ['', '..', 'a/b', '../x', 'a b', '.hidden', null]) assert.throws(() => prepareAgentDirectories(root, record, id, { isolated: false }), /无效 Agent id/);
  const base = prepareDirectories(root, record, { isolated: false });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(base.workspaceDir, 'agents'));
  assert.throws(() => prepareAgentDirectories(root, record, 'alpha', { isolated: false }), /符号链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('多 Agent 路由：无租约取默认 Agent、已有租约沿用；带 threadId 的请求按会话记录发往该 Agent 的进程；旧会话归默认 Agent', async t => {
  const sent = [];
  const pool = new RuntimePool({ create: async (owner, signal, agentId) => {
    const rpc = new EventEmitter();
    rpc.request = async (method, params) => { sent.push([agentId, method, params.threadId ?? null]); return {}; };
    return { rpc, agentId, close: async () => {} };
  } });
  t.after(() => pool.close());
  const router = new RuntimeRouter(pool, { defaultAgentId: 'alpha' });
  const rows = { 'a-thread': { owner_id: A, agent_id: 'alpha' }, 'b-thread': { owner_id: A, agent_id: 'beta' }, legacy: { owner_id: A, agent_id: null } };
  router.ownerOf = async id => rows[id].owner_id;
  router.conversationOf = async id => { if (!rows[id]) throw Object.assign(new Error('missing'), { status: 404 }); return rows[id]; };
  assert.equal(router.multi, true); assert.equal(pool.defaultAgentId, 'alpha');
  assert.equal(await router.withOwner(A, value => value.agentId), 'alpha');
  assert.equal(await router.withAgent(A, 'beta', () => router.withOwner(A, value => value.agentId)), 'beta', '已有租约时沿用当前 Agent');
  await runOwner(A, async () => {
    assert.equal(await router.agentOf('legacy'), 'alpha'); assert.equal(await router.agentOf('missing'), 'alpha');
    assert.equal(await router.withThread('b-thread', () => router.currentAgentId()), 'beta');
    await router.withAgent(A, 'alpha', async () => {
      assert.equal(await router.onThread('a-thread'), true); assert.equal(await router.onThread('b-thread'), false);
      assert.equal(await router.onThread(undefined), true);
      // 持有 alpha 的租约也不能把 beta 会话的请求发给 alpha 的进程。
      await router.request('turn/interrupt', { threadId: 'b-thread', turnId: 't' });
      await router.request('thread/start', {});
    });
  });
  assert.deepEqual(sent, [['beta', 'turn/interrupt', 'b-thread'], ['alpha', 'thread/start', null]]);
});

test('多 Agent 通知：带上运行环境的 Agent，会话属于另一个 Agent 时丢弃', async t => {
  const pool = new RuntimePool({ create: async () => ({ rpc: new EventEmitter(), close: async () => {} }) });
  t.after(() => pool.close());
  const router = new RuntimeRouter(pool, { defaultAgentId: 'alpha' }), events = [];
  router.sessions = { sessions: new Map([['a-thread', { ownerId: A, agentId: 'alpha' }], ['b-thread', { ownerId: A, agentId: 'beta' }]]) };
  router.on('notification', message => events.push(message));
  const value = await pool.withRuntime(A, 'beta', item => item);
  router.attach(value, A, 'beta');
  value.rpc.emit('notification', { method: 'turn/started', params: { threadId: 'a-thread' } });
  value.rpc.emit('notification', { method: 'turn/started', params: { threadId: 'b-thread' } });
  assert.deepEqual(events.map(event => [event.params.threadId, event.runtimeOwner, event.runtimeAgent]), [['b-thread', A, 'beta']]);
});
