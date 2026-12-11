import { uploadInfo } from "../../../shared/uploads.mjs";
import { UPLOADS_DIR, DRAFTS_DIR, ARTIFACT_ROOTS } from "../../../shared/workspace.mjs";
import { scopedPath } from "../data/paths.mjs";
import { agentUiRoute, AGENT_UI } from './agent-ui.mjs';
import { createPreview, verifyPreview, previewPath, previewHash, previewHeaders, previewMissing } from './previews.mjs';
import { assertAllowedOrigin } from "../config/origins.mjs";
import { logFailure } from '../data/diagnostics.mjs';
import { shardUser } from '../sharding/fence.mjs';
import { hubRoute } from '../hub/routes.mjs';
import { RequestLimits, rateChecked, createReadiness, revision, clientAddress } from "../deployment/index.mjs";
import { createServer } from "node:http";
import { runIdentity } from "../accounts/context.mjs";
import { AppError } from "../../../shared/errors.mjs";
import { SESSION_EVENT_TYPES } from "../../../shared/session-events.mjs";

const BODY_LIMIT = 512 * 1024;
async function readBody(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] || "")) throw new AppError("请求需要 application/json。", 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new AppError("请求内容过大。", 413);
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  }
  catch { throw new AppError("JSON 格式不正确。"); }
}

