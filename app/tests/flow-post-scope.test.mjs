import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadAgentRegistry } from '../server/modules/agents/registry.mjs';
import { flowProblems } from '../server/modules/flows/definition.mjs';
import { postView, prepareProject, prepareStaging } from '../server/modules/flows/project.mjs';
import { FLOW_STEP, flowStepWorkflow } from '../server/modules/flows/steps.mjs';
import { PermissionGate, postAgent } from '../server/modules/permissions/index.mjs';
import { RuntimeRouter } from '../server/modules/runtimes/router.mjs';
import { createFileTools } from '../server/modules/data/files.mjs';
import { AgentDefinition } from '../server/modules/agents/index.mjs';
import { describe, stepOf } from '../server/modules/workflows/index.mjs';
import { loadServerConfig, createLogRedactor } from '../server/modules/config/index.mjs';
import { prepareRun } from '../server/modules/codex/runtime.mjs';
import { SessionService } from '../server/modules/sessions/index.mjs';
import { MessageService } from '../server/modules/messages/index.mjs';
import { EventHub } from '../server/modules/events/index.mjs';
import { TestJobs } from './jobs-fixture.mjs';
import { runIdentity } from '../server/modules/accounts/context.mjs';
import { createUserFileTools } from '../server/modules/accounts/workspace.mjs';
import { FakeRpc, fixture, installToolFixture, tempRoot, cleanup, until } from './helpers.mjs';

const appRoot = path.resolve(import.meta.dirname, '..');
const registry = loadAgentRegistry(appRoot, { projectFile: 'examples/web-team/project.json' });
const flow = registry.flows.get('web-squad');
const node = id => flow.nodes.find(item => item.id === id);
const RUN = '0b0e8a8e-3f0c-4c55-9d43-7a2b4c1d2e3f';
const params = (id, attempt = 1) => ({ flowId: 'web-squad', runId: RUN, node: id, attempt });

test('流程声明：inputs/ 只放需求原文，产物不能放进去，岗位也不能写它', () => {
  const agents = new Map(registry.list().map(entry => [entry.id, entry]));
  const broken = JSON.parse(fs.readFileSync(flow.file, 'utf8'));
  broken.artifacts.prd = 'Inputs/prd.md';
  broken.posts.pm.writes = ['docs', 'inputs/notes'];
  const problems = flowProblems(broken, { directory: flow.directory, agents }).problems.map(problem => `${problem.field} ${problem.detail}`);
  assert.ok(problems.some(line => /^artifacts\.prd .*inputs\/ 里/.test(line)), problems.join('\n'));
  assert.ok(problems.some(line => /^posts\.pm\.writes .*inputs\/notes.*岗位不能写/.test(line)), problems.join('\n'));
});

test('岗位视图：只读 inputs/ 与岗位 reads 下的已发布产物，只能写本次尝试的暂存目录', () => {
  const build = postView(flow, node('build'), RUN, 2);
  assert.deepEqual(build.sources.map(source => [source.locator, source.formats, source.readOnly, source.actions]), [
    [`projects/${RUN}/artifacts/docs`, ['md'], true, ['read']],
    [`projects/${RUN}/artifacts/design`, ['html'], true, ['read']],
    [`projects/${RUN}/artifacts/review`, ['json'], true, ['read']],
  ]);
  assert.deepEqual(build.outputs, { directory: `projects/${RUN}/steps/build/2`, formats: ['html'] });
  assert.deepEqual([build.tools, build.skills], [null, null]);
  const walkthrough = postView(flow, node('walkthrough'), RUN, 1);
  assert.equal(walkthrough.sources[0].locator, `projects/${RUN}/inputs`);
  assert.deepEqual(walkthrough.outputs.formats, ['json']);
  assert.ok(Object.isFrozen(build) && Object.isFrozen(build.sources[0]) && Object.isFrozen(build.outputs));
});

