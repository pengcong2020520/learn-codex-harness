# 一个部署放多个 Agent

同一个部署可以声明 1–8 个 Agent。每个用户与每个 Agent 的组合有自己的 Codex App Server、`CODEX_HOME` 和私有工作目录；会话创建时绑定 Agent，之后的消息、任务、工具调用和恢复都回到这个 Agent。

## 配置

在 `config/runtime/project.json` 里用 `agentDefinitions` 和 `defaultAgent` 代替 `agentDefinition`：

```json
{
  "agentDefinitions": ["agents/writing/agent.json", "agents/reviewer/agent.json"],
  "defaultAgent": "writing-assistant"
}
```

`defaultAgent` 填 Agent 的 `agent.id`。可选的 `flows` 列出协作流程文件，见 [协作流程](flows.md)。设置了 `AGENT_DEFINITION` 时仍按单 Agent 运行；Compose 部署要在 `.env` 里把 `AGENT_DEFINITION` 留空，`project.json` 才生效。

也可以用命令写注册表，不用手改这两个文件：

```bash
npm run agent:use -- <默认 Agent> <其他 Agent>…      # 每项是 agents/ 下的包名或 agent.json 路径，第一个是默认 Agent
npm run agent:use -- examples/web-team/project.json   # 直接采用一份写好的注册表
```

命令先做与 `agent:check` 相同的检查，不通过时打印定位、不改任何文件；通过后写入 `config/runtime/project.json`，再把 `.env` 的 `AGENT_DEFINITION` 留空。只给一个 Agent 时仍是单 Agent 切换。示例见 [小网页团队](../examples/web-team/README.md)。

运行 `npm run agent:check -- config/runtime/project.json` 会逐个检查 Agent，并检查下面这些约束：

- id 不能重复，`defaultAgent` 必须在列表里，并开放对话出口（`exits.chat`）；
- 所有 Agent 的 `bindings.workspaceDir` 指向同一个工作区；
- 委派目标必须在列表里，并开放 `exits.post`；
- 同一个 `kbId` 在不同 Agent 中的 `sourceRoot`、`wikiRoot` 必须相同，它们共用同一个知识库；
- 默认 Agent 的资料源、产物目录与任何知识库目录都不能覆盖 `agents/` 和 `projects/`（协作流程每次运行的项目工作区，见 [协作流程](flows.md)）。

`schemaVersion` 1.0–1.2 的 Agent 只开放对话出口。多 Agent 需要 PostgreSQL 数据层。

## 家园与路径

默认 Agent 继承原来的用户目录、会话、记忆和文件。第一次以多 Agent 模式启动时，部署会记下默认 Agent；之后改 `defaultAgent` 会拒绝启动，因为原来的数据需要先迁移，当前不自动迁移。

其他 Agent 的家园：

| 内容 | 位置 |
| --- | --- |
| 原生历史与配置（`CODEX_HOME`） | `.data/users/<用户>/agents/<id>/codex` |
| Codex 工作目录 | `workspace/users/<用户>/agents/<id>` |
| 运行日志 | `.runs/users/<用户>/agents/<id>` |

文件工具仍以用户工作区为根，非默认 Agent 声明的资料源、产物目录和工作流写入范围会自动加上 `agents/<id>/` 前缀，上传目录 `inputs/uploads/`、草稿目录 `inputs/drafts/` 和预览用的产物根也一样（约定目录定义在 `shared/workspace.mjs`）。例如 `outputs` 实际是 `agents/reviewer/outputs`，角色说明里给模型看的也是加了前缀的路径。所以一个 Agent 写不到另一个 Agent 的产物目录。知识库不加前缀，按 Hub 规则共用；Agent 挂载了某个知识库，就能读它的原文。

每个家园只安装该 Agent 白名单里的 Skill，以及 Hub 允许这个用户使用的个人 Skill。

