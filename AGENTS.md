# AGENTS.md：在本仓库里改代码与文档的规范

## 用这个脚手架做自己的 Agent

设计 Agent 的页面时，用 [agent-design-flow](.agents/skills/agent-design-flow/SKILL.md) 以及它串起的各阶段 Skill。

创建、扩展和上线 Agent，分别使用 [new-agent](.agents/skills/new-agent/SKILL.md)、[extend-agent](.agents/skills/extend-agent/SKILL.md)、[go-production](.agents/skills/go-production/SKILL.md)；Claude Code 的同名 Skill 位于 `.claude/skills/`。
设计包交付后用 [build-from-design](.agents/skills/build-from-design/SKILL.md) 在本机落地和开发，完成后用 [flow-walkthrough](.agents/skills/flow-walkthrough/SKILL.md) 巡查真实产品。
不支持 Skill 的助手可用 [可复制提示词](app/docs/prompts.md)。
在 `app/` 下运行 `npm run agent:check -- <agent.json 路径>` 检查 Agent，运行 `npm run production:check` 检查生产准备。
一个部署放多个 Agent：`npm run agent:use -- <默认 Agent> <其他 Agent>…` 写入注册表，`npm run agent:check -- config/runtime/project.json` 检查整体，示例见 `app/examples/web-team/`，说明见 [多 Agent](app/docs/multi-agent.md)。
本文件其余部分是“修改脚手架本身”的规范。

给在这个仓库里工作的 AI 编码助手和贡献者。人类贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，两份冲突时以本文件为准。所有说明、注释、提交信息、报告都用中文；专有名词与协议方法名原样保留（Thread、Turn、Item、`turn/start`、`thread/resume`、App Server 等）。

## 1. 先弄清改哪里

| 目录 | 是什么 | 规则 |
|---|---|---|
| `app/` | 持续开发的脚手架（s18 内核，默认单节点） | 新功能和缺陷修复先落在这里 |
| `stages/sNN-*/` | 教学快照，默认冻结 | 只修影响教学正确性的问题；改后在 `course/` 运行 `npm run course:build`，并跑 `node stages/verify.mjs --docs-only` |
| `course/` | 课程网站与 s03–s11 演示部署 | 独立 npm 包，无依赖 |
| `docs/reports/` | 带日期的分析报告 | 生成后不再修改 |
| 验证记录（`*verification*.json`） | 脚本生成 | 不手工编辑 |

- 只改任务需要的文件。不顺手重构、不顺手改风格、不扩大范围；发现范围外的问题写进报告，不要自己改。
- 一个分支只做一件事。

## 2. 写代码

- **运行时**：Node.js ≥ 24，ES 模块（`.mjs`）。
- **依赖**：只用 Node 内置模块和该包 `package.json` 里已有的依赖。不新增依赖；也**不要手写第三方库的替代实现**（协议客户端、解析器、加密等）。确实需要新依赖时，停下来说明理由。
- **跟周围代码一致**：命名、缩进、注释密度、错误处理方式都照所在文件的写法。
- **注释**：中文，写"为什么"和边界条件，不复述代码在做什么。
- **用户可见的文字**（报错、提示、CLI 输出、网页文案）用中文，说清"出了什么问题、该怎么办"。
- **数值与门槛按"教程够用"定**：单节点全套按 2 GB 内存设计。不要擅自抬高资源门槛、超时、重试次数、限额；任务说明给了数值就照用。
- **不确定就停下**：执行到一半、结果说不清的任务，不自动重试、不重发，标成待核对交给人决定（与 s04、s08 的语义一致）。
- **身份由服务端认定**：不信任请求体或工具参数里自称的用户、角色、路径；新接口必须走现有的认证、归属与门禁（s09、s13、s15）。
- **默认只监听 127.0.0.1**；容器内才监听 0.0.0.0，对宿主只发布到回环地址。
- **密钥**：
  - 只放在 `.env`（权限 600），不写进代码、测试快照、日志、命令行参数；
  - 任何输出都不能打印密钥、口令、令牌，报错只列变量名；
  - 新增配置项时同步更新对应目录的 `.env.example`，只写占位值。
- **CODEX_HOME 的运行时文件**：Codex 会在 `CODEX_HOME/tmp/arg0/` 下建软链接，并以用户 uid 建 0600 文件。遍历、复制、迁移、备份 CODEX_HOME 时：跳过顶层 `tmp/`，不跟随软链接（跳过，而不是报错），读用户文件走同 uid 的辅助进程。
- **不要为了通过检查而改名、删断言、加跳过**。检查不合理时说出来。