test('岗位任务 workflow：参数只认四个字段，流程与节点必须存在；单步，只能写暂存目录', () => {
  const workflow = flowStepWorkflow(registry.flows, params('build', 2));
  assert.deepEqual([workflow.id, workflow.agent, workflow.grants, workflow.skill], [FLOW_STEP, 'developer', [], null]);
  const step = stepOf(workflow);
  assert.deepEqual([step.total, step.writes, step.checks, step.confirm], [1, [`projects/${RUN}/steps/build/2`], [], false]);
  assert.match(describe(workflow), new RegExp(`本步只能在这些位置新建文件：projects/${RUN}/steps/build/2`));
  for (const [value, status] of [[{ ...params('build'), extra: 1 }, 400], [{ flowId: 'web-squad', runId: RUN, node: 'build' }, 400], [null, 400],
    [params('confirm_prd'), 409], [params('missing'), 409], [{ ...params('build'), flowId: 'other' }, 409], [{ ...params('build'), runId: 'x' }, 400], [{ ...params('build'), attempt: 0 }, 400]])
    assert.throws(() => flowStepWorkflow(registry.flows, value), error => error.status === status, JSON.stringify(value));
});

test('权限门：岗位任务只看岗位视图，Agent 自己的资料、产物、知识库目录、上传、草稿都不可用；工具按岗位收窄', async () => {
  const agent = { assertCurrent() {}, allowsTool: () => true, pathPrefix: 'agents/developer', outputs: { directory: 'agents/developer/outputs' },
    sources: [{ locator: 'agents/developer/inputs', actions: ['read', 'create'] }],
    definition: { agent: { id: 'developer' }, bindings: { knowledgeBases: { shared: { sourceRoot: 'knowledge/source', wikiRoot: 'knowledge/wiki' } } } } };
  const gate = new PermissionGate({ scope: { ownerId: 'owner' }, agent });
  const project = { ...postView(flow, node('build'), RUN, 1), tools: ['read_file', 'write_file'] };
  gate.start({ id: 'task', threadId: 't', userId: 'owner' }, [], [project.outputs.directory], project); gate.started('t', 'turn');
  const staging = project.outputs.directory, artifacts = `projects/${RUN}/artifacts`;
  await gate.run(gate.forTurn('t', 'turn'), async () => {
    assert.equal(gate.project(), project);
    gate.check('read', { path: `${artifacts}/docs/prd.md` });
    gate.check('read', { path: `${artifacts}/review/walkthrough.json` });
    gate.check('list', { path: '' }); gate.check('list', { path: 'projects' });
    gate.check('create', { path: `${staging}/site/index.html` });
    for (const [action, locator] of [['read', `projects/${RUN}/inputs/requirement.md`], ['read', `${artifacts}/site/index.html`], ['read', 'agents/developer/inputs/a.md'],
      ['create', 'agents/developer/outputs/a.html'], ['create', `${artifacts}/site/index.html`], ['create', `projects/${RUN}/steps/build/2/site/index.html`],
      ['read', 'knowledge/source/a.md'], ['update', `${artifacts}/docs/prd.md`], ['list', 'agents'], ['draft', 'agents/developer/inputs/drafts/a.json'],
      ['upload', 'agents/developer/inputs/uploads/a.md']])
      assert.throws(() => gate.check(action, { path: locator }), /未授权/, `${action} ${locator}`);
    gate.check('tool.call', { name: 'read_file' });
    assert.throws(() => gate.check('tool.call', { name: 'list_files' }), /未授权/);
  });
  // 普通任务不受影响。
  gate.end('t', 'turn'); gate.start({ id: 'chat', threadId: 't', userId: 'owner' }); gate.started('t', 'turn-2');
  await gate.run(gate.forTurn('t', 'turn-2'), async () => {
    assert.equal(gate.project(), null);
    gate.check('create', { path: 'agents/developer/outputs/a.html' });
    gate.check('tool.call', { name: 'list_files' });
  });
  assert.equal(gate.project(), null, '不在任何上下文里时没有岗位视图');
});

test('当前 Agent 代理：岗位任务里换成岗位视图，方法以视图为 this；不在岗位任务里原样返回', () => {
  const base = { sources: [{ locator: 'inputs' }], outputs: { directory: 'outputs' },
    availableSkills: [{ id: 'build-page', name: 'build-page' }, { id: 'write-prd', name: 'write-prd' }],
    allowsTool: name => ['read_file', 'write_file', 'list_files'].includes(name),
    readSkill(name) { const skill = this.availableSkills.find(item => item.name === name); if (!skill) throw new Error(`Skill 未启用或不存在：${name}`); return skill.id; } };
  const project = { ...postView(flow, node('build'), RUN, 1), tools: ['read_file'], skills: ['build-page'] };
  const router = new RuntimeRouter({ current: () => null, context: { getStore: () => null } });
  let active = null;
  router.view = agent => active ? postAgent(agent, active) : null;
  const agent = router.agent(base);
  assert.equal(agent.sources, base.sources);
  assert.equal(agent.readSkill('write-prd'), 'write-prd');
  active = project;
  assert.equal(agent.sources, project.sources);
  assert.equal(agent.outputs, project.outputs);
  assert.deepEqual([agent.allowsTool('read_file'), agent.allowsTool('write_file'), agent.allowsTool('rm')], [true, false, false]);
  assert.equal(agent.readSkill('build-page'), 'build-page');
  assert.throws(() => agent.readSkill('write-prd'), /未启用/);
  assert.equal(postAgent(base, project), postAgent(base, project), '同一视图与 Agent 复用同一个对象');
});

