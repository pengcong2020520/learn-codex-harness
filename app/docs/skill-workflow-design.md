# Skill 与 Workflow 设计

**范围：** Agent 包、Skill 安装与读取、Workflow 权限、步骤与任务提议。
**锁定版本：** Codex 0.154.0

总体入口：[本阶段 README](../README.md)。本文说明 `workflows` 配置维度，以及 Skill 的存放与安装方式。

---

## 1 设计原则

**P1 Skill 只教方法，不授权。** 权限只来自 Agent 定义与 Workflow。Skill 被调用、被提及都不改变任何权限。

**P2 Workflow 管边界和终点，不管路径。** Workflow 规定一件事能动用哪些权限、做到什么算完成、哪里必须停下来让人确认；怎么拆解、先做什么、调用哪些工具、调几次，由 Codex 的执行循环自主决定。

**P3 Agent 定义与 workspace 分离。** Agent 定义是受信配置，workspace 是用户和模型读写的数据；后者里的任何文件都不能改变前者，也不能进入模型的系统指令。

**P4 执行循环留在 Codex。** 不在 Node 端实现规划器或 DAG 引擎。多步流程只是同一会话里按顺序发出的多个 Turn，加上人工确认点。

**P5 默认完全自主。** 不指定 workflow 的消息走 `chat`：在 Agent 基础权限内由模型自主完成，不设步骤、不设额外检查。

### 1.1 防止 Workflow 侵蚀自主性的四条规则

1. **只在两种地方切步骤**：权限要变的地方，以及必须由人做决定的地方。不能按"怎么做"切（例如"搜索 → 阅读 → 写作"）。
2. **Workflow 只写目标、边界、验收**。方法写进 Skill，只作参考，模型可以根据情况不用。
3. **验收只看结果**。可以检查"产物存在、格式合规、引用了来源、Wiki 已生效"，不能检查"是否调用过某个工具""是否按某个顺序做"。
4. **确认点从严**。一个 workflow 的人工确认点应当是个位数；"写文章"只有"确认大纲"一个。

---

## 2 四个区与信任边界

| 区 | 内容 | 谁能改 | 变更方式 |
|---|------|-------|---------|
| 代码区 | 工具实现、授权类型、验收检查、内置 workflow | 开发者 | PR + 测试 |
| Agent 包 | `agent.json`、角色、Skill、workflow 声明 | 部署者 | 只能组合代码区提供的积木；改动触发撤销，受控重启后生效 |
| Workspace | 用户资料、过程文件、交付物、Wiki | 用户与模型（模型受资源规则约束） | 运行时 |
| 运行状态区 | `.data/`（含 `CODEX_HOME`）、`.runs/` | 只有服务 | 服务自身 |

```
examples/writing-assistant/                      workspace/（bindings.workspaceDir）
├── agent.json                       ├── inputs/      只读资料
├── role.md                          ├── research/    过程文件
└── skills/                          ├── drafts/
    ├── knowledge/SKILL.md           ├── outputs/     交付物
    └── write-article/SKILL.md       └── research/general/wiki  知识库
          │
          └── 启动时同步 ──→ .data/codex/skills/<id>/   （CODEX_HOME，Codex 从这里发现）
```

---

## 3 Agent 包与 Skill

### 3.1 Agent 包

一个 Agent 一个目录 `agents/<id>/`，`config/runtime/project.json` 指向其中的 `agent.json`。定义使用 `schemaVersion: "1.2"` 或 `"1.3"`，也兼容 `1.1`；1.3 增加身份、出口、委派与本体检查。

- 角色、Skill 路径都相对 Agent 包；`trustedFile` 的检查（不能出包、不能是符号链接）同样适用于 Skill。
- `examples/` 包含"Agent 包"与"workspace 模板"两部分；`npm run agent:init` 根据 Agent 包创建 workspace 目录骨架。
- 创建新 Agent = 复制一个 Agent 包、改配置、绑定一个 workspace。

### 3.2 Skill 的存放、安装与核验