- **给 shell 当数据捕获的 Node 输出**（`$(node …)`、管道）只写纯字符串：`process.stdout.write(String(value))`。不要用 `console.log` 输出数字或对象，终端设了 `FORCE_COLOR` 时会被加上颜色控制符。相关测试要在 `FORCE_COLOR=1` 下也能通过。
- **模型生成的内容一律当不可信输入**（HTML、Markdown、文件名、图片）：
  - 网页里的文本只用 `textContent` 显示；
  - HTML 只在 `sandbox` iframe（不加 `allow-same-origin`）配合 CSP `sandbox` 下预览；
  - 上传文件同时校验扩展名与文件头。

## 3. 测试

- 新行为要有测试；修缺陷先写一个能复现它的测试。
- **测试替身必须与真实实现语义一致**（错误类型、状态码、返回结构）。替身比真实实现宽松，会把缺陷藏起来。
- 每个包的测试分层：

| 命令 | 内容 | 环境要求 |
|---|---|---|
| 根目录 `npm test` | 所有包的离线测试、端口测试、课程一致性、文档与隐私检查 | 与 CI 相同 |
| `npm --prefix app test` | 离线单元测试 | 无 |
| `npm --prefix app run test:ports` | 真实 HTTP、CLI 子进程 | 本机端口 |
| `npm --prefix app run test:data` | 临时 PostgreSQL、Redis（含分片与副本接管） | `initdb`、`pg_ctl`、`redis-server` |
| `npm --prefix app run test:web` | 网页的真实浏览器流程 | Chrome |
| `npm --prefix app run test:web:data` | 多 Agent 网页的真实浏览器流程（临时 PostgreSQL、Redis） | `initdb`、`pg_ctl`、`redis-server`、Chrome |
| `app/scripts/e2e-compose.sh` | 从零生成配置、构建、启动，端到端验收 | Docker；只在干净检出目录运行 |
| `npm --prefix course run test:web`、`course:check` | 课程网站、工作台与课程一致性 | Chrome |

- **跑不了不等于通过**：环境不允许的测试，在报告里如实写"未运行"和原因，并给出运行命令。
- 涉及用户隔离、权限、文件属主的改动，要在真实 uid 的 Linux 容器里验证，不能只靠本机测试。
- **CI 失败先看日志**（`gh run view <id> --log-failed`）找到具体错误，再判断原因；不要当偶发直接重跑。
- **同一类失败反复出现时**，停下来核对前提是否成立，换思路，不要逐个打补丁。

- **测试替身也会制造假问题**：真实 HTTP 测试报出越权一类的安全问题时，先在真实 PostgreSQL 路径（`npm run test:data`）上核对，再下结论；是替身的问题就修替身，不改断言、不在接口层补判断。
- **浏览器测试不要按控制台文案匹配**（不同版本措辞不同），用浏览器调试协议的结构化字段判定，例如 `Log.entryAdded` 的 `source`、`securitypolicyviolation` 事件的 `effectiveDirective`。

## 4. 文档与课程

- 章节 README 结构：要回答的问题 → 核心概念 → 分工：Codex 做什么，我们做什么 → 跑起来看看 → 关键代码 → 小结 → 下一章。`stages/verify.mjs` 会检查。
- README 只讲概念和道理；参数、数值、实现细节放 `docs/design.md`。
- `javascript` / `sql` 代码块必须逐行摘自本阶段源码（省略处用 `// …`）。
- 不写项目改造史和新旧对比（"原来/现在""之前/之后"）。"上一章做到 X，这章加 Y"可以。
- 写进文档的事实先对照源码核实；引用官方说法要概括并附链接。
- 机制演示里，专有名词与协议方法名保留原样，只去掉代码表达式。

## 5. 隐私（仓库公开）

- 不写本机绝对路径（`/Users/…`、`/home/…`、`/var/folders/…`），用相对路径或 `<仓库根目录>`。
- 不写真实服务器地址、IP、个人邮箱与账号。示例域名用 `example.com`，部署示例用 `root@<服务器地址>`。
- 提交前运行 `npm run privacy`。确属示例的行，在行内加 `privacy-check: allow`。

## 6. 提交与 PR

- 分支前缀：`feat/`、`fix/`、`docs/`、`refactor/`、`test/`、`chore/`。
- 提交信息用 Conventional Commits，描述用中文：`<类型>(<范围>): <做了什么>`；正文写为什么这样做、影响与验证。
- PR 说明写清：背景、改动、验证（运行了哪些命令、结果数字）、已知限制。
- 不把任务报告、日志、临时文件提交进仓库（`docs/reports/` 里的正式报告除外）。
- 不叠 PR：上一个合并、main 的 CI 通过后，再开下一个。