打开集群后，迁移用户和副本复制都会带上每个 Agent 的 `CODEX_HOME`（与默认 Agent 一样跳过 `tmp/`），Agent 的工作区随用户工作区一起复制。各节点必须使用同一份 `project.json` 和 Agent 定义，服务不比对定义内容，只拒绝接收自己注册表里没有的 Agent 家园。改动 Agent 列表后，所有节点一起重启。

## 接口

| 接口 | 说明 |
| --- | --- |
| `GET /agents` | 当前用户能对话的 Agent：`id`、`name`、`description`、`identity`、`starters`、`isDefault`、`ui`（自带前端的入口，没有为 `null`）。Hub 套餐不允许的 Agent 和只开放岗位出口的 Agent 不列出 |
| `POST /sessions` | `{ "agent": "<id>" }` 在指定 Agent 下新建会话；不写用默认 Agent。返回的会话带 `agentId` |
| 无会话的接口加 `?agent=<id>` | 如 `GET /workbench?agent=reviewer`、`GET /tools?agent=reviewer`、`GET /workspace?agent=reviewer`，按该 Agent 的能力与资料范围返回 |
| `GET /workbench` | `paths.uploads`、`paths.drafts` 与 `capabilities.artifactRoots` 是该 Agent 的实际目录；客户端据此上传和列产物，不自己拼路径 |
| 上传、草稿、预览 | `PUT /workspace/files?agent=<id>&path=<paths.uploads>/文件名`、`PUT /workspace/drafts?agent=<id>&name=…`、`POST /previews?agent=<id>`；路径不在该 Agent 的目录下返回 400 或 404。预览地址里签了签发时的 Agent，打开时回到它的运行环境 |
| 带会话的接口 | `threadId` 决定 Agent，`?agent=` 不参与选择；每次请求都按当前套餐复查，套餐收回后返回 404 |
| `GET /sessions` | 每个会话带 `agentId`；单 Agent 部署为 `null` |

不存在或套餐不允许的 Agent 返回 404；只开放岗位出口（`exits.chat: false`）的 Agent 返回 403 `AGENT_CHAT_CLOSED`。默认 Agent 总是可用，其他 Agent 要在用户套餐的 `agents` 里写它的包目录名，例如 `agents/reviewer/` 对应 `reviewer`；管理员不受套餐限制。

## 运行环境上限

每个用户同时运行的 Agent 进程由 `AGENT_USER_RUNTIME_LIMIT` 限制（默认 3，不超过整机上限），整机由 `AGENT_RUNTIME_LIMIT` 限制（默认 4，允许 1–8）。满额时先回收该用户最久未用的空闲进程，再回收整机最久未用的空闲进程；都在忙时返回 503 `RUNTIME_BUSY`，稍后重试。一个 Agent 的进程崩溃，只把这个 Agent 执行中的任务标成待核对，同一用户的其他 Agent 照常执行。

## 网页入口

多 Agent 部署时，`/` 进入通用对话页 `/ui/`；单 Agent 部署不变，默认 Agent 有自带前端时直接进入 `/app/`。

通用对话页在侧栏顶部列出 `GET /agents` 返回的 Agent（头像取 `identity`），会话列表只显示当前 Agent 的会话；当前 Agent 记在地址的 `?agent=` 里，刷新后保持，不在列表里就回到默认 Agent（默认 Agent 有自带前端时，回到第一个可在通用页对话的 Agent）。切换后新建会话、上传、产物列表都按这个 Agent。有自带前端的 Agent 点选后跳到它自己的页面。只有一个可对话的 Agent 时不显示列表。只有默认 Agent 的自带前端由节点在 `/app/` 提供，其他 Agent 声明了 `agent.ui` 时，`agent:check` 会给警告，网页里用通用对话页。

## 当前限制

- 命令行客户端只连默认 Agent。
- 非默认 Agent 的自带前端暂不提供入口。
- 设计工作室的设计工具（`check_design`、`build_prototype`、`check_agent_package`）只认默认 Agent 的 `outputs/`、`inputs/` 路径，工作室要作为默认 Agent。
- 某个 Agent 的定义、角色或 Skill 改动后，只停这个 Agent 的会话与任务；重新加载需要受控重启服务。