| 环节 | 做法 |
|------|------|
| 存放 | `agents/<id>/skills/<skill>/SKILL.md`，可带 `references/*.md`；只允许文本文件，单文件不超过 128 KiB |
| 安装 | 服务启动时同步到 `CODEX_HOME/skills/<skill>/`（Codex 的 `user` 范围）；同目录写一份受管清单，只清理本服务装过、现已移除的 Skill，不碰 `.system/` |
| 核验 | 沿用 `verifySkills`：只启用 Agent 声明的 Skill，其余（含 `~/.agents/skills` 与 Codex 自带的 6 个）一律关闭，关不掉就拒绝启动 |
| 版本 | Skill 内容纳入 `sourceHash`；Agent 包里的 Skill 被修改即撤销，与角色文件相同 |
| 脚本 | Skill 不带可执行脚本。需要执行能力时写成 MCP 工具（`server/modules/tools` + `config/tools/*.json`），Skill 只写工具名；`requires` 声明"依赖哪些工具"，装配时检查它们都在 `tools.allow` 中 |

### 3.3 Skill 的触发

- **显式**：用户写 `$name`，或 workflow 指定 Skill，由服务端注入 `{ type: "skill", name, path }` 输入项。
- **隐式**：已启用 Skill 的名称、描述、路径会进入模型上下文，但 shell 关闭后模型读不到文件。只读工具 `skill_read({ name, file? })`：只能读已启用 Skill 的目录，默认读 `SKILL.md`，`file` 只能是该目录内的相对路径。模型据描述自行决定读不读。

---

## 4 Workflow

### 4.1 定义

Agent 定义通过 `agent.workflows` 数组声明工作流。只写 `id` 的条目启用同名内置 workflow；带其他字段的条目是用积木组合出的自定义 workflow。`chat` 始终存在，不需要声明。

```json
"workflows": [
  { "id": "knowledge-maintain" },
  {
    "id": "write-article",
    "label": "写文章",
    "skill": "write-article",
    "steps": [
      { "id": "outline", "goal": "确定立意与大纲，保存到 drafts/", "writes": ["drafts"], "confirm": true },
      { "id": "final", "goal": "完成研究、写作、核查并定稿", "writes": ["research", "drafts", "outputs"],
        "checks": ["file-exists", "format", "sources-cited"] }
    ]
  }
]
```

| 字段 | 含义 |
|------|------|
| `interactive` | 可选布尔值，默认 false；为 true 时运行中的步骤接受反馈并发送 `turn/steer` |
| `access` | 可选，仅接受 `"admin"`；任务接口由服务端核对管理员身份，普通用户的工作台隐藏该工作流 |
| `single` | 可选布尔值，默认 false；同一部署按 workflow id 只允许一个未完成、未结束的任务，由 PostgreSQL 部分唯一索引约束 |
| `skill` | 本 workflow 注入的 Skill，必须已在 `agent.skills` 中声明 |
| `params` | 参数的 JSON Schema；消息提交时校验 |
| `grants` | 基础权限之外、仅本任务有效的授权，类型来自 5.3 的授权表，不能超出 Agent 已有能力 |
| `steps` | 可选；每步一个 Turn。`goal` 是本步的目标说明，`writes` 收窄本步可新建文件的区域，`confirm` 表示本步完成后等待用户确认 |
| `checks` | 验收检查，来自 5.4 的检查表；可写在 workflow 或步骤上 |

内置 workflow：

| id | skill | params | grants | checks |
|----|-------|--------|--------|--------|
| `chat` | 无 | 无 | 无 | 无 |
| `knowledge-maintain` | `knowledge` | `{ kbId }` | `knowledge.update`（限 `params.kbId`） | `wiki-effective` |

### 4.2 执行链路

```
POST /messages { threadId, text, workflow, params, attachments? }
  → 解析 workflow：参数校验、计算本任务授权（必须是 Agent 能力的子集）
  → 任务入库（workflow、params、step）
  → 权限模块签发任务上下文（grants 取代现在的 maintenanceKb）
  → 注入 Skill 与本步目标，turn/start
  → turn/completed → 运行本步检查
  → 有下一步：confirm 则停在 waiting，否则直接发下一步；没有下一步：completed 或 needs-review
```

非 `chat` 的 Workflow 任务不接受追加消息（`mode: "append"`），提交会返回 403。等待确认的当前步需要修改时，使用 `POST /tasks/revise`、CLI `/revise <意见>` 或网页“修改”，沿用本步权限重做。

