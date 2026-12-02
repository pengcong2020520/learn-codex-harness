# 多个场景，同一个内核

- `writing/`：写作示例，保留 inputs/research/drafts/outputs 习惯。
- `customer-support/`：客服示例，使用 handbook/policies、work/replies 与 knowledge/wiki。
- `web-team/`：多 Agent 示例，产品、设计、开发三个 Agent 放在同一个部署里，共用 `app/workspace`；结构与写作、客服示例不同，见 [web-team/README.md](web-team/README.md)。

写作与客服示例都分成两部分：`agent/` 是 Agent 包（`agent.json`、`role.md`，需要时放 `skills/`），`workspace/` 是工作区模板。Agent 包可直接复制修改，工作区相对 `agent.json` 定位（`../workspace`）。提供的资料是合成示例。空目录可能在分发时丢失，先执行：

```bash
AGENT_DEFINITION=examples/customer-support/agent/agent.json npm run agent:init
AGENT_DEFINITION=examples/customer-support/agent/agent.json npm run check
```

启动服务时，在 `app/` 目录首次运行 `npm run setup -- --no-start` 准备配置，再在 `.env` 设置 `AGENT_DEFINITION=examples/customer-support/agent/agent.json`，然后运行 `npm run up`。`npm run up` 会执行迁移、准备目录并启动服务，PostgreSQL 与 Redis 地址由 Compose 注入节点。默认示例由 `config/runtime/project.json` 选择；更换场景无需改内核。写作与客服示例均使用 Wiki，且关闭原生记忆，避免越过知识范围。

本阶段的配置、运行与验证入口见 [README](../README.md)。
