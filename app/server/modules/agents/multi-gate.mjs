import fs from "node:fs";
import path from "node:path";

// 只用 Node 内置模块：配置向导在安装依赖之前就会加载配置模块，这里不能连带引入 ajv 等依赖。
// 读不到或不是多 Agent 写法都按单 Agent 处理，由原来的单 Agent 选择器给出原有报错。
export function hasMultiAgentSelection(root) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, "config/runtime/project.json"), "utf8"));
    return Boolean(config) && typeof config === "object" && !Array.isArray(config) && Object.hasOwn(config, "agentDefinitions");
  } catch { return false; }
}
