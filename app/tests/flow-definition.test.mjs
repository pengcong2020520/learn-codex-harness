import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadAgentRegistry } from '../server/modules/agents/registry.mjs';
import { selectDefaultAgentFile, PROJECT_FILE } from '../server/modules/agents/selection.mjs';
import { flowProblems, loadFlow, loadFlows, readFlowFile } from '../server/modules/flows/definition.mjs';
import { agentFingerprint } from '../server/modules/coordination/node.mjs';
import { checkAgent } from '../scripts/agent-check.mjs';
import { checkFlows } from '../scripts/flow-check.mjs';

const TEAM = 'examples/web-team/project.json';
const FLOW = 'examples/web-team/flows/web-squad/flow.json';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flows-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['agents', 'config', 'examples']) fs.cpSync(new URL(`../${dir}`, import.meta.url), path.join(root, dir), { recursive: true });
  const file = path.join(root, FLOW), directory = path.dirname(file);
  const agents = loadAgentRegistry(root, { projectFile: TEAM, flows: false });
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const edit = change => { const value = read(); change(value); fs.writeFileSync(file, JSON.stringify(value)); };
  const problems = (registry = agents) => flowProblems(read(), { directory, agents: registry }).problems;
  return { root, file, directory, agents, read, edit, problems };
}
const node = (flow, id) => flow.nodes.find(item => item.id === id);
const errors = problems => problems.filter(problem => problem.level === 'error');
const expect = (problems, field, detail) =>
  assert.ok(errors(problems).some(problem => problem.field.includes(field) && detail.test(problem.detail)), `${field} ${detail}: ${JSON.stringify(problems)}`);

test('示例流程装载：三个岗位、七个节点、任务模板进入消息，内容哈希覆盖模板', t => {
  const f = fixture(t);
  assert.deepEqual(f.problems(), []);
  const flow = loadFlow(f.root, FLOW, f.agents);
  assert.equal(flow.id, 'web-squad');
  assert.deepEqual(Object.keys(flow.posts), ['pm', 'ux', 'dev']);
  assert.equal(flow.nodes.length, 7);
  assert.match(node(flow, 'write_prd').message, /write-prd/);
  assert.match(node(flow, 'confirm_prd').message, /PRD/);
  assert.equal(node(flow, 'done').message, undefined);
  assert.ok(Object.isFrozen(flow) && Object.isFrozen(flow.nodes[0]));
  assert.equal(loadFlow(f.root, FLOW, f.agents).hash, flow.hash);
  fs.appendFileSync(path.join(f.directory, 'tasks/build.md'), '\n- 页面标题写产品名。\n');
  assert.notEqual(loadFlow(f.root, FLOW, f.agents).hash, flow.hash);
});

test('岗位：Agent 必须已注册、开放岗位出口，工具与 Skill 只能收窄', t => {
  const f = fixture(t);
  f.edit(flow => { flow.posts.pm.agent = 'nobody'; });
  expect(f.problems(), 'posts.pm.agent', /不在注册表/);
  f.edit(flow => { flow.posts.pm.agent = 'product'; flow.posts.pm.tools = ['list_files', 'generate_image']; flow.posts.pm.skills = ['write-prd', 'wireframe']; });
  const problems = f.problems();
  expect(problems, 'posts.pm.tools', /generate_image/);
  expect(problems, 'posts.pm.skills', /wireframe/);
  assert.equal(errors(problems).some(problem => /list_files|write-prd/.test(problem.detail)), false);
  // 设计工作室只开放对话出口，不能被流程雇用。
  const withStudio = loadAgentRegistry(f.root, { projectFile: 'x/project.json', flows: false, config: {
    agentDefinitions: ['agents/studio/agent.json', 'examples/web-team/product/agent.json', 'examples/web-team/designer/agent.json', 'examples/web-team/developer/agent.json'], defaultAgent: 'studio' } });
  f.edit(flow => { delete flow.posts.pm.tools; delete flow.posts.pm.skills; flow.posts.pm.agent = 'studio'; });
  expect(f.problems(withStudio), 'posts.pm.agent', /没有开放岗位出口/);
});

