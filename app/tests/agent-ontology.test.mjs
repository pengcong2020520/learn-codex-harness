import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentDefinition } from '../server/modules/agents/index.mjs';
import { validateDefinition } from '../server/modules/agents/schema.mjs';
import { roleProblems, skillProblems } from '../server/modules/agents/ontology.mjs';
import { checkAgent } from '../scripts/agent-check.mjs';

const appRoot = path.resolve(import.meta.dirname, '..');
const fixture = path.join(import.meta.dirname, 'fixtures/ontology');
const errors = file => checkAgent(file, { root: appRoot }).filter(row => row.level === 'error');

function copyPackage(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ontology-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.cpSync(fixture, directory, { recursive: true });
  return path.join(directory, 'agent.json');
}

function editDefinition(file, change) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(value);
  fs.writeFileSync(file, JSON.stringify(value));
}

function expectFailure(file, pattern, field, detail) {
  assert.throws(() => new AgentDefinition(appRoot, file), pattern);
  assert.ok(errors(file).some(row => row.title.includes(field) && detail.test(row.detail)), `${field}: ${JSON.stringify(errors(file))}`);
}

test('合格 1.3 包装配、字段只读、默认出口与静态检查', t => {
  const file = copyPackage(t);
  const agent = new AgentDefinition(appRoot, file);
  assert.deepEqual(agent.identity, { emoji: '📝', color: '#346789' });
  assert.deepEqual(agent.exits, { chat: true, post: false });
  assert.deepEqual(agent.delegates, ['researcher']);
  for (const field of ['identity', 'exits', 'delegates']) assert.equal(Object.getOwnPropertyDescriptor(agent, field).writable, false);
  assert.deepEqual(errors(file), []);
  editDefinition(file, value => { delete value.agent.exits; });
  assert.deepEqual(new AgentDefinition(appRoot, file).exits, { chat: true, post: true });
  assert.deepEqual(errors(file), []);
});

test('1.2 示例包仍可检查和装配', () => {
  const file = path.join(appRoot, 'examples/writing-assistant/agent.json');
  assert.deepEqual(errors(file), []);
  const agent = new AgentDefinition(appRoot, file);
  assert.equal(agent.definition.schemaVersion, '1.2');
  assert.equal(agent.identity, null);
  assert.deepEqual(agent.exits, { chat: true, post: true });
  assert.deepEqual(agent.delegates, []);
});

test('设计工作室按 1.3 本体装配：角色与全部 Skill 通过本体检查，只开放对话出口', () => {
  const file = path.join(appRoot, 'agents/studio/agent.json');
  assert.deepEqual(errors(file), []);
  const agent = new AgentDefinition(appRoot, file);
  assert.equal(agent.definition.schemaVersion, '1.3');
  assert.deepEqual(roleProblems(agent.role), []);
  assert.equal(agent.skills.length, agent.definition.agent.skills.length);
  for (const skill of agent.skills) assert.deepEqual(skillProblems(fs.readFileSync(skill.path, 'utf8')), [], skill.id);
  assert.equal(typeof agent.identity.emoji, 'string');
  assert.deepEqual(agent.exits, { chat: true, post: false });
  assert.deepEqual(agent.delegates, []);
});