test('文件工具：岗位视图的只读源按声明格式放行 .json；暂存目录可写声明格式，只读源不可写', t => {
  const workspace = fs.realpathSync(tempRoot(t));
  prepareProject(workspace, RUN, '读书会报名页');
  const artifacts = path.join(workspace, `projects/${RUN}/artifacts`);
  // 线上由用户文件工具在调用前建好资料源目录（accounts/workspace.mjs）；这里直接用底层文件工具，先建好。
  for (const dir of ['review', 'docs', 'design', 'site']) fs.mkdirSync(path.join(artifacts, dir), { recursive: true });
  fs.writeFileSync(path.join(artifacts, 'review/walkthrough.json'), '{"verdict":"fail"}');
  fs.writeFileSync(path.join(artifacts, 'docs/data.json'), '{}');
  const project = postView(flow, node('build'), RUN, 1);
  prepareStaging(workspace, RUN, 'build', 1);
  const files = createFileTools(workspace, { workspaceDir: workspace, sources: project.sources, outputs: project.outputs });
  assert.equal(files.read_file({ path: `projects/${RUN}/artifacts/review/walkthrough.json` }).content, '{"verdict":"fail"}');
  assert.throws(() => files.read_file({ path: `projects/${RUN}/artifacts/docs/data.json` }), /只支持/, 'docs 下没有声明 .json 产物');
  assert.throws(() => files.write_file({ path: `projects/${RUN}/artifacts/review/x.json`, content: '{}' }), /只支持|未授权/);
  files.write_file({ path: `${project.outputs.directory}/site/index.html`, content: '<html><body></body></html>' });
  assert.throws(() => files.write_file({ path: `${project.outputs.directory}/site/data.json`, content: '{}' }), /只支持|不在允许列表/, '本节点没有 .json 产物');
  const review = postView(flow, node('walkthrough'), RUN, 1);
  prepareStaging(workspace, RUN, 'walkthrough', 1);
  const reviewer = createFileTools(workspace, { workspaceDir: workspace, sources: review.sources, outputs: review.outputs });
  reviewer.write_file({ path: `${review.outputs.directory}/review/walkthrough.json`, content: '{"verdict":"pass"}' });
  assert.throws(() => reviewer.write_file({ path: `projects/${RUN}/inputs/requirement.md`, content: '改需求' }), /未授权/);
});

test('Skill 注入：岗位任务只注入岗位允许的 Skill，打回意见里写了别的 $名称也不注入', () => {
  const agent = { assertCurrent() {}, availableSkills: [{ id: 'build-page', name: 'build-page', path: '/s/build' }, { id: 'write-prd', name: 'write-prd', path: '/s/prd' }] };
  const workflow = { ...flowStepWorkflow(registry.flows, params('build')), project: { ...postView(flow, node('build'), RUN, 1), skills: ['build-page'] } };
  const skills = input => input.filter(item => item.type === 'skill').map(item => item.name);
  assert.deepEqual(skills(AgentDefinition.prototype.input.call(agent, '按 $build-page 做，参考 $write-prd', workflow)), ['build-page']);
  assert.deepEqual(skills(AgentDefinition.prototype.input.call(agent, '参考 $write-prd')), ['write-prd'], '普通对话不受影响');
});

