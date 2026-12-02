---
name: prototype-builder
description: 用户要把 Agent 线框或高保真设计实现成可交互的单文件 HTML 原型时使用；不用于改变设计需求、开发后端或部署真实产品。
---

先读 [总流程与产物约定](../agent-design-flow/SKILL.md)。所有路径相对于用户自己的工作区；只新建版本，不覆盖历史文件。使用最新且已获用户确认的输入版本；较新的未确认版本不能替代确认记录。当前阶段经用户明确选择「继续」后才进入下一阶段；「修改」重做当前步，「结束」保存进度并停止。

# 单文件交互原型

改编自官方 web-artifacts-builder；来源与修改见 [NOTICE.md](NOTICE.md)，许可证见 [LICENSE.txt](LICENSE.txt)。官方 [初始化脚本](scripts/init-artifact.sh)、[打包脚本](scripts/bundle-artifact.sh) 和 `scripts/shadcn-components.tar.gz` 原样保留，不在 K1 执行联网安装。

## 触发条件

- 要把线框或高保真设计实现成可交互的单文件 HTML 原型时使用，通常由 frontend-design 在高保真阶段调用。
- 不用于改变设计需求、开发后端或部署真实产品。实现方式只影响怎么做，不改 PRD、线框和已确认的主题。

## 执行步骤

1. **读输入。**读取最新已确认的 PRD、线框、`theme-v<n>.json`，以及 frontend-design 结构提案的确认记录。
2. **选实现方式。**
   - **复杂方式**：多个页面共享同一份任务数据、有路由或多步表单时，用官方 React、TypeScript、Vite、Tailwind、shadcn/ui 技术栈，以 Parcel 和 html-inline 打成单文件。例如发红包的选人、改额、确认、回执、记录要共享同一任务状态，不能分别写成互不相干的静态页。
   - **简单方式**：其余情况直接生成单个 HTML，内嵌 CSS、JS 和示例数据。简单的线框评审页不需要引入构建链。
3. **按环境构建。**复杂方式分两种环境，见下方“复杂方式的两种环境”。构建项目和临时输出放在隔离的临时目录，不放进只能新建的 `outputs/`。
4. **接入令牌与定位。**主题令牌通过 CSS 变量注入，以已确认的 `theme-v<n>.json` 为来源，不散落硬编码的颜色与尺寸；只允许已定义的令牌映射，不把未经校验的值拼成 HTML。页面、路由和示例数据按下方“两种方式共同遵守”实现。
5. **检查打包后的文件。**检查最终打包文件，而不只看源码：页面和状态齐全；所有 `data-screen`、`data-state`、`data-group` 对应正确；所有 `(screen,state)` 都能用 hash 定位，入口刷新与 `hashchange` 都有效；图标、资源、代码和样例数据都已内嵌。关闭网络后完整打开单文件，检查总览和每个状态的操作；复杂流程至少验证一条任务从入口到结果的数据一致性。
6. **布局检查。**交付前必须通过 [layout-qa](../layout-qa/SKILL.md)，首版和每次改版都检查全部屏幕与状态：运行时调用 `check_design`（K3a-2 提供），开发侧运行 `node app/scripts/layout-check.mjs <html>`。错误修好再展示，不能把生成成功当成校验通过。
7. **保存与交付。**最终产物为 `prototype-v1.html`，后续 `prototype-v<n>.html`，不覆盖既有产物。用嵌入预览交付，不截图；运行环境不支持验证时明确写“未验证”和原因，不把编译成功当成交互通过，也不把构建成功当成用户确认。

### 复杂方式的两种环境

**用户本地开发侧**：可以按官方方式用 npm 安装工具链。脚本实为 pnpm 命令：初始化脚本在缺少 pnpm 时执行 `npm install -g pnpm`，随后通过 pnpm 创建 Vite 工程、安装 Tailwind/shadcn 等依赖；打包脚本也会安装 Parcel 和 html-inline。不可把脚本描述成“仅 npm”或“无需联网”。先检查本地 Node（本仓库要求 ≥24）、包管理器、联网授权与仓库依赖规则，在独立的原型项目中操作，不改脚手架的依赖清单。

从 Skill 目录运行初始化命令，参数为新的临时工程路径，再在生成的工程根目录运行打包脚本：

```bash
bash scripts/init-artifact.sh <临时原型工程目录>
cd <临时原型工程目录>
bash <此Skill目录>/scripts/bundle-artifact.sh
```

