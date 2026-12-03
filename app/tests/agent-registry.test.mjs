import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadAgentRegistry, knowledgeAgent, NON_DEFAULT_UI } from '../server/modules/agents/registry.mjs';
import { AgentDefinition } from '../server/modules/agents/index.mjs';
import { selectAgentFile, selectDefaultAgentFile } from '../server/modules/agents/selection.mjs';
import { loadServerConfig } from '../server/modules/config/index.mjs';
import { startAgentServer } from '../server/main.mjs';
import { startCoordinatedServer } from '../server/modules/coordination/node.mjs';
import { checkAgent, formatAgentChecks } from '../scripts/agent-check.mjs';
import { nodeKeyHash } from '../server/modules/sharding/routing.mjs';

const app = path.resolve(import.meta.dirname, '..');
const fixtureProject = JSON.parse(fs.readFileSync(path.join(app, 'tests/fixtures/registry/project.json'), 'utf8'));
const read = (root, relative) => JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
const write = (root, relative, value) => fs.writeFileSync(path.join(root, relative), JSON.stringify(value, null, 2) + '\n');

function projectRoot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-registry-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'config/runtime'), { recursive: true });
  fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
  fs.cpSync(path.join(app, 'tests/fixtures/registry'), path.join(root, 'tests/fixtures/registry'), { recursive: true });
  fs.cpSync(path.join(app, 'agents/studio'), path.join(root, 'agents/studio'), { recursive: true });
  // 1.2 有效出口要用仍是 1.2 的包核对；工作室已是 1.3。
  fs.cpSync(path.join(app, 'examples/writing-assistant'), path.join(root, 'examples/writing-assistant'), { recursive: true });
  fs.copyFileSync(path.join(app, 'config/models.json'), path.join(root, 'config/models.json'));
  write(root, 'config/runtime/project.json', fixtureProject);
  return root;
}

function changeAgent(root, id, edit) {
  const relative = `tests/fixtures/registry/${id}/agent.json`;
  const value = read(root, relative);
  edit(value);
  write(root, relative, value);
}

function registryError(root, pattern) {
  assert.throws(() => loadAgentRegistry(root), pattern);
  const rows = checkAgent('config/runtime/project.json', { root });
  assert.ok(rows.some(row => row.level === 'error' && /config\/runtime\/project.json|Agent/.test(row.title)), formatAgentChecks(rows));
}

test('单 Agent 旧配置与环境覆盖仍由 selectAgentFile 选择', t => {
  const root = projectRoot(t);
  write(root, 'config/runtime/project.json', { agentDefinition: 'examples/writing-assistant/agent.json' });
  const old = loadAgentRegistry(root);
  assert.equal(old.isMulti, false);
  assert.equal(old.defaultAgent.file, selectAgentFile(root));
  assert.equal(old.list().length, 1);
  assert.deepEqual(old.list()[0].exits, { chat: true, post: false });
  assert.deepEqual(old.list()[0].delegates, []);
  write(root, 'config/runtime/project.json', fixtureProject);
  const override = loadAgentRegistry(root, { requested: 'examples/writing-assistant/agent.json' });
  assert.equal(override.isMulti, false);
  assert.equal(override.defaultAgent.file, selectAgentFile(root, 'examples/writing-assistant/agent.json'));
  assert.deepEqual(override.list()[0].exits, { chat: true, post: false });
  assert.deepEqual(override.list()[0].delegates, []);
  assert.equal(override.defaultAgent.exits.post, true);
  assert.equal(selectDefaultAgentFile(root), path.join(root, fixtureProject.agentDefinitions[0]));
  assert.equal(loadServerConfig(root, { AGENT_DEFINITION: 'examples/writing-assistant/agent.json' }).agentFile, override.defaultAgent.file);
});

test('project.json 缺失或无效时保留单 Agent 原报错', t => {
  const root = projectRoot(t), file = path.join(root, 'config/runtime/project.json');
  fs.rmSync(file);
  assert.throws(() => loadServerConfig(root, {}), {
    message: `ENOENT: no such file or directory, open '${file}'`,
  });
  fs.writeFileSync(file, 'not json');
  assert.throws(() => loadServerConfig(root, {}), {
    message: `Unexpected token 'o', "not json" is not valid JSON`,
  });
});

