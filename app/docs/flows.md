# 协作流程（Flow）

协作流程把几个 Agent 排成一条流水线：谁在哪个岗位、每个岗位能读写哪些目录、每一步产出什么、做完去哪一步、哪里要人拍板。它只规定分工和终点；每一步具体怎么做，仍由岗位 Agent 自己的 Codex 执行循环决定。

当前提供流程的声明、装载与检查；服务端按流程执行（岗位任务、暂存与发布、关口、返工）尚未提供。

## 放在哪里、怎么启用

```
flows/<流程 id>/
  flow.json        流程声明
  tasks/<节点>.md   可选：节点的任务说明
```

在 `config/runtime/project.json` 的多 Agent 写法里用 `flows` 列出流程文件（最多 8 个，路径相对 `app/`）：

```json
{
  "agentDefinitions": ["examples/web-team/product/agent.json", "examples/web-team/designer/agent.json", "examples/web-team/developer/agent.json"],
  "defaultAgent": "product",
  "flows": ["examples/web-team/flows/web-squad/flow.json"]
}
```

流程只在多 Agent 写法里生效（`agentDefinitions` 可以只列一个 Agent）。服务启动时与 Agent 一起装载，任何流程有错误就拒绝启动。`npm run agent:use -- <默认 Agent> <其他 Agent>…` 只换 Agent 列表，会保留已有的 `flows` 并一起检查。

## 检查

```bash
npm run flow:check -- examples/web-team/project.json                               # 注册表里的全部流程
npm run flow:check -- flows/my-flow/flow.json config/runtime/project.json         # 单个流程，按这份注册表核对岗位
```

第二个参数省略时按部署当前的 `config/runtime/project.json` 核对。`npm run agent:check -- config/runtime/project.json` 与 `npm run production:check` 也会检查注册表里的流程。

## flow.json

| 字段 | 说明 |
| --- | --- |
| `schemaVersion` | `"1.0"` |
| `id` | 小写字母开头，小写字母、数字、连字符，2–48 位 |
| `name`、`description` | 显示名称与一句话说明（`description` 可选） |
| `maxSteps` | 一次运行最多执行的节点数（1–50），要给返工留余量 |
| `posts` | 岗位，见下表；最多 16 个 |
| `artifacts` | 产物 id → 项目工作区内的相对文件路径（带扩展名）；最多 50 个 |
| `entry` | 入口节点 id |
| `nodes` | 节点列表（2–50 个），见下文 |

岗位 `posts.<岗位 id>`：

| 字段 | 说明 |
| --- | --- |
| `agent` | 注册表里的 Agent id；该 Agent 必须开放岗位出口（`exits.post`，本体格式 1.3） |
| `reads` | 可读的项目目录；`inputs` 是运行开始时写入的需求原文 |
| `writes` | 可写的项目目录，不能是 `inputs/` 或其中的目录 |
| `tools`、`skills` | 可选：只能是该 Agent 已有工具、Skill 的子集，用来收窄 |

节点：

| 类型 | 必填 | 可选 | 说明 |
| --- | --- | --- | --- |
| `task` | `post`、`outputs`、`next`，以及 `goal` 或 `task` 二选一 | `label`、`inputs`、`checks` | 岗位 Agent 干一件活，产出 `outputs` |
| `review` | 同 task（没有 `next`），另有 `pass`、`fail`、`maxRetries`（1–3）、`verdict` | `label`、`inputs`、`checks` | 审查；结论只看 `verdict.artifact` 这个 JSON 产物里 `verdict.field` 的值，`"pass"` 走 `pass`，`"fail"` 走 `fail` |
| `gate` | `next`、`reject` | `label`、`goal` | 运行的主人拍板：批准走 `next`，打回走 `reject`（打回要写意见）；`goal` 告诉主人要看什么 |
| `done` | | `label` | 结束 |

`goal` 是一段任务说明；`task` 指向流程目录里的 `.md` 模板，适合较长的说明。`checks` 只能写 `file-exists`、`format`，在声明的产物必须存在之外再检查格式。

## 装载时检查什么

- 岗位：Agent 已注册且开放岗位出口；`tools`、`skills` 只能收窄。没有节点使用的岗位只给建议。
- 产物：路径合法、带扩展名、互不相同也互不包含，不放在 `inputs/` 里；扩展名在产出它的岗位 Agent 的 `outputs.formats` 里。
- 读写方向：节点的 `outputs` 在岗位 `writes` 内，`inputs` 在岗位 `reads` 内。
- 每个产物恰好由一个节点产出；返工要回到这个节点，而不是另找节点重写。
- 跳转目标都存在；`gate.reject` 和 `review.fail` 只能指向另一个 task 或 review 节点；`review.verdict.artifact` 是本节点产出的 `.json`。
- 从入口走得到每个节点，每个节点都走得到某个 `done`，入口到结束的最短步数不超过 `maxSteps`。最短步数按所有跳转（含打回与返工）计算，不含返工圈，`maxSteps` 要自己给返工留余量。
- 任务模板在流程目录内，是非空的独立普通文件，不跟随符号链接，不超过 128 KiB。

流程的内容哈希覆盖 `flow.json` 和引用的任务模板；集群各节点的成员指纹也包含它，节点之间的流程必须一致。

## 示例

[小网页团队](../examples/web-team/flows/web-squad/flow.json)：产品写 PRD → 你确认 → 设计画线框 → 开发做页面 → 设计对照 PRD 巡查（不通过就返工，最多两次）→ 你验收 → 完成。
