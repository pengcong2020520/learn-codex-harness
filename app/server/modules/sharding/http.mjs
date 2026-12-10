import { uploadInfo } from "../../../shared/uploads.mjs";
import { UPLOADS_DIR } from "../../../shared/workspace.mjs";
import { scopedPath } from "../data/paths.mjs";
import { agentPathPrefix, validAgentId } from "../runtimes/directories.mjs";
import { verifyPreview } from '../http/previews.mjs';
import { rateChecked, clientAddress } from '../deployment/index.mjs';
import { assertAllowedOrigin } from "../config/origins.mjs";
import { logFailure } from '../data/diagnostics.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { runIdentity, runOwner } from '../accounts/context.mjs';
import { withShardUser } from './fence.mjs';
import { authorizeMove } from './operations.mjs';
import { transferLimit, assertTransferSpace, limitTransfer, transferKinds, prepareTransferDirectories } from './transfer.mjs';
import { authenticateNode, nodeHeaders, validateRoute, routedRequest, forwardHttp, bufferBody, streamResponse, targetOf, unavailable } from './routing.mjs';
import { moveUser } from './move.mjs';
import { exportTree, importTree } from './transfer.mjs';
import { RuntimeStore } from '../runtimes/store.mjs';
import { AppError } from '../../../shared/errors.mjs';

