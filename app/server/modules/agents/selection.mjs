import fs from "node:fs";
import path from "node:path";
// 只用 Node 内置模块：配置向导在安装依赖之前就会加载配置模块。
// project.json 的位置只在这里定义，选择器、注册表、协调面与脚本都引用它。
export const PROJECT_FILE = "config/runtime/project.json";
// 多 Agent 写法允许的字段；选择器、注册表与命令共用这一份。flows 可选，见 docs/flows.md。
export const PROJECT_KEYS = Object.freeze(["agentDefinitions", "defaultAgent", "flows"]);
function resolveSelection(root, value) {
  const file = path.resolve(root, value);
  if (file === path.join(root, "agents/writing/agent.json") && !fs.existsSync(file)) return path.join(root, "examples/writing-assistant/agent.json");
  return file;
}
export function readAgentSelection(root) {
  const file = path.join(root, PROJECT_FILE);
  let config;
  try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error(`${PROJECT_FILE} 无法读取或不是有效 JSON，请检查路径、权限和 JSON 语法。`); }
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error(`${PROJECT_FILE} 必须是配置对象，请声明 agentDefinition 或 agentDefinitions。`);
  return config;
}
export function selectAgentFile(root, requested) {
  if (requested) return resolveSelection(root, requested);
  const file = path.join(root, PROJECT_FILE);
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    Object.keys(config).join(",") !== "agentDefinition" ||
    typeof config.agentDefinition !== "string" ||
    !config.agentDefinition.trim()
  )
    throw new Error(
      `${PROJECT_FILE} 必须声明 agentDefinition，或设置 AGENT_DEFINITION。`,
    );
  return resolveSelection(root, config.agentDefinition);
}
export function selectDefaultAgentFile(root, requested) {
  if (requested?.trim()) return selectAgentFile(root, requested);
  const config = readAgentSelection(root);
  if (!Object.hasOwn(config, "agentDefinitions")) return selectAgentFile(root);
  if (Object.hasOwn(config, "agentDefinition") || Object.keys(config).some(key => !PROJECT_KEYS.includes(key)) ||
      !Array.isArray(config.agentDefinitions) || !config.agentDefinitions.length || typeof config.defaultAgent !== "string")
    throw new Error(`${PROJECT_FILE} 的多 Agent 配置无效，请核对 agentDefinitions 与 defaultAgent。`);
  for (const requestedFile of config.agentDefinitions) {
    if (typeof requestedFile !== "string" || !requestedFile.trim()) continue;
    const file = resolveSelection(root, requestedFile);
    try { if (JSON.parse(fs.readFileSync(file, "utf8")).agent?.id === config.defaultAgent) return file; }
    catch { /* 注册表会报告具体 Agent 文件的问题。 */ }
  }
  throw new Error(`${PROJECT_FILE} 的 defaultAgent ${config.defaultAgent} 未找到，请核对 agentDefinitions。`);
}
// 读不到或不是多 Agent 写法都按单 Agent 处理，由原来的单 Agent 选择器给出原有报错。
export function hasMultiAgentSelection(root) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, PROJECT_FILE), "utf8"));
    return Boolean(config) && typeof config === "object" && !Array.isArray(config) && Object.hasOwn(config, "agentDefinitions");
  } catch { return false; }
}