初始化后在 `src/` 开发 React/TS，入口保留 `index.html`。官方打包脚本会清理工程内的 `dist` 和 `bundle.html`，所以只在本次专用的临时工程里执行。成功后核对 `bundle.html` 的离线完整性，把它保存为新版本 `prototype-v<n>.html`。

**工作室运行时**：复杂原型调用 build_prototype，传 path、html 和 jsx。html 放入大纲、所有静态 section、主题变量和一个 `<!--studio-app-->`。在 jsx 中用 `Studio.createRoot` 挂载，使用 `Studio.React` 的状态、`Studio.Button`、`Studio.Card` 等预装组件及 Tailwind 类，无需 import。保持 hash 定位与独立的示例状态，多个页面共享 React 状态。构建在专用容器中进行，生成后调用 check_design。

### 两种方式共同遵守

- HTML 必须是可离线打开的单文件，只用系统字体栈。每屏使用 `<section data-screen="<id>" data-state="<状态>" data-group="<分组>">`；支持 `#screen=<id>&state=<状态>` 只显示对应屏，且监听地址变化。内嵌 `design-outline`（`application/json`），结构与总流程一致。固定状态词表为 default、first-use、permission、loading、empty、error、recovery；自定义状态列入大纲。工作室中嵌入预览，不截图。
- 路由必须与屏幕定位兼容：`#screen=<id>&state=<状态>` 是外部预览入口，优先于上次保存的路由。
- 每个状态提供可重复装载的独立示例数据；直接进入确认页或回执页时，也要补齐演示所需的上游任务数据。用户从入口操作时，按真实顺序共享数据，修改后反映在确认、回执和记录中。不依赖真实接口或联网请求。
- React 等动态页面也把 `design-outline` 作为静态的 `application/json` 脚本写进最终 HTML，让工作室不执行页面 JS 也能读取。

## 正反例

**正例：共享状态的多步流程。**原型有“选人 → 改额 → 确认 → 回执”四屏。用复杂方式，四屏共用一份 React 状态：在改额屏把金额改成 88，确认屏和回执屏都显示 88。直接用 `#screen=receipt&state=default` 打开回执屏时，也装载了一份完整的示例任务，不会出现空白或报错。

**正例：简单页面不上构建链。**一个只有说明和一个表单的评审页，直接写单个 HTML，内嵌 CSS 与 JS，不初始化 Vite 工程。

**反例：**

- 四屏分别写成静态页，改额后确认屏仍显示旧金额。
- 只看源码就宣布完成，没有检查打包后的 `bundle.html` 是否离线完整。
- 在 `outputs/` 里初始化原型工程，或修改脚手架自己的 `package.json` 依赖。
- 跟用户说“打包脚本只用 npm、不需要联网”。
- 原型里写死 `#2455a4` 这样的颜色，而不是引用主题令牌的 CSS 变量。
- 原型请求真实接口，断网后打不开。

## 验收清单

- [ ] 实现方式与需求匹配：共享数据、路由或多步表单用复杂方式，其余用简单方式；没有改动 PRD、线框和已确认主题。
- [ ] 构建工程与临时输出在隔离目录；没有修改脚手架的依赖清单。
- [ ] 最终文件是离线单文件，只用系统字体；断网后能完整打开。
- [ ] 打包后的文件里 `design-outline` 为静态 JSON，所有 `(screen,state)` 都能用 hash 定位，并响应 `hashchange`。
- [ ] 每个状态都有独立示例数据；复杂流程至少一条任务从入口到结果数据一致。
- [ ] 颜色与尺寸来自已确认 `theme-v<n>.json` 的 CSS 变量，没有散落的硬编码。
- [ ] 布局检查通过；无法验证时标了“未验证”并写明原因。
- [ ] 新建为 `prototype-v<n>.html`，没有覆盖旧版本；构建成功没有被当成用户确认。

## 在工作室运行时

采用 studio-contract 约定的 inputs/drafts/ 草稿与产物格式，按 role.md 和本步 goal 读取输入、记录版本及反馈。开发侧的脚本与模板归档不随运行时副本携带，运行时不执行脚本；用 check_design 代替本机布局脚本。简单方式直接写 HTML；复杂原型使用 build_prototype 离线编译 React JSX、Tailwind 与 shadcn 组件。运行时的主题阶段只生成候选、样页和检查结果，用户在前端确认双选后由 hifi 开头核对草稿并保存 theme 版本，再检查实际组合并制作原型。结构化草稿及固定触发文字以 studio-contract 为唯一来源。写入或工具结果不明先核对，不自动重试；结束只回一两句摘要与产物位置。
