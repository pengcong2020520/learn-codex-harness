// Requires PG + Redis + listening ports + native Codex + Chrome; does not call a real provider.
// 多 Agent 部署的通用对话页：Agent 列表、切换、各自的会话、上传与产物，刷新保持当前 Agent。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startAgentServer } from '../server/main.mjs';
import { loadServerConfig } from '../server/modules/config/index.mjs';
import { openDatabase, migrate, identity } from '../server/modules/data/database.mjs';
import { AccountStore } from '../server/modules/accounts/store.mjs';
import { initializeAccounts } from '../server/modules/accounts/admin.mjs';
import { installToolFixture, tempRoot, cleanup } from './helpers.mjs';
import { responsesFixture, answer } from './responses-fixture.mjs';
import { browser, chrome, helpers } from './browser.mjs';
import { uiProxy } from './web-fixture.mjs';
const databaseUrl = process.env.DATA_TEST_DATABASE_URL, redisUrl = process.env.DATA_TEST_REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error('设置专用 DATA_TEST_DATABASE_URL 与 DATA_TEST_REDIS_URL。');

// reviewer 取本体夹具，能读自己的 inputs 与 outputs；写作助手是默认 Agent。
function installReviewer(root) {
  const target = path.join(root, 'agents/reviewer'), file = path.join(target, 'agent.json');
  fs.cpSync(path.join(import.meta.dirname, 'fixtures/ontology'), target, { recursive: true });
  const definition = JSON.parse(fs.readFileSync(file));
  definition.bindings.workspaceDir = JSON.parse(fs.readFileSync(path.join(root, 'agents/writing/agent.json'))).bindings.workspaceDir;
  definition.bindings.sources = { originals: { type: 'files', root: 'inputs', readOnly: true }, reviews: { type: 'files', root: 'outputs' } };
  definition.agent.dataBindings = [{ sourceRef: 'originals', actions: ['read'], methods: ['files'], required: true },
    { sourceRef: 'reviews', actions: ['read'], methods: ['files'], required: true }];
  delete definition.agent.delegates;
  fs.writeFileSync(file, JSON.stringify(definition));
  fs.writeFileSync(path.join(root, 'config/runtime/project.json'),
    JSON.stringify({ agentDefinitions: ['agents/writing/agent.json', 'agents/reviewer/agent.json'], defaultAgent: 'writing-assistant' }));
}

