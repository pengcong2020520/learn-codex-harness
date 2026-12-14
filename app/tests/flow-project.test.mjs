import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadAgentRegistry } from '../server/modules/agents/registry.mjs';
import { projectPaths, prepareProject, prepareStaging, checkStaging, publish, readStagedArtifact } from '../server/modules/flows/project.mjs';

const appRoot = path.resolve(import.meta.dirname, '..');
const flow = loadAgentRegistry(appRoot, { projectFile: 'examples/web-team/project.json' }).flows.get('web-squad');
const node = id => flow.nodes.find(item => item.id === id);

function fixture(t) {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-project-')));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const runId = randomUUID();
  prepareProject(workspace, runId, '做一个读书会报名页');
  const stage = (id, attempt, files) => {
    const staging = prepareStaging(workspace, runId, id, attempt);
    for (const [relative, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(workspace, staging, relative)), { recursive: true });
      fs.writeFileSync(path.join(workspace, staging, relative), content);
    }
    return staging;
  };
  const read = relative => fs.readFileSync(path.join(workspace, relative), 'utf8');
  return { workspace, runId, paths: projectPaths(runId), stage, read };
}
const HTML = '<!doctype html><html><body><h1>报名</h1></body></html>';

test('项目目录：需求原文只写一次，运行号、节点与尝试号都要合法，暂存目录不重复', t => {
  const f = fixture(t);
  assert.equal(f.read(`${f.paths.inputs}/requirement.md`), '做一个读书会报名页');
  assert.throws(() => prepareProject(f.workspace, f.runId, '再写一次'), /EEXIST/);
  assert.throws(() => projectPaths('../x'), /运行号无效/);
  assert.throws(() => f.paths.staging('../x', 1), /节点或尝试号无效/);
  assert.throws(() => f.paths.staging('build', 0), /节点或尝试号无效/);
  assert.equal(prepareStaging(f.workspace, f.runId, 'build', 1), `projects/${f.runId}/steps/build/1`);
  assert.throws(() => prepareStaging(f.workspace, f.runId, 'build', 1), /暂存目录已存在/);
});

test('检查暂存区：产物必须存在且是普通文件，format 查 HTML 与 UTF-8，不跟随链接', t => {
  const f = fixture(t);
  f.stage('write_prd', 1, { 'docs/prd.md': '# PRD\n' });
  let result = checkStaging(f.workspace, f.runId, flow, node('write_prd'), 1);
  assert.equal(result.passed, true);
  assert.deepEqual(result.files.map(file => [file.artifact, file.path]), [['prd', `projects/${f.runId}/steps/write_prd/1/docs/prd.md`]]);
  assert.match(result.files[0].sha256, /^[0-9a-f]{64}$/);
  f.stage('build', 1, {});
  result = checkStaging(f.workspace, f.runId, flow, node('build'), 1);
  assert.deepEqual([result.passed, result.checks[0].passed], [false, false]);
  assert.match(result.reason, /缺少或不可用：site/);
  f.stage('build', 2, { 'site/index.html': '<p>片段</p>' });
  result = checkStaging(f.workspace, f.runId, flow, node('build'), 2);
  assert.equal(result.checks.find(check => check.id === 'format').passed, false);
  assert.match(result.reason, /HTML 无法解析或缺少 html\/body/);
  f.stage('build', 3, { 'site/index.html': Buffer.from([0xff, 0xfe, 0x00]) });
  assert.match(checkStaging(f.workspace, f.runId, flow, node('build'), 3).reason, /不是合法 UTF-8/);
  const staging = prepareStaging(f.workspace, f.runId, 'build', 4);
  fs.mkdirSync(path.join(f.workspace, staging, 'site'));
  fs.writeFileSync(path.join(f.workspace, 'outside.html'), HTML);
  fs.symlinkSync(path.join(f.workspace, 'outside.html'), path.join(f.workspace, staging, 'site/index.html'));
  assert.match(checkStaging(f.workspace, f.runId, flow, node('build'), 4).reason, /符号链接/);
  f.stage('build', 5, { 'site/index.html': 'x'.repeat(256 * 1024 + 1) });
  assert.match(checkStaging(f.workspace, f.runId, flow, node('build'), 5).reason, /超过 256 KiB/);
});

