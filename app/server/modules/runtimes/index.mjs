import { withShardUser } from '../sharding/fence.mjs';
import { skillSignature } from '../hub/skills.mjs';
import { modelContract } from '../agents/contracts.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { userFileOperation } from './user-files.mjs';
import { RuntimePool } from './pool.mjs';
import { RuntimeRouter, assertToolOwner } from './router.mjs';
import { RuntimeStore } from './store.mjs';
import { isolationMode, prepareDirectories, prepareAgentDirectories } from './directories.mjs';
import { currentIdentity, runOwner } from '../accounts/context.mjs';
import { prepareRun, finishRun } from '../codex/runtime.mjs';
import { prepareCodexConfig } from '../codex/config.mjs';
import { installSkills, verifySkills } from '../codex/skills.mjs';
import { CodexConnection } from '../codex/connection.mjs';
import { MemoryService } from '../memory/index.mjs';
import { RunMaintenance } from '../maintenance/index.mjs';

// registry 只在多 Agent 时传入：运行环境按"用户 × Agent"创建；单 Agent 部署 agentId 一律为 null，路径与键与旧版相同。
export function createRuntimes({ config, data, agent, registry = null, tools, cli, redact, log, permissionHub, isolated = isolationMode({ log }), store = data.runtimeStore || new RuntimeStore(data.pool, data.scope.instanceId, config.root), connection = options => new CodexConnection(options) }) {
  let sessions, messages, router;
  store.sharding = config.sharding;
  const multi = Boolean(registry?.isMulti), homeAgent = multi ? registry.defaultAgent.definition.agent.id : null;
  const definitionOf = agentId => agentId == null ? agent : registry.get(agentId).definition;
  // 默认 Agent（家园主人）沿用原来的用户目录；其他 Agent 用 agents/<id>/ 下各自的家园（M1/M2）。
  const homePaths = (record, agentId) => agentId == null || agentId === homeAgent
    ? prepareDirectories(config.root, record, { isolated, workspace: agent.workspacePath })
    : prepareAgentDirectories(config.root, record, agentId, { isolated, workspace: agent.workspacePath });
  const ownSession = (session, owner, agentId) => session.ownerId === owner && (agentId == null || session.agentId === agentId);
  const skillContents = selected => selected.map(skill => ({ ...skill, contents: skill.contents || (skill.source
    ? Object.fromEntries(skill.files.map(name => [name, fs.readFileSync(path.join(skill.source, name)).toString('base64')])) : undefined) }));
  // 单 Agent 沿用 Hub 自带的系统 Skill 来源；多 Agent 按所选 Agent 的白名单。
  const systemSkills = agentId => agentId == null ? undefined : definitionOf(agentId).skills;
  const toolRegistry = agentId => agentId == null ? tools.registry : tools.registryFor(agentId);
  const skillSync = new Map();
  const serialSkills = (owner, operation) => {
    const next = (skillSync.get(owner) || Promise.resolve()).catch(() => {}).then(operation);
    skillSync.set(owner, next);
    next.finally(() => { if (skillSync.get(owner) === next) skillSync.delete(owner); }).catch(() => {});
    return next;
  };
  const pool = new RuntimePool({
    log,
    shouldRestart: async (owner, value, agentId) => {
      if (!permissionHub || [...(sessions?.sessions.values() || [])].some(s => ownSession(s, owner, agentId) && s.activeTurnId)) return false;
      return skillSignature(await permissionHub.allowedSkills(owner, systemSkills(agentId))) !== value.skillSignature || await permissionHub.nativeSearch(owner) !== value.nativeSearch;
    },
    assertEnabled: async owner => { config.generation?.assert(); config.sharding?.assertPrimary(owner); return store.assertEnabled(owner); },
    isBusy: async (owner, agentId) => {
      if ([...(sessions?.sessions.values() || [])].some(session => ownSession(session, owner, agentId) && session.activeTurnId)) return true;
      return runOwner(owner, async () => {
        const active = (await data.jobs.list(null, { history: false })).filter(job => ['queued', 'starting', 'running', 'steering'].includes(job.status));
        if (agentId == null) return active.length > 0;
        for (const job of active) if (await router.agentOf(job.threadId) === agentId) return true;
        return false;
      });
    },
    onLost: (owner, error, agentId) => messages?.failOwner(owner, error, agentId ?? undefined),
    onRemoved: (owner, agentId) => sessions?.invalidateOwner(owner, agentId ?? undefined),
    create: async (owner, signal, agentId = null) => serialSkills(owner, async () => {
      config.generation?.assert();
      const base = definitionOf(agentId);
      const record = await store.ensure(owner);
      if (isolated) await store.migrateLegacy(record, { isolated, workspace: agent.workspacePath });
      signal.throwIfAborted();
      const paths = homePaths(record, agentId);
      // 文件工具、资源登记与验收以用户工作区为根；非默认 Agent 的 Codex cwd 是它自己的家园。
      const filesDir = agentId == null || agentId === homeAgent ? paths.workspaceDir : prepareDirectories(config.root, record, { isolated, workspace: agent.workspacePath }).workspaceDir;
      const launch = { ...config.launch, args: [...config.launch.args], env: { ...config.launch.env } };
      // 模型目录里的说明模板是每个 Agent 的角色；多 Agent 时复制后再写，不改共享配置。
      if (multi && launch.catalog) launch.catalog = { ...launch.catalog, models: launch.catalog.models.map(model => ({ ...model, model_messages: { instructions_template: base.instructions } })) };
      const memory = agentId == null ? config.memory : base.memory;
      const nativeSearch = permissionHub ? await permissionHub.nativeSearch(owner) : true;
      if (!nativeSearch) { launch.args = launch.args.map(arg => arg.startsWith('web_search=') ? 'web_search="disabled"' : arg); launch.webSearch = 'disabled'; }
      const selectedSkills = permissionHub ? await permissionHub.allowedSkills(owner, systemSkills(agentId)) : base.skills;
      let runtime, installed;
      if (isolated) {
        // 只把必要配置和服务自有 Skill 内容交给用户辅助；不传服务环境或数据库密钥。
        const prepared = await userFileOperation(record.uid, 'prepare', {
          config: { root: config.root, codexHome: paths.codexHome, memory,
            launch: { args: launch.args, catalog: launch.catalog, env: {} } },
          paths, instructions: base.instructions, servicePid: process.pid, mcp: tools.configuration(),
          skills: skillContents(selectedSkills),
        });
        runtime = prepared.runtime; installed = new Map(prepared.installed);
        launch.env = { ...launch.env, ...prepared.env };
      } else runtime = await prepareRun(launch, config.root, { ...paths, instructions: base.instructions });
      Object.assign(runtime, { ownerId: owner, uid: record.uid, gid: record.uid, isolated, filesDir });
      // 所有可变 Skill 状态、原生路径和记忆核验结果属于这个运行环境。
      const userAgent = Object.create(base);
      userAgent.skills = selectedSkills; userAgent.routeId = agentId;
      userAgent.assertCurrent = () => base.assertCurrent();
      userAgent.permissionHub = permissionHub;
      userAgent.installedSkills = installed; userAgent.runtime = runtime;
      userAgent.modelPolicy = modelContract(launch);
      const userConfig = { ...config, launch, memory, codexHome: paths.codexHome, runtimeUid: isolated ? record.uid : process.getuid?.(), runtimeIsolated: isolated, agent: userAgent };
      const rpc = connection({ launch, runtime, redact, cli, log });
      const memoryService = new MemoryService({ rpc, config: userConfig, sessions, redact });
      const maintenance = new RunMaintenance({ root: config.root, runtime, sessions, runsDir: paths.runsDir, log });
      let closed;
      const value = { rpc, runtime, agent: userAgent, agentId, memory: memoryService, maintenance, nativeSearch, skillSignature: skillSignature(selectedSkills),
        close: () => closed ||= (async () => { await rpc.close(); await maintenance.close(); await finishRun(runtime.runDir, process.pid, runtime); })() };
      // 启动中 abort/核验失败也必须走同一关闭期限，不能因 close 挂起永占名额。
      const close = () => pool.closeValue(value);
      const abort = () => { void close().catch(error => pool.emit('error', error)); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        if (!isolated) {
          prepareCodexConfig(userConfig, tools.configuration());
          installSkills(userAgent, paths.codexHome);
        }
        signal.throwIfAborted();
        await rpc.open();
        signal.throwIfAborted();
        const verify = async () => {
          const skills = await verifySkills(rpc, userAgent, runtime.workspaceDir);
          await tools.verify(toolRegistry(agentId), undefined, rpc);
          await memoryService.verify();
          await userAgent.activate(toolRegistry(agentId).compatibilityVersion, skills);
        };
        if (tools.serial) await tools.serial(verify); else await verify();
        await store.assertEnabled(owner);
        signal.throwIfAborted();
        rpc.toolHandler = async (params, context) => {
          signal.throwIfAborted();
          config.generation?.assert();
          await store.assertEnabled(owner);
          return runOwner(owner, async () => {
            const permissionContext = tools.gate?.forTurn(params.threadId, params.turnId);
            const task = permissionContext && await data.jobs.get(permissionContext.taskId);
            assertToolOwner(owner, task, sessions.sessions.get(params.threadId), agentId);
            if (sessions.getTurn(params.threadId, params.turnId)?.status !== 'inProgress') throw new Error('工具请求不属于执行中轮次。');
            return pool.withRuntime(owner, agentId, () => toolRegistry(agentId).call(params, { ...context, permissionContext }));
          });
        };
        router.attach(value, owner, agentId);
        // 原生历史 cwd 已是稳定用户目录；按用户清理运行日志，不触碰原生历史。
        await maintenance.start();
        signal.throwIfAborted();
        return value;
      } catch (error) { await close(); throw error; }
    }),
  });
  router = new RuntimeRouter(pool, { isolated, defaultAgentId: homeAgent });
  router.generation = config.generation;
  return {
    pool, rpc: router, store,
    // 有独立家园的 Agent（非默认）；集群迁移与副本按它们逐个传输 CODEX_HOME。
    agentHomes: multi ? registry.list().map(entry => entry.id).filter(id => id !== homeAgent) : [],
    async waitSkills(owner) { await skillSync.get(owner); },
    async syncSkills(owners) {
      for (const owner of new Set(owners)) if (!config.sharding || await config.sharding.canDispatch(owner)) await withShardUser(owner, () => serialSkills(owner, async () => {
        for (const agentId of multi ? registry.list().map(entry => entry.id) : [null]) {
          const selected = await permissionHub.allowedSkills(owner, systemSkills(agentId));
          const existing = (await data.pool.query('SELECT * FROM agent_data.user_runtimes WHERE instance_id=$1 AND user_id=$2', [data.scope.instanceId, owner])).rows[0];
          if (!existing && !selected.length) continue;
          // 非默认 Agent 的家园在首次启动时创建并安装 Skill；这里只更新已有的家园。
          if (agentId != null && agentId !== homeAgent && (!existing || !fs.existsSync(path.join(config.root, '.data/users', owner, 'agents', agentId, 'codex')))) continue;
          const record = existing || await store.ensure(owner);
          if (isolated) await store.migrateLegacy(record, { isolated, workspace: agent.workspacePath });
          const paths = homePaths(record, agentId);
          const skills = skillContents(selected);
          if (isolated) await userFileOperation(record.uid, 'skills', { skills, codexHome: paths.codexHome });
          else installSkills({ skills }, paths.codexHome);
        }
        // 不改运行中 Agent 的集合/指纹。下个空闲租约检测差异，关闭后重建该用户进程。
      }));
    },
    agent: router.agent(agent),
    memory: Object.fromEntries(['snapshot', 'summary', 'contribute'].map(method => [method, (...args) => pool.withOwner(currentIdentity().userId, value => value.memory[method](...args))])),
    attach(services) { ({ sessions, messages } = services); router.sessions = sessions;
      router.conversationOf = thread => data.repository.conversation(thread);
      router.ownerOf = async thread => {
        const row = await data.repository.conversation(thread);
        return row.owner_id;
      };
    },
    async beforeTurn() {
      const value = router.current();
      if (permissionHub && (skillSignature(await permissionHub.allowedSkills(currentIdentity().userId, systemSkills(value.agentId ?? null))) !== value.skillSignature || await permissionHub.nativeSearch(currentIdentity().userId) !== value.nativeSearch))
        throw Object.assign(new Error('Skill 集合已变化，等待该用户当前轮次完成后受控重启。'), { code: 'HUB_RESTART_PENDING' });
      const current = await verifySkills(value.rpc, value.agent, value.runtime.workspaceDir);
      if (JSON.stringify(current) !== JSON.stringify(value.agent.availableSkills)) throw new Error('Skill 有效集合已变化，请受控重启后新建会话。');
    },
    async open(onError) {
      pool.on('error', onError);
      // LISTEN 断开会失去账号禁用通知，仍须触发全局故障路径。
      const unlisten = await store.listen(owner => pool.disable(owner), onError);
      pool.startSweeper();
      return async () => { await pool.close(); await unlisten(); };
    },
  };
}
