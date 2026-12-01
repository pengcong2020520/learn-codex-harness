// 只在 compose 的 node-a（Linux，0:1000，最小能力集）运行：同一用户两个 Agent 各起一个真实 Codex App Server。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepareDirectories, prepareAgentDirectories } from '../server/modules/runtimes/directories.mjs';
import { userFileOperation, readAsUser } from '../server/modules/runtimes/user-files.mjs';
import { exportTree, importTree } from '../server/modules/sharding/transfer.mjs';
import { buildRestrictedLaunch } from '../server/modules/codex/launch.mjs';
import { CodexConnection } from '../server/modules/codex/connection.mjs';

const linuxUid = process.platform === 'linux' && process.getuid?.() === 0;
// 避开服务给真实账号分配的 10001 起始段，测试进程不和运行中的用户进程同 uid。
const UID_A = 10051, UID_B = 10052;
const A = '51515151-5151-4515-8515-515151515151', B = '52525252-5252-4525-8525-525252525252';
const asUser = (uid, script, ...args) => spawnSync(process.execPath, ['-e', script, ...args], { uid, gid: uid, cwd: '/', env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
const mode = target => { const { uid, gid, mode } = fs.statSync(target); return { uid, gid, mode: mode & 0o7777 }; };

test('多 Agent 家园：同一用户两个 Agent 各用独立 CODEX_HOME 启动真实 App Server；其他用户不可读', { skip: !linuxUid && '需要可切换 uid/gid 的 Linux 环境' }, async t => {
  const probe = spawnSync(process.execPath, ['-e', ''], { uid: UID_A, gid: UID_A, cwd: '/' });
  if (probe.error?.code === 'EPERM') return t.skip('当前 Linux 环境不允许切换 uid/gid');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-agents-'))); fs.chmodSync(root, 0o755);
  const connections = [], owned = new Map([[UID_A, []], [UID_B, []]]);
  t.after(async () => {
    for (const rpc of connections) await rpc.close().catch(() => {});
    // Codex 会建 0700 目录与 0600 文件，服务进程没有 DAC_OVERRIDE；先以属主 uid 清空各边界目录的内容。
    for (const [uid, dirs] of owned) {
      const result = asUser(uid, `const fs=require('node:fs'),p=require('node:path');for(const dir of process.argv.slice(1))for(const name of fs.readdirSync(dir))fs.rmSync(p.join(dir,name),{recursive:true,force:true});`, ...dirs);
      assert.equal(result.status, 0, result.stderr);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const recordA = { user_id: A, uid: UID_A, codex_home: path.join(root, '.data/users', A, 'codex') };
  const recordB = { user_id: B, uid: UID_B, codex_home: path.join(root, '.data/users', B, 'codex') };
  const homes = { alpha: prepareAgentDirectories(root, recordA, 'alpha', { isolated: true }), beta: prepareAgentDirectories(root, recordA, 'beta', { isolated: true }) };
  const base = prepareDirectories(root, recordA, { isolated: true }), other = prepareDirectories(root, recordB, { isolated: true });
  // 先清 Agent 家园，再清用户目录（workspace 与 runs 的 agents/ 在用户目录里面）。
  owned.get(UID_A).push(...Object.values(homes).flatMap(paths => Object.values(paths)), ...Object.values(base));
  owned.get(UID_B).push(...Object.values(other));

  // 目录边界：Agent 父目录只供穿越（root:1000 0711），各家园属于该用户 uid（uid:1000 2770）。
  assert.deepEqual(mode(path.join(root, '.data/users', A, 'agents')), { uid: 0, gid: 1000, mode: 0o711 });
  for (const paths of Object.values(homes)) for (const target of Object.values(paths)) assert.deepEqual(mode(target), { uid: UID_A, gid: 1000, mode: 0o2770 });
  assert.notEqual(homes.alpha.codexHome, homes.beta.codexHome);
  assert.ok(homes.alpha.workspaceDir.startsWith(path.join(root, 'workspace/users', A, 'agents') + path.sep));

  // 假密钥只用于让 Codex 进入 API Key 模式；不发 turn/start，不会请求任何模型服务。
  const launch = buildRestrictedLaunch({ CODEX_API_KEY: 'e2e-placeholder-not-a-key', CODEX_BASE_URL: 'http://127.0.0.1:9/v1', CODEX_MODEL: 'e2e-model', PATH: process.env.PATH, LANG: 'C.UTF-8' });
  const threads = {};
  for (const [agentId, paths] of Object.entries(homes)) {
    const prepared = await userFileOperation(UID_A, 'prepare', {
      config: { root, codexHome: paths.codexHome, memory: { enabled: false, use: false, contribute: false }, launch: { args: launch.args, catalog: launch.catalog, env: {} } },
      paths, instructions: '', servicePid: process.pid, mcp: {}, skills: [],
    });
    const runtime = Object.assign(prepared.runtime, { ownerId: A, uid: UID_A, gid: UID_A, isolated: true });
    const rpc = new CodexConnection({ launch: { ...launch, env: { ...launch.env, ...prepared.env } }, runtime, redact: text => text, log: () => {} });
    connections.push(rpc);
    await rpc.open();
    const result = await rpc.request('thread/start', { cwd: paths.workspaceDir, sandbox: 'read-only', approvalPolicy: 'never', baseInstructions: '',
      ...(launch.model ? { model: launch.model } : {}), ...(launch.authMode === 'apiKey' ? { modelProvider: 'project_api' } : {}) });
    assert.ok(result.thread?.id, `${agentId} 未能开启 Thread`);
    threads[agentId] = result.thread.id;
  }
  assert.notEqual(threads.alpha, threads.beta);

  // 两个进程都以用户 uid 写各自的 CODEX_HOME，互不覆盖。
  const listing = asUser(UID_A, `const fs=require('node:fs');console.log(JSON.stringify(process.argv.slice(1).map(dir=>fs.readdirSync(dir).sort())))`, homes.alpha.codexHome, homes.beta.codexHome);
  assert.equal(listing.status, 0, listing.stderr);
  const [alphaFiles, betaFiles] = JSON.parse(listing.stdout);
  assert.ok(alphaFiles.includes('config.toml') && betaFiles.includes('config.toml'));

  // 其他用户的 uid 列不出、读不到这个用户任一 Agent 的家园与工作区。
  for (const target of [homes.alpha.codexHome, homes.beta.codexHome, homes.alpha.workspaceDir, path.join(homes.beta.codexHome, 'config.toml')]) {
    const denied = asUser(UID_B, `const fs=require('node:fs');try{fs.statSync(process.argv[1]).isDirectory()?fs.readdirSync(process.argv[1]):fs.readFileSync(process.argv[1]);process.exit(0)}catch(e){console.log(e.code);process.exit(3)}`, target);
    assert.equal(denied.status, 3, `${target} 不应被其他用户读取`);
    assert.equal(denied.stdout.trim(), 'EACCES');
  }
  assert.deepEqual(mode(other.codexHome), { uid: UID_B, gid: 1000, mode: 0o2770 });
});

test('多 Agent 家园迁移：agent:<id> 以用户 uid 导出导入，跳过 tmp/，保留私有属主，替换旧树时按 uid 清理', { skip: !linuxUid && '需要可切换 uid/gid 的 Linux 环境' }, async t => {
  const probe = spawnSync(process.execPath, ['-e', ''], { uid: UID_A, gid: UID_A, cwd: '/' });
  if (probe.error?.code === 'EPERM') return t.skip('当前 Linux 环境不允许切换 uid/gid');
  const roots = ['source', 'target'].map(label => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `app-agent-move-${label}-`))); fs.chmodSync(root, 0o755); return root;
  });
  // 私有目录属于用户 uid；清理时用 CHOWN 交回服务再删，不依赖 DAC 能力，也不跟随链接。
  t.after(() => {
    const allow = dir => {
      if (!fs.lstatSync(dir).isDirectory()) return;
      fs.chownSync(dir, 0, 1000); fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) allow(path.join(dir, name));
    };
    for (const root of roots) { allow(root); fs.rmSync(root, { recursive: true, force: true }); }
  });
  const record = { user_id: A, uid: UID_A, codex_home: path.join(roots[0], '.data/users', A, 'codex') };
  const homes = roots.map(root => prepareAgentDirectories(root, record, 'beta', { isolated: true }).codexHome);
  const seed = asUser(UID_A, `const fs=require('node:fs'),p=require('node:path'),h=process.argv[1];
    fs.mkdirSync(p.join(h,'private'),{mode:0o700});fs.chmodSync(p.join(h,'private'),0o700);
    fs.writeFileSync(p.join(h,'private/history.txt'),'reviewer-history',{mode:0o600});
    fs.mkdirSync(p.join(h,'tmp/arg0/agent-fixture'),{recursive:true});
    fs.symlinkSync('/bin/true',p.join(h,'tmp/arg0/agent-fixture/apply_patch'));`, homes[0]);
  assert.equal(seed.status, 0, seed.stderr);
  // 目标节点上已有一份旧家园：发布后整体替换，旧树以用户 uid 清理掉。
  const stale = asUser(UID_A, `require('node:fs').writeFileSync(require('node:path').join(process.argv[1],'stale.txt'),'old',{mode:0o600})`, homes[1]);
  assert.equal(stale.status, 0, stale.stderr);
  const transfer = exportTree(roots[0], record, 'agent:beta');
  try { await importTree(roots[1], record, 'agent:beta', transfer.stream, async () => {}, { keepPrevious: false }); await transfer.done; }
  finally { await transfer.stop(); }
  const copy = path.join(homes[1], 'private/history.txt');
  assert.equal((await readAsUser(UID_A, copy, { maxBytes: 128 })).toString(), 'reviewer-history');
  const stat = asUser(UID_A, `const s=require('node:fs').statSync(process.argv[1]);console.log(JSON.stringify([s.uid,s.gid,s.mode&511]));`, copy);
  assert.equal(stat.status, 0, stat.stderr); assert.deepEqual(JSON.parse(stat.stdout), [UID_A, UID_A, 0o600]);
  assert.deepEqual(mode(homes[1]), { uid: UID_A, gid: 1000, mode: 0o2770 });
  assert.equal(fs.existsSync(path.join(homes[1], 'tmp')), false, 'Codex 运行时的 tmp/ 不复制');
  assert.equal(fs.existsSync(path.join(homes[1], 'stale.txt')), false);
  assert.deepEqual(fs.readdirSync(path.dirname(homes[1])), ['codex'], '不留暂存或旧树');
});