test('没声明 format 时只查文件存在：坏 HTML、非法 UTF-8 不因格式不通过', t => {
  const f = fixture(t);
  const plain = { ...node('build'), checks: ['file-exists'] };
  for (const [attempt, content] of [[1, '<p>片段</p>'], [2, Buffer.from([0xff, 0xfe, 0x00])]]) {
    f.stage('build', attempt, { 'site/index.html': content });
    const result = checkStaging(f.workspace, f.runId, flow, plain, attempt);
    assert.deepEqual([result.passed, result.checks.map(check => check.id)], [true, ['file-exists']]);
  }
});

test('暂存产物读取：文本按 UTF-8、二进制按 base64，且只读取本节点声明的产物', t => {
  const f = fixture(t);
  f.stage('build', 1, { 'site/index.html': HTML });
  assert.deepEqual(readStagedArtifact(f.workspace, f.runId, flow, node('build'), 1, 'site'),
    { artifact: 'site', format: 'html', encoding: 'utf8', content: HTML });
  const binaryFlow = { ...flow, artifacts: { image: 'site/image.png' } };
  const binaryNode = { ...node('build'), outputs: ['image'] };
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]);
  f.stage('build', 2, { 'site/image.png': image });
  assert.deepEqual(readStagedArtifact(f.workspace, f.runId, binaryFlow, binaryNode, 2, 'image'),
    { artifact: 'image', format: 'png', encoding: 'base64', content: image.toString('base64') });
  assert.throws(() => readStagedArtifact(f.workspace, f.runId, binaryFlow, binaryNode, 2, 'site'), /产物不存在/);
});

test('巡查结论只从结论文件读：字段原值交给状态机，读不出就不通过', t => {
  const f = fixture(t);
  f.stage('walkthrough', 1, { 'review/walkthrough.json': JSON.stringify({ verdict: 'fail', issues: [{ where: '表单', problem: '缺截止时间', fix: '补上' }] }) });
  let result = checkStaging(f.workspace, f.runId, flow, node('walkthrough'), 1);
  assert.deepEqual([result.passed, result.verdict], [true, 'fail']);
  f.stage('walkthrough', 2, { 'review/walkthrough.json': '通过了' });
  result = checkStaging(f.workspace, f.runId, flow, node('walkthrough'), 2);
  assert.equal(result.passed, false);
  assert.match(result.reason, /JSON 无法解析[\s\S]*结论文件不是 JSON 对象/);
  f.stage('walkthrough', 3, { 'review/walkthrough.json': '[]' });
  assert.match(checkStaging(f.workspace, f.runId, flow, node('walkthrough'), 3).reason, /结论文件不是 JSON 对象/);
  f.stage('walkthrough', 4, { 'review/walkthrough.json': '{"issues":[]}' });
  result = checkStaging(f.workspace, f.runId, flow, node('walkthrough'), 4);
  assert.deepEqual([result.passed, result.verdict], [true, undefined]);
});

test('发布：替换已发布版本，旧版本留在原暂存目录；检查后被改动的产物不发布', t => {
  const f = fixture(t);
  f.stage('build', 1, { 'site/index.html': HTML });
  const first = checkStaging(f.workspace, f.runId, flow, node('build'), 1);
  assert.deepEqual(publish(f.workspace, f.runId, flow, first.files), [{ artifact: 'site', sha256: first.files[0].sha256, path: `projects/${f.runId}/artifacts/site/index.html` }]);
  assert.equal(f.read(`${f.paths.artifacts}/site/index.html`), HTML);
  const second = HTML.replace('报名', '报名（第二版）');
  f.stage('build', 2, { 'site/index.html': second });
  publish(f.workspace, f.runId, flow, checkStaging(f.workspace, f.runId, flow, node('build'), 2).files);
  assert.equal(f.read(`${f.paths.artifacts}/site/index.html`), second);
  assert.equal(f.read(`${f.paths.staging('build', 1)}/site/index.html`), HTML);
  f.stage('build', 3, { 'site/index.html': HTML.replace('报名', '第三版') });
  const third = checkStaging(f.workspace, f.runId, flow, node('build'), 3);
  fs.appendFileSync(path.join(f.workspace, third.files[0].path), '<!-- 检查后改动 -->');
  assert.throws(() => publish(f.workspace, f.runId, flow, third.files), /检查之后被改动/);
  assert.equal(f.read(`${f.paths.artifacts}/site/index.html`), second);
  // 检查之后文件变大：读到上限就停，不整个读进来；带 . 或 .. 段的路径不解析。
  f.stage('build', 4, { 'site/index.html': HTML });
  const fourth = checkStaging(f.workspace, f.runId, flow, node('build'), 4);
  fs.appendFileSync(path.join(f.workspace, fourth.files[0].path), 'x'.repeat(256 * 1024));
  assert.throws(() => publish(f.workspace, f.runId, flow, fourth.files), /超过 256 KiB/);
  for (const bad of [`${fourth.files[0].path}/../index.html`, `projects/${f.runId}/./steps/build/4/site/index.html`, `/${fourth.files[0].path}`])
    assert.throws(() => publish(f.workspace, f.runId, flow, [{ ...fourth.files[0], path: bad }]), /路径不合法/);
  assert.equal(f.read(`${f.paths.artifacts}/site/index.html`), second);
  assert.deepEqual(fs.readdirSync(path.join(f.workspace, f.paths.root)).filter(name => name.startsWith('.')), []);
});

