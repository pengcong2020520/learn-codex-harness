import { open } from "node:fs/promises";
import path from "node:path";
import { uploadInfo } from "../../../shared/uploads.mjs";
import { UPLOADS_DIR, ARTIFACT_ROOTS } from "../../../shared/workspace.mjs";
import { randomUUID } from "node:crypto";
import { applySessionEvent, isSessionEvent } from "../../../shared/session-events.mjs";

const HELP = `普通文字：提交普通队列；可连续输入，不必等待模型回复。
/append 内容        显式追加当前或刚结束的任务（等价于追加按钮）
/append-to ID 内容  指定目标 turn，避免多窗口时目标含糊
/workflow           列出当前 Agent 启用的 Workflow
/workflow ID [键=值 ...] 内容  按 Workflow 提交新任务，如 /workflow knowledge-maintain kbId=general 整理新资料
/confirm [补充说明]  确认等待中的 Workflow 步骤，或执行 Agent 的任务提议
/revise <意见>  按意见重做当前等待确认的步骤（最多 10 次）
/reject             结束等待确认的 Workflow 任务，或忽略 Agent 的提议
/model [场景|服务商/模型名|default]  查看模型；选择本会话后续任务的模型；default 恢复默认
/queue              查看队列
/usage [month]      查看今日用量和预算；month 查看本月
/tools              查看已加载工具和更新状态
/memory             查看记忆配置和产物状态（不触发模型）
/memory show        查看已有记忆摘要
/memory contribute on|off  控制当前 Thread 是否参与后续记忆提炼
/continue           明确继续暂停的待执行队列，不重发未确认消息
/resume [关键词]    搜索历史会话，再输入完整 Thread id 恢复
/new                切换到新会话；不会取消旧会话任务
/files              列出 ${ARTIFACT_ROOTS[0]}/ 文件
/open <路径>        获取 10 分钟有效的预览地址
/upload <本地路径> [保存名]  上传文件（路径含空格时用双引号）
/attach <${UPLOADS_DIR}/路径>  加入下一条消息的附件（最多 4 个）
/help               查看帮助
/exit               仅退出客户端，服务端任务继续运行`;

const toolStatus = state => `工具目录：${({ ready: "已就绪", pending: "等待当前任务结束后更新", loading: "更新中", degraded: "更新失败，沿用上一版", unavailable: "不可用" })[state.status] || state.status}${state.error ? `；${state.error}` : ""}`;

// 中文终端按显示宽度补齐，模型 ID 保留完整，便于对照价格清单。
export function formatUsage(usage) {
  const labels = { chat: "对话", embedding: "向量", image: "生图", video: "生视频" };
  const width = value => [...String(value)].reduce((sum, c) => sum + (c.codePointAt(0) > 255 ? 2 : 1), 0);
  const cost = row => `${row.estimatedCost.toFixed(6)}${row.unpricedRequests ? `（${row.unpricedRequests} 条未计价）` : ""}`;
  const table = (title, rows) => {
    const cells = [[title, "请求", "输入", "缓存输入", "输出", "推理输出", "总 token", "数量", `估算花费 ${usage.currency}`],
      ...rows.map(([name, row]) => [name, row.requests, row.inputTokens, row.cachedInputTokens, row.outputTokens, row.reasoningOutputTokens, row.totalTokens, row.units ?? "—", cost(row)])];
    const widths = cells[0].map((_, i) => Math.max(...cells.map(row => width(row[i]))));
    return cells.map(row => row.map((cell, i) => String(cell) + " ".repeat(widths[i] - width(cell))).join("  ").trimEnd()).join("\n");
  };
  return [ `${usage.period === "month" ? "本月" : "今日"}用量（${usage.timezone}，${usage.currency}）${usage.storage === "memory" ? "；内存账本，重启清空" : ""}`,
    table("合计", [["全部来源", usage.total]]),
    table("模型", usage.byModel.map(row => [row.model, row])),
    table("来源", usage.bySource.map(row => [labels[row.source] || row.source, row])),
    table("日期", usage.byDay.map(row => [row.day, row])),
    usage.budget.downgraded ? `预算降级：场景 ${usage.budget.downgradeScene}` : "预算降级：未启用或未触发",
    usage.budget.exceeded ? `预算已达上限：${usage.budget.reason}；额度重置：${usage.budget.resetsAt}` : "预算：未达上限",
  ].join("\n\n");
}

