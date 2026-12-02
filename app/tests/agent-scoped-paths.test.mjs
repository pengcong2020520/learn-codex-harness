import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { uploadInfo } from '../shared/uploads.mjs';
import { UPLOADS_DIR, DRAFTS_DIR, ARTIFACT_ROOTS } from '../shared/workspace.mjs';
import { scopedPath } from '../server/modules/data/paths.mjs';
import { createFileTools } from '../server/modules/data/files.mjs';
import { PermissionGate } from '../server/modules/permissions/index.mjs';
import { createPreview, verifyPreview, previewPath } from '../server/modules/http/previews.mjs';
import { agentUiRoute } from '../server/modules/http/agent-ui.mjs';
import { uploadBodyLimit } from '../server/modules/sharding/http.mjs';
import { tempRoot } from './helpers.mjs';

const OWNER = '00000000-0000-4000-8000-000000000001';
const PREFIX = 'agents/reviewer';

test('约定目录按 Agent 换算：默认 Agent 原样，非默认 Agent 加 agents/<id>/ 前缀', () => {
  assert.equal(scopedPath(null, UPLOADS_DIR), 'inputs/uploads');
  assert.equal(scopedPath(PREFIX, UPLOADS_DIR), 'agents/reviewer/inputs/uploads');
  assert.equal(scopedPath(PREFIX, DRAFTS_DIR), 'agents/reviewer/inputs/drafts');
  assert.throws(() => scopedPath(PREFIX, '../inputs'), /相对路径/);
});

test('上传路径按传入的上传目录校验，其他 Agent 的目录与嵌套路径都拒绝', () => {
  const own = scopedPath(PREFIX, UPLOADS_DIR);
  assert.equal(uploadInfo(`${own}/笔记.md`, own).contentType, 'text/markdown');
  assert.equal(uploadInfo('inputs/uploads/a.png').image, true);
  for (const [locator, directory] of [['inputs/uploads/a.md', own], [`${own}/a.md`, UPLOADS_DIR], [`${own}/sub/a.md`, own], [`${own}/.a.md`, own]])
    assert.throws(() => uploadInfo(locator, directory), new RegExp(`${directory}/文件名`));
});

test('文件工具：非默认 Agent 的上传与草稿都在自己的目录，草稿目录不可写', t => {
  const root = tempRoot(t), workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, PREFIX, 'inputs'), { recursive: true });
  const sources = [{ id: 'notes', locator: `${PREFIX}/inputs`, actions: ['read', 'create'] }];
  const files = createFileTools(root, { workspaceDir, sources, outputs: { directory: `${PREFIX}/outputs`, formats: ['md'] }, scope: relative => scopedPath(PREFIX, relative) });
  const own = `${PREFIX}/inputs/uploads/note.md`;
  assert.equal(files.write_upload({ path: own, content: Buffer.from('# 待审\n') }).path, own);
  assert.equal(files.read_upload({ path: own }).content.toString(), '# 待审\n');
  assert.throws(() => files.write_upload({ path: 'inputs/uploads/note.md', content: Buffer.from('x') }), /agents\/reviewer\/inputs\/uploads\/文件名/);
  files.write_draft({ name: 'brief.json', content: Buffer.from('{"id":"r"}') });
  assert.ok(fs.existsSync(path.join(workspaceDir, PREFIX, 'inputs/drafts/brief.json')));
  assert.ok(!fs.existsSync(path.join(workspaceDir, 'inputs/drafts/brief.json')));
  const draft = files.read_draft({ name: 'brief.json' });
  assert.equal(draft.path, `${PREFIX}/inputs/drafts/brief.json`); assert.equal(draft.content, '{"id":"r"}');
  files.write_file({ path: `${PREFIX}/inputs/notes.md`, content: '普通资料' });
  assert.throws(() => files.write_file({ path: `${PREFIX}/inputs/drafts/forged.json`, content: '{}' }), /未授权/);
});