test('读写方向、产物格式与单一产出者', t => {
  const f = fixture(t);
  f.edit(flow => { flow.posts.dev.writes = ['public']; flow.posts.dev.reads = ['docs', 'review']; });
  let problems = f.problems();
  expect(problems, 'build', /site.*不在岗位 dev 的 writes/);
  expect(problems, 'build', /wireframe.*不在岗位 dev 的 reads/);
  f.edit(flow => { flow.posts.dev.writes = ['site']; flow.posts.dev.reads = ['docs', 'design', 'review']; flow.artifacts.prd = 'docs/prd.html'; });
  expect(f.problems(), 'write_prd', /\.html.*product 的 outputs\.formats/);
  f.edit(flow => { flow.artifacts.prd = 'docs/prd.md'; node(flow, 'wireframe').outputs = ['wireframe', 'prd']; flow.posts.ux.writes.push('docs'); });
  expect(f.problems(), 'artifacts.prd', /多个节点产出/);
  f.edit(flow => { node(flow, 'wireframe').outputs = ['wireframe']; flow.posts.ux.writes = ['design', 'review']; flow.artifacts.notes = 'docs/notes.md'; });
  expect(f.problems(), 'artifacts.notes', /没有节点产出/);
  f.edit(flow => { delete flow.artifacts.notes; node(flow, 'build').inputs.push('ghost'); });
  expect(f.problems(), 'build', /ghost 没有在 artifacts 里声明/);
});

test('产物路径必须合法、带扩展名、互不包含', t => {
  const f = fixture(t);
  for (const [value, detail] of [['../outside.md', /相对路径/], ['docs/prd', /没有扩展名/], ['/etc/prd.md', /相对路径/]]) {
    f.edit(flow => { flow.artifacts.prd = value; });
    expect(f.problems(), 'artifacts.prd', detail);
  }
  f.edit(flow => { flow.artifacts.prd = 'docs/prd.md'; flow.artifacts.wireframe = 'docs/prd.md/wireframe.html'; flow.posts.ux.writes.push('docs'); });
  expect(f.problems(), 'artifacts.wireframe', /互相包含/);
});

test('跳转与审查：目标存在，打回与返工指向干活节点，结论来自本节点的 JSON 产物', t => {
  const f = fixture(t);
  f.edit(flow => { node(flow, 'build').next = 'nowhere'; });
  expect(f.problems(), 'build）.next', /nowhere 不存在/);
  f.edit(flow => { node(flow, 'build').next = 'walkthrough'; node(flow, 'accept').reject = 'confirm_prd'; });
  expect(f.problems(), 'accept）.reject', /必须是另一个 task 或 review/);
  f.edit(flow => { node(flow, 'accept').reject = 'build'; node(flow, 'walkthrough').fail = 'walkthrough'; });
  expect(f.problems(), 'walkthrough）.fail', /必须是另一个/);
  f.edit(flow => { node(flow, 'walkthrough').fail = 'build'; node(flow, 'walkthrough').verdict.artifact = 'prd'; });
  expect(f.problems(), 'walkthrough）.verdict', /本节点 outputs 里的 \.json/);
});

test('节点字段按类型校验：缺少、多余、goal 与 task 二选一', t => {
  const f = fixture(t);
  f.edit(flow => { delete node(flow, 'walkthrough').verdict; node(flow, 'confirm_prd').post = 'pm'; });
  let problems = f.problems();
  expect(problems, 'walkthrough', /缺少 verdict/);
  expect(problems, 'confirm_prd', /不使用 post/);
  f.edit(flow => { node(flow, 'walkthrough').verdict = { artifact: 'review', field: 'verdict' }; delete node(flow, 'confirm_prd').post;
    node(flow, 'build').goal = '做页面'; delete node(flow, 'wireframe').task; });
  problems = f.problems();
  expect(problems, 'build', /goal 与 task 只能写一个/);
  expect(problems, 'wireframe', /缺少任务说明/);
  f.edit(flow => { flow.id = 'Bad Id'; flow.maxSteps = 51; });
  problems = f.problems();
  expect(problems, '/id', /格式不符合/);
  expect(problems, '/maxSteps', /格式不符合/);
});

test('可达性：入口走得到每个节点，每个节点走得到结束，最短路径不超过 maxSteps', t => {
  const f = fixture(t);
  f.edit(flow => { flow.nodes.splice(-1, 0, { id: 'orphan', type: 'gate', next: 'done', reject: 'build' }); });
  expect(f.problems(), 'orphan', /走不到节点 orphan/);
  f.edit(flow => { flow.nodes = flow.nodes.filter(item => item.id !== 'orphan');
    flow.artifacts.notes = 'docs/notes.md';
    flow.nodes.splice(-1, 0, { id: 'trap', type: 'task', post: 'pm', goal: '整理备注', outputs: ['notes'], next: 'trap' });
    node(flow, 'confirm_prd').reject = 'trap'; });
  expect(f.problems(), 'trap', /走不到任何 done/);
  f.edit(flow => { flow.nodes = flow.nodes.filter(item => item.id !== 'trap'); delete flow.artifacts.notes; node(flow, 'confirm_prd').reject = 'write_prd'; flow.maxSteps = 5; });
  expect(f.problems(), 'maxSteps', /最少要走 6 步/);
  f.edit(flow => { flow.maxSteps = 6; });
  assert.deepEqual(errors(f.problems()), []);
});