`attachments` 是最多 4 个 `inputs/uploads/` 路径的数组，提交时验证当前用户的文件，派发时重新读取。Workflow 第一步携带附件：文本只注入路径提示，正文由模型按需读取；图片作为 Codex `image` 输入发送，并校验所选模型的 `inputs`。网关模式下，带图片的步骤（含本步待合并的 feedback 附件）会自动选能看图的模型，无需为了可选参考图给步骤写死 `needs.image`；没有可用模型时，在 `config/models.json` 声明图片模型的 `inputs` 并启用、纳入所用路由，或去掉图片后重试，具体规则见 [模型路由](model-gateway.md#步骤能力与推理档位)。后续步骤沿用会话历史。附件路径保存在任务的 `attachments` 字段（`023-task-attachments.sql`）；`npm run up` 会执行迁移。

`POST /tasks/feedback` 接受 `{ taskId, text, context?, attachments? }`，仅任务属主可操作。`text` 为非空意见，最多 2000 字符；`context` 只接受 `screen`、`state`、`label` 字符串，按此顺序用 ` / ` 拼接，合计最多 200 字，作为 `【当前：…】` 前缀。附件沿用上述路径、数量、大小与模型能力规则。

| 当前状态 | 处理与返回 |
|---|---|
| 正在运行且 `interactive: true` | 沿用当前 Turn 权限和模型追加意见，返回 `{ mode: "steer" }`；正在切换且无法定位活动 Turn 时返回 409 |
| 正在运行且非 interactive | 返回 409，提示等这一步完成后再提意见 |
| `waiting` | 重做当前步，计入每步 10 次上限，返回 `{ mode: "revise" }` |
| `queued` | 在数据库事务中追加待处理意见和附件，领取这一步后合并到输入，返回 `{ mode: "queued" }` |
| 其他状态 | 返回 409，提示先核对任务记录，再确认或新建任务 |

`POST /tasks/retry` 接受 `{ threadId, taskId, text? }`，仅属主在工作流访问门禁内手动调用，普通对话 `chat` 返回 409。允许 `failed`、`interrupted`、`needs-review`、`unconfirmed`；其他状态（包括 `replica_missing`、`completed`、`cancelled`）均返回 409。可选意见最多 2000 字符，与 revise 共用每步 10 次的 `reviseCount`；达到上限提示“本步已重做 10 次，请确认继续或结束任务”。成功时保持当前步骤，重排为 `queued`，保存意见（未填为 null），计数加一，清空 error、checks、turnId，解除会话暂停并发布、唤醒派发。

`unconfirmed` 表示结果待核对。用户核对后点击“重新生成”就是人工决定；服务端与前端都不自动重试。新一轮只新建版本，不覆盖已有产物。界面在生成和失败时保留本阶段上一版，验收未过显示失败检查摘要。

`single` 任务只有 `completed` 或 `cancelled` 释放占用；提议、失败、待核对也保留占用，不能自动抢占或重发。冲突返回 409，`error.occupant` 只包含 `username` 和 `startedAt`（任务受理时间，毫秒时间戳）。异常任务经人工核对后，可通过结束接口释放占用。

`POST /tasks/cancel` 接受 `{ threadId, taskId, takeover? }`，身份与角色由服务端认证确定。属主结束沿用工作流访问门禁；结束成功后状态为 `cancelled`。

| 当前状态 | 属主结束 | 其他管理员显式接管 |
|---|---|---|
| `queued`、`waiting`、`proposed` | 允许 | 仅 single 且 `access: "admin"`、属主为管理员时允许 |
| `failed`、`needs-review`、`unconfirmed` | 仅 single 任务允许 | 同上 |
| `starting`、`running`、`steering` | 拒绝 | 返回 409，提示等这一步完成或失败后再操作 |
| 其他状态 | 拒绝，维持原规则 | 拒绝 |

接管请求必须携带 `takeover: true`。可以使用待结束任务的 `threadId`、`taskId`，也可以使用 `{ workflow, startedAt, takeover: true }`。两种形式不能混用，缺少字段返回 400。`startedAt` 直接取 `/workbench.workflowActivity[].occupant.startedAt`；管理员按当前 Agent 中 `single` 且 `access: "admin"` 的工作流定位他人管理员的未完成、未取消占用，不满足条件返回 404“任务不存在或不允许接管结束”。锁内比较任务 `created_at` 与 `startedAt`，不一致返回 409“占用已变化，请刷新后核对”。没有占用时返回 404，包括另一个接管已先完成的情况。任务 ID 形式省略 takeover 或为 false 时仍按属主权限处理。服务端在同一数据库事务中锁定任务、核对状态、结束任务、写入审计和通知，并发接管只有一个成功。接管响应仅为 `{ status: "cancelled" }`，不返回他人任务正文。审计复用只追加的 `permission_events`：`actor_id` 为操作管理员，`created_at` 为时间，`resource_id` 为任务 ID，`before_state` 仅含属主 `owner_id`；不记录正文、意见、附件或参数。原属主的任务事件和后续快照中显示“已被管理员 X 结束”，X 为服务端读取的用户名。分片部署按任务属主路由，认证身份仍为发起管理员。

当前 Agent 包含可见的 interactive 或 single 工作流时，`GET /workbench` 增加 `workflowActivity` 数组：每项包含 `workflow`、当前用户的 `taskIds`、他人占用摘要 `occupant`；无他人占用时为 null，不暴露他人的任务 ID 或正文。

资料卡和走查反馈可用 `PUT /workspace/drafts?name=brief.json` 保存，正文为原始 JSON（`application/json`）或 Markdown（`text/markdown`）；`GET /workspace/drafts?name=brief.json` 返回 `path`、`content` 等读取结果。名称主体为 `[a-z0-9-]{1,64}`，扩展名仅 `.json` 或 `.md`，单个不超过 256 KiB，每用户最多 200 个，达到数量上限后仍可覆盖。服务端在用户工作区 `inputs/drafts/` 同步串行检查并原子替换文件，拒绝越界路径、符号链接、硬链接和非法 JSON。Agent 按 inputs 的读取权限使用 `read_file` 读取草稿，不能写入该目录；其他产物仍只能新建。

### 4.3 授权类型

授权类型在代码区定义，Agent 包只能引用。本阶段支持 `knowledge.update`：

| 类型 | 参数 | 含义 | 上限 |
|------|------|------|------|
| `knowledge.update` | `kbId` | 本任务可通过 `kb_submit_revision` 修改该知识库 | Agent 挂载了该知识库且声明了 `update` 动作 |

`writes` 只能收窄，不能放宽：步骤可新建文件的区域 = Agent 基础写入范围 ∩ `writes`。

### 4.4 验收检查

| 检查 | 通过条件 |
|------|---------|
| `file-exists` | 本步至少产生一个产物，且文件实际存在 |
| `format` | 产物扩展名属于 `outputs.formats`（可选 md / txt / html / json / js / css / png / jpeg / webp / mp4）；HTML 格式检查要求可解析且包含 `html` 或 `body` 元素 |
| `sources-cited` | 产物带非空的 `source_versions` |
| `wiki-effective` | 本任务内至少一次 `kb_submit_revision` 返回 `effective: true` |

文本产物遵守 256 KiB 上限和只能新建规则。json / js / css 仅在 `outputs.directory` 内、且经 `outputs.formats` 显式声明时允许文件工具读写，读取仍需对应资料源授权；其他资料目录不开放这些新增格式。`write_file` 写 JSON 前始终用 `JSON.parse` 校验，不依赖 `requiredChecks`，非法 JSON 返回 400「产物 JSON 格式不正确。」。预览、上传和草稿规则不受产物格式声明影响。

检查不通过时任务标为 `needs-review` 并推送给客户端，不自动重试，不阻断后续消息。

### 4.5 让模型自己决定"该启动哪个 workflow"

工具 `propose_task({ workflow, params, text, reason })`：模型可以提议，但不能自己批准。调用后生成一条状态为 `proposed` 的任务并推送给客户端；用户确认后才在**用户身份**下核对授权并排队执行，可以附补充说明。普通对话里需要维护知识库时，模型不必再让用户自己去找入口。

- 资源规则里列出 Agent 启用的 workflow（id、名称、参数名、步数），模型据此提议。
- 提议工具需要权限门提供的会话身份（数据层模式）；每个会话最多 3 个待确认提议。
- Agent 必须在 `tools.allow` 里显式允许 `propose_task`。

### 4.6 任务记录与兼容

- 迁移 `003-workflows.sql`：`tasks` 新增 `workflow`（默认 `chat`）、`params`、`checks`，状态增加 `needs-review`，把已有的 `knowledge` 列转换为 `workflow = 'knowledge-maintain'`。
- 迁移 `004-workflow-steps.sql`：新增 `step`、`note`（确认时的补充说明），状态增加 `waiting`、`cancelled`。
- 迁移 `005-task-proposals.sql`：新增 `reason`（提议理由），状态增加 `proposed`。
- 迁移 `024-feedback-single.sql`：新增 `feedback` 和 `single_workflow`，待处理反馈随任务持久化，部分唯一索引按部署与 workflow id 约束占用。
- 迁移 `022-workflow-revise.sql`：新增 `revise_count`（任务字段 `reviseCount`），记录本步重做次数，范围为 0–10；继续到下一步时归零。
- 消息里旧的 `knowledge` 字段兼容一个版本，映射为 `knowledge-maintain`。
- workflow 属于 Agent 描述符，`CONTRACTS.agent` 为 2。`sessions:upgrade` 识别"知识维护改为 workflow 没有扩大权限"，可以为旧会话登记兼容映射。

---

## 5 自主性：谁决定什么

| 层 | 由谁决定 | 决定的内容 |
|----|---------|-----------|
| 用户 | 人 | 要做一件什么事；在确认点拍板 |
| Workflow | 服务端，按配置 | 能动用哪些权限；做到什么算完成；哪里必须停下来 |
| Codex 执行循环 | 模型 | 怎么做：拆解、顺序、工具、次数、换方法、何时收尾 |
| Skill | 模型 | 方法参考，自行决定用不用 |

**跨轮次的自主推进**：本阶段通过 `features.goals=false` 关闭 Codex 原生线程目标与目标工具，避免自动轮次绕过任务队列和权限门。模型通过 `propose_task` 提议任务。

---

## 6 原生上下文与能力边界

下表说明原生能力与服务配置的关系。本机模拟模型可检查上下文与协议，不能验证真实模型主动使用 Skill 的效果。

| 原生行为 | 行为说明 | 本阶段处理 |
|--------|------|-------------|
| Skill 放在 `CODEX_HOME/skills` | 被发现（scope `user`），显式调用时正文注入 | Skill 安装位置确定为 `CODEX_HOME/skills` |
| 已启用 Skill 的名称、描述、路径 | 进入模型上下文；被禁用的不出现 | 通过 `skill_read` 读取已启用 Skill |
| 被禁用的 Skill 直接作为输入项发给 Codex | Codex 不注入正文 | 我们的检查之外还有一层保护 |
| workspace 及其上级目录的 `AGENTS.md` | **均被加载**进模型上下文 | 启动参数设置 `project_doc_max_bytes=0`；角色指令本来就走 `instructions_template` |
| 用户真实 HOME 的 `~/.agents/skills` | 会被发现 | `verifySkills` 关闭未声明的 Skill |
| 规划类工具 | 没有 `update_plan`；有 `create_goal / get_goal / update_goal` | 见第 5 节 |
| 设置线程目标后 | **Codex 自动连续发起轮次**，直到 `update_goal(complete)` | 启动参数设置 `features.goals=false`，并校验有效开关 |
| `request_user_input` | 对模型可见，但默认模式下返回 "unavailable in Default mode"，轮次照常完成 | 不处理 |

---

## 7 验证命令与边界

在本阶段目录运行 `npm test`；检查 Codex 行为时运行 `npm run test:protocol`、`npm run test:codex-tools`；检查权限、任务表或知识库时运行 `npm run test:data`。

角色提示词与 `write-article` Skill 均保留方法说明。`skill_read` 支持读取 Skill，但真实模型是否主动读取、如何遵循方法，仍需真实模型评估；本机模拟模型不能证明这一点。

---

## 8 待验证与风险

| 项 | 说明 |
|----|------|
| 多步流程中的会话上下文 | 每步是同一会话的新 Turn，模型能看到前面步骤的历史；步骤处于 `waiting` 时可用 `POST /tasks/revise`、CLI `/revise <意见>` 或网页“修改”按意见重做当前步。同一步最多 10 次，保留已确认部分，产物使用新文件名，权限不扩大 |
| 旧会话 | 描述符变化后旧会话需 `sessions:upgrade` 登记映射，否则按现有规则拒绝续用、要求新建会话 |