async function rig(t) {
  const root = installToolFixture(tempRoot(t));
  const config = loadServerConfig(root, fixture);
  const runtime = await prepareRun(config.launch, root);
  const agent = new AgentDefinition(root); agent.configure(config, runtime); agent.activate('unit-tools');
  const rpc = new FakeRpc(), hub = new EventHub(), store = new TestJobs();
  const sessions = new SessionService({ rpc, config, runtime, hub, redact: createLogRedactor(fixture.CODEX_API_KEY) });
  const starts = [];
  const gate = { submission: () => null, run: (principal, operation) => operation(), authorize: grants => grants, end() {},
    start: (job, grants, writes, project) => starts.push({ id: job.id, writes, project }) };
  const messages = await new MessageService({ rpc, config, sessions, hub, store, gate, flowSteps: value => flowStepWorkflow(registry.flows, value) }).open();
  const session = await sessions.create();
  cleanup(root, async () => { await messages.close(); sessions.close(); });
  return { rpc, store, messages, sessions, session, starts };
}

test('任务管线：用户请求体不能带 flow-step；编排层内部提交时派发带上岗位视图，岗位任务不接受用户的确认、重做、重试、意见、结束', async t => {
  const r = await rig(t);
  await assert.rejects(r.messages.submit({ threadId: r.session.id, clientMessageId: randomUUID(), text: '伪造', workflow: FLOW_STEP, params: params('build') }),
    error => error.status === 403 && /只能由协作流程发起/.test(error.message));
  const id = randomUUID();
  const job = await r.messages.submitStep({ threadId: r.session.id, clientMessageId: id, text: '做页面', params: params('build', 3) });
  assert.deepEqual([job.workflow, job.params], [FLOW_STEP, params('build', 3)]);
  await until(() => r.rpc.calls.some(call => call.method === 'turn/start'));
  const input = r.rpc.calls.find(call => call.method === 'turn/start').params.input;
  assert.match(input[0].text, new RegExp(`本步只能在这些位置新建文件：projects/${RUN}/steps/build/3`));
  assert.deepEqual(r.starts.at(-1).writes, [`projects/${RUN}/steps/build/3`]);
  assert.equal(r.starts.at(-1).project.outputs.directory, `projects/${RUN}/steps/build/3`);
  for (const operation of ['confirm', 'revise', 'retry'])
    await assert.rejects(r.messages[operation]({ threadId: r.session.id, taskId: id, text: '改一下' }), error => error.code === 'RUN_THREAD', operation);
  await assert.rejects(r.messages.feedback({ taskId: id, text: '改一下' }), error => error.code === 'RUN_THREAD');
  await assert.rejects(r.messages.cancel({ threadId: r.session.id, taskId: id }), error => error.code === 'RUN_THREAD');
  // 模型也不能提议岗位任务。
  await assert.rejects(r.messages.propose({ threadId: r.session.id, userId: 'owner' }, { workflow: FLOW_STEP, params: params('build'), text: '做页面', reason: '顺手' }),
    error => error.status === 403 && /不能提议/.test(error.message));
});

test('运行会话：用户不能在里面发消息或续跑队列；普通会话不受影响', async () => {
  const conversations = { run: { run_id: RUN }, chat: { run_id: null } };
  const messages = Object.create(MessageService.prototype);
  messages.sessions = { repository: { conversation: async id => conversations[id] } };
  await assert.rejects(messages.userThread('run'), error => error.status === 403 && error.code === 'RUN_THREAD');
  await messages.userThread('chat');
  messages.sessions = {};
  await messages.userThread('run');
});