test('发布中途失败：已替换的产物全部还原，已发布目录保持原样', t => {
  const f = fixture(t);
  const two = { ...flow, artifacts: { ...flow.artifacts, extra: 'site/extra.html' } };
  const build = { ...node('build'), outputs: ['site', 'extra'] };
  f.stage('build', 1, { 'site/index.html': HTML, 'site/extra.html': HTML });
  publish(f.workspace, f.runId, two, checkStaging(f.workspace, f.runId, two, node('build'), 1).files);
  f.stage('build', 2, { 'site/index.html': HTML.replace('报名', '新版'), 'site/extra.html': HTML });
  const files = checkStaging(f.workspace, f.runId, two, build, 2).files;
  assert.deepEqual(files.map(file => file.artifact), ['site', 'extra']);
  // 第二个产物的目标位置被一个目录占着：第一个已经替换，必须还原。
  fs.mkdirSync(path.join(f.workspace, f.paths.artifacts, 'site/extra.html/blocker'), { recursive: true });
  assert.throws(() => publish(f.workspace, f.runId, two, files), error => error.code === 'PUBLISH_FAILED' && /已还原/.test(error.message));
  assert.equal(f.read(`${f.paths.artifacts}/site/index.html`), HTML);
  assert.deepEqual(fs.readdirSync(path.join(f.workspace, f.paths.root)).filter(name => name.startsWith('.')), []);
});

test('发布失败又还原不了：报待核对，保留临时目录，被替换的旧版本不丢', t => {
  const f = fixture(t);
  const two = { ...flow, artifacts: { ...flow.artifacts, extra: 'site/extra.html' } };
  const build = { ...node('build'), outputs: ['site', 'extra'] };
  f.stage('build', 1, { 'site/index.html': HTML, 'site/extra.html': HTML });
  publish(f.workspace, f.runId, two, checkStaging(f.workspace, f.runId, two, node('build'), 1).files);
  f.stage('build', 2, { 'site/index.html': HTML.replace('报名', '新版'), 'site/extra.html': HTML });
  const files = checkStaging(f.workspace, f.runId, two, build, 2).files;
  fs.mkdirSync(path.join(f.workspace, f.paths.artifacts, 'site/extra.html/blocker'), { recursive: true });
  // 把旧文件换回去的那一步失败。
  const rename = fs.renameSync;
  const stub = mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(String(from)).startsWith('old-')) throw Object.assign(new Error('模拟换回失败'), { code: 'EIO' });
    return rename(from, to);
  });
  t.after(() => stub.mock.restore());
  assert.throws(() => publish(f.workspace, f.runId, two, files), error => error.code === 'PUBLISH_UNCERTAIN' && /site\/index\.html/.test(error.message));
  stub.mock.restore();
  const kept = fs.readdirSync(path.join(f.workspace, f.paths.root)).filter(name => name.startsWith('.publish-'));
  assert.equal(kept.length, 1);
  assert.equal(f.read(`${f.paths.root}/${kept[0]}/old-0`), HTML);
});
