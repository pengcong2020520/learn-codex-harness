// Requires PG + Redis + listening ports + native Codex; does not call a real provider.
// 同一部署两个 Agent：会话按 Agent 路由到各自的 App Server、角色与家园；Hub 套餐、崩溃隔离与默认 Agent 固定。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startAgentServer } from '../server/main.mjs';
import { loadServerConfig } from '../server/modules/config/index.mjs';
import { openDatabase, migrate, identity } from '../server/modules/data/database.mjs';
import { AccountStore } from '../server/modules/accounts/store.mjs';
import { initializeAccounts, addUser } from '../server/modules/accounts/admin.mjs';
import { runOwner } from '../server/modules/accounts/context.mjs';
import { installToolFixture, tempRoot, cleanup, until } from './helpers.mjs';
import { responsesFixture, answer, toolCall, toolSpecs } from './responses-fixture.mjs';
const databaseUrl = process.env.DATA_TEST_DATABASE_URL, redisUrl = process.env.DATA_TEST_REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error('设置专用 DATA_TEST_DATABASE_URL 与 DATA_TEST_REDIS_URL。');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function installOntologyAgent(root, id, change = () => {}) {
  fs.cpSync(path.join(import.meta.dirname, 'fixtures/ontology'), path.join(root, 'agents', id), { recursive: true });
  const file = path.join(root, 'agents', id, 'agent.json'), definition = JSON.parse(fs.readFileSync(file));
  definition.agent.id = id;
  definition.bindings.workspaceDir = JSON.parse(fs.readFileSync(path.join(root, 'agents/writing/agent.json'))).bindings.workspaceDir;
  delete definition.agent.delegates;
  change(definition);
  fs.writeFileSync(file, JSON.stringify(definition));
}
function installReviewer(root) {
  // reviewer 能读自己的 inputs 与 outputs：用来核对上传、草稿、产物根与预览都换算到 agents/reviewer/ 下。
  installOntologyAgent(root, 'reviewer', definition => {
    definition.bindings.sources = { originals: { type: 'files', root: 'inputs', readOnly: true }, reviews: { type: 'files', root: 'outputs' } };
    definition.agent.dataBindings = [{ sourceRef: 'originals', actions: ['read'], methods: ['files'], required: true },
      { sourceRef: 'reviews', actions: ['read'], methods: ['files'], required: true }];
  });
  // 只开放岗位出口的 Agent：用户不能直接对话，也不出现在列表里。
  installOntologyAgent(root, 'poster', definition => { definition.agent.exits = { chat: false, post: true }; });
  // 角色里各放一个标记，核对每个 Agent 的模型请求只带自己的角色。
  fs.appendFileSync(path.join(root, 'agents/reviewer/role.md'), '\nROLE_MARKER_REVIEWER\n');
  fs.appendFileSync(path.join(root, 'agents/writing/role.md'), '\nROLE_MARKER_WRITING\n');
}
const project = (root, defaultAgent) => fs.writeFileSync(path.join(root, 'config/runtime/project.json'),
  JSON.stringify({ agentDefinitions: ['agents/writing/agent.json', 'agents/reviewer/agent.json', 'agents/poster/agent.json'], defaultAgent }));