test('合格注册表保持声明顺序、默认项与 1.2 有效出口，且不改定义', t => {
  const root = projectRoot(t), registry = loadAgentRegistry(root);
  assert.equal(registry.isMulti, true);
  assert.deepEqual(registry.list().map(entry => entry.id), ['alpha', 'beta', 'gamma', 'writing-assistant']);
  assert.equal(registry.defaultAgent, registry.get('alpha').definition);
  assert.equal(registry.get('missing'), undefined);
  assert.deepEqual(registry.get('writing-assistant').exits, { chat: true, post: false });
  assert.deepEqual(registry.get('writing-assistant').delegates, []);
  assert.equal(registry.get('writing-assistant').definition.exits.post, true);
  const checks = checkAgent('config/runtime/project.json', { root });
  assert.equal(checks.filter(row => row.level === 'error').length, 0, formatAgentChecks(checks));
});

test('非默认 Agent 声明自带前端：装载照常，注册表与 agent:check 给出“使用通用对话页”的警告', t => {
  const root = projectRoot(t), ui = path.join(root, 'tests/fixtures/registry/beta/ui');
  fs.mkdirSync(ui); fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>Beta</title>');
  changeAgent(root, 'beta', value => { value.agent.ui = { entry: 'ui/index.html', title: 'Beta' }; });
  const registry = loadAgentRegistry(root);
  assert.ok(registry.get('beta').definition.warnings.includes(NON_DEFAULT_UI));
  assert.ok(!registry.get('alpha').definition.warnings.includes(NON_DEFAULT_UI));
  const rows = checkAgent('config/runtime/project.json', { root });
  assert.equal(rows.filter(row => row.level === 'error').length, 0, formatAgentChecks(rows));
  assert.ok(rows.some(row => row.level === 'warning' && row.title === 'Agent beta · agent.ui' && row.detail === NON_DEFAULT_UI));
});

test('配置字段、数量、默认项、重复 id 和缺失路径逐项报错', t => {
  const root = projectRoot(t);
  const cases = [
    [value => { value.agentDefinition = 'agents/studio/agent.json'; }, /agentDefinition.*只保留|冲突字段/],
    [value => { value.agentDefinitions = []; }, /1–8/],
    [value => { value.agentDefinitions = Array(9).fill(value.agentDefinitions[0]); }, /1–8/],
    [value => { value.agentDefinitions.push(value.agentDefinitions[0]); }, /alpha.*重复/],
    [value => { value.defaultAgent = 'missing'; }, /defaultAgent missing/],
    [value => { value.agentDefinitions[1] = 'tests/fixtures/registry/missing/agent.json'; }, /agentDefinitions\[1\].*不存在/],
    [value => { value.unexpected = true; }, /未知或冲突字段 unexpected/],
  ];
  for (const [edit, pattern] of cases) {
    const value = structuredClone(fixtureProject); edit(value);
    write(root, 'config/runtime/project.json', value);
    registryError(root, pattern);
  }
});

test('委派目标必须存在且有有效 post 出口', t => {
  const root = projectRoot(t);
  for (const [target, pattern] of [['missing', /Agent alpha.*目标 missing.*不存在/], ['gamma', /Agent alpha.*目标 gamma.*post=false/], ['writing-assistant', /Agent alpha.*目标 writing-assistant.*post=false/]]) {
    changeAgent(root, 'alpha', value => { value.agent.delegates = [target]; });
    registryError(root, pattern);
  }
});

test('默认 Agent 必须开放对话出口：不点名建会话时不会绕过 exits.chat', t => {
  const root = projectRoot(t);
  changeAgent(root, 'alpha', value => { value.agent.exits = { chat: false, post: true }; });
  registryError(root, /defaultAgent alpha 关闭了对话出口/);
});

test('所有工作区必须是同一物理根', t => {
  const root = projectRoot(t);
  fs.mkdirSync(path.join(root, 'other-workspace'));
  changeAgent(root, 'gamma', value => { value.bindings.workspaceDir = '../../../../other-workspace'; });
  registryError(root, /Agent gamma.*同一物理工作区根/);
});

test('多 Agent 静态检查不创建工作区或其他文件', t => {
  const root = projectRoot(t);
  fs.rmSync(path.join(root, 'workspace'), { recursive: true });
  const before = fs.readdirSync(root, { recursive: true }).sort();
  const rows = checkAgent('config/runtime/project.json', { root });
  assert.equal(rows.filter(row => row.level === 'error').length, 0, formatAgentChecks(rows));
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before);
});

test('同一 kbId 只允许完全相同的绑定', t => {
  const root = projectRoot(t);
  changeAgent(root, 'gamma', value => { value.bindings.knowledgeBases.shared.wikiRoot = 'knowledge/other/wiki'; });
  registryError(root, /Agent gamma.*Agent alpha.*知识库 shared.*绑定不同/);
  changeAgent(root, 'gamma', value => { value.bindings.knowledgeBases.shared.wikiRoot = 'knowledge/shared/wiki'; });
  assert.equal(loadAgentRegistry(root).list().length, 4);
});

