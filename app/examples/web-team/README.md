# 小网页团队

三个可以直接对话、也可以被协作流程雇用的 Agent，一起把一个想法做成静态网页：

| Agent | 做什么 | Skill |
| --- | --- | --- |
| 产品 `product`（默认） | 把想法和资料写成一页 PRD | write-prd |
| 设计 `designer` | 按 PRD 画低保真线框；页面做好后对照 PRD 巡查，给出通过或打回的结论 | wireframe、page-review |
| 开发 `developer` | 按 PRD 和线框写自包含的静态网页，按巡查意见修改 | build-page |

三个包都按本体格式 1.3 编写：角色含立场与规程，每个 Skill 都有触发条件、执行步骤、正反例和验收清单；对话出口和岗位出口（`exits.chat`、`exits.post`）都开放。它们共用 `app/workspace` 工作区，各自的资料源和产物目录互不相通：非默认 Agent 的目录在用户工作区的 `agents/<id>/` 下。协作流程会在每次运行的项目目录里交接和发布岗位产物。

## 检查与启用

在 `app/` 目录运行：

```bash
npm run agent:check -- examples/web-team/project.json
npm run agent:use -- examples/web-team/project.json
npm run up
```

`agent:use` 把 `project.json` 里的 Agent 列表写进 `config/runtime/project.json`，并清空 `.env` 里的 `AGENT_DEFINITION`，服务就按多 Agent 启动。多 Agent 需要 PostgreSQL 数据层，`npm run up` 启动的部署已经带上。

默认 Agent 继承部署里已有的会话与文件，第一次以多 Agent 启动后就不能再换。部署里已经有数据时，把一直在用的 Agent 写在第一个，它就是默认 Agent，例如继续以设计工作室为默认：

```bash
npm run agent:use -- agents/studio/agent.json examples/web-team/product/agent.json examples/web-team/designer/agent.json examples/web-team/developer/agent.json
```

用 `npm run setup` 创建的管理员试用即可，管理员不受套餐限制。普通用户默认是 basic 套餐：只能用默认 Agent，也没有读 Skill 的 `skills` 工具组；管理员运行 `npm run plan:assign -- <用户名> pro` 后才能完整使用三个 Agent。更多约束见 [一个部署放多个 Agent](../../docs/multi-agent.md)。

## 协作流程

`flows/web-squad/flow.json` 把三个 Agent 排成一条流水线：产品写 PRD → 你确认 → 设计画线框 → 开发做页面 → 设计对照 PRD 巡查（不通过就返工，最多两次）→ 你验收。注册表的 `flows` 已经列出它，`npm run flow:check -- examples/web-team/project.json` 可以检查。格式和 `/runs` 接口见 [协作流程](../../docs/flows.md)。

## 试一试

1. 按[协作流程](../../docs/flows.md#运行-api)创建 `web-squad` 运行，把想做的网页写在 `input` 里。
2. 读取 `GET /runs/:id`；状态到 `waiting` 时，查看 `steps/write_prd/1/artifacts/prd` 暂存产物，按 PRD 内容批准或写意见打回。
3. 第二次到 `waiting` 时，查看页面与巡查结论；验收批准后运行到 `completed`，已发布产物列在 `artifacts` 中。