test('任务模板：必须是流程目录内的独立 .md 文件，不跟随链接', t => {
  const f = fixture(t), outside = path.join(f.root, 'outside.md');
  fs.writeFileSync(outside, '目录外的说明\n');
  for (const [value, detail] of [['../../../../outside.md', /流程目录内/], ['tasks/none.md', /文件不存在/], ['flow.json', /不是 \.md/]]) {
    f.edit(flow => { node(flow, 'build').task = value; });
    expect(f.problems(), 'build）.task', detail);
  }
  fs.rmSync(path.join(f.directory, 'tasks/build.md'));
  fs.symlinkSync(outside, path.join(f.directory, 'tasks/build.md'));
  f.edit(flow => { node(flow, 'build').task = 'tasks/build.md'; });
  expect(f.problems(), 'build）.task', /符号链接/);
  fs.rmSync(path.join(f.directory, 'tasks/build.md'));
  fs.writeFileSync(path.join(f.directory, 'tasks/build.md'), '  \n');
  expect(f.problems(), 'build）.task', /内容为空/);
});

test('任务模板：流程目录本身或中间目录是链接、硬链接、超过 128 KiB 都拒绝', t => {
  const f = fixture(t), real = path.join(f.root, 'real-flow');
  // 流程目录本身是链接：模板不能以链接目标为根读入。
  fs.renameSync(f.directory, real); fs.symlinkSync(real, f.directory);
  expect(f.problems(), 'write_prd）.task', /符号链接/);
  assert.throws(() => loadFlow(f.root, FLOW, f.agents), /有 \d+ 处错误.*符号链接/);
  fs.unlinkSync(f.directory); fs.renameSync(real, f.directory);
  assert.deepEqual(errors(f.problems()), []);
  // 中间目录是链接。
  const tasks = path.join(f.directory, 'tasks'), moved = path.join(f.root, 'moved-tasks');
  fs.renameSync(tasks, moved); fs.symlinkSync(moved, tasks);
  expect(f.problems(), 'build）.task', /符号链接/);
  fs.unlinkSync(tasks); fs.renameSync(moved, tasks);
  fs.linkSync(path.join(tasks, 'build.md'), path.join(f.root, 'build-hardlink.md'));
  expect(f.problems(), 'build）.task', /独立的普通文件/);
  fs.unlinkSync(path.join(f.root, 'build-hardlink.md'));
  fs.writeFileSync(path.join(tasks, 'build.md'), 'x'.repeat(128 * 1024 + 1));
  expect(f.problems(), 'build）.task', /128 KiB/);
});

test('已有其他错误时仍报可达性；跳转目标缺失时不再连带报走不到；产物路径大小写不同也算同一文件', t => {
  const f = fixture(t);
  f.edit(flow => { flow.posts.pm.tools = ['generate_image']; flow.nodes.splice(-1, 0, { id: 'orphan', type: 'gate', next: 'done', reject: 'build' }); });
  let problems = f.problems();
  expect(problems, 'posts.pm.tools', /generate_image/);
  expect(problems, 'orphan', /走不到节点 orphan/);
  f.edit(flow => { node(flow, 'build').next = 'nowhere'; });
  problems = f.problems();
  expect(problems, 'build）.next', /nowhere 不存在/);
  assert.equal(problems.some(problem => /走不到/.test(problem.detail)), false);
  f.edit(flow => { delete flow.posts.pm.tools; flow.nodes = flow.nodes.filter(item => item.id !== 'orphan'); node(flow, 'build').next = 'walkthrough';
    flow.artifacts.wireframe = 'Docs/PRD.md'; flow.posts.ux.writes.push('Docs'); });
  expect(f.problems(), 'artifacts.wireframe', /互相包含/);
});

test('没用到的岗位只给建议；流程文件本身是链接或不是 JSON 对象时拒绝读取', t => {
  const f = fixture(t);
  f.edit(flow => { flow.posts.qa = { agent: 'designer', reads: ['site'], writes: ['review'] }; });
  const problems = f.problems();
  assert.deepEqual(errors(problems), []);
  assert.ok(problems.some(problem => problem.level === 'warning' && problem.field === 'posts.qa'));
  assert.deepEqual(loadFlow(f.root, FLOW, f.agents).warnings.length, 1);
  const link = path.join(f.directory, 'link.json');
  fs.symlinkSync(f.file, link);
  assert.throws(() => readFlowFile(link), /普通文件/);
  fs.writeFileSync(f.file, '[]');
  assert.throws(() => loadFlow(f.root, FLOW, f.agents), /JSON 对象/);
});

