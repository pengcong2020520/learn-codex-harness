import fs from "node:fs";
import path from "node:path";
function resolveSelection(root, value) {
  const file = path.resolve(root, value);
  if (file === path.join(root, "agents/writing/agent.json") && !fs.existsSync(file)) return path.join(root, "examples/writing-assistant/agent.json");
  return file;
}
export function readAgentSelection(root) {
  const file = path.join(root, "config/runtime/project.json");
  let config;
  try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error("config/runtime/project.json 无法读取或不是有效 JSON，请检查路径、权限和 JSON 语法。"); }
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("config/runtime/project.json 必须是配置对象，请声明 agentDefinition 或 agentDefinitions。");
  return config;
}
export function selectAgentFile(root, requested) {
  if (requested) return resolveSelection(root, requested);
  const file = path.join(root, "config/runtime/project.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    Object.keys(config).join(",") !== "agentDefinition" ||
    typeof config.agentDefinition !== "string" ||
    !config.agentDefinition.trim()
  )
    throw new Error(
      "config/runtime/project.json 必须声明 agentDefinition，或设置 AGENT_DEFINITION。",
    );
  return resolveSelection(root, config.agentDefinition);
}
export function selectDefaultAgentFile(root, requested) {
  if (requested?.trim()) return selectAgentFile(root, requested);
  const config = readAgentSelection(root);
  if (!Object.hasOwn(config, "agentDefinitions")) return selectAgentFile(root);
  if (Object.hasOwn(config, "agentDefinition") || Object.keys(config).some(key => !["agentDefinitions", "defaultAgent"].includes(key)) ||
      !Array.isArray(config.agentDefinitions) || !config.agentDefinitions.length || typeof config.defaultAgent !== "string")
    throw new Error("config/runtime/project.json 的多 Agent 配置无效，请核对 agentDefinitions 与 defaultAgent。");
  for (const requestedFile of config.agentDefinitions) {
    if (typeof requestedFile !== "string" || !requestedFile.trim()) continue;
    const file = resolveSelection(root, requestedFile);
    try { if (JSON.parse(fs.readFileSync(file, "utf8")).agent?.id === config.defaultAgent) return file; }
    catch { /* 注册表会报告具体 Agent 文件的问题。 */ }
  }
  throw new Error(`config/runtime/project.json 的 defaultAgent ${config.defaultAgent} 未找到，请核对 agentDefinitions。`);
}