// 分片前置层还没选 Agent，只为限制正文大小：路径须在默认 Agent 或某个 agents/<id>/ 的上传目录下；
// 上传目录是否属于本次请求的 Agent，由节点按请求的 Agent 核对。
export function uploadBodyLimit(locator) {
  const directory = typeof locator === 'string' ? locator.slice(0, Math.max(0, locator.lastIndexOf('/'))) : '', agentId = directory.split('/')[1];
  const scoped = validAgentId(agentId) && directory === scopedPath(agentPathPrefix(agentId), UPLOADS_DIR);
  return uploadInfo(locator, scoped ? directory : UPLOADS_DIR).limit;
}
export function installInternalClient(runtime) {
  runtime.call = async (address, pathname, body, authorization) => {
    const response = await fetch(new URL(pathname, address), { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...nodeHeaders(runtime), ...(authorization ? { authorization } : {}) }, body: JSON.stringify(body), signal: ['/internal/move','/internal/copy','/internal/promote','/internal/replication/sync'].includes(pathname) ? undefined : AbortSignal.timeout(30000) });
    const value = await response.json();
    if (!response.ok) throw new AppError(value.error?.message || '节点调用失败。', response.status, value.error?.code);
    return value;
  };
}
const parse = async req => { try { return JSON.parse((await bufferBody(req)).toString()); } catch (e) { throw new AppError(e.message, 400); } };
const nodeAddress = (runtime, id) => targetOf({ primary: id }, runtime.coordination.members);
async function ownerForRequest(app, request, identity, body) {
  const url = new URL(request.url, 'http://localhost');
  if (request.method === 'POST' && url.pathname === '/tasks/cancel' && identity.role === 'admin' && body?.length) {
    let value;
    try { value = JSON.parse(body); } catch {}
    const byWorkflow = value?.takeover === true && typeof value.workflow === 'string' && typeof value.startedAt === 'number' && !Object.hasOwn(value, 'threadId') && !Object.hasOwn(value, 'taskId');
    if (byWorkflow || (value?.takeover === true && typeof value.taskId === 'string' && typeof value.threadId === 'string' && !Object.hasOwn(value, 'workflow') && !Object.hasOwn(value, 'startedAt'))) {
      const workflows = app.config.agent?.workflows?.list().filter(item => item.single && item.access === 'admin').map(item => item.id) || [];
      // 只路由到数据库认定的属主；目标节点仍须验证请求身份、工作流和任务状态。
      const owner = await runIdentity(identity, () => byWorkflow ? app.data.jobs.takeoverWorkflowOwner(value.workflow, workflows) : app.data.jobs.takeoverOwner(value.threadId, value.taskId, workflows));
      if (owner) return owner;
    }
  }
  const match = url.pathname.match(/^\/hub\/(knowledge|skills)\/([^/]+)/);
  let type, id;
  if (match) { type = match[1] === 'knowledge' ? 'knowledge_bases' : 'hub_skills'; id = decodeURIComponent(match[2]); }
  if (request.method !== 'GET' && url.pathname.startsWith('/knowledge') && url.pathname !== '/knowledge/search') {
    type = 'knowledge_bases'; id = url.pathname.match(/^\/knowledge\/([^/]+)$/)?.[1];
    if (request.method === 'POST' && body?.length) { try { id = JSON.parse(body).kbId; } catch {} }
  }
  if (type && id) {
    const row = (await app.data.pool.query(`SELECT owner_id FROM agent_data.${type} WHERE instance_id=$1 AND id=$2`, [app.data.scope.instanceId, id])).rows[0];
    if (row) return row.owner_id;
  }
  return identity.userId;
}
export async function shardStatus(coordination, cache, app, runtime) {
  const base = await coordination.status();
  const counts = (await app.data.pool.query(`SELECT s.node_id,count(*)::int AS users FROM agent_data.user_shards u JOIN agent_data.shard_owners s USING(shard_id) JOIN agent_data.users a ON a.id=u.user_id WHERE a.instance_id=$1 AND a.username IS NOT NULL GROUP BY s.node_id`, [app.data.scope.instanceId])).rows;
  const nodes = runtime.nodes;
  const revisions = Object.fromEntries(nodes.map(id => [id, null]));
  await Promise.all(base.members.map(async member => {
    try { revisions[member.nodeId] = member.nodeId === runtime.nodeId ? cache.revision : (await runtime.call(member.address, '/internal/revision', {})).revision; }
    catch { revisions[member.nodeId] = null; }
  }));
  const online = new Set(base.members.map(m => m.nodeId));
  return { ...base, shards: Object.entries(cache.shards).map(([shardId, owner]) => ({ shardId, ...owner, status: online.has(owner.primary) ? 'available' : 'unavailable' })),
    slots: cache.slots, slotDistribution: Object.fromEntries(['0','1','2'].map(s => [s, Object.values(cache.slots).filter(x => x === s).length])),
    usersPerNode: Object.fromEntries(nodes.map(id => [id, counts.find(c => c.node_id === id)?.users || 0])), routeRevisions: revisions };
}
export function createShardedHandler(coordination, service, runtime, control) {
  installInternalClient(runtime);
  runtime.copies ||= new Map(); runtime.transfers ||= new Map();
  const exclusive = async (map, userId, operation) => {
    if (map.has(userId)) throw new AppError('该用户仍有迁移传输未结束。', 409);
    const pending = operation(); map.set(userId, pending);
    try { return await pending; } finally { map.delete(userId); }
  };
  const recordFor = async userId => {
    if (!/^[a-f0-9-]{36}$/.test(userId || '')) throw new AppError('无效用户 ID。', 400);
    const app = service.app;
    return (await app.data.pool.query('SELECT * FROM agent_data.user_runtimes WHERE instance_id=$1 AND user_id=$2', [app.data.scope.instanceId, userId])).rows[0];
  };
  const paused = async userId => {
    const row = (await service.app.data.pool.query('SELECT paused FROM agent_data.user_shards WHERE user_id=$1', [userId])).rows[0];
    if (!row?.paused) throw new AppError('迁移要求先持久化暂停用户。', 409);
  };
  async function internal(req, res, pathname, json) {
    const caller = authenticateNode(req.headers, runtime.keyHashes, runtime.nodes);
    if (pathname === '/internal/revision') return json(200, { revision: runtime.cache.revision });
    const url = new URL(req.url, 'http://localhost');
    const app = service.app;
    if (pathname.startsWith('/internal/replication/') && req.method === 'PUT') {
      if (!['/internal/replication/tree','/internal/replication/content'].includes(pathname)) throw new AppError('接口不存在。',404);
      return app.replication.receive(req,json,caller,pathname.split('/').at(-1));
    }
    if (pathname === '/internal/transfer' && req.method === 'PUT') {
      const userId = url.searchParams.get('user'), kind = url.searchParams.get('kind');
      // 只接收本节点注册表里有的目录；各节点的 Agent 注册表必须一致。
      if (!transferKinds(app.runtimes?.agentHomes).includes(kind)) throw new AppError('迁移目录类型不在本节点的 Agent 注册表内。', 400);
      const check = () => authorizeMove(app.data.pool, { operationId: url.searchParams.get('operationId'), userId, caller, receiver: runtime.nodeId, step: 'transfer' });
      await check();
      await paused(userId);
      if (runtime.owns(userId)) throw new AppError('不能覆盖仍在负责的用户目录。', 409);
      const record = await recordFor(userId);
      if (!record) throw new AppError('源运行环境映射缺失。', 409);
      return json(200, await exclusive(runtime.transfers, userId, () => importTree(app.config.root, record, kind, req, async () => {
        app.config.generation?.assert(); await check(); await paused(userId);
        if (runtime.owns(userId)) throw new AppError('目标已开始负责用户，拒绝迟到目录。', 409);
      })));
    }
    const body = await parse(req);
    if (pathname === '/internal/replication/publish' || pathname === '/internal/replication/settle')
      return json(200,await app.replication[pathname.split('/').at(-1)](body,caller));
    if (pathname === '/internal/promote') {
      const identity=await app.accounts.authenticate(body.authorization);
      if(identity.role!=='admin')throw new AppError('需要 admin。',403);
      return json(200,await executePromote(body.shardId));
    }
    if (['/internal/replication/ready','/internal/replication/recovered'].includes(pathname)) {
      coordination.assertController();
      return json(200,await control[pathname.split('/').at(-1)](body.shardId,body.epoch,caller));
    }
    if(pathname==='/internal/replication/sync') {
      const current=await coordination.observeControl();
      if(caller!==current?.nodeId)throw new AppError('需要当前 control。',403);
      return json(200,await app.replication.finalSync(body.shardId,body.epoch));
    }
    if (pathname === '/internal/route') return json(200, await runtime.routeStatus(body.userId));
    if (pathname === '/internal/knowledge') return json(200, await runtime.readKnowledge(body, req.headers.authorization));
    if (pathname === '/internal/ensure-user') { await control.ensureUser(body.userId); return json(200, { assigned: true }); }
    if (pathname === '/internal/move') {
      // Reauthenticate admin at control; possession of a node key is not an admin credential.
      const identity = await app.accounts.authenticate(body.authorization);
      if (identity.role !== 'admin') throw new AppError('需要 admin。', 403);
      return json(200, await executeMove(body.username, body.shardId));
    }
    if (!['/internal/pause','/internal/drain','/internal/copy','/internal/resume'].includes(pathname)) throw new AppError('内部接口不存在。', 404);
    const { userId, operationId } = body;
    const checkOperation = () => authorizeMove(app.data.pool, { operationId, userId, caller, receiver: runtime.nodeId, step: pathname.slice('/internal/'.length), target: body.target });
    const operation = await checkOperation();
    await paused(userId);
    if (pathname === '/internal/resume') {
      await runtime.copies.get(userId)?.catch(() => {});
      await runtime.transfers.get(userId)?.catch(() => {});
      await runtime.cache.refresh(); await checkOperation(); runtime.paused.delete(userId); return json(200, { resumed: true });
    }
    if (!runtime.owns(userId)) throw unavailable('源节点已不是用户主节点。');
    if (pathname === '/internal/pause') {
      runtime.paused.add(userId);
      // Internal node request: no user identity in context, so run as the migrating user.
      await runOwner(userId, () => app.sessions.atBoundary(async () => {})); // waits for any queued->starting admission already in progress
      app.http.closeUserStreams?.(userId);
      return json(200, { paused: true });
    }
    if (!runtime.paused.has(userId)) throw new AppError('源节点尚未暂停。', 409);
    if (pathname === '/internal/drain') {
      await app.media?.waitOwner?.(userId);
      await app.runtimes.waitSkills?.(userId);
      await app.usage.pending;
      const busy = (await app.data.pool.query(`SELECT EXISTS(SELECT 1 FROM agent_data.tasks t JOIN agent_data.conversations c ON c.instance_id=t.instance_id AND c.id=t.thread_id WHERE c.instance_id=$1 AND c.owner_id=$2 AND t.status IN ('starting','running','steering')) OR EXISTS(SELECT 1 FROM agent_data.knowledge_jobs j JOIN agent_data.knowledge_bases k ON k.instance_id=j.instance_id AND k.id=j.kb_id WHERE j.instance_id=$1 AND k.owner_id=$2 AND j.state='running') AS busy`, [app.data.scope.instanceId, userId])).rows[0].busy;
      // 多 Agent：同一用户每个 Agent 一个进程，任一占用都算忙；排空后全部回收。
      const entries = app.runtimes.pool.entriesOf(userId);
      if (busy || entries.some(entry => entry.refs) || runtime.inflight?.get(userId)) return json(200, { drained: false });
      for (const entry of entries) await app.runtimes.pool.remove(entry);
      await app.usage.pending;
      // Source creates an empty runtime mapping/tree if the user has never logged in.
      await runOwner(userId, async () => {
        const record = await new RuntimeStore(app.data.pool, app.data.scope.instanceId, app.config.root).ensure(userId);
        prepareTransferDirectories(app.config.root, record, transferKinds(app.runtimes?.agentHomes));
      });
      return json(200, { drained: true });
    }
    if (pathname === '/internal/copy') {
      return json(200, await exclusive(runtime.copies, userId, async () => {
      const record = await recordFor(userId), address = nodeAddress(runtime, operation.target_node);
      for (const kind of transferKinds(app.runtimes?.agentHomes)) {
        app.config.generation?.assert();
        const tar = exportTree(app.config.root, record, kind);
        try {
        const response = await fetch(new URL(`/internal/transfer?operationId=${operationId}&user=${userId}&kind=${kind}`, address), { method: 'PUT', headers: { ...nodeHeaders(runtime) }, body: tar.stream, duplex: 'half', redirect: 'error', signal: AbortSignal.timeout(30000) });
        await tar.done;
        if (!response.ok) throw new Error('目标节点拒绝用户目录。');
        await response.arrayBuffer();
        } catch (error) {
          // fetch may fail first when the exporter closes its stream; keep its diagnostic.
          await tar.stop(); await tar.done; throw error;
        } finally { await tar.stop(); }
      }
      await copyContent(app, runtime, userId, address, operationId);
      return { copied: true };
      }));
    }
  }
  async function executePromote(shardId) {
    return control.promote(shardId,row=>runtime.call(nodeAddress(runtime,row.node_id),'/internal/replication/sync',{shardId,epoch:row.epoch}));
  }
  async function executeMove(username, shardId) {
    coordination.assertController();
    const app = service.app;
    const user = await app.accounts.store.byUsername(username);
    if (!user) throw new AppError('用户不存在。', 404);
    const db = await control.pool.connect();
    try {
      // Session lock covers copying without holding a SQL transaction open for a long turn.
      const { rows } = await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,17)) AS locked', [user.id]);
      if (!rows[0].locked) throw new AppError('此用户正在迁移。', 409);
      try {
        return await moveUser({ userId: user.id, shardId, control, cache: runtime.cache,
          pause: (node, userId, operationId) => runtime.call(nodeAddress(runtime, node), '/internal/pause', { userId, operationId }),
          drain: async (node, userId, operationId) => {
            while (!(await runtime.call(nodeAddress(runtime, node), '/internal/drain', { userId, operationId })).drained) { coordination.assertController(); await delay(200); }
          },
          copy: (source, target, userId, operationId) => runtime.call(nodeAddress(runtime, source), '/internal/copy', { target, userId, operationId }),
          resume: (node, userId, operationId) => runtime.call(nodeAddress(runtime, node), '/internal/resume', { userId, operationId }),
        });
      } finally { await db.query('SELECT pg_advisory_unlock(hashtextextended($1,17))', [user.id]); }
    } finally { db.release(); }
  }
  return async (request, response) => {
    const json = (status, value) => { response.writeHead(status, { 'content-type':'application/json', 'cache-control':'no-store', 'x-content-type-options':'nosniff', ...(value.error?.code ? { 'x-cluster-error': value.error.code } : {}) }); response.end(JSON.stringify(value)); };
    try {
      assertAllowedOrigin(request.headers, service.app?.config || runtime.config);
      // /app/ 的点段不能被折叠成 /health 等公开接口；由静态文件路由统一拒绝。
      const pathname = request.url.startsWith('/app/') ? request.url.split(/[?#]/, 1)[0] : new URL(request.url, 'http://localhost').pathname;
      if (pathname === '/health') return json(200, { status: 'alive' });
      if (!service.isReady()) {
        // Placement precedes service creation. Expose only the startup reason here;
        // full cluster details still require the normal admin authentication below.
        if (['/ready', '/cluster'].includes(pathname) && control?.placementWaiting) {
          const rows = await control.rows().catch(() => { throw unavailable('节点未就绪或成员租约失效。'); });
          const waiting = control.placementWaiting(rows);
          if (waiting) return json(503, { status: 'not-ready', waiting, error: { code: 'SHARD_UNAVAILABLE', message: waiting } });
        }
        throw unavailable('节点未就绪或成员租约失效。');
      }
      if (pathname === '/ready') return service.app.http.handle(request, response);
      // 静态包与入口没有用户归属，所有节点都可提供；保留原始路径给节点检查越界。
      if (request.url.split(/[?#]/, 1)[0] === '/' || request.url.startsWith('/app/')) return service.app.http.handle(request, response);
      if (pathname === '/internal/content') {
        const caller = authenticateNode(request.headers, runtime.keyHashes, runtime.nodes);
        if (request.method !== 'PUT') throw new AppError('需要 PUT。', 405);
        const q = new URL(request.url, 'http://localhost').searchParams;
        const check = () => authorizeMove(service.app.data.pool, { operationId: q.get('operationId'), userId: q.get('user'), caller, receiver: runtime.nodeId, step: 'content' });
        await check();
        const userId = new URL(request.url, 'http://localhost').searchParams.get('user');
        return await exclusive(runtime.transfers, userId, () => receiveContent(service.app, request, json, async id => { await check(); await paused(id); }));
      }
      if (pathname.startsWith('/internal/')) return await internal(request, response, pathname, json);
      if (pathname === '/auth/login') return service.app.http.handle(request, response);
      const preview = request.method === 'GET' && pathname.startsWith('/preview/');
      if (preview) {
        await service.app.http.limits.request(null, clientAddress(request, service.app.config?.trustedProxies));
        request[rateChecked] = true;
      }
      const identity = preview
        ? { userId: verifyPreview(service.app.config.previewSecret, pathname.slice('/preview/'.length)).userId }
        : await service.app.accounts.authenticate(request.headers.authorization);
      if (!preview) runtime.rememberAuthorization?.(identity, request.headers.authorization);
      if (pathname === '/cluster' || pathname === '/cluster/move' || pathname === '/cluster/route' || pathname === '/cluster/promote') {
        if (identity.role !== 'admin') throw new AppError('需要 admin。', 403);
        if (pathname === '/cluster') { const status=await shardStatus(coordination,runtime.cache,service.app,runtime); const replication=await service.app.replication?.status(); return json(200,replication?{...status,waiting:replication.waiting,shards:replication.shards,replication:replication.replication,replicationStatus:replication}:status); }
        if (pathname === '/cluster/route') {
          if (request.method !== 'GET') throw new AppError('需要 GET。', 405);
          const username = new URL(request.url, 'http://localhost').searchParams.get('username');
          if (!username?.trim()) throw new AppError('需要 username。', 400);
          const user = await service.app.accounts.store.byUsername(username);
          if (!user) throw new AppError('用户不存在。', 404);
          const ids = new Set([runtime.nodeId, ...[...coordination.members.values()].map(member => member.nodeId), ...Object.values(runtime.cache.shards).map(s => s.primary).filter(Boolean)]);
          const nodes = await Promise.all([...ids].sort().map(async nodeId => {
            try { return nodeId === runtime.nodeId ? await runtime.routeStatus(user.id)
              : await runtime.call(nodeAddress(runtime, nodeId), '/internal/route', { userId: user.id }); }
            catch (error) { return { nodeId, error: { code: error.code || 'UNAVAILABLE', message: error.message } }; }
          }));
          return json(200, { username, userId: user.id, nodes });
        }
        if (request.method !== 'POST') throw new AppError('需要 POST。', 405);
        const body = await parse(request);
        if(pathname==='/cluster/promote') return json(200,coordination.isController()?await executePromote(body.shardId):await runtime.call(nodeAddress(runtime,(await coordination.observeControl())?.nodeId),'/internal/promote',{...body,authorization:request.headers.authorization}));
        const result = coordination.isController() ? await executeMove(body.username, body.shardId)
          : await runtime.call(nodeAddress(runtime, (await coordination.observeControl())?.nodeId), '/internal/move', { ...body, authorization: request.headers.authorization });
        return json(200, result);
      }
      if (pathname.startsWith('/auth/')) return service.app.http.handle(request, response);
      let bodyLimit;
      if (request.method === 'PUT' && pathname === '/workspace/files') {
        await service.app.http.limits.request(identity.userId, clientAddress(request, service.app.config?.trustedProxies));
        request[rateChecked] = true;
        try { bodyLimit = uploadBodyLimit(new URL(request.url, 'http://localhost').searchParams.get('path')); }
        catch (error) { throw new AppError(error.message, 400); }
      }
      if (request.method === 'PUT' && pathname === '/workspace/drafts') {
        await service.app.http.limits.request(identity.userId, clientAddress(request, service.app.config?.trustedProxies));
        request[rateChecked] = true; bodyLimit = 256 * 1024;
      }
      const body = ['GET','HEAD'].includes(request.method) ? undefined : await bufferBody(request, bodyLimit);
      const owner = await ownerForRequest(service.app, request, identity, body);
      const mapping = (await service.app.data.pool.query('SELECT 1 FROM agent_data.user_shards WHERE user_id=$1', [owner])).rows[0];
      if (!mapping) {
        if (coordination.isController()) await control.ensureUser(owner);
        else await runtime.call(nodeAddress(runtime, (await coordination.observeControl())?.nodeId), '/internal/ensure-user', { userId: owner });
      }
      const forwarded = request.headers['x-node-key'] !== undefined;
      if (forwarded) {
        authenticateNode(request.headers, runtime.keyHashes, runtime.nodes);
        if (request.headers['x-route-user'] !== owner) throw new AppError('转发用户不匹配。', 403);
        validateRoute(runtime.cache, owner, runtime.nodeId, request.headers['x-route-revision']);
      }
      const local = async () => {
        await runtime.admit(owner);
        const incoming = body === undefined ? request : Object.assign(Readable.from([body]), { url: request.url, method: request.method, headers: request.headers, socket: request.socket, [rateChecked]: request[rateChecked] });
        runtime.inflight ||= new Map(); runtime.inflight.set(owner, (runtime.inflight.get(owner) || 0) + 1);
        try { await withShardUser(owner, () => service.app.http.handle(incoming, response)); }
        finally { runtime.inflight.set(owner, runtime.inflight.get(owner) - 1); }
      };
      if (forwarded) return await local();
      const abort = new AbortController(); const close = () => abort.abort(); response.once('close', close);
      try {
        const result = await routedRequest({ cache: runtime.cache, userId: owner, nodeId: runtime.nodeId, members: coordination.members, local,
          remote: (address, route) => forwardHttp(request, address, route, owner, runtime, body, { signal: abort.signal }) });
        if (result) await streamResponse(result, response);
      } finally { response.off('close', close); }
    } catch (error) {
      if (!error.status || error.status >= 500) logFailure(error, service.app?.config?.generation || { nodeId: runtime.nodeId }, error, '', 'HTTP');
      if (!response.headersSent) json(error.status || 503, { error: { code: error.code || 'UNAVAILABLE', message: error.status ? error.message : '节点操作失败，请查看服务日志。' } });
      else response.destroy();
    }
  };
}
// Immutable auxiliary blobs/indexes must move too; only rows owned by this user select filenames.
export async function contentFiles(app, userId) {
  const rows = (await app.data.pool.query(`SELECT v.blob AS file,'blob' AS kind,v.revision AS digest FROM agent_data.resource_versions v JOIN agent_data.resources r ON r.instance_id=v.instance_id AND r.id=v.resource_id WHERE r.instance_id=$1 AND r.owner_id=$2
    UNION SELECT v.blob,'blob',v.revision FROM agent_data.wiki_versions v JOIN agent_data.knowledge_bases k ON k.instance_id=v.instance_id AND k.id=v.kb_id WHERE k.instance_id=$1 AND k.owner_id=$2
    UNION SELECT i.revision::text || '.json','index',i.manifest->>'bm25Hash' FROM agent_data.knowledge_indexes i JOIN agent_data.knowledge_bases k ON k.instance_id=i.instance_id AND k.id=i.kb_id WHERE k.instance_id=$1 AND k.owner_id=$2 AND i.state='ready'`, [app.data.scope.instanceId, userId])).rows;
  return rows;
}
function contentPath(root, kind, file) {
  if (!(kind === 'blob' ? /^[a-f0-9]{64}\.(txt|bin)$/ : /^[a-f0-9-]{36}\.json$/).test(file)) throw new Error('无效内容文件。');
  return path.join(root, kind === 'blob' ? '.data/files/objects' : '.data/knowledge/bm25', file);
}
export async function copyContent(app, runtime, userId, address, operationId, endpoint = '/internal/content', epoch = '', files) {
  for (const { file, kind } of files ?? await contentFiles(app, userId)) {
    const target = contentPath(app.config.root, kind, file), stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('不安全的内容文件。');
    const response = await fetch(new URL(`${endpoint}?operationId=${operationId}&user=${userId}&kind=${kind}&file=${file}&epoch=${epoch}`, address), { method:'PUT', headers: { ...nodeHeaders(runtime) }, body:fs.createReadStream(target), duplex:'half', redirect:'error', signal:AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('内容文件迁移失败。'); await response.arrayBuffer();
  }
}
export async function receiveContent(app, req, json, paused, { stageOnly = false } = {}) {
  const q = new URL(req.url, 'http://localhost').searchParams;
  await paused(q.get('user'));
  const entry = (await contentFiles(app, q.get('user'))).find(r => r.file === q.get('file') && r.kind === q.get('kind'));
  if (!entry) throw new AppError('未授权的用户内容。',403);
  const target = contentPath(app.config.root,q.get('kind'),q.get('file'));
  const limit = transferLimit();
  assertTransferSpace(path.dirname(target), limit);
  fs.mkdirSync(path.dirname(target), { recursive:true, mode:0o700 });
  const temp = target + '.moving-' + q.get('operationId');
  let staged = false;
  const hash = createHash('sha256');
  try {
    await pipeline(req, limitTransfer(limit), new Transform({ transform(chunk, encoding, callback) { hash.update(chunk); callback(null, chunk); } }), fs.createWriteStream(temp, { flags:'wx',mode:0o600 }));
    if (hash.digest('hex') !== entry.digest) throw new Error('迁移内容校验失败。');
    app.config.generation?.assert(); await paused(q.get('user'));
    if (stageOnly) { staged = true; return { stage:temp,target,kind:q.get('kind'),file:q.get('file') }; }
    fs.renameSync(temp,target);
  }
  finally { if (!staged) fs.rmSync(temp,{force:true}); }
  return json(200,{ copied:true });
}