test('注册表：flows 随 Agent 一起装载，坏流程拒绝启动，id 不能重复，字段白名单共用', t => {
  const f = fixture(t);
  const registry = loadAgentRegistry(f.root, { projectFile: TEAM });
  assert.deepEqual(registry.flows.list().map(flow => flow.id), ['web-squad']);
  assert.equal(registry.flows.get('web-squad').name, '小网页团队');
  assert.throws(() => loadFlows(f.root, [FLOW, FLOW], registry, TEAM), /流程 id web-squad 重复/);
  assert.throws(() => loadFlows(f.root, FLOW, registry, TEAM), /flows 必须是/);
  f.edit(flow => { node(flow, 'build').next = 'nowhere'; });
  assert.throws(() => loadAgentRegistry(f.root, { projectFile: TEAM }), /1 处错误.*nowhere.*flow:check/);
  assert.equal(loadAgentRegistry(f.root, { projectFile: TEAM, flows: false }).flows.list().length, 0);
  // 部署注册表里的 flows 字段：选择器与注册表都接受，未知字段仍然拒绝。
  f.edit(flow => { node(flow, 'build').next = 'walkthrough'; });
  fs.copyFileSync(path.join(f.root, TEAM), path.join(f.root, PROJECT_FILE));
  assert.equal(selectDefaultAgentFile(f.root), path.join(f.root, 'examples/web-team/product/agent.json'));
  assert.equal(loadAgentRegistry(f.root).flows.list().length, 1);
  const project = JSON.parse(fs.readFileSync(path.join(f.root, TEAM), 'utf8'));
  assert.throws(() => loadAgentRegistry(f.root, { projectFile: TEAM, config: { ...project, workflows: [] } }), /未知或冲突字段 workflows.*flows/);
});

test('agent:check 与 flow:check 列出流程问题；集群指纹覆盖流程内容', t => {
  const f = fixture(t);
  assert.deepEqual(errors(checkAgent(TEAM, { root: f.root })), []);
  assert.deepEqual(errors(checkFlows(TEAM, undefined, { root: f.root })), []);
  f.edit(flow => { flow.posts.dev.writes = ['public']; node(flow, 'build').next = 'nowhere'; });
  const rows = errors(checkAgent(TEAM, { root: f.root }));
  assert.ok(rows.some(row => /web-squad\/flow\.json · nodes（build）\.outputs/.test(row.title)), JSON.stringify(rows));
  assert.ok(rows.some(row => /nowhere 不存在/.test(row.detail)));
  assert.deepEqual(errors(checkFlows(FLOW, TEAM, { root: f.root })).length, rows.length);
  // flows: null 与装载时一样是格式错误，不能检查通过、启动才失败。
  const project = JSON.parse(fs.readFileSync(path.join(f.root, TEAM), 'utf8'));
  fs.writeFileSync(path.join(f.root, 'null-flows.json'), JSON.stringify({ ...project, flows: null }));
  assert.ok(errors(checkFlows('null-flows.json', undefined, { root: f.root })).some(row => /flows 必须是/.test(row.detail)));
  assert.throws(() => loadAgentRegistry(f.root, { projectFile: 'null-flows.json' }), /flows 必须是/);
  f.edit(flow => { flow.posts.dev.writes = ['site']; node(flow, 'build').next = 'walkthrough'; });
  fs.copyFileSync(path.join(f.root, TEAM), path.join(f.root, PROJECT_FILE));
  const before = agentFingerprint({ root: f.root }, true);
  fs.appendFileSync(path.join(f.directory, 'tasks/walkthrough.md'), '\n- 先检查页面标题。\n');
  assert.notEqual(agentFingerprint({ root: f.root }, true), before);
});

test('flow:check 命令行：退出码、中文输出，FORCE_COLOR 下不带控制符', t => {
  const f = fixture(t), script = new URL('../scripts/flow-check.mjs', import.meta.url).pathname;
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: f.root, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '1' } });
  // 脚本以自身所在的 app/ 为根；用相对路径检查仓库里的示例。
  const ok = spawnSync(process.execPath, [script, TEAM], { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '1' } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^流程错误级检查通过。\n仅做静态检查/);
  assert.doesNotMatch(ok.stdout, /\x1b\[/);
  const usage = run();
  assert.equal(usage.status, 1); assert.match(usage.stderr, /用法：npm run flow:check/);
  const missing = spawnSync(process.execPath, [script, 'examples/web-team/flows/none/flow.json', TEAM], { encoding: 'utf8' });
  assert.equal(missing.status, 1); assert.match(missing.stdout, /文件不存在[\s\S]*流程检查未通过/);
});
