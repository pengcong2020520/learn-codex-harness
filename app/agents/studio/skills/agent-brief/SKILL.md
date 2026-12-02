---
name: agent-brief
description: 用户要填写 Agent 资料卡、梳理定位与核心任务或补充设计前的信息时使用；不用于直接写代码、替代 PRD 或一般聊天。
---

先读 [总流程与产物约定](../agent-design-flow/SKILL.md)。所有路径相对于用户自己的工作区；只新建版本，不覆盖历史文件。使用最新且已获用户确认的输入版本；较新的未确认版本不能替代确认记录。当前阶段经用户明确选择「继续」后才进入下一阶段；「修改」重做当前步，「结束」保存进度并停止。

# 资料卡与深度引导

## 触发条件

- 用户要填写 Agent 资料卡、梳理 Agent 的定位与核心任务，或在设计前补充信息时使用。这是设计流程的第一步，产出的资料卡是 PRD 的输入。
- 不用于直接写代码、替代 PRD 或一般聊天。资料卡已确认、用户要写需求时，转 prd-spec。

## 执行步骤

1. **发空白资料卡。**先发出下方空白资料卡让用户填写，说明可以只填一部分。用户回应前不要擅自填完；已有信息先保留，避免重复询问。
2. **追问空缺。**对空缺或含糊的字段追问，每轮最多 5 个问题，每题给 2–4 个有明确差异的选项，标出推荐项及理由，同时允许自由回答。问题只围绕会改变范围、页面、权限、验收的选择；已明确的内容不重新提问。
3. **控制澄清轮数。**与 PRD 共用最多约 3 轮澄清预算，读取并更新 `decisions-v<n>.json` 的 `clarificationRounds`。在有限轮次内把推断、冲突和关键选择一起呈现。到轮数上限仍有影响行为或权限的分歧，说明阻塞并让用户选择修改范围或结束，不编造认可，也不无限追问。
4. **处理推断与暂缓项。**推断只有经用户认可才写成已确认字段。用户说“以后再说”的内容，记为本期不做或假设，附原话和理由。
5. **写入资料卡。**理解后写入完整资料卡，新建 `outputs/design/<项目 id>/brief-v1.md`（后续递增）。正文按下方字段组织，附同内容的 JSON，标出每个字段来自用户提供还是引导推断。
6. **请用户确认。**展示资料卡，请用户确认具体版本，再进入 PRD。

### 资料卡字段

| 字段 | 用户填写 |
|---|---|
| Agent 名称 | |
| 一句话定位 | |
| 目标用户与使用场景 | |
| 要解决的核心任务（可多个） | |
| 交付物形式 | |
| 资料来源（上传、知识库、联网） | |
| 需要人确认的环节 | |
| 端（Web / App / 两者） | |
| 必须有的页面或功能 | |
| 明确不做的事 | |
| 参考产品或参考图 | |
| 成功标准 | |
| 对模型的要求（看图、联网、成本） | |
| 权限与隐私要求 | |

### 结构化 JSON

每个字段都使用 `{ "value": ..., "source": "user" 或 "inferred", "evidence": "用户依据或认可原话" }`。示例值要换成项目实际内容，不把空值当确认。列表字段的 value 为数组，模型与隐私字段可用对象。

```json
{
  "schemaVersion": 1,
  "projectId": "sample-agent",
  "clarificationRounds": 1,
  "fields": {
    "name": {"value":"任务助手","source":"user","evidence":"名称叫任务助手"},
    "positioning": {"value":"帮助个人整理任务","source":"user","evidence":"帮我整理任务"},
    "audienceAndScenarios": {"value":["个人每日规划"],"source":"inferred","evidence":"用户认可个人每日规划"},
    "coreTasks": {"value":["记录和查看任务"],"source":"user","evidence":"记录并查看任务"},
    "deliverables": {"value":["任务清单"],"source":"user","evidence":"输出清单"},
    "sources": {"value":["手动输入"],"source":"user","evidence":"先手动输入"},
    "confirmationPoints": {"value":["清单保存前"],"source":"user","evidence":"保存前确认"},
    "platforms": {"value":["Web"],"source":"user","evidence":"只做 Web"},
    "requiredPagesAndFeatures": {"value":["任务列表","创建任务"],"source":"inferred","evidence":"用户认可这两页"},
    "outOfScope": {"value":["团队协作"],"source":"user","evidence":"团队协作以后再说，本期聚焦个人"},
    "references": {"value":[],"source":"user","evidence":"没有参考产品"},
    "successCriteria": {"value":["能完成创建并在列表找到新任务"],"source":"user","evidence":"先保证这条流程"},
    "modelRequirements": {"value":{"image":false,"web":false,"cost":"使用现有配置"},"source":"user","evidence":"不用看图联网"},
    "permissionsAndPrivacy": {"value":{"visibility":"仅本人","retention":"用户主动删除前保留"},"source":"inferred","evidence":"用户认可仅本人可见及保留方式"}
  }
}
```

## 正反例

**正例：只填了一部分。**用户只填了“名称：任务助手；定位：帮我整理任务”。保留这两项，挑出会改变范围的空缺一次问完，例如：

> 1. 谁来用？A. 只有自己（推荐：你说的是“帮我整理”）B. 小团队共享 C. 其他
> 2. 任务从哪里来？A. 手动输入（推荐：最简单，本期够用）B. 从日历导入 C. 其他

用户选了 A、A，就把“使用场景”写成 `source: "inferred"`，evidence 记“用户选择只有自己用”。

**反例：替用户做主。**

- 用户还没回应，就自己把十四个字段全部填满，再请用户确认。
- 用户说“团队协作以后再说”，却写进“必须有的功能”，或者干脆不记。应记为本期不做，附原话。
- 第 3 轮后仍在追问细节，或者把用户没表态的推断标成 `source: "user"`。
- 一轮抛出 8 个问题，或问题只有“你觉得呢”而没有选项和推荐。

## 验收清单

- [ ] 用户回应前没有擅自填满资料卡，已有信息没有被重复询问。
- [ ] 每轮最多 5 个问题，每题 2–4 个选项，标了推荐项和理由，允许自由回答。
- [ ] `clarificationRounds` 已更新，与 PRD 合计不超过约 3 轮；到上限仍有分歧时写了阻塞说明。
- [ ] 资料卡新建为 `brief-v<n>.md`，没有覆盖旧版本，十四个字段齐全，附同内容 JSON。
- [ ] 每个字段都有 `source` 与 `evidence`；`inferred` 的字段都有用户认可的原话。
- [ ] “以后再说”的内容记为本期不做或假设，附原话和理由。
- [ ] 请用户确认了具体版本，确认后才进入 PRD。

## 在工作室运行时

采用 studio-contract 约定的 inputs/drafts/ 草稿与产物格式，按 role.md 和本步 goal 读取输入、记录版本及反馈。开发侧的脚本与模板归档不随运行时副本携带，运行时不执行脚本；用 check_design 代替本机布局脚本。简单方式直接写 HTML；复杂原型使用 build_prototype 离线编译 React JSX、Tailwind 与 shadcn 组件。运行时的主题阶段只生成候选、样页和检查结果，用户在前端确认双选后由 hifi 开头核对草稿并保存 theme 版本，再检查实际组合并制作原型。结构化草稿及固定触发文字以 studio-contract 为唯一来源。写入或工具结果不明先核对，不自动重试；结束只回一两句摘要与产物位置。