test('任一 Agent 的知识库路径不能覆盖 agents/ 与 projects/', t => {
  const root = projectRoot(t);
  for (const id of ['alpha', 'beta']) for (const field of ['sourceRoot', 'wikiRoot']) for (const directory of ['agents', 'agents/private', '.', 'projects']) {
    changeAgent(root, id, value => { value.bindings.knowledgeBases.shared[field] = directory; });
    registryError(root, new RegExp(`Agent ${id}.*知识库 shared.*${field}.*覆盖 ${directory === 'projects' ? 'projects' : 'agents'}/`));
    changeAgent(root, id, value => { value.bindings.knowledgeBases.shared[field] = `knowledge/shared/${field === 'sourceRoot' ? 'source' : 'wiki'}`; });
  }
  assert.equal(loadAgentRegistry(root).list().length, 4);
});

test('默认 Agent 的资料源和产物不能覆盖 agents/ 与 projects/，非默认项可使用该段', t => {
  const root = projectRoot(t);
  for (const directory of ['agents', 'agents/private', '.']) {
    changeAgent(root, 'alpha', value => { value.agent.outputs.directory = directory; });
    registryError(root, /Agent alpha.*agent.outputs.directory.*覆盖 agents\//);
  }
  // 协作流程的项目工作区同样是保留目录。
  for (const directory of ['projects', 'Projects/run']) {
    changeAgent(root, 'alpha', value => { value.agent.outputs.directory = directory; });
    registryError(root, /Agent alpha.*agent.outputs.directory.*覆盖 projects\/.*agents\/、projects\//);
  }
  changeAgent(root, 'alpha', value => { value.agent.outputs.directory = 'outputs/alpha'; value.bindings.sources.inputs = { type: 'files', root: 'agents/private' }; });
  registryError(root, /Agent alpha.*bindings.sources.inputs.root.*覆盖 agents\//);
  changeAgent(root, 'alpha', value => { delete value.bindings.sources.inputs; });
  changeAgent(root, 'beta', value => { value.agent.outputs.directory = 'agents/beta'; });
  // 非默认 Agent 的路径整体放在自己的 agents/<id>/ 下（M2），写 agents 段也只落在自己的家园里。
  assert.equal(loadAgentRegistry(root).get('beta').definition.outputs.directory, 'agents/beta/agents/beta');
  changeAgent(root, 'alpha', value => { value.agent.outputs.directory = 'agents2'; });
  assert.equal(loadAgentRegistry(root).defaultAgent.outputs.directory, 'agents2');
});

test('多 Agent 可以配置多节点集群：配置与协调入口不再拒绝，继续走节点身份校验与数据库连接', async t => {
  const root = projectRoot(t);
  const config = loadServerConfig(root, { AGENT_CLUSTER_NODES: 'node-a,node-b' });
  assert.equal(config.multiAgent, true); assert.deepEqual(config.clusterNodes, ['node-a', 'node-b']);
  await assert.rejects(startCoordinatedServer({ config: { ...config, data: {} }, env: { AGENT_NODE_ID: 'node-a' } }), /AGENT_NODE_KEY/);
  const key = 'k'.repeat(24), env = { AGENT_NODE_ID: 'node-a', AGENT_NODE_KEY: key, AGENT_NODE_KEY_A_HASH: nodeKeyHash(key), AGENT_NODE_KEY_B_HASH: nodeKeyHash('b'.repeat(24)) };
  let connected = 0;
  await assert.rejects(startCoordinatedServer({ config: { ...config, data: {} }, env, database: async () => { connected++; throw new Error('fixture: stop at database'); } }), /fixture: stop at database/);
  assert.equal(connected, 1);
  write(root, 'config/runtime/project.json', { agentDefinition: 'agents/studio/agent.json' });
  const single = loadServerConfig(root, { AGENT_CLUSTER_NODES: 'node-a,node-b' });
  assert.equal(single.multiAgent, false); assert.deepEqual(single.clusterNodes, ['node-a', 'node-b']);
});

test('配置模块只依赖 Node 内置模块与本仓库无依赖模块：配置向导在安装依赖前即可加载', () => {
  const script = `import(${JSON.stringify(new URL('../server/modules/config/index.mjs', import.meta.url).href)}).then(() => process.stdout.write('ok'), error => { process.stdout.write(String(error.code)); process.exitCode = 1; })`;
  const hooks = `export async function resolve(specifier, context, next) {
    if (!specifier.startsWith('.') && !specifier.startsWith('node:') && !specifier.startsWith('file:')) throw Object.assign(new Error('blocked ' + specifier), { code: 'ERR_MODULE_NOT_FOUND' });
    return next(specifier, context);
  }`;
  const loader = `data:text/javascript,${encodeURIComponent(`import { register } from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(hooks))});`)}`;
  const result = spawnSync(process.execPath, ['--import', loader, '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.stdout, 'ok', result.stderr);
});

test('agents/ 覆盖检查不区分大小写；project.json 引用自身不会无限递归', t => {
  const root = projectRoot(t), project = structuredClone(fixtureProject);
  const file = path.join(root, project.agentDefinitions[0]), agent = JSON.parse(fs.readFileSync(file, 'utf8'));
  agent.agent.outputs.directory = 'Agents/out';
  fs.writeFileSync(file, JSON.stringify(agent));
  assert.throws(() => loadAgentRegistry(root), /覆盖 agents\//);
  project.agentDefinitions.push('config/runtime/project.json');
  write(root, 'config/runtime/project.json', project);
  const rows = checkAgent('config/runtime/project.json', { root });
  assert.ok(rows.some(row => row.level === 'error'), formatAgentChecks(rows));
});

test('多 Agent 需要 PostgreSQL：未配置 DATABASE_URL 时在数据连接前拒绝，数据层不是 PostgreSQL 时也拒绝', async t => {
  const root = projectRoot(t), config = loadServerConfig(root, {});
  let connected = 0;
  await assert.rejects(startAgentServer({ config, dataFactory: async () => { connected++; } }), /多 Agent 需要 PostgreSQL 数据层，请配置 DATABASE_URL/);
  assert.equal(connected, 0);
  await assert.rejects(startAgentServer({ config: { ...config, data: { databaseUrl: 'postgres://fixture.invalid/agent' } }, log: () => {},
    dataFactory: async () => { connected++; return { close: async () => {} }; } }), /多 Agent 需要 PostgreSQL 数据层/);
  assert.equal(connected, 1);
});

test('agent:check 的 project.json 错误定位包含配置路径或 Agent id', t => {
  const root = projectRoot(t);
  for (const edit of [
    value => { value.agentDefinitions = []; },
    value => { value.agentDefinitions.push(value.agentDefinitions[0]); },
    value => { value.defaultAgent = 'missing'; },
    value => { value.agentDefinitions[0] = 'missing/agent.json'; },
    value => { value.other = true; },
  ]) {
    const project = structuredClone(fixtureProject); edit(project);
    write(root, 'config/runtime/project.json', project);
    const rows = checkAgent('config/runtime/project.json', { root });
    assert.ok(rows.some(row => row.level === 'error' && /config\/runtime\/project.json|Agent /.test(row.title)), formatAgentChecks(rows));
  }
});

test('非默认 Agent 的资料源、产物、工作流写入范围与角色说明都换算到 agents/<id>/ 下；默认 Agent 不变', () => {
  const file = path.join(app, 'examples/writing-assistant/agent.json');
  const plain = new AgentDefinition(app, file), scoped = new AgentDefinition(app, file, { pathPrefix: 'agents/writer' });
  assert.deepEqual(scoped.sources.map(source => source.locator), plain.sources.map(source => `agents/writer/${source.locator}`));
  assert.equal(scoped.outputs.directory, `agents/writer/${plain.outputs.directory}`);
  assert.deepEqual(scoped.outputs.formats, plain.outputs.formats);
  const writes = definition => definition.workflows.resolve('write-article').steps.map(step => step.writes);
  assert.deepEqual(writes(plain), [['drafts'], ['research', 'drafts', 'outputs']]);
  assert.deepEqual(writes(scoped), writes(plain).map(targets => targets.map(target => `agents/writer/${target}`)));
  assert.ok(scoped.instructions.includes('"locator":"agents/writer/') && !plain.instructions.includes('agents/writer/'));
  // 原始定义不被改写：版本描述与界面展示仍读声明值。
  assert.equal(scoped.definition.agent.outputs.directory, plain.outputs.directory);
});

test('知识库后台任务选择挂载了该库的 Agent，默认 Agent 优先，都没挂载时用默认 Agent', () => {
  const agent = (id, kbIds) => ({ definition: { agent: { id, knowledge: kbIds.map(kbId => ({ kbId, mode: 'rag', actions: ['read', 'index'] })) } } });
  const main = agent('main', ['shared']), side = agent('side', ['shared', 'private']), other = agent('other', []);
  const registry = { defaultAgent: main, list: () => [main, other, side].map(definition => ({ definition })) };
  assert.equal(knowledgeAgent(registry, 'shared'), 'main');
  assert.equal(knowledgeAgent(registry, 'private'), 'side');
  assert.equal(knowledgeAgent(registry, 'missing'), 'main');
});
