import { signalUserProcess } from '../codex/launch.mjs';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { AppError } from '../../../shared/errors.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { prepareDirectories, prepareAgentDirectories, assertRealPath, runtimeHome, agentHome } from '../runtimes/directories.mjs';
import { stderrCollector, subprocessFailure } from './transfer-diagnostics.mjs';
const exec = promisify(execFile);
export const MAX_TRANSFER_BYTES = 1024 ** 3;
export function transferLimit(env = process.env) {
  const value = env.AGENT_TRANSFER_MAX_BYTES === undefined ? MAX_TRANSFER_BYTES : Number(env.AGENT_TRANSFER_MAX_BYTES);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TRANSFER_BYTES) throw new AppError('AGENT_TRANSFER_MAX_BYTES 只能下调且必须为正整数。', 503);
  return value;
}
export function assertTransferSpace(directory, limit, statfs = fs.statfsSync) {
  // Inspect the nearest existing ancestor before creating destination directories/files.
  while (!fs.existsSync(directory)) directory = path.dirname(directory);
  const stat = statfs(directory, { bigint: true });
  if (BigInt(stat.bavail) * BigInt(stat.bsize) < 2n * BigInt(limit)) throw new AppError('目标卷可用空间不足两倍传输上限。', 507);
}
export function limitTransfer(limit = transferLimit()) {
  let bytes = 0;
  return new Transform({ transform(chunk, encoding, callback) {
    bytes += chunk.length;
    callback(bytes > limit ? new AppError('目录过大：复制或迁移内容超过接收上限。', 413, 'TRANSFER_TOO_LARGE') : null, bytes > limit ? undefined : chunk);
  } });
}
export const restoredMode = (mode, directory) => mode & (directory ? 0o2777 : 0o777);
// 多 Agent：每个非默认 Agent 的 CODEX_HOME 是一个 agent:<id> 目录，属主与跳过 tmp/ 的规则同 home。
// 它的工作区在用户 workspace 之内，随 workspace 一起传输。
export const homeKind = kind => kind === 'home' || /^agent:[^/]+$/.test(kind);
export const transferKinds = (agentIds = []) => ['home', 'workspace', ...agentIds.map(id => 'agent:' + id)];
export function transferPath(root, record, kind) {
  if (!/^[a-f0-9-]{36}$/.test(record.user_id) || !Number.isInteger(record.uid) || record.uid < 10001) throw new Error('无效运行环境。');
  if (kind === 'home') return runtimeHome(root, record);
  if (kind === 'workspace') return path.join(root, 'workspace/users', record.user_id);
  if (homeKind(kind)) return agentHome(root, record.user_id, kind.slice('agent:'.length));
  throw new Error('只允许 CODEX_HOME、Agent 家园与用户 workspace。');
}
// 导出前（含从未登录过的用户）建好全部目录，保证每种目录都能导出；接收端发布前同样补齐父目录。
export function prepareTransferDirectories(root, record, kinds = transferKinds()) {
  const options = { isolated: process.getuid() === 0 };
  prepareDirectories(root, record, options);
  for (const kind of kinds) if (kind.startsWith('agent:')) prepareAgentDirectories(root, record, kind.slice('agent:'.length), options);
}
export function exportTree(root, record, kind, { maxBytes } = {}) {
  const directory = transferPath(root, record, kind); assertRealPath(directory);
  const identity = homeKind(kind) ? { uid: record.uid, gid: record.uid } : { uid: process.getuid(), gid: process.getgid() };
  const child = spawn(process.execPath, [fileURLToPath(new URL('./transfer-worker.mjs', import.meta.url)), directory, kind, String(record.uid)], {
    ...identity, cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['ignore','pipe','pipe'],
  });
  const stderr = stderrCollector(); child.stderr.on('data', chunk => stderr.append(chunk));
  const exited = new Promise((resolve, reject) => {
    child.once('error', error => reject(subprocessFailure(error, { kind, phase: 'export', stderr: stderr.text })));
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(subprocessFailure(new Error('用户目录 tar 导出失败。'),
      { kind, phase: 'export', stderr: stderr.text, exitCode: code, signal })));
  });
  let failure;
  const stream = maxBytes === undefined ? child.stdout : limitTransfer(maxBytes);
  stream.on('error', error => { failure = error; });
  const done = Promise.all([exited, maxBytes === undefined ? Promise.resolve() : pipeline(child.stdout, stream)]);
  done.catch(() => {}); return { stream, done, get failure() { return failure; }, async stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdout.destroy();
      if (child.pid) await signalUserProcess(child.pid, 'SIGKILL', { ...identity, env: { PATH: '/usr/bin:/bin' } });
    }
    await done.catch(() => {});
  } };
}
export function validateTarListing(text, uid, kind = 'home') {
  if (kind !== 'workspace' && !homeKind(kind)) throw new Error('无效目录类型。');
  const lines = text.trim().split('\n').filter(Boolean);
  if (!lines.length) throw new Error('空归档。');
  const entries = new Map();
  for (const line of lines) {
    // GNU tar -tv --numeric-owner --quoting-style=escape. Reject link/device types and escaped/control names.
    const match = /^([-d])[rwxStTs-]{9}\s+(\d+)\/(\d+)\s+\d+\s+\d{4}-\d{2}-\d{2}\s+[\d:]+\s+(\.\/.*)$/.exec(line);
    if (!match || /[sS]/.test(line[3]) || !(kind === 'workspace' ? [0, uid] : [uid]).includes(Number(match[2])) || ![uid, 1000].includes(Number(match[3])) || /[\\\x00-\x1f\x7f]/.test(match[4]) || match[4].split('/').includes('..')) throw new Error('不安全的 tar 条目或数值属主。');
    const name = path.posix.normalize(match[4]);
    const key = name.replace(/\/$/, '') || '.';
    if (entries.has(key)) throw new Error('重复 tar 条目。');
    entries.set(key, { uid: Number(match[2]), gid: Number(match[3]), directory: match[1] === 'd' });
  }
  return entries;
}
async function tar(kind, phase, args) {
  try { return await exec('tar', args, { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8' }, maxBuffer: 16 * 1024 * 1024 }); }
  catch (error) { throw subprocessFailure(error, { kind, phase, stderr: error.stderr }); }
}
function restoreOwners(stage, entries) {
  // Extraction stays service-owned, including private 0700/0600 home entries.
  // Transfer ownership bottom-up only after tar closes every file: no DAC capability needed.
  let visited = 0;
  const visit = (target, name) => {
    const stat = fs.lstatSync(target), entry = entries.get(name);
    if (!entry || stat.isSymbolicLink() || (entry.directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw new Error('解包内容与校验清单不符。');
    visited++;
    if (stat.isDirectory()) for (const child of fs.readdirSync(target)) visit(path.join(target, child), name === '.' ? child : `${name}/${child}`);
    fs.chownSync(target, entry.uid, entry.gid);
    fs.chmodSync(target, restoredMode(stat.mode, stat.isDirectory())); // chown may clear permission bits.
  };
  visit(stage, '.');
  if (visited !== entries.size) throw new Error('解包条目缺失。');
}
export async function removePreviousTree(previous, record, kind) {
  if (homeKind(kind) && process.getuid() === 0 && fs.lstatSync(previous).uid === record.uid) {
    // The service has no DAC_OVERRIDE, and the user cannot unlink from the root-owned parent.
    await exec(process.execPath, [fileURLToPath(new URL('./transfer-cleanup.mjs', import.meta.url)), previous], {
      uid: record.uid, gid: record.uid, cwd: '/', env: { PATH: '/usr/bin:/bin' },
    });
    fs.rmdirSync(previous);
  } else await fs.promises.rm(previous, { recursive: true, force: true });
}

export async function publishTree(stage, target, { keepPrevious = true, removePrevious = directory => fs.promises.rm(directory, { recursive: true, force: true }), log = console.warn } = {}) {
  const previous = target + '.before-move-' + randomUUID();
  fs.renameSync(target, previous);
  try { fs.renameSync(stage, target); } catch (error) { fs.renameSync(previous, target); throw error; }
  if (!keepPrevious) {
    try { await removePrevious(previous); }
    catch (error) {
      // Publication has committed: cleanup (including a failing logger) cannot undo its acknowledgement.
      try { log(`旧复制目录清理失败 path=${previous} code=${error.code || 'CLEANUP_FAILED'}`); } catch {}
    }
  }
}

export async function importTree(root, record, kind, input, beforePublish = async () => {}, { keepPrevious = true, log = console.warn, stageOnly = false } = {}) {
  const target = transferPath(root, record, kind);
  const limit = transferLimit();
  assertTransferSpace(path.dirname(target), limit);
  assertTransferSpace(path.join(root, '.data/transfers'), limit);
  const parent = path.join(root, '.data/transfers'); fs.mkdirSync(parent, { recursive: true, mode: 0o700 }); assertRealPath(parent);
  // Stage next to the destination: .data and workspace are separate bind mounts, and rename() cannot cross mounts (EXDEV).
  const id = randomUUID(), archive = path.join(parent, id + '.tar'), stage = path.join(path.dirname(target), '.move-' + id);
  // Create the user's parent directories first (correct owner/mode); on a fresh target node they may not exist yet.
  prepareTransferDirectories(root, record, [kind]);
  assertRealPath(path.dirname(target));
  fs.mkdirSync(stage, { mode: 0o700 });
  let staged = false;
  try {
    await pipeline(input, limitTransfer(limit), fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    const { stdout, stderr } = await tar(kind, 'list', ['--list','--verbose','--numeric-owner','--quoting-style=escape','--file',archive]);
    let entries;
    try { entries = validateTarListing(stdout, record.uid, kind); }
    catch (error) { throw subprocessFailure(error, { kind, phase: 'validate', stderr, exitCode: 0 }); }
    const extracted = await tar(kind, 'extract', ['--extract','--no-same-owner','--same-permissions','--numeric-owner','--delay-directory-restore','--file',archive,'--directory',stage]);
    try { restoreOwners(stage, entries); }
    catch (error) { throw subprocessFailure(error, { kind, phase: 'restore', stderr: extracted.stderr, exitCode: 0 }); }
    await beforePublish();
    prepareTransferDirectories(root, record, [kind]);
    if (stageOnly) { staged = true; return { stage, target, kind }; }
    // Keep any previous destination until this copy is complete. Never merge stale SQLite files.
    await publishTree(stage, target, { keepPrevious, log, removePrevious: previous => removePreviousTree(previous, record, kind) });
    return { copied: kind };
  } finally { fs.rmSync(archive, { force: true }); if (!staged && fs.existsSync(stage)) {
    const disposable = target + '.before-move-' + randomUUID();
    fs.renameSync(stage, disposable); await removePreviousTree(disposable, record, kind);
  } }
}