test('示例团队按 1.3 本体装配：角色与 Skill 通过本体检查，两个出口都开放', () => {
  for (const id of ['product', 'designer', 'developer']) {
    const file = path.join(appRoot, `examples/web-team/${id}/agent.json`);
    assert.deepEqual(errors(file), [], id);
    const agent = new AgentDefinition(appRoot, file);
    assert.equal(agent.definition.schemaVersion, '1.3');
    assert.equal(agent.definition.agent.id, id);
    assert.deepEqual(roleProblems(agent.role), [], id);
    assert.equal(agent.skills.length, agent.definition.agent.skills.length);
    for (const skill of agent.skills) assert.deepEqual(skillProblems(fs.readFileSync(skill.path, 'utf8')), [], skill.id);
    assert.deepEqual(agent.exits, { chat: true, post: true });
    assert.match(agent.identity.color, /^#[0-9A-F]{6}$/);
  }
});

test('1.3 缺少可选 Skill 时保留降级警告且不检查内容', t => {
  const file = copyPackage(t);
  editDefinition(file, value => { value.agent.skills[1].required = false; });
  fs.rmSync(path.join(path.dirname(file), 'skills/clarity-review/SKILL.md'));
  const agent = new AgentDefinition(appRoot, file);
  assert.equal(agent.skills.length, 1);
  assert.ok(agent.warnings.some(warning => warning.includes('可选 Skill 不存在')));
  assert.deepEqual(errors(file), []);
  assert.ok(checkAgent(file, { root: appRoot }).some(row => row.level === 'warning' && row.title.includes('bindings.skills.clarity-review.path')));
});

test('1.3 可选 Skill 路径越界仍是错误', t => {
  const file = copyPackage(t);
  editDefinition(file, value => {
    value.agent.skills[1].required = false;
    value.bindings.skills['clarity-review'].path = '../outside/SKILL.md';
  });
  assert.ok(errors(file).some(row => row.title.includes('bindings.skills.clarity-review.path')));
});

test('1.3 角色必须有立场与规程且两节有正文', async t => {
  const cases = [
    ['缺立场', text => text.replace('## 立场', '## 目标'), /缺少 ## 立场/, /缺少 ## 立场/],
    ['缺规程', text => text.replace('## 规程', '## 方法'), /缺少 ## 规程/, /缺少 ## 规程/],
    ['立场整节在多行注释中', text => text.replace(/## 立场[\s\S]*?(?=## 规程)/, section => `<!--\n${section}-->\n`), /缺少 ## 立场/, /缺少 ## 立场/],
    ['规程只有注释', text => text.replace(/## 规程[\s\S]*$/, '## 规程\n\n<!-- 以后再写 -->\n'), /## 规程 小节正文为空/, /## 规程 小节正文为空/]
  ];
  for (const [name, change, thrown, detail] of cases) await t.test(name, inner => {
    const file = copyPackage(inner), role = path.join(path.dirname(file), 'role.md');
    fs.writeFileSync(role, change(fs.readFileSync(role, 'utf8')));
    expectFailure(file, thrown, 'agent.instructions', detail);
  });
  assert.deepEqual(roleProblems('## 立场 \t\n内容\n## 规程\n内容'), []);
});

test('角色代码围栏里的标题不建立小节或截断正文', () => {
  assert.deepEqual(roleProblems('说明在围栏外，没有真正的节。\n```markdown\n## 立场\n服务对象写在示例里。\n## 规程\n步骤写在示例里。\n```'), [
    '缺少 ## 立场 小节。', '缺少 ## 规程 小节。'
  ]);
  assert.deepEqual(roleProblems('## 立场\n```\n## 规程\n示例正文\n```\n## 规程'), ['## 规程 小节正文为空。']);
  assert.deepEqual(roleProblems('## 立场\n~~~~\n## 规程\n示例正文\n~~~\n## 规程\n正式正文'), ['缺少 ## 规程 小节。']);
});

test('HTML 注释不能拼出角色标题', () => {
  assert.deepEqual(roleProblems('##<!--\n--> 立场\n正文\n## 规程\n正文'), ['缺少 ## 立场 小节。']);
});

test('文件开头的 BOM 不妨碍识别角色标题', () => {
  assert.deepEqual(roleProblems('\uFEFF## 立场\n正文\n## 规程\n正文'), []);
});

test('零宽字符不能充当小节正文', () => {
  assert.deepEqual(roleProblems('## 立场\n\u200b\n## 规程\n正文'), ['## 立场 小节正文为空。']);
});

test('1.3 Skill 字数、章节、占位标记均阻止装配', async t => {
  const cases = [
    ['少于 500 个非空白字符', () => '## 触发条件\n用\n## 执行步骤\n做\n## 正反例\n辨\n## 验收清单\n查', /正文少于 500 个非空白字符/, /正文少于 500 个非空白字符/],
    ...['触发条件', '执行步骤', '正反例', '验收清单'].map(name => [
      `缺 ${name}`, text => text.replace(`## ${name}`, `## 其他${name}`), new RegExp(`缺少 ## ${name}`), new RegExp(`缺少 ## ${name}`)
    ]),
    ['正反例整节在多行注释中', text => text.replace(/## 正反例[\s\S]*?(?=## 验收清单)/, section => `<!--\n${section}-->\n`), /缺少 ## 正反例/, /缺少 ## 正反例/],
    ['空章节', text => text.replace(/## 执行步骤[\s\S]*?(?=## 正反例)/, '## 执行步骤\n<!-- 空白 -->\n'), /## 执行步骤 小节正文为空/, /## 执行步骤 小节正文为空/],
    ...['TODO:', 'TODO：', '待补充'].map(mark => [`标记 ${mark}`, text => `${text}\n<!-- ${mark} -->`, /含 TODO 或待补充标记/, /含 TODO 或待补充标记/])
  ];
  for (const [name, change, thrown, detail] of cases) await t.test(name, inner => {
    const file = copyPackage(inner), skill = path.join(path.dirname(file), 'skills/fact-review/SKILL.md');
    fs.writeFileSync(skill, change(fs.readFileSync(skill, 'utf8')));
    expectFailure(file, thrown, 'bindings.skills.fact-review.path', detail);
  });
});

test('Skill 正文按非空白码点计算 499/500 字符边界', () => {
  const sections = '## 触发条件\n用\n## 执行步骤\n做\n## 正反例\n辨\n## 验收清单\n查\n';
  const frontmatter = '---\nname: sample\ndescription: 样例\n---\n';
  const body499 = sections + '文'.repeat(472);
  const body500 = sections + '文'.repeat(236) + ' \n\t' + '文'.repeat(236) + '😀';
  assert.deepEqual(skillProblems(frontmatter + body499), ['正文少于 500 个非空白字符。']);
  assert.deepEqual(skillProblems(frontmatter + '<!-- 注释不计数 -->\n' + body500), []);
  assert.deepEqual(skillProblems('\uFEFF' + frontmatter + body500), []);
  assert.deepEqual(skillProblems('\uFEFF' + frontmatter + body499), ['正文少于 500 个非空白字符。']);
});

test('Skill 围栏内的四节标题不建立小节', () => {
  const text = '文'.repeat(500) + '\n```markdown\n## 触发条件\n用\n## 执行步骤\n做\n## 正反例\n辨\n## 验收清单\n查\n```';
  assert.deepEqual(skillProblems(text), ['触发条件', '执行步骤', '正反例', '验收清单'].map(name => `缺少 ## ${name} 小节。`));
});

test('Skill 的 CRLF、HTML 注释和空行不补足 500 个非空白字符', () => {
  const sections = '## 触发条件\n用\n## 执行步骤\n做\n## 正反例\n辨\n## 验收清单\n查\n';
  const body499 = sections + '文'.repeat(472);
  assert.deepEqual(skillProblems(body499.replaceAll('\n', '\r\n')), ['正文少于 500 个非空白字符。']);
  assert.deepEqual(skillProblems((body499 + '文').replaceAll('\n', '\r\n')), []);
  assert.deepEqual(skillProblems(body499 + '<!--' + '文'.repeat(200) + '-->'), ['正文少于 500 个非空白字符。']);
  assert.deepEqual(skillProblems(body499 + '\u200b'), ['正文少于 500 个非空白字符。']);
  assert.deepEqual(skillProblems(sections + '文'.repeat(236) + '<!--' + '\n'.repeat(30) + '-->' + '文'.repeat(236)), ['正文少于 500 个非空白字符。']);
  assert.deepEqual(skillProblems(sections + '文'.repeat(236) + '\n'.repeat(101) + '文'.repeat(236)), ['正文少于 500 个非空白字符。']);
});

test('1.3 身份、出口与委派字段遵守 schema 边界', () => {
  const original = JSON.parse(fs.readFileSync(path.join(fixture, 'agent.json'), 'utf8'));
  const check = change => { const value = structuredClone(original); change(value.agent); return () => validateDefinition(value); };
  assert.doesNotThrow(check(agent => { agent.identity.emoji = '😀'.repeat(8); agent.delegates = Array.from({ length: 10 }, (_, i) => `helper-${i}`); }));
  for (const change of [
    agent => { agent.identity.emoji = ''; },
    agent => { agent.identity.emoji = '😀'.repeat(9); },
    agent => { agent.exits.chat = 'true'; },
    agent => { agent.delegates = Array.from({ length: 11 }, (_, i) => `helper-${i}`); },
    agent => { agent.delegates = ['!bad']; }
  ]) assert.throws(check(change), /Agent 定义无效/);
});

test('字段仅限 1.3；委派不能指向自己；schema 拒绝非法颜色与重复 id', async t => {
  for (const field of ['identity', 'exits', 'delegates']) await t.test(`1.2 ${field}`, inner => {
    const file = copyPackage(inner);
    editDefinition(file, value => {
      value.schemaVersion = '1.2';
      for (const other of ['identity', 'exits', 'delegates']) if (other !== field) delete value.agent[other];
    });
    expectFailure(file, /identity、exits、delegates 需要 schemaVersion 1.3/, `agent.${field}`, /需要 schemaVersion 1.3/);
  });
  const cases = [
    [value => { value.agent.delegates = [value.agent.id]; }, /不能包含 Agent 自己/, 'agent.delegates', /不能包含 Agent 自己/],
    [value => { value.agent.identity.color = 'blue'; }, /Agent 定义无效/, '/agent/identity/color', /字段不符合/],
    [value => { value.agent.delegates = ['researcher', 'researcher']; }, /Agent 定义无效/, '/agent/delegates', /字段不符合/]
  ];
  for (const [index, [change, thrown, field, detail]] of cases.entries()) await t.test(`${field} ${index}`, inner => {
    const file = copyPackage(inner); editDefinition(file, change);
    expectFailure(file, thrown, field, detail);
  });
});

test('1.3 包内 Skill 路径与 workflow 沿用 1.2 语义', t => {
  const file = copyPackage(t), agent = new AgentDefinition(appRoot, file);
  assert.equal(agent.skills.length, 2);
  assert.ok(agent.skills.every(skill => skill.path.startsWith(fs.realpathSync(path.dirname(file)) + path.sep)));
  assert.equal(agent.workflows.resolve('review').skill, 'fact-review');
  assert.deepEqual(errors(file), []);
});

test('1.3 角色立场变化使既有版本失效', t => {
  const file = copyPackage(t), agent = new AgentDefinition(appRoot, file);
  const role = path.join(path.dirname(file), 'role.md');
  const original = fs.readFileSync(role, 'utf8');
  const changed = original.replace('为需要公开发布文稿的写作者服务。', '为需要核查文稿的写作者服务。');
  assert.notEqual(changed, original);
  fs.writeFileSync(role, changed);
  assert.throws(() => agent.assertCurrent(), error => error.code === 'AGENT_CHANGED');
});
test('Skill 正文和新增参考文件改动立即撤销，未变时不反复计算完整摘要', t => {
  const file = copyPackage(t), agent = new AgentDefinition(appRoot, file);
  let hashes = 0;
  const original = agent.sourceHash.bind(agent);
  agent.sourceHash = () => { hashes++; return original(); };
  agent.assertCurrent(); agent.assertCurrent(); assert.equal(hashes, 0);
  fs.appendFileSync(agent.skills[0].path, '\n新增规程');
  assert.throws(() => agent.assertCurrent(), error => error.code === 'AGENT_CHANGED');
  const another = new AgentDefinition(appRoot, file);
  const references = path.join(path.dirname(another.skills[0].path), 'references');
  fs.mkdirSync(references, { recursive: true });
  fs.writeFileSync(path.join(references, 'new.md'), '新增');
  assert.throws(() => another.assertCurrent(), error => error.code === 'AGENT_CHANGED');
});
test('等长且还原 mtime 的角色篡改仍撤销 Agent', t => {
  const file = copyPackage(t), role = path.join(path.dirname(file), 'role.md');
  const fixed = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(role, fixed, fixed);
  const agent = new AgentDefinition(appRoot, file);
  const before = fs.statSync(role, { bigint: true });
  const original = fs.readFileSync(role, 'utf8');
  fs.writeFileSync(role, original.replace('写作者', '编作者'));
  fs.utimesSync(role, fixed, fixed);
  const after = fs.statSync(role, { bigint: true });
  assert.equal(after.size, before.size); assert.equal(after.mtimeNs, before.mtimeNs);
  assert.throws(() => agent.assertCurrent(), error => error.code === 'AGENT_CHANGED');
});
test('Agent 包根目录被替换为指向原目录的符号链接时立即撤销', t => {
  const file = copyPackage(t), directory = path.dirname(file), agent = new AgentDefinition(appRoot, file);
  const moved = `${directory}-moved`;
  fs.renameSync(directory, moved);
  fs.symlinkSync(moved, directory, 'dir');
  try { assert.throws(() => agent.assertCurrent(), error => error.code === 'AGENT_CHANGED'); }
  finally { fs.rmSync(directory); fs.renameSync(moved, directory); }
});