// HTTP 是客户端的入口；业务逻辑全部交给 sessions / messages 模块。
// agentRegistry：多 Agent 时按 ?agent=、会话记录或默认 Agent 选择本次请求的运行环境；单 Agent 行为不变。
const THREAD_BODY_ROUTES = new Set(['POST /sessions/resume', 'POST /messages', 'POST /tasks/confirm', 'POST /tasks/revise', 'POST /tasks/retry', 'POST /tasks/cancel', 'POST /queue/continue', 'POST /memory/contribution']);
export function createHttpService({ config, uiAgent = config.agent, agentRegistry = null, accounts, sessions, messages, flows = null, hub, redact, tools, memory, data, resources, gate, knowledge, files, permissionHub, usage = sessions.usage, readiness, log = console.error }) {
  const limits = new RequestLimits({ ...config.deployment, client: data?.queue?.commands, namespace: data?.scope?.instanceId });
  const ready = readiness || createReadiness({ config, data, messages, tools });
  const version = revision(config.root);
  const streams = new Set();
  // 同一个事件推给多个 SSE 连接时，只序列化、脱敏一次。
  const encoded = new WeakMap();
  // 请求选定的 Agent 必须在注册表里、Hub 允许当前用户使用，并开放对话出口。
  const selectAgent = id => {
    const entry = typeof id === 'string' ? agentRegistry.get(id) : undefined;
    if (!entry) throw new AppError('资源不存在。', 404, 'AGENT_NOT_FOUND');
    permissionHub?.checkResource('agent', id, 'use');
    if (!entry.exits.chat) throw new AppError(`Agent ${id} 不开放对话出口，只能通过协作流程或委派使用。`, 403, 'AGENT_CHAT_CLOSED');
    return id;
  };
  const listAgents = () => agentRegistry.list().filter(entry => {
    if (!entry.exits.chat) return false;
    try { permissionHub?.checkResource('agent', entry.id, 'use'); return true; } catch { return false; }
  }).map(({ id, definition }) => {
    const { name, description, starters, ui } = definition.definition.agent;
    // 只有 uiAgent（默认 Agent）的自带前端由节点在 /app/ 提供；其他 Agent 用通用对话页。
    return { id, ...(name ? { name } : {}), ...(description !== undefined ? { description } : {}), identity: definition.identity || null,
      ...(starters !== undefined ? { starters } : {}), isDefault: definition === agentRegistry.defaultAgent,
      ui: ui && definition === uiAgent ? AGENT_UI : null };
  });
  // 上传、草稿与产物根按本次请求的 Agent 换算（非默认 Agent 带 agents/<id>/ 前缀）。
  const scoped = relative => scopedPath(config.agent?.pathPrefix, relative);
  const artifactRoots = () => ARTIFACT_ROOTS.map(scoped);
  const encode = event => {
    let text = encoded.get(event);
    if (text === undefined) encoded.set(event, text = redact(event));
    return text;
  };
  const handle = async (request, response) => {
    const json = (status, data) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      response.end(redact(data));
    };
    try {
      const pathname = new URL(request.url, "http://127.0.0.1").pathname;
      assertAllowedOrigin(request.headers, config);
      // 公开入口属于部署包，不能读取需要用户运行时上下文的 Agent 代理。
      if (agentUiRoute(request, response, uiAgent, { list: Boolean(agentRegistry?.isMulti) })) return;
      if (request.method === 'GET' && pathname === '/health') return json(200, { status: 'alive', version });
      if (request.method === 'GET' && pathname === '/ready') {
        const result = await ready();
        const replication = await config.sharding?.replication?.status();
        if (replication?.waiting) { result.status = 'not-ready'; result.waiting = replication.waiting; }
        if (replication?.replication) result.replication = replication.replication;
        if (replication?.shards.some(s => s.replica_lagging)) result.degraded = { replica_lagging: replication.shards.filter(s => s.replica_lagging).map(s => s.shardId) };
        return json(result.status === 'ready' ? 200 : 503, result);
      }
      config.generation?.assert();
      const source = clientAddress(request, config.trustedProxies);
      if (request.method === 'POST' && pathname === '/auth/login') {
        await limits.request(null, source);
        const result = await accounts.login(await readBody(request), source, request.headers.origin ? "Web" : "CLI");
        // 令牌只交付给登录者；不要把认证响应交给日志脱敏器或日志输出。
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(JSON.stringify(result));
        return;
      }
      const preview = request.method === 'GET' && pathname.startsWith('/preview/');
      let claim;
      if (preview) {
        if (!request[rateChecked]) await limits.request(null, source);
        claim = verifyPreview(config.previewSecret, pathname.slice('/preview/'.length));
      }
      let identity;
      try { identity = preview ? { userId: claim.userId } : await accounts.authenticate(request.headers.authorization); }
      catch (error) { await limits.request(null, source); throw error; }
      if (!preview && !request[rateChecked]) await limits.request(identity.userId, source);
      // 请求体只能读一次；多 Agent 选运行环境时可能先读出会话 id，路由处理复用同一结果。
      let parsed;
      const readJson = () => parsed ||= readBody(request);
      const dispatch = async () => {
      const url = new URL(request.url, "http://127.0.0.1");
      const route = `${request.method} ${url.pathname}`;
      if (permissionHub && (pathname.startsWith('/hub') || pathname === '/me/plan')) {
        const result = await hubRoute(permissionHub, request.method, pathname, readJson);
        return json(result.status, result.body);
      }
      if (route === 'GET /auth/me') return json(200, { user: identity.user });
      if (route === 'GET /agents' && agentRegistry) return json(200, { agents: listAgents() });
      if (pathname === '/runs' || pathname.startsWith('/runs/')) {
        if (!flows) throw new AppError('当前部署没有启用协作流程。', 404);
        if (url.search) throw new AppError('运行接口不接受查询参数。', 400);
        if (route === 'POST /runs') return json(201, { run: await flows.create(await readJson()) });
        if (route === 'GET /runs') return json(200, await flows.list());
        const parts = pathname.split('/').slice(2);
        if (parts.length === 1 && request.method === 'GET') return json(200, await flows.get(parts[0]));
        if (parts.length === 2 && parts[1] === 'steps' && request.method === 'GET') return json(200, await flows.steps(parts[0]));
        if (parts.length === 4 && parts[1] === 'steps' && request.method === 'GET') return json(200, await flows.step(parts[0], parts[2], parts[3]));
        if (parts.length === 6 && parts[1] === 'steps' && parts[4] === 'artifacts' && request.method === 'GET')
          return json(200, await flows.staged(parts[0], parts[2], parts[3], parts[5]));
        if (parts.length === 2 && parts[1] === 'decisions' && request.method === 'POST') return json(200, await flows.decision(parts[0], await readJson()));
        if (parts.length === 2 && parts[1] === 'cancel' && request.method === 'POST') return json(200, await flows.cancel(parts[0], await readJson()));
        throw new AppError('接口不存在。', 404);
      }
      if (route === 'POST /auth/logout') { await accounts.logout(identity); return json(200, { loggedOut: true }); }
      if (route === 'GET /admin/readiness') {
        if (identity.role !== 'admin') throw new AppError('只有管理员可以查看生产就绪清单。', 403);
        return json(200, await config.productionReadiness());
      }
      if (route === 'GET /workbench') {
        const definition = config.agent?.definition?.agent;
        const workflows = (config.agent?.workflows?.list() || []).filter(item => item.access !== 'admin' || identity.role === 'admin');
        const workflowActivity = workflows.some(item => item.interactive || item.single) ? await messages.workflowActivity(workflows) : null;
        const visibleKnowledge = knowledge ? await knowledge.list() : [];
        const roots = files ? artifactRoots().filter(root => {
          if (!gate) return config.agent?.sources?.some(source => source.actions.includes('read') && (source.locator === root || source.locator.startsWith(root + '/')));
          try { gate.check('list', { path: root }); return true; }
          catch (error) { if (error.status === 403) return false; throw error; }
        }) : [];
        const catalog = config.launch.router?.catalog(), id = catalog?.defaults.chat || config.launch.model;
        let imageInput = (config.registry?.models[id]?.inputs || []).includes('image');
        if (config.launch.router) {
          try { config.launch.router.resolve({ needs: { image: true } }); imageInput = true; }
          catch { imageInput = false; }
        }
        const model = catalog?.models.chat.find(model => model.id === id);
        const nativeModel = config.launch.catalog?.models.find(model => model.slug === id);
        const defaultModel = id ? { id, displayName: nativeModel?.display_name || config.registry?.models[id]?.displayName || id,
          image: model?.image ?? nativeModel?.input_modalities.includes('image') ?? false,
          webSearch: (catalog?.webSearch || config.launch.webSearch) === 'live' } : null;
        return json(200, { agent: definition ? { id: definition.id, ...(definition.name ? { name: definition.name } : {}), version: definition.version,
          ...(definition.description !== undefined ? { description: definition.description } : {}),
          ...(definition.starters !== undefined ? { starters: definition.starters } : {}),
          skills: permissionHub ? permissionHub.visible().filter(r => r.type === 'skill') : definition.skills, tools: permissionHub ? { allow: tools.snapshot().tools.map(t => t.name) } : definition.tools, memory: definition.memory,
          outputs: definition.outputs, knowledge: visibleKnowledge.map(kb => ({ kbId: kb.kbId, mode: kb.desiredMode, actions: kb.actions })), workflows } : null,
          ...(workflowActivity ? { workflowActivity } : {}),
          defaultModel, imageInput, viewer: { username: identity.user.username, admin: identity.role === 'admin' },
          queueBackend: messages.backend, capabilities: { workspace: Boolean(files), knowledge: Boolean(knowledge), artifactRoots: roots },
          paths: { uploads: scoped(UPLOADS_DIR), drafts: scoped(DRAFTS_DIR) },
          storage: { business: 'PostgreSQL', wakeup: 'Redis', content: 'workspace + immutable blobs', history: 'Codex native' } });
      }
      if (preview) {
        if (!files) throw previewMissing();
        const { content } = await files.read_preview({ path: previewPath(claim.path, artifactRoots()) });
        if (previewHash(content) !== claim.sha256) throw new AppError('文件已变化，请刷新预览。', 410);
        response.writeHead(200, previewHeaders(claim.path)); response.end(content); return;
      }
      if (route === 'POST /previews') {
        const body = await readJson();
        if (!files || Object.keys(body).join(',') !== 'path') throw previewMissing();
        let output;
        try { output = await files.read_preview({ path: previewPath(body.path, artifactRoots()) }); } catch { throw previewMissing(); }
        return json(200, createPreview(config.previewSecret, identity.userId, body.path, output.content, undefined,
          { roots: artifactRoots(), agentId: agentRegistry?.isMulti ? config.agent.definition.agent.id : null }));
      }
      if (route === 'PUT /workspace/drafts' && files) {
        const name = url.searchParams.get('name');
        if (typeof name !== 'string' || !/^[a-z0-9-]{1,64}\.(json|md)$/.test(name)) throw new AppError('草稿名称无效，请使用小写字母、数字或连字符，并带 .json 或 .md 扩展名。', 400);
        const type = name.endsWith('.json') ? 'application/json' : 'text/markdown';
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) throw new AppError(`Content-Type 必须为 ${type}。`, 415);
        gate?.check('draft', { path: `${scoped(DRAFTS_DIR)}/${name}` });
        const chunks = []; let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 256 * 1024) throw new AppError('草稿不能超过 256 KiB。', 413);
          chunks.push(chunk);
        }
        return json(200, await files.write_draft({ name, content: Buffer.concat(chunks) }));
      }
      if (route === 'GET /workspace/drafts' && files) return json(200, await files.read_draft({ name: url.searchParams.get('name') }));
      if (route === 'PUT /workspace/files' && files) {
        const locator = url.searchParams.get('path');
        let info;
        try { info = uploadInfo(locator, scoped(UPLOADS_DIR)); } catch (error) { throw new AppError(error.message, 400); }
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== info.contentType)
          throw new AppError(`Content-Type 必须为 ${info.contentType}，与扩展名一致。`, 415);
        gate?.check('upload', { path: locator });
        const chunks = []; let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > info.limit) throw new AppError(info.image ? '图片不能超过 5 MiB。' : '文本不能超过 256 KiB。', 413);
          chunks.push(chunk);
        }
        return json(201, await files.write_upload({ path: locator, content: Buffer.concat(chunks) }));
      }
      if (route === 'GET /workspace' && files) return json(200, await files.list_files({ path: url.searchParams.get('path') || '' }));
      if (route === 'GET /workspace/read' && files) return json(200, await files.read_file({ path: url.searchParams.get('path'), max_chars: 262144 }));
      if (route === 'GET /knowledge/pages' && knowledge) return json(200, await knowledge.pages(url.searchParams.get('kbId')));
      if (route === 'POST /knowledge/source' && knowledge) return json(201, await knowledge.importSource(await readJson()));

      if (route === 'POST /knowledge' && knowledge) return json(201, await knowledge.create(await readJson()));
      if (request.method === 'DELETE' && /^\/knowledge\/[^/]+$/.test(pathname) && knowledge) return json(200, await knowledge.delete(decodeURIComponent(pathname.slice('/knowledge/'.length))));
      if (route === 'GET /knowledge' && knowledge) return json(200, { knowledge: await knowledge.list() });
      if (route === 'GET /knowledge/read' && knowledge) return json(200, await knowledge.read({ kbId: url.searchParams.get('kbId'), slug: url.searchParams.get('slug') }));
      if (route === 'POST /knowledge/search' && knowledge) return json(200, await knowledge.search(await readJson()));
      if (route === 'POST /knowledge/index' && knowledge) {
        const body = await readJson();
        if (Object.keys(body).join(',') !== 'kbId') throw new AppError('只接受 kbId。');
        return json(202, await knowledge.enqueueIndex(body.kbId));
      }
      if (route === 'GET /knowledge/job' && knowledge) return json(200, await knowledge.job(url.searchParams.get('id')));
      if (route === 'GET /resources/read'  && resources) return json(200, await resources.readById(url.searchParams.get('id')));
      if (route === 'GET /preferences' && data?.repository) return json(200, { preferences: await data.repository.preferences(), injectedIntoContext: false });
      if (route === 'POST /preferences' && data?.repository) {
        const body = await readJson();
        await data.repository.setPreference(body.key, body.value); return json(200, { saved: true, injectedIntoContext: false });
      }
      if (route === "GET /models") return json(200, config.launch.router?.catalog() || {
        models: {}, scenes: {}, defaults: { chat: config.launch.model || null }, webSearch: config.launch.webSearch || "disabled"
      });
      if (route === "GET /usage") return json(200, await usage.summary(url.searchParams.get("period") || "today"));
      if (route === "GET /memory") return json(200, await memory.snapshot());
      if (route === "GET /memory/summary") return json(200, await memory.summary());
      if (route === "POST /memory/contribution") {
        const body = await readJson();
        if (Object.keys(body).some(key => !["threadId", "enabled"].includes(key))) throw new AppError("记忆参与设置只接受 threadId 和 enabled。");
        return json(200, await memory.contribute(body.threadId, body.enabled));
      }
      if (route === "GET /tools") return json(200, tools.snapshot());
      if (route === "GET /sessions") return json(200, { sessions: await sessions.list(url.searchParams.get("q") || "") });
      if (route === "POST /sessions") {
        const body = await readJson();
        if (Object.keys(body).some(key => key !== 'agent')) throw new AppError('只接受 agent。', 400);
        if (permissionHub && body.agent) permissionHub.checkResource('agent', body.agent, 'use');
        return json(201, await sessions.create());
      }
      if (route === "POST /sessions/resume") {
        const body = await readJson();
        const session = await sessions.ensure(body.threadId);
        const missing = await data?.jobs?.missing?.(body.threadId) || [];
        return json(200, { ...session, ...(missing.length ? { warnings: missing.map(t => ({ taskId: t.id, message: t.error })) } : {}) });
      }
      if (route === "GET /state") {
        const id = url.searchParams.get("threadId");
        await sessions.ensure(id);
        return json(200, { session: sessions.snapshot(id), queue: await messages.snapshot(id) });
      }
      if (route === "POST /messages") return json(202, await messages.submit(await readJson()));
      if (route === "POST /tasks/confirm") return json(200, await messages.confirm(await readJson()));
      if (route === "POST /tasks/feedback") return json(200, await messages.feedback(await readJson()));
      if (route === "POST /tasks/revise") return json(200, await messages.revise(await readJson()));
      if (route === "POST /tasks/retry") return json(200, await messages.retry(await readJson()));
      if (route === "POST /tasks/cancel") return json(200, await messages.cancel(await readJson()));
      if (route === "POST /queue/continue") {
        const body = await readJson();
        return json(200, await messages.continue(body.threadId));
      }
      if (route === "GET /events") {
        const release = limits.acquireSse();
        response.once('close', release);
        const id = url.searchParams.get("threadId");
        await sessions.ensure(id);
        if (response.destroyed) return;
        const buffered = [];
        let ready = false;
        let heartbeat;
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform",
          connection: "keep-alive", "x-accel-buffering": "no"
        });
        response.flushHeaders();
        response.shardUserId = identity.userId;
        streams.add(response);
        // 带编号的帧会更新客户端的 Last-Event-ID；不带编号的帧不影响断点。
        const write = (event, sequence) => {
          if (response.destroyed) return;
          if (response.writableLength > 1024 * 1024) { response.destroy(); return; }
          response.write(`${sequence != null ? `id: ${hub.eventId(sequence)}\n` : ""}data: ${encode(event)}\n\n`);
        };
        const listener = event => { if (event.ownerId === identity.userId && (!event.threadId || event.threadId === id)) {
          if (ready) write(event, event.sequence);
          else if (buffered.length < 1000) buffered.push(event);
          else response.destroy();
        } };
        hub.on("event", listener);
        response.once('close', () => { clearInterval(heartbeat); hub.off('event', listener); streams.delete(response); });
        // 断线重连且缓冲还覆盖得到：只补发错过的事件；否则从快照开始。
        const missed = hub.since(request.headers["last-event-id"], id, identity.userId);
        if (missed) for (const event of missed) write(event, event.sequence);
        else {
          const queue = await messages.snapshot(id);
          write({ ownerId: identity.userId, type: "snapshot", threadId: id, protocol: 2, data: { session: sessions.snapshot(id), queue } }, hub.sequence);
          // 等待队列快照期间缓冲的会话事件已包含在会话快照里；其余事件照常补发，但不带编号，避免断点倒退。
          for (const event of buffered) if (!SESSION_EVENT_TYPES.has(event.type)) write(event, null);
        }
        ready = true;
        if (!response.destroyed) heartbeat = setInterval(() => { if (!response.destroyed) response.write(": heartbeat\n\n"); }, 15000);
        return;
      }
      throw new AppError("接口不存在。", 404);
      };
      // Agent 列表只读注册表与 Hub 授权，不占用运行环境。
      const leaseFree = pathname.startsWith('/auth/') || pathname.startsWith('/hub') || pathname === '/me/plan' || pathname === '/agents' || pathname === '/runs' || pathname.startsWith('/runs/');
      const requestUrl = new URL(request.url, "http://127.0.0.1"), requestRoute = `${request.method} ${pathname}`;
      // 多 Agent：带会话的请求只按会话记录取 Agent，并在拉起进程前复查 Hub（套餐收回后返回 404）；
      // 其他请求按 ?agent= 或 POST /sessions 的 agent，缺省为默认 Agent。
      const lease = async operation => {
        // 预览凭证里签了签发时的 Agent，按它取运行环境；单 Agent 的凭证没有这个字段。
        if (preview) return sessions.rpc.withAgent(identity.userId, claim.agentId == null ? null : selectAgent(claim.agentId), operation);
        const thread = ['GET /state', 'GET /events'].includes(requestRoute) ? requestUrl.searchParams.get('threadId')
          : THREAD_BODY_ROUTES.has(requestRoute) ? (await readJson().catch(() => null))?.threadId : undefined;
        if (typeof thread === 'string' && thread) {
          const agentId = await sessions.rpc.agentOf(thread);
          permissionHub?.checkResource('agent', agentId, 'use');
          return sessions.rpc.withAgent(identity.userId, agentId, operation);
        }
        const requested = requestUrl.searchParams.get('agent') ?? (requestRoute === 'POST /sessions' ? (await readJson().catch(() => null))?.agent : undefined);
        return sessions.rpc.withAgent(identity.userId, requested != null ? selectAgent(requested) : null, operation);
      };
      return await runIdentity(identity, () => {
        const operation = () => gate && !leaseFree ? gate.run(gate.user(), dispatch) : dispatch();
        const resourceOnly = config.sharding && (['/knowledge/search', '/knowledge/read', '/knowledge/pages', '/resources/read'].includes(pathname) ||
          (shardUser() && shardUser() !== identity.userId));
        const dispatchUser = () => {
          if (resourceOnly && gate?.forResource) return gate.forResource(operation);
          if (sessions.rpc?.pool && !leaseFree)
            return sessions.rpc.multi && agentRegistry ? lease(operation) : sessions.rpc.pool.withOwner(identity.userId, operation);
          return operation();
        };
        const work = () => permissionHub ? permissionHub.withUser(identity.userId, dispatchUser) : dispatchUser();
        return Promise.resolve().then(work).catch(error => {
          if (preview && error.status !== 410) throw previewMissing();
          if (!error.status || error.status >= 500) logFailure(error, { ...config.generation, log }, error, '', 'HTTP');
          throw error;
        });
      });
    } catch (error) {
      if (request.method === 'GET' && request.url.startsWith('/preview/') && ![410, 429, 403].includes(error.status)) error = previewMissing();
      if ((!error.status || error.status >= 500) && !error.databaseDiagnostic) logFailure(error, { ...config.generation, log }, error, '', 'HTTP');
      if (error.retryAfter) response.setHeader("Retry-After", String(error.retryAfter));
      // 仅放行契约指定的固定 404 文案，不暴露其他资源的存在性或内部错误。
      const publicMissing = (request.method === 'GET' && request.url.split('?')[0] === '/workspace/drafts' && error.message === '草稿不存在。')
        || (request.method === 'POST' && request.url === '/tasks/cancel' && ['任务不存在或不允许接管结束', '任务不存在或不允许接管结束。'].includes(error.message));
      if (!response.headersSent) json(error.status || 500, { error: { message: error.status === 404 && !publicMissing ? "资源不存在。" : error.status ? error.message : "服务暂时不可用。", code: error.code || "SERVER_ERROR", ...(error.code === "WORKFLOW_OCCUPIED" && error.occupant ? { occupant: error.occupant } : {}) } });
      else response.end();
    }
  };
  const server = createServer((request, response) => {
    const work = () => handle(request, response);
    void work().catch(() => response.destroy());
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return {
    server, handle, limits,
    closeUserStreams(userId) { for (const stream of streams) if (stream.shardUserId === userId) stream.end(); },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => { server.off("error", reject); resolve(); });
      });
      // 监听全部网卡（容器里）时本机地址同样可达；连接信息统一写 127.0.0.1，工作台只认这个。
      return `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${server.address().port}`;
    },
    async close() {
      for (const stream of streams) stream.end();
      if (!server.listening) return;
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    }
  };
}