test('多 Agent 网页：列表与切换、各自会话、上传与产物都归当前 Agent，刷新保持，无 CSP 违规', { timeout: 180000 }, async t => {
  assert.ok(chrome, '需要 Chrome；可用 CHROME_PATH 指定路径。');
  const root = installToolFixture(tempRoot(t));
  installReviewer(root);
  const provider = await responsesFixture(root, async () => answer('fixture completed'));
  let backend;
  const proxy = await uiProxy(root, () => backend);
  const env = { CODEX_API_KEY: 'local-fixture', CODEX_BASE_URL: provider.url, CODEX_MODEL: 'local-fixture-model',
    CODEX_MODEL_CATALOG_ENABLED: 'true', CODEX_MODEL_CONTEXT_WINDOW: '128000', DATABASE_URL: databaseUrl, REDIS_URL: redisUrl,
    AGENT_MEMORY_ENABLED: 'false', DEMO_TIMEOUT_MS: '30000', AGENT_ALLOWED_ORIGINS: proxy.url, AGENT_PREVIEW_SECRET: 'fixture-preview-secret-only-for-tests' };
  const config = loadServerConfig(root, env); config.port = 0;
  const db = await openDatabase(databaseUrl); cleanup(root, () => db.end()); await migrate(db);
  const scope = identity(root), accounts = new AccountStore(db, scope.instanceId);
  const alice = await initializeAccounts(accounts, { ownerId: scope.ownerId, username: 'alice', password: 'fixture-password', workspace: path.join(root, 'workspace') });
  const app = await startAgentServer({ config, log: () => {} }); cleanup(root, () => app.close());
  backend = app.url;
  const userWorkspace = path.join(root, 'workspace/users', alice.id);
  const page = await browser(t);

  await page.open(proxy.url + '/');
  assert.equal(await page.run('return location.pathname'), '/ui/', '多 Agent 时 / 进通用页');
  await page.run(`document.querySelector('#username').value='alice';document.querySelector('#password').value='fixture-password';document.querySelector('#login-form').requestSubmit();`);
  assert.equal(await page.run(`${helpers} return await until(() => !$('#chat-view').hidden && $$('#agents .agent-button').length === 2, 10000);`), true);
  assert.deepEqual(JSON.parse(await page.run(`return JSON.stringify([...document.querySelectorAll('#agents .agent-button')].map(b => [b.dataset.agentId, b.getAttribute('aria-current'), b.querySelector('.avatar').textContent]))`)),
    [['writing-assistant', 'true', 'w'], ['reviewer', 'false', '📝']]);
  assert.equal(await page.run(`return new URLSearchParams(location.search).get('agent')`), 'writing-assistant');

  // 默认 Agent 下新建会话并对话。
  await page.run(`document.querySelector('#new-session').click();`);
  assert.equal(await page.run(`${helpers} return await until(() => !$('#message').disabled, 15000);`), true);
  await page.run(`document.querySelector('#message').value='写作会话';document.querySelector('#composer').requestSubmit();`);
  assert.equal(await page.run(`${helpers} return await until(() => $$('.assistant').some(row => row.dataset.status === 'completed'), 30000);`), true);

  // 切到 reviewer：会话列表只显示它的会话，页头与地址随之切换。
  await page.run(`document.querySelector('#agents [data-agent-id="reviewer"]').click();`);
  assert.equal(await page.run(`${helpers} return await until(() => $('#agent-name').textContent === '内容审阅助手' && $('#sessions').textContent.includes('暂无会话'), 10000);`), true);
  assert.equal(await page.run(`return new URLSearchParams(location.search).get('agent')`), 'reviewer');
  assert.equal(await page.run(`return document.querySelector('#agent-avatar').textContent`), '📝');
  await page.run(`document.querySelector('#new-session').click();`);
  assert.equal(await page.run(`${helpers} return await until(() => !$('#message').disabled, 15000);`), true);
  assert.ok(proxy.requests.some(request => request.method === 'POST' && request.path === '/sessions?agent=reviewer'));
  const stored = (await db.query('SELECT agent_id FROM agent_data.conversations WHERE instance_id=$1 AND owner_id=$2 ORDER BY created_at', [scope.instanceId, alice.id])).rows;
  assert.deepEqual(stored.map(row => row.agent_id), ['writing-assistant', 'reviewer']);

  // 上传落到 reviewer 自己的上传目录，并随消息发出。
  await page.run(`
    const transfer = new DataTransfer(); transfer.items.add(new File(['# 待审\\n'], 'note.md', { type: 'text/markdown' }));
    const input = document.querySelector('#upload-file'); input.files = transfer.files; input.dispatchEvent(new Event('change'));`);
  assert.equal(await page.run(`${helpers} return await until(() => $('#attachments').textContent.includes('note.md') && !$('#upload').disabled, 10000);`), true);
  assert.equal(fs.readFileSync(path.join(userWorkspace, 'agents/reviewer/inputs/uploads/note.md'), 'utf8'), '# 待审\n');
  await page.run(`document.querySelector('#message').value='请审阅附件';document.querySelector('#composer').requestSubmit();`);
  assert.equal(await page.run(`${helpers} return await until(() => $$('.assistant').some(row => row.dataset.status === 'completed'), 30000);`), true);
  assert.ok(provider.requests.some(body => JSON.stringify(body.input).includes('agents/reviewer/inputs/uploads/note.md')));

  // 产物列表只列 reviewer 的目录；默认 Agent 的产物不出现。
  fs.mkdirSync(path.join(userWorkspace, 'outputs'), { recursive: true }); fs.writeFileSync(path.join(userWorkspace, 'outputs/writing-only.md'), '写作产物');
  fs.mkdirSync(path.join(userWorkspace, 'agents/reviewer/outputs'), { recursive: true });
  fs.writeFileSync(path.join(userWorkspace, 'agents/reviewer/outputs/review.md'), '审阅结论');
  if (await page.run(`return !document.querySelector('#chat-view').classList.contains('artifacts-open')`)) await page.run(`document.querySelector('#toggle-artifacts').click();`);
  await page.run(`document.querySelector('#refresh-artifacts').click();`);
  assert.equal(await page.run(`${helpers} return await until(() => $$('.artifact-file').some(b => b.dataset.path === 'agents/reviewer/outputs/review.md'), 10000);`), true);
  assert.equal(await page.run(`return [...document.querySelectorAll('.artifact-file')].some(b => b.dataset.path.includes('writing-only'))`), false);
  await page.run(`document.querySelector('.artifact-file[data-path="agents/reviewer/outputs/review.md"]').click();`);
  assert.equal(await page.run(`${helpers} return await until(() => $('#artifact-preview').textContent.includes('审阅结论'), 10000);`), true);

  // 刷新保持当前 Agent；切回默认 Agent 能看到它原来的会话。
  await page.open(await page.run('return location.href'));
  assert.equal(await page.run(`${helpers} return await until(() => !$('#chat-view').hidden && $('#agents [aria-current="true"]')?.dataset.agentId === 'reviewer', 10000);`), true);
  await page.run(`document.querySelector('#agents [data-agent-id="writing-assistant"]').click();`);
  assert.equal(await page.run(`${helpers} return await until(() => $$('.session-button').length === 1, 10000);`), true);
  assert.deepEqual(page.errors, [], '无 JS 异常或 console.error/warn');
  assert.deepEqual(page.networkErrors, []);
  assert.deepEqual(provider.errors, []);
});