test('多 Agent：会话按 Agent 路由到各自的进程、角色、家园与路径；Hub 套餐；一个 Agent 崩溃不影响另一个；默认 Agent 固定', { timeout: 240000 }, async t => {
  const root = installToolFixture(tempRoot(t)), held = { review: deferred(), writing: deferred() };
  installReviewer(root); project(root, 'writing-assistant');
  let reviewStep = 0;
  const provider = await responsesFixture(root, async body => {
    const text = JSON.stringify(body.input);
    if (text.includes('HOLD_REVIEW')) await held.review.promise;
    if (text.includes('HOLD_WRITING')) await held.writing.promise;
    if (text.includes('ATTACH_CHECK')) return answer('附件已读。');
    if (text.includes('REVIEW_WRITE')) {
      const specs = toolSpecs(body), call = (name, args) => toolCall(specs.find(item => item.name === name), args);
      const outputs = (body.input || []).filter(item => item.type === 'function_call_output').map(item =>
        JSON.parse(typeof item.output === 'string' ? item.output : item.output[0].text));
      if (reviewStep++ === 0) return call('write_file', { path: 'outputs/escape.md', content: '# 越界\n' });
      if (reviewStep === 2) {
        assert.match(outputs.at(-1).error || '', /未授权/, '非默认 Agent 不能写默认 Agent 的产物目录');
        return call('write_file', { path: 'agents/reviewer/outputs/review.md', content: '# 审阅\n' });
      }
      assert.equal(outputs.at(-1).created, true);
      return answer('审阅已保存。');
    }
    return answer('fixture completed');
  });
  cleanup(root, () => { held.review.resolve(); held.writing.resolve(); });
  const env = { CODEX_API_KEY: 'local-fixture', CODEX_BASE_URL: provider.url, CODEX_MODEL: 'local-fixture-model',
    CODEX_MODEL_CATALOG_ENABLED: 'true', CODEX_MODEL_CONTEXT_WINDOW: '128000', DATABASE_URL: databaseUrl, REDIS_URL: redisUrl,
    AGENT_MEMORY_ENABLED: 'false', DEMO_TIMEOUT_MS: '30000', AGENT_PREVIEW_SECRET: 'fixture-preview-secret-only-for-tests' };
  const config = loadServerConfig(root, env); config.port = 0;
  const db = await openDatabase(databaseUrl); cleanup(root, () => db.end()); await migrate(db);
  const scope = identity(root), accounts = new AccountStore(db, scope.instanceId);
  const alice = await initializeAccounts(accounts, { ownerId: scope.ownerId, username: 'alice', password: 'fixture-password', workspace: path.join(root, 'workspace') });
  const bob = await addUser(accounts, { username: 'bob', password: 'fixture-password' });
  let app = await startAgentServer({ config, log: () => {} }); cleanup(root, () => app.close());
  const tokens = {};
  for (const user of [alice, bob]) {
    const response = await fetch(app.url + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: user.username, password: 'fixture-password' }) });
    assert.equal(response.status, 200); tokens[user.username] = (await response.json()).token;
  }
  const call = async (user, route, body) => {
    const response = await fetch(app.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${tokens[user]}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const api = async (user, route, body) => { const result = await call(user, route, body); assert.ok(result.status < 300, `${route} ${result.status} ${JSON.stringify(result.body)}`); return result.body; };

  // M1：第一次多 Agent 启动把默认 Agent 记为家园主人。
  assert.deepEqual((await db.query('SELECT agent_id FROM agent_data.agent_home_owner WHERE instance_id=$1', [scope.instanceId])).rows, [{ agent_id: 'writing-assistant' }]);

  // D8：管理员看到两个 Agent；basic 套餐只允许 writing 包，reviewer 对 bob 不存在。
  const listed = (await api('alice', '/agents')).agents;
  assert.deepEqual(listed.map(item => [item.id, item.isDefault]), [['writing-assistant', true], ['reviewer', false]]);
  assert.deepEqual(listed[1].identity, { emoji: '📝', color: '#346789' });
  assert.deepEqual((await api('bob', '/agents')).agents.map(item => item.id), ['writing-assistant']);
  assert.equal((await call('bob', '/sessions', { agent: 'reviewer' })).status, 404);
  assert.equal((await call('bob', '/workbench?agent=reviewer')).status, 404);
  assert.equal((await call('alice', '/workbench?agent=missing')).status, 404);
  const closed = await call('alice', '/sessions', { agent: 'poster' });
  assert.equal(closed.status, 403); assert.equal(closed.body.error.code, 'AGENT_CHAT_CLOSED');

  const writing = await api('alice', '/sessions', {}), review = await api('alice', '/sessions', { agent: 'reviewer' });
  assert.equal(writing.agentId, 'writing-assistant'); assert.equal(review.agentId, 'reviewer');
  const entry = id => app.runtimes.pool.entries.get(`${alice.id}/${id}`)?.value;
  const userWorkspace = path.join(root, 'workspace/users', alice.id);
  assert.equal(entry('writing-assistant').runtime.workspaceDir, userWorkspace);
  assert.equal(entry('reviewer').runtime.workspaceDir, path.join(userWorkspace, 'agents/reviewer'));
  assert.equal(entry('reviewer').runtime.filesDir, userWorkspace);
  assert.equal(entry('reviewer').runtime.codexHome, path.join(root, '.data/users', alice.id, 'agents/reviewer/codex'));
  assert.notEqual(entry('writing-assistant').runtime.codexHome, entry('reviewer').runtime.codexHome);
  const stored = (await db.query('SELECT id,agent_id FROM agent_data.conversations WHERE instance_id=$1 AND owner_id=$2', [scope.instanceId, alice.id])).rows;
  assert.deepEqual(Object.fromEntries(stored.map(row => [row.id, row.agent_id])), { [writing.id]: 'writing-assistant', [review.id]: 'reviewer' });
  assert.deepEqual(Object.fromEntries((await api('alice', '/sessions')).sessions.map(item => [item.id, item.agentId])), { [writing.id]: 'writing-assistant', [review.id]: 'reviewer' });
  assert.equal((await api('alice', '/workbench?agent=reviewer')).agent.id, 'reviewer');
  assert.equal((await api('alice', '/workbench')).agent.id, 'writing-assistant');
  assert.deepEqual((await api('alice', '/tools?agent=reviewer')).tools.map(tool => tool.name).sort(), ['list_files', 'read_file', 'skill_read', 'write_file']);
  // D7：每个家园只装自己白名单里的系统 Skill；Hub 变更后的同步也按 Agent 写各自的家园。
  await app.runtimes.syncSkills([alice.id]);
  const installed = id => fs.existsSync(path.join(entry(id).runtime.codexHome, 'skills')) ? fs.readdirSync(path.join(entry(id).runtime.codexHome, 'skills')).filter(name => !name.startsWith('.')) : [];
  assert.deepEqual(installed('reviewer').sort(), ['clarity-review', 'fact-review']);
  assert.ok(!installed('writing-assistant').includes('fact-review'));

  // 带会话的请求按会话记录路由：reviewer 的产物落在它自己的 agents/reviewer/ 下，写默认 Agent 的目录被拒。
  const job = (id) => runOwner(alice.id, () => app.data.jobs.get(id));
  await api('alice', '/messages', { threadId: review.id, clientMessageId: 'review-write', text: 'REVIEW_WRITE 请审阅' });
  await until(async () => (await job('review-write'))?.status === 'completed', 60000);
  assert.ok(fs.existsSync(path.join(userWorkspace, 'agents/reviewer/outputs/review.md')));
  assert.ok(!fs.existsSync(path.join(userWorkspace, 'outputs/escape.md')));
  await api('alice', '/messages', { threadId: writing.id, clientMessageId: 'writing-hello', text: 'WRITING_HELLO' });
  await until(async () => (await job('writing-hello'))?.status === 'completed', 60000);
  const requestsWith = marker => provider.requests.filter(body => JSON.stringify(body.input).includes(marker)).map(body => JSON.stringify(body));
  assert.ok(requestsWith('REVIEW_WRITE').length >= 3);
  for (const body of requestsWith('REVIEW_WRITE')) assert.ok(body.includes('ROLE_MARKER_REVIEWER') && !body.includes('ROLE_MARKER_WRITING'));
  for (const body of requestsWith('WRITING_HELLO')) assert.ok(body.includes('ROLE_MARKER_WRITING') && !body.includes('ROLE_MARKER_REVIEWER'));
  assert.equal((await api('alice', `/state?threadId=${review.id}`)).session.agentId, 'reviewer');
  // 带会话的请求只认会话记录，?agent= 不参与选择。
  assert.equal((await api('alice', `/state?threadId=${review.id}&agent=missing`)).session.agentId, 'reviewer');

  // 上传、草稿、产物根与预览按请求所属 Agent 换算：reviewer 都在 agents/reviewer/ 下，默认 Agent 不变。
  assert.ok(listed.every(item => item.ui === null), '写作与审阅 Agent 都没有自带前端');
  const home = await fetch(app.url + '/', { redirect: 'manual' });
  assert.equal(home.status, 302); assert.equal(home.headers.get('location'), '/ui/');
  const reviewBench = await api('alice', '/workbench?agent=reviewer'), writingBench = await api('alice', '/workbench');
  assert.deepEqual(reviewBench.paths, { uploads: 'agents/reviewer/inputs/uploads', drafts: 'agents/reviewer/inputs/drafts' });
  assert.deepEqual(reviewBench.capabilities.artifactRoots, ['agents/reviewer/outputs', 'agents/reviewer/inputs']);
  assert.deepEqual(writingBench.paths, { uploads: 'inputs/uploads', drafts: 'inputs/drafts' });
  assert.deepEqual(writingBench.capabilities.artifactRoots, ['outputs', 'inputs']);
  const put = async (route, body, type) => {
    const response = await fetch(app.url + route, { method: 'PUT', headers: { authorization: `Bearer ${tokens.alice}`, 'content-type': type }, body });
    return { status: response.status, body: await response.json() };
  };
  const upload = await put(`/workspace/files?agent=reviewer&path=${encodeURIComponent('agents/reviewer/inputs/uploads/note.md')}`, '# 待审\n', 'text/markdown');
  assert.equal(upload.status, 201, JSON.stringify(upload.body)); assert.equal(upload.body.path, 'agents/reviewer/inputs/uploads/note.md');
  assert.equal(fs.readFileSync(path.join(userWorkspace, 'agents/reviewer/inputs/uploads/note.md'), 'utf8'), '# 待审\n');
  assert.equal((await put(`/workspace/files?agent=reviewer&path=${encodeURIComponent('inputs/uploads/note.md')}`, 'x', 'text/markdown')).status, 400, '非默认 Agent 不能上传到默认 Agent 的目录');
  assert.equal((await put(`/workspace/files?path=${encodeURIComponent('agents/reviewer/inputs/uploads/note.md')}`, 'x', 'text/markdown')).status, 400, '默认 Agent 不能上传到其他 Agent 的目录');
  assert.equal((await call('alice', '/messages', { threadId: review.id, clientMessageId: 'attach-foreign', text: 'ATTACH_CHECK', attachments: ['inputs/uploads/note.md'] })).status, 400);
  await api('alice', '/messages', { threadId: review.id, clientMessageId: 'attach-own', text: 'ATTACH_CHECK', attachments: ['agents/reviewer/inputs/uploads/note.md'] });
  await until(async () => (await job('attach-own'))?.status === 'completed', 60000);
  assert.ok(requestsWith('ATTACH_CHECK').some(body => body.includes('用户上传了文件：agents/reviewer/inputs/uploads/note.md')));
  const draft = await put('/workspace/drafts?agent=reviewer&name=brief.json', '{"id":"review"}', 'application/json');
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  assert.ok(fs.existsSync(path.join(userWorkspace, 'agents/reviewer/inputs/drafts/brief.json')));
  assert.ok(!fs.existsSync(path.join(userWorkspace, 'inputs/drafts/brief.json')));
  assert.match(JSON.stringify(await api('alice', '/workspace/drafts?agent=reviewer&name=brief.json')), /review/);
  assert.equal((await call('alice', '/workspace/drafts?name=brief.json')).status, 404, '默认 Agent 读不到 reviewer 的草稿');
  fs.writeFileSync(path.join(userWorkspace, 'agents/reviewer/outputs/page.html'), '<html><body>审阅预览</body></html>');
  assert.equal((await call('alice', '/previews', { path: 'agents/reviewer/outputs/page.html' })).status, 404, '默认 Agent 不能预览 reviewer 的产物');
  const preview = await api('alice', '/previews?agent=reviewer', { path: 'agents/reviewer/outputs/page.html' });
  const shown = await fetch(app.url + preview.url);
  assert.equal(shown.status, 200); assert.match(await shown.text(), /审阅预览/);

  // 套餐收回后，已有会话的读取、恢复、发消息与确认都返回 404，也不会重新拉起该 Agent 的进程。
  const setPlan = plan => db.query('UPDATE agent_data.users SET plan_id=$3 WHERE instance_id=$1 AND id=$2', [scope.instanceId, bob.id, plan]);
  await setPlan('pro');
  const bobReview = await api('bob', '/sessions', { agent: 'reviewer' });
  assert.equal(bobReview.agentId, 'reviewer');
  const bobOutputs = path.join(root, 'workspace/users', bob.id, 'agents/reviewer/outputs');
  fs.mkdirSync(bobOutputs, { recursive: true }); fs.writeFileSync(path.join(bobOutputs, 'page.html'), '<html><body>bob</body></html>');
  const bobPreview = await api('bob', '/previews?agent=reviewer', { path: 'agents/reviewer/outputs/page.html' });
  assert.equal((await fetch(app.url + bobPreview.url)).status, 200);
  await setPlan('basic');
  assert.equal((await fetch(app.url + bobPreview.url)).status, 404, '套餐收回后，已签发的预览地址也打不开');
  const bobKey = `${bob.id}/reviewer`, pool = app.runtimes.pool;
  await pool.serial(() => pool.remove(pool.entries.get(bobKey)));
  for (const [route, body] of [[`/state?threadId=${bobReview.id}`], [`/state?threadId=${bobReview.id}&agent=writing-assistant`],
    ['/sessions/resume', { threadId: bobReview.id }], ['/messages', { threadId: bobReview.id, clientMessageId: 'bob-revoked', text: 'hello' }],
    ['/tasks/confirm', { threadId: bobReview.id, clientMessageId: 'bob-revoked' }]])
    assert.equal((await call('bob', route, body)).status, 404, route);
  assert.ok(!pool.entries.has(bobKey));

  // 一个 Agent 的进程崩溃只把它自己的任务标为待核对；同一用户另一个 Agent 的执行继续。
  await api('alice', '/messages', { threadId: review.id, clientMessageId: 'review-hold', text: 'HOLD_REVIEW' });
  await api('alice', '/messages', { threadId: writing.id, clientMessageId: 'writing-hold', text: 'HOLD_WRITING' });
  await until(async () => (await job('review-hold'))?.status === 'running' && (await job('writing-hold'))?.status === 'running', 30000);
  await until(() => ['HOLD_REVIEW', 'HOLD_WRITING'].every(marker => requestsWith(marker).length), 30000);
  entry('reviewer').rpc.child.kill('SIGKILL');
  await until(async () => (await job('review-hold'))?.status === 'unconfirmed', 30000);
  assert.equal((await job('writing-hold')).status, 'running');
  assert.ok(app.sessions.sessions.has(writing.id), '另一个 Agent 的会话缓存保留');
  held.writing.resolve(); held.review.resolve();
  await until(async () => (await job('writing-hold'))?.status === 'completed', 30000);
  assert.equal(app.messages.failure, null);
  assert.deepEqual(provider.errors, []);
  // 协作流程的岗位任务：多 Agent 时已装配解析（没有这个流程报 409，而不是"未启用"）；用户请求体带它一律 403。
  assert.throws(() => app.messages.resolve({ id: 'flow-step', params: { flowId: 'none', runId: randomUUID(), node: 'build', attempt: 1 } }),
    error => error.status === 409 && error.code === 'WORKFLOW_UNAVAILABLE');
  assert.equal((await call('alice', '/messages', { threadId: review.id, clientMessageId: 'forged-step', text: '伪造',
    workflow: 'flow-step', params: { flowId: 'none', runId: randomUUID(), node: 'build', attempt: 1 } })).status, 403);

  // M3：没有 agent_id 的旧会话归默认 Agent。
  const legacy = randomUUID();
  await db.query("INSERT INTO agent_data.conversations(instance_id,id,owner_id,cwd) VALUES($1,$2,$3,'/tmp')", [scope.instanceId, legacy, alice.id]);
  assert.equal(await runOwner(alice.id, () => app.rpc.agentOf(legacy)), 'writing-assistant');
  assert.equal(await runOwner(alice.id, () => app.rpc.agentOf(review.id)), 'reviewer');

  // M1：改默认 Agent 拒绝启动，旧数据不会悄悄换主人。
  await app.close(); app = { close: async () => {} };
  project(root, 'reviewer');
  const changed = loadServerConfig(root, env); changed.port = 0;
  await assert.rejects(startAgentServer({ config: changed, log: () => {} }), /默认 Agent 已固定为 writing-assistant/);
});