export async function runChat(api, terminal) {
  let current = null;
  let attachments = [];
  const modelSelections = new Map();
  let pendingModel = null;
  let subscription = null;
  let choices = null;
  let chain = Promise.resolve();
  let exiting = false;
  let eof = false;
  let displayed = new Map();
  let queuePaused = false;
  let renderingTurnId = null;
  let reported = new Set();
  const finished = Promise.withResolvers();
  const failedChecks = job => (job.checks || []).filter(check => !check.passed).map(check => `${check.label}（${check.detail}）`).join("；");
  const progress = job => job.steps ? ` ${(job.step || 0) + 1}/${job.steps}` : "";

  function renderSession(session) {
    if (current?.id !== session.id) return;
    current = session;
    for (const turn of session.turns) {
      const answer = Object.values(turn.answers).join("\n");
      const before = displayed.get(turn.id);
      if (!before || (answer !== before.answer && renderingTurnId !== turn.id)) {
        terminal.endStream();
        terminal.write(`turn id: ${turn.id}`);
        renderingTurnId = turn.id;
      }
      if (answer && before?.answer !== answer) {
        if (before?.answer && !answer.startsWith(before.answer)) {
          // 最终快照偶尔会修订文本，不能把修订后的全文当作新 token 追加。
          terminal.endStream();
          terminal.write("回复已更新：");
          terminal.stream(`Agent：${answer}`);
        } else {
          const addition = answer.slice(before?.answer.length || 0);
          terminal.stream(`${before?.answer ? "" : "Agent："}${addition}`);
        }
      }
      const toolStates = {};
      for (const [id, tool] of Object.entries(turn.tools || {})) {
        toolStates[id] = tool.status;
        if (before?.tools?.[id] === tool.status) continue;
        const status = tool.status === "inProgress" ? "执行中" : tool.status === "completed" ? "完成" : "失败";
        terminal.write(`工具：${tool.label || tool.name} · ${status}${tool.error ? `；${tool.error}` : ""}`);
      }
      if (turn.status !== "inProgress") {
        if (renderingTurnId === turn.id) terminal.endStream();
        if (before?.status !== turn.status && turn.status !== "completed") {
          terminal.write(`状态：${turn.status}${turn.error ? `；${turn.error}` : ""}`);
        }
      }
      displayed.set(turn.id, { answer, status: turn.status, tools: toolStates });
    }
  }

  async function select(session) {
    subscription?.close();
    terminal.endStream();
    current = session;
    displayed = new Map();
    queuePaused = false;
    renderingTurnId = null;
    reported = new Set();
    terminal.write(`Thread id: ${session.id}\n模型：${session.model || "服务端配置"}`);
    for (const warning of session.warnings || []) terminal.write(`${warning.taskId}：${warning.message}`);
    renderSession(session);
    const stream = api.subscribe(session.id, event => {
      if (event.threadId && event.threadId !== current?.id) return;
      if (isSessionEvent(event)) {
        const next = applySessionEvent(current, event);
        // 增量接不上本地文字：放弃断点，重新从快照同步。
        if (!next) return stream.resync();
        renderSession(next);
      }
      const queue = event.type === "snapshot" ? event.data.queue : event.type === "queue" ? event.data : null;
      if (queue) {
        if (queue.paused && !queuePaused) terminal.write("队列已暂停，查看 /queue 后可用 /continue 明确继续。");
        queuePaused = queue.paused;
        // Workflow 任务结束后报告一次验收结果；快照里的历史任务只记下，不重复刷屏。
        for (const job of queue.jobs) {
          const modelKey = `model:${job.id}:${job.step || 0}:${job.reviseCount || 0}:${job.selectedModel}`;
          if (job.selectedModel && ["starting", "running", "steering"].includes(job.status) && !reported.has(modelKey)) {
            reported.add(modelKey);
            terminal.write(`模型：${job.selectedModel}（${job.modelSource}）`);
          }
          const key = `${job.id}:${job.status}:${job.step || 0}:${job.reviseCount || 0}`;
          if (reported.has(key) || !(["waiting", "proposed", "replica_missing"].includes(job.status) || (job.checks && ["completed", "needs-review"].includes(job.status)))) continue;
          reported.add(key);
          if (job.status === "replica_missing") terminal.write(`${job.id}：${job.error || "该轮结果在故障接管时丢失，请核对"}`);
          else if (job.status === "proposed") terminal.write(`Agent 提议执行工作流 ${job.workflow}${job.params ? ` ${JSON.stringify(job.params)}` : ""}：${job.text}\n理由：${job.reason}\n/confirm [补充说明] 执行，/reject 忽略。确认前不会执行，也不授予权限。`);
          else if (job.status === "waiting") terminal.write(`工作流 ${job.workflow} 第${progress(job)} 步（${job.stepId}）已完成，等待确认：/confirm [补充说明] 继续，/revise <意见> 修改，/reject 结束；本步已重做 ${job.reviseCount || 0} 次。`);
          else if (event.type !== "snapshot") terminal.write(job.status === "completed" ? `验收通过（${job.workflow}）` : `验收未通过（${job.workflow}）：${failedChecks(job)}`);
        }
      }
      if (event.type === "fatal") terminal.write(`服务异常：${event.data.message}`);
      if (event.type === "tools") terminal.write(toolStatus(event.data));
    }, (status, message) => { if (status === "reconnecting") terminal.write(`${message} 正在重连；不会自动重发消息。`); });
    subscription = stream;
  }

  async function handle(line) {
    const text = line.trim();
    if (!text || exiting) return;
    if (text === "/exit") { exiting = true; terminal.close(); return; }
    if (text === "/help") return terminal.write(HELP);
    if (text === '/files') {
      // 命令行只连默认 Agent，产物目录就是约定的第一个产物根。
      const outputs = ARTIFACT_ROOTS[0];
      const root = await api.request(`/workspace?path=${encodeURIComponent(outputs)}`);
      const files = root.entries.filter(entry => entry.type === 'file').map(entry => ({ ...entry, path: `${outputs}/${entry.name}` }));
      for (const directory of root.entries.filter(entry => entry.type === 'directory')) {
        const sub = await api.request(`/workspace?path=${encodeURIComponent(`${outputs}/${directory.name}`)}`);
        files.push(...sub.entries.filter(entry => entry.type === 'file').map(entry => ({ ...entry, path: `${outputs}/${directory.name}/${entry.name}` })));
      }
      files.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      for (const file of files) terminal.write(`${file.path}  ${file.size} 字节  ${file.updatedAt}`);
      if (!files.length) terminal.write('暂无产物。');
      return;
    }
    if (/^\/upload(?:\s|$)/.test(text)) {
      const match = text.match(/^\/upload\s+(?:"([^"]+)"|(\S+))(?:\s+(\S+))?$/);
      if (!match) return terminal.write('用法：/upload <本地路径> [保存名]；路径含空格时用双引号。');
      const local = match[1] || match[2], locator = `${UPLOADS_DIR}/${match[3] || path.basename(local)}`, info = uploadInfo(locator);
      const file = await open(local, 'r');
      let content;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > info.limit) throw new Error('请上传大小符合限制的普通文件。');
        const buffer = Buffer.alloc(info.limit + 1); let size = 0;
        while (size < buffer.length) { const { bytesRead } = await file.read(buffer, size, buffer.length - size, null); if (!bytesRead) break; size += bytesRead; }
        if (size > info.limit) throw new Error('文件超过上传上限。');
        content = buffer.subarray(0, size);
      } finally { await file.close(); }
      const result = await api.upload(locator, content, info.contentType);
      return terminal.write(`已上传 ${result.path}（${result.size} 字节）；用 /attach ${result.path} 加入下一条消息。`);
    }
    if (/^\/attach(?:\s|$)/.test(text)) {
      const locator = text.slice(7).trim(); uploadInfo(locator);
      if (attachments.includes(locator)) return terminal.write('附件已加入。');
      if (attachments.length >= 4) return terminal.write('每条消息最多 4 个附件，请先发送。');
      attachments.push(locator);
      return terminal.write(`已加入下一条消息：${locator}`);
    }
    if (/^\/open(?:\s|$)/.test(text)) {
      const path = text.slice(5).trim();
      if (!path) return terminal.write('用法：/open outputs/文件.html');
      const preview = await api.request('/previews', { path });
      return terminal.write(new URL(preview.url, api.connection.url).href);
    }
    if (/^\/model(?:\s|$)/.test(text)) {
      const selection = text.slice(6).trim();
      if (selection === "default") {
        if (current) modelSelections.delete(current.id); else pendingModel = null;
        return terminal.write("后续消息使用默认路由。");
      }
      const catalog = await api.request("/models");
      if (!selection) {
        terminal.write(`当前选择：${(current ? modelSelections.get(current.id) : pendingModel) || "默认路由"}；联网搜索：${catalog.webSearch === "live" ? "开启" : "关闭"}`);
        for (const [purpose, models] of Object.entries(catalog.models)) for (const model of models)
          terminal.write(`${purpose}：${model.id}；上下文 ${model.contextWindow ?? "—"}；${model.image ? "能看图" : "不能看图"}；原生能力 ${model.nativeTools.join("、") || "无"}；${model.priced ? "已定价" : "未定价"}${catalog.defaults[purpose] === model.id ? "（默认）" : ""}`);
        for (const [scene, candidates] of Object.entries(catalog.scenes)) terminal.write(`场景 ${scene}：${candidates.join(" → ")}`);
        return;
      }
      const chat = catalog.models.chat || [];
      const candidates = selection.includes("/") ? [selection] : Object.hasOwn(catalog.scenes, selection) ? catalog.scenes[selection] : [];
      if (!candidates.some(id => chat.some(model => model.id === id))) return terminal.write(`没有可用的对话模型或场景：${selection}；用 /model 查看。`);
      if (current) modelSelections.set(current.id, selection); else pendingModel = selection;
      return terminal.write(`后续消息选择：${selection}；工作流步骤自己的 model 优先。`);
    }
    if (/^\/usage(?:\s|$)/.test(text)) {
      const period = text.slice(6).trim() || "today";
      if (!["today", "month"].includes(period)) return terminal.write("用法：/usage 或 /usage month");
      return terminal.write(formatUsage(await api.request(`/usage?period=${period}`)));
    }
    if (/^\/memory(?:\s|$)/.test(text)) {
      const command = text.slice(7).trim();
      if (!command) {
        const state = await api.request("/memory");
        terminal.write(`记忆总开关：${state.effective.enabled ? "开启" : "关闭"}\n使用已有记忆：${state.effective.use ? "开启" : "关闭"}\n新 Thread 默认参与提炼：${state.effective.generate ? "是" : "否"}\n记忆摘要：${state.hasSummary ? "已有产物" : "尚无产物"}\n记忆目录：${state.directory}\n${state.generationWarning}\n${state.note}`);
        return;
      }
      if (command === "show") {
        const summary = await api.request("/memory/summary");
        terminal.write(summary.text || "尚无记忆摘要。可能未开启或尚未满足生成条件。");
        if (summary.truncated) terminal.write("摘要过长，当前仅展示前 64 KiB。");
        return;
      }
      const match = command.match(/^contribute\s+(on|off)$/);
      if (!match) return terminal.write("用法：/memory、/memory show、/memory contribute on|off");
      if (!current) return terminal.write("请先新建或恢复会话，再修改该 Thread 的记忆参与设置。");
      const result = await api.request("/memory/contribution", { threadId: current.id, enabled: match[1] === "on" });
      terminal.write(`Thread id: ${result.threadId}\n参与提炼：${result.mode === "enabled" ? "允许" : "禁止"}\n${result.note}`);
      return;
    }
    if (text === "/tools") {
      const state = await api.request("/tools");
      terminal.write(toolStatus(state));
      for (const tool of state.tools) terminal.write(`${tool.name}：${tool.label}`);
      return;
    }
    if (choices) {
      if (text === "/cancel") { choices = null; return terminal.write("已取消选择，当前会话不变。"); }
      const selected = choices.find(session => session.id === text);
      if (!selected) return terminal.write("请输入列表中的完整 Thread id，或 /cancel 返回。");
      const session = await api.request("/sessions/resume", { threadId: selected.id });
      choices = null;
      return select(session);
    }
    if (/^\/resume(?:\s|$)/.test(text)) {
      const result = await api.request(`/sessions?q=${encodeURIComponent(text.slice(7).trim())}`);
      if (!result.sessions.length) return terminal.write("未找到匹配会话，当前会话不变。");
      choices = result.sessions;
      choices.forEach(session => terminal.write(`${session.name || session.preview || "未命名"}\nThread id: ${session.id}`));
      return terminal.write("输入完整 Thread id 恢复；/cancel 返回；/exit 退出。");
    }
    if (text === "/new") { subscription?.close(); terminal.endStream(); current = null; pendingModel = null; displayed.clear(); renderingTurnId = null; return terminal.write("下一条普通消息将创建新会话。旧任务不会取消。"); }
    if (text === "/queue") {
      if (!current) return terminal.write("尚未选择会话。");
      const state = await api.request(`/state?threadId=${encodeURIComponent(current.id)}`);
      renderSession(state.session);
      terminal.write(`队列${state.queue.paused ? "（暂停）" : ""}：`);
      for (const job of state.queue.jobs) terminal.write(`${job.status}  ${job.workflow && job.workflow !== "chat" ? `[${job.workflow}${progress(job)}] ` : ""}${job.text.slice(0,100)}${job.selectedModel ? `；模型：${job.selectedModel}（${job.modelSource}）` : ""}${job.targetTurnId ? ` [追加目标 turn id: ${job.targetTurnId}]` : ""}${job.error ? `；${job.error}` : ""}${job.status === "needs-review" ? `；验收未通过：${failedChecks(job)}` : ""}`);
      if (!state.queue.jobs.length) terminal.write("暂无消息。");
      return;
    }
    if (/^\/(confirm|revise|reject)(?:\s|$)/.test(text)) {
      if (!current) return terminal.write("请先选择会话。");
      const state = await api.request(`/state?threadId=${encodeURIComponent(current.id)}`);
      const revising = /^\/revise(?:\s|$)/.test(text);
      const job = state.queue.jobs.find(item => (revising ? ["waiting"] : ["waiting", "proposed"]).includes(item.status));
      if (!job) return terminal.write("当前会话没有等待确认的 Workflow 任务或提议。");
      if (revising) {
        const note = text.slice(7).trim();
        if (!note || note.length > 2000) return terminal.write("修改意见不能为空，且不能超过 2000 个字符。用法：/revise <意见>");
        await api.request("/tasks/revise", { threadId: current.id, taskId: job.id, text: note });
        return terminal.write(`工作流 ${job.workflow} 已排队，将按意见重做当前步。`);
      }
      const proposal = job.status === "proposed";
      if (text.startsWith("/confirm")) {
        const note = text.slice(8).trim();
        await api.request("/tasks/confirm", { threadId: current.id, taskId: job.id, ...(note ? { text: note } : {}) });
        return terminal.write(proposal ? `已接受提议，工作流 ${job.workflow} 已排队。` : `已确认，工作流 ${job.workflow} 进入下一步。`);
      }
      await api.request("/tasks/cancel", { threadId: current.id, taskId: job.id });
      return terminal.write(proposal ? `已忽略提议（${job.workflow}）。` : `已结束工作流 ${job.workflow}；已保存的文件不受影响。`);
    }
    if (text === "/continue") {
      if (!current) return terminal.write("请先选择会话。");
      await api.request("/queue/continue", { threadId: current.id });
      return terminal.write("已请求继续待执行队列；未确认的旧消息不会重发。");
    }
    let mode = "enqueue", content = text, targetTurnId, workflow;
    if (/^\/workflow(?:\s|$)/.test(text)) {
      const match = text.slice(9).trim().match(/^(\S+)((?:\s+[A-Za-z][\w-]*=\S+)*)\s*([\s\S]*)$/);
      if (!match) {
        const { agent } = await api.request("/workbench");
        for (const item of agent?.workflows || [])
          terminal.write(`${item.id}：${item.label}${item.params ? `  参数：${Object.keys(item.params.properties).map(key => `${key}=…`).join(" ")}` : ""}${item.checks.length ? `  验收：${item.checks.join("、")}` : ""}`);
        return;
      }
      const pairs = match[2].trim() ? match[2].trim().split(/\s+/).map(pair => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]) : [];
      workflow = { workflow: match[1], params: pairs.length ? Object.fromEntries(pairs) : null };
      content = match[3].trim();
    } else if (/^\/append-to(?:\s|$)/.test(text)) {
      const match = text.match(/^\/append-to\s+(\S+)\s+([\s\S]+)$/);
      if (!match) return terminal.write("用法：/append-to 目标turnID 补充内容");
      [, targetTurnId, content] = match;
      mode = "append";
    } else if (/^\/append(?:\s|$)/.test(text)) {
      mode = "append"; content = text.slice(7).trim();
      // 捕获用户操作所指向的目标，不在服务端悄悄换成另一轮。
      targetTurnId = current?.activeTurnId || current?.lastTurnId;
    } else if (text.startsWith("/")) return terminal.write("未知命令，请使用 /help。");
    if (!content) return terminal.write("请输入消息内容。");
    if (mode === "append" && !targetTurnId) return terminal.write("当前没有可追加的目标轮次；先发送普通消息。");
    if (!current) {
      await select(await api.request("/sessions", {}));
      if (pendingModel) modelSelections.set(current.id, pendingModel);
      pendingModel = null;
    }
    const model = modelSelections.get(current.id);
    const clientMessageId = randomUUID();
    const result = await api.request("/messages", { threadId: current.id, clientMessageId, mode, text: content, targetTurnId, ...(attachments.length ? { attachments: [...attachments] } : {}), ...workflow, ...(model ? { model } : {}) });
    attachments = [];
    // UUID 仅用于服务端幂等处理，不作为聊天界面的编号展示。
    if (["failed", "unconfirmed"].includes(result.status)) terminal.write(`消息状态：${result.status}${result.error ? `；${result.error}` : ""}`);
  }

  terminal.write("已连接你的 Agent 服务。输入 /help 查看操作；/exit 仅关闭当前客户端。");
  terminal.rl.on("line", line => {
    chain = chain.then(() => handle(line)).catch(error => terminal.write(`操作失败：${error.message}`));
    terminal.prompt();
  });
  terminal.rl.on("SIGINT", () => { exiting = true; terminal.close(); });
  terminal.rl.on("close", () => {
    eof = true;
    // 只等已经输入的 HTTP 提交完成，不等待模型回答。不会因管道 EOF 丢掉最后一条提交。
    chain.finally(() => finished.resolve());
  });
  await finished.promise;
  exiting = true;
  subscription?.close();
  await subscription?.done;
  terminal.endStream();
  if (eof) terminal.write("已退出客户端。已提交任务由服务端继续执行。");
}