test('运行会话的建立与恢复：只给岗位允许的工具，原生搜索与记忆都关闭；普通会话不变', async t => {
  const workspaceDir = fs.realpathSync(tempRoot(t));
  const calls = [], bound = [];
  const rpc = { on() {}, request: async (method, params) => { calls.push({ method, params });
    return method === 'thread/start' || method === 'thread/resume' ? { thread: { id: params.threadId || `th-${calls.length}`, turns: [] }, model: 'm' } : {}; } };
  const agent = { assertCurrent() {}, assertCompatible() {}, execution: {}, instructions: '', memory: { contribute: true }, definition: { agent: { knowledge: [] } },
    bind: async (id, options) => { bound.push(options); } };
  const permissionHub = { withUser: (user, operation) => operation(), checkAgent() {}, checkTool() {}, visible: () => [], current: () => ({ resources: new Map() }) };
  const conversations = new Map();
  const repository = { query: async () => ({ rows: [] }), conversation: async id => conversations.get(id) };
  const sessions = new SessionService({ rpc, hub: new EventHub(), runtime: { workspaceDir }, permissionHub, repository, usage: {},
    config: { launch: { webSearch: 'live' }, memory: { contribute: true }, agent },
    tools: { gate: {}, dynamicTools: () => ['read_file', 'write_file', 'read_webpage'].map(name => ({ type: 'function', name })) } });
  const start = () => calls.filter(call => call.method === 'thread/start').at(-1).params;
  const memory = () => calls.filter(call => call.method === 'thread/memoryMode/set').at(-1).params.mode;
  await runIdentity({ userId: 'owner' }, async () => {
    await sessions.create();
    assert.deepEqual([start().config.web_search, start().dynamicTools.length, memory(), bound.at(-1)], ['live', 3, 'enabled', undefined]);
    await sessions.create({ runId: RUN, tools: ['read_file', 'read_webpage'] });
    assert.deepEqual([start().config.web_search, start().dynamicTools.map(tool => tool.name), memory(), bound.at(-1)],
      ['disabled', ['read_file', 'read_webpage'], 'disabled', { runId: RUN }]);
    for (const [id, runId, web] of [['resume-run', RUN, 'disabled'], ['resume-chat', null, 'live']]) {
      conversations.set(id, { id, cwd: workspaceDir, run_id: runId, missingTurns: [] });
      await sessions.load(id);
      assert.equal(calls.filter(call => call.method === 'thread/resume').at(-1).params.config.web_search, web, id);
    }
  });
});

test('运行会话里的任何任务：用户不能确认、重做、重试、提意见、结束，模型也不能在里面提议任务', async () => {
  const messages = Object.create(MessageService.prototype);
  const jobs = { chat: { id: 'chat', threadId: 'run', userId: 'owner', workflow: 'report' }, own: { id: 'own', threadId: 'normal', userId: 'owner', workflow: 'report' } };
  Object.assign(messages, { store: { get: async id => jobs[id] }, config: {},
    sessions: { repository: { conversation: async id => ({ run_id: id === 'run' ? RUN : null }) } } });
  await runIdentity({ userId: 'owner' }, async () => {
    await assert.rejects(messages.ownedJob('chat'), error => error.code === 'RUN_THREAD');
    assert.equal((await messages.ownedJob('own')).id, 'own');
    await assert.rejects(messages.propose({ threadId: 'run', userId: 'owner' }, { workflow: 'report', text: '写报告', reason: '需要' }), error => error.code === 'RUN_THREAD');
  });
});

test('用户文件工具：岗位视图经"当前 Agent"取到，调用前建好只读源与暂存目录，读写按视图判定', async t => {
  const root = fs.realpathSync(tempRoot(t)), workspaceDir = path.join(root, 'workspace'), owner = '00000000-0000-4000-8000-0000000000aa';
  const user = path.join(workspaceDir, 'users', owner);
  fs.mkdirSync(user, { recursive: true });
  prepareProject(user, RUN, '读书会报名页');
  prepareStaging(user, RUN, 'walkthrough', 1);
  let current = null;
  const own = { sources: [{ id: 'inputs', locator: 'agents/designer/inputs', actions: ['read'] }], outputs: { directory: 'agents/designer/outputs', formats: ['md', 'html'] } };
  const options = { workspaceDir, assertCurrent() {} };
  // 与 main.mjs 一致：按调用时的 Agent 取，可枚举，展开时才会带上。
  Object.defineProperties(options, { sources: { get: () => (current || own).sources, enumerable: true }, outputs: { get: () => (current || own).outputs, enumerable: true } });
  const files = createUserFileTools(root, options);
  current = postView(flow, node('walkthrough'), RUN, 1);
  await runIdentity({ userId: owner }, async () => {
    assert.equal(files.read_file({ path: `projects/${RUN}/inputs/requirement.md` }).content, '读书会报名页');
    assert.ok(fs.statSync(path.join(user, `projects/${RUN}/artifacts/site`)).isDirectory(), '尚未发布的只读源目录在调用前建好');
    files.write_file({ path: `${current.outputs.directory}/review/walkthrough.json`, content: '{"verdict":"pass"}' });
    assert.throws(() => files.write_file({ path: 'agents/designer/outputs/a.md', content: '越权' }), /未授权/);
    assert.ok(!fs.existsSync(path.join(user, 'agents/designer/outputs')), 'Agent 自己的产物目录在岗位任务里不会被建出来');
  });
});
