// 临时 PostgreSQL、Redis 与本机假模型；不调用真实模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startAgentServer } from '../server/main.mjs';
import { loadServerConfig } from '../server/modules/config/index.mjs';
import { openDatabase, migrate, identity } from '../server/modules/data/database.mjs';
import { AccountStore } from '../server/modules/accounts/store.mjs';
import { initializeAccounts, addUser } from '../server/modules/accounts/admin.mjs';
import { responsesFixture, answer, toolCall, toolSpecs } from './responses-fixture.mjs';
import { installToolFixture, tempRoot, cleanup } from './helpers.mjs';

const databaseUrl = process.env.DATA_TEST_DATABASE_URL, redisUrl = process.env.DATA_TEST_REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error('请通过 npm run test:data 运行。');

test('Flow HTTP：认证、归属、输入校验、岗位暂存、双关口与重启恢复', { timeout: 240000 }, async t => {
  const root = installToolFixture(tempRoot(t));
  const example = path.resolve(import.meta.dirname, '../examples/web-team');
  fs.cpSync(example, path.join(root, 'examples/web-team'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config/runtime/project.json'), fs.readFileSync(path.join(example, 'project.json')));
  const provider = await responsesFixture(root, async body => {
    const outputs = (body.input || []).filter(item => item.type === 'function_call_output');
    if (outputs.length) return answer('本节点产物已写入暂存区。');
    const text = JSON.stringify(body.input);
    const found = [...text.matchAll(/projects\/([0-9a-f-]{36})\/steps\/(write_prd|wireframe|build|walkthrough)\/(\d+)/g)].at(-1);
    if (!found) throw new Error('岗位任务缺少暂存目录。');
    const [, id, node, attempt] = found;
    const files = {
      write_prd: ['docs/prd.md', '# 读书会报名页\n'],
      wireframe: ['design/wireframe.html', '<html><body>线框</body></html>'],
      build: ['site/index.html', '<html><body>报名页</body></html>'],
      walkthrough: ['review/walkthrough.json', '{"verdict":"pass"}'],
    };
    const spec = toolSpecs(body).find(tool => tool.name === 'write_file');
    if (!spec) throw new Error('岗位工具缺少 write_file。');
    return toolCall(spec, { path: `projects/${id}/steps/${node}/${attempt}/${files[node][0]}`, content: files[node][1] });
  });
  const env = { CODEX_API_KEY: 'local-fixture', CODEX_BASE_URL: provider.url, CODEX_MODEL: 'local-fixture-model',
    CODEX_MODEL_CATALOG_ENABLED: 'true', CODEX_MODEL_CONTEXT_WINDOW: '128000', DATABASE_URL: databaseUrl, REDIS_URL: redisUrl,
    AGENT_MEMORY_ENABLED: 'false', DEMO_TIMEOUT_MS: '30000', AGENT_PREVIEW_SECRET: 'fixture-preview-secret-only-for-tests' };
  const config = loadServerConfig(root, env); config.port = 0;
  const db = await openDatabase(databaseUrl); cleanup(root, () => db.end()); await migrate(db);
  const scope = identity(root), store = new AccountStore(db, scope.instanceId);
  await initializeAccounts(store, { ownerId: scope.ownerId, username: 'alice', password: 'fixture-password', workspace: path.join(root, 'workspace') });
  await addUser(store, { username: 'bob', password: 'fixture-password' });
  const logs = [];
  let app = await startAgentServer({ config, log: message => logs.push(message) });
  cleanup(root, () => app.close());
  const tokens = {};
  for (const username of ['alice', 'bob']) {
    const response = await fetch(app.url + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'fixture-password' }) });
    assert.equal(response.status, 200); tokens[username] = (await response.json()).token;
  }
  const call = async (username, route, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(app.url + route, { method, headers: { ...(username ? { authorization: `Bearer ${tokens[username]}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const valid = async (username, route, body, method) => {
    const result = await call(username, route, body, method);
    assert.ok(result.status < 300, `${route} ${result.status} ${JSON.stringify(result.body)} ${logs.at(-1) || ''}`);
    return result.body;
  };
  const waitRun = async (id, predicate, timeout = 60000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const state = await call('alice', `/runs/${id}`);
      if (state.status !== 200) throw new Error(`读取运行失败：${state.status}`);
      if (predicate(state.body.run)) return state.body.run;
      if (Date.now() > deadline) throw new Error(`等待运行状态超时：${state.body.run.status}/${state.body.run.cursor} ${logs.at(-1) || ''}`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  assert.equal((await call(null, '/runs')).status, 401);
  assert.equal((await call(null, '/runs', { flowId: 'web-squad', input: '需求' })).status, 401);
  assert.equal((await call('alice', '/runs?agent=product')).status, 400);
  assert.equal((await call('alice', '/runs', { flowId: 'web-squad' })).status, 400);
  assert.equal((await call('alice', '/runs', { flowId: 'missing', input: '需求' })).status, 404);
  assert.equal((await call('alice', '/runs', { flowId: 'web-squad', input: '需求', ownerId: scope.ownerId })).status, 400);
  const created = await valid('alice', '/runs', { flowId: 'web-squad', input: '做一个读书会报名页' });
  const id = created.run.id;
  assert.equal((await call('bob', '/runs', { flowId: 'web-squad', input: '需求' })).status, 404, '套餐未授权的岗位不能被流程调用');
  await waitRun(id, run => run.status === 'waiting');
  for (const [route, body] of [[`/runs/${id}`], [`/runs/${id}/steps`], [`/runs/${id}/steps/write_prd/1`],
    [`/runs/${id}/steps/write_prd/1/artifacts/prd`], [`/runs/${id}/decisions`, { decision: 'approve' }], [`/runs/${id}/cancel`, {}]])
    assert.equal((await call(null, route, body)).status, 401, route);
  assert.equal((await call('bob', '/runs')).body.runs.length, 0);
  for (const route of [`/runs/${id}`, `/runs/${id}/steps`, `/runs/${id}/steps/write_prd/1`,
    `/runs/${id}/steps/write_prd/1/artifacts/prd`]) assert.equal((await call('bob', route)).status, 404, route);
  assert.equal((await call('bob', `/runs/${id}/decisions`, { decision: 'approve' })).status, 404);
  assert.equal((await call('bob', `/runs/${id}/cancel`, {})).status, 404);
  assert.deepEqual((await valid('alice', '/runs')).runs.map(run => run.id), [id]);
  const detail = await valid('alice', `/runs/${id}`);
  assert.equal(detail.steps[0].status, 'passed');
  assert.equal(detail.artifacts[0].artifact, 'prd');
  assert.equal((await valid('alice', `/runs/${id}/steps`)).steps.length, 1);
  assert.equal((await valid('alice', `/runs/${id}/steps/write_prd/1`)).step.status, 'passed');
  assert.equal((await valid('alice', `/runs/${id}/steps/write_prd/1/artifacts/prd`)).content, '# 读书会报名页\n');
  assert.equal((await call('alice', `/runs/${id}/steps/write_prd/0`)).status, 400);
  assert.equal((await call('alice', '/runs/invalid')).status, 400);
  assert.equal((await call('alice', `/runs/${id}/steps/write_prd/1/artifacts/site`)).status, 404);
  assert.equal((await call('alice', `/runs/${id}/steps/unknown/1`)).status, 404);
  assert.equal((await call('alice', `/runs/${id}/decisions`, { decision: 'reject', comment: '' })).status, 400);
  assert.equal((await call('alice', `/runs/${id}/decisions`, { decision: 'other' })).status, 400);
  assert.equal((await call('alice', `/runs/${id}/decisions`, { decision: 'approve', extra: true })).status, 400);
  assert.equal((await call('alice', `/runs/${id}/cancel`, { ownerId: scope.ownerId })).status, 400);
  await app.close(); app = await startAgentServer({ config, log: message => logs.push(message) });
  assert.equal((await valid('alice', `/runs/${id}`)).run.status, 'waiting', '重启后关口保持等待');
  await valid('alice', `/runs/${id}/decisions`, { decision: 'approve' });
  await waitRun(id, run => run.cursor === 'accept');
  assert.equal((await valid('alice', `/runs/${id}/steps/walkthrough/1`)).step.verdict, 'pass');
  await valid('alice', `/runs/${id}/decisions`, { decision: 'approve' });
  await waitRun(id, run => run.status === 'completed', 30000);
  assert.equal((await valid('alice', `/runs/${id}`)).artifacts.length, 4);
  assert.equal((await call('alice', `/runs/${id}/decisions`, { decision: 'approve' })).status, 409);
  const next = await valid('alice', '/runs', { flowId: 'web-squad', input: '另一页' });
  await waitRun(next.run.id, run => run.status === 'waiting');
  assert.equal((await valid('alice', `/runs/${next.run.id}/cancel`, {})).run.status, 'cancelled');
  assert.equal((await call('alice', `/runs/${next.run.id}/cancel`, {})).status, 409);
  assert.ok(!JSON.stringify(await valid('alice', `/runs/${id}`)).includes(root), '响应不能包含本机路径');
  assert.deepEqual(provider.errors, []);
});