test('门禁：非默认 Agent 只能上传到自己的上传目录，不能直接写自己的草稿目录', () => {
  const agent = { assertCurrent() {}, pathPrefix: PREFIX, sources: [{ locator: `${PREFIX}/inputs`, actions: ['read', 'create'] }],
    outputs: { directory: `${PREFIX}/outputs` }, definition: { agent: { id: 'reviewer' }, bindings: {} } };
  const gate = new PermissionGate({ scope: { ownerId: OWNER }, agent });
  const user = gate.user();
  gate.run(user, () => {
    gate.check('upload', { path: `${PREFIX}/inputs/uploads/a.md` });
    assert.throws(() => gate.check('upload', { path: 'inputs/uploads/a.md' }));
    gate.check('create', { path: `${PREFIX}/inputs/notes.md` });
    assert.throws(() => gate.check('create', { path: `${PREFIX}/inputs/drafts/brief.json` }));
  });
});

test('预览：产物根按 Agent 核对；多 Agent 凭证签入 Agent，单 Agent 凭证不带', () => {
  const secret = 'k'.repeat(64), roots = ARTIFACT_ROOTS.map(root => scopedPath(PREFIX, root)), page = `${PREFIX}/outputs/page.html`;
  assert.equal(previewPath(page, roots), page);
  assert.throws(() => previewPath(page), /资源不存在/);
  assert.throws(() => previewPath('outputs/page.html', roots), /资源不存在/);
  assert.throws(() => previewPath(`${PREFIX}/outputs/.html`, roots), /资源不存在/);
  const token = issued => issued.url.slice('/preview/'.length);
  const scoped = verifyPreview(secret, token(createPreview(secret, OWNER, page, Buffer.from('<html></html>'), undefined, { roots, agentId: 'reviewer' })));
  assert.equal(scoped.agentId, 'reviewer'); assert.equal(scoped.path, page);
  const single = verifyPreview(secret, token(createPreview(secret, OWNER, 'outputs/page.html', Buffer.from('<html></html>'))));
  assert.ok(!Object.hasOwn(single, 'agentId'));
  assert.throws(() => createPreview(secret, OWNER, page, Buffer.from('x')), /资源不存在/, '默认产物根下不能签发其他 Agent 的预览');
  // 签名覆盖 agentId：改成别的 Agent 或删掉都会作废凭证。
  const [payload, mac] = token(createPreview(secret, OWNER, page, Buffer.from('<html></html>'), undefined, { roots, agentId: 'reviewer' })).split('.');
  const claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  for (const forged of [{ ...claim, agentId: 'writing-assistant' }, (({ agentId, ...rest }) => rest)(claim)])
    assert.throws(() => verifyPreview(secret, `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${mac}`), /资源不存在/);
});

test('分片前置层：只有默认或某个 agents/<id>/ 的上传目录才按上传类型放宽正文上限', () => {
  assert.equal(uploadBodyLimit('inputs/uploads/a.png'), 5 * 1024 * 1024);
  assert.equal(uploadBodyLimit(`${PREFIX}/inputs/uploads/a.png`), 5 * 1024 * 1024);
  assert.equal(uploadBodyLimit(`${PREFIX}/inputs/uploads/a.md`), 256 * 1024);
  for (const locator of ['outputs/a.png', `${PREFIX}/outputs/a.png`, 'agents/../inputs/uploads/a.png', `${PREFIX}/inputs/uploads/sub/a.png`, 'a.png', null])
    assert.throws(() => uploadBodyLimit(locator), /inputs\/uploads\/文件名/, String(locator));
});

test('入口：多 Agent 时 / 进通用页的 Agent 列表，单 Agent 仍直进默认 Agent 的前端', () => {
  const agent = { file: '/unused/agent.json', definition: { agent: { ui: { entry: 'ui/index.html', title: '工作室' } } } };
  const go = list => {
    const response = { writeHead(status, headers) { Object.assign(response, { status, headers }); }, end() {} };
    assert.equal(agentUiRoute({ url: '/', method: 'GET' }, response, agent, { list }), true);
    return response.headers.location;
  };
  assert.equal(go(false), '/app/');
  assert.equal(go(true), '/ui/');
});

test('Compose 不再默认注入 AGENT_DEFINITION：留空时按 project.json 选择单 Agent 或多 Agent', () => {
  const compose = fs.readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8');
  const lines = compose.split('\n').filter(line => line.includes('AGENT_DEFINITION:'));
  assert.ok(lines.length >= 2);
  for (const line of lines) assert.equal(line.trim(), 'AGENT_DEFINITION: ${AGENT_DEFINITION:-}');
});
