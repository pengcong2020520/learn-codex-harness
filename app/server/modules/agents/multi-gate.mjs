import fs from "node:fs";
import path from "node:path";

// 只用 Node 内置模块：配置向导在安装依赖之前就会加载配置模块，这里不能连带引入 ajv 等依赖。
export const MULTI_CLUSTER_ERROR = "多 Agent 暂不支持集群模式（分片迁移与副本尚未覆盖多个家园）";
export const MULTI_DISABLED_ERROR = "多 Agent 模式尚未启用：当前版本只校验 agentDefinitions 配置，请先使用单个 agentDefinition。";

// 读不到或不是多 Agent 写法都按单 Agent 处理，由原来的单 Agent 选择器给出原有报错。
export function hasMultiAgentSelection(root) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, "config/runtime/project.json"), "utf8"));
    return Boolean(config) && typeof config === "object" && !Array.isArray(config) && Object.hasOwn(config, "agentDefinitions");
  } catch { return false; }
}

// 单节点的协调模式（compose 默认的 node-a）没有分片迁移和副本，可以运行多 Agent；配置了多个节点才拒绝。
export function assertMultiAgentCluster(multi, { clusterNodes } = {}) {
  if (multi && clusterNodes?.length > 1) throw new Error(MULTI_CLUSTER_ERROR);
}
