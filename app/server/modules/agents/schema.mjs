import Ajv from "ajv";
import { UI_ENTRY_PATTERN } from './ui.mjs';
import { CHECKS, GRANT_TYPES } from "../workflows/index.mjs";

const text = { type: "string", minLength: 1, maxLength: 500 };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const array = items => ({ type: "array", items, uniqueItems: true });
const choices = values => ({ type: "string", enum: values });
const dictionary = value => ({ type: "object", additionalProperties: value });
const slug = { type: "string", pattern: "^[a-z][a-z0-9-]{0,47}$" };
const agentId = { type: "string", pattern: "^(?:[a-zA-Z][a-zA-Z0-9_-]{0,63}|[a-z0-9-]{2,32})$" };
// 参数只允许扁平的字符串字段：足够表达"维护哪个知识库"之类的选择，也便于 CLI 用 key=value 传入。
const workflowParams = object({
  type: { const: "object" }, additionalProperties: { const: false }, required: array(text),
  properties: dictionary(object({ type: { const: "string" }, description: text, pattern: text, enum: array(text), maxLength: { type: "integer", minimum: 1, maximum: 10000 } }, ["type"]))
}, ["type", "additionalProperties", "properties"]);
// 步骤只在权限要变或需要人拍板的地方切：writes 收窄本步可新建文件的位置，confirm 表示本步完成后等用户确认。
// model 可选：本步用哪个对话模型，写场景名（如 fast、strong，见 config/models.json 的 scenes）或具体模型（服务商/模型名）。
const step = object({ id: slug, goal: { ...text, maxLength: 4000 }, writes: array(text), confirm: { type: "boolean" }, checks: array(choices(CHECKS)), model: { type: "string", minLength: 1, maxLength: 200 },
  needs: object({ image: { type: "boolean" }, contextTokens: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }, []),
  effort: choices(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]) }, ["id", "goal"]);
const workflow = object({
  id: slug, label: text, skill: text, params: workflowParams,
  interactive: { type: "boolean" }, single: { type: "boolean" }, access: choices(["admin"]),
  grants: array(object({ type: choices(GRANT_TYPES), kbId: { anyOf: [slug, object({ param: text })] } })),
  checks: array(choices(CHECKS)),
  steps: { type: "array", items: step, minItems: 2, maxItems: 6 }
}, ["id"]);
const schema = object({
  schemaVersion: { enum: ["1.0", "1.1", "1.2", "1.3"] },
  agent: object({
    id: agentId, name: text, version: text, instructions: text,
    identity: object({ emoji: { type: "string", minLength: 1, maxLength: 8 }, color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } }, []),
    exits: object({ chat: { type: "boolean" }, post: { type: "boolean" } }, []),
    delegates: { ...array(agentId), maxItems: 10 },
    description: { type: "string", minLength: 1, maxLength: 200 },
    starters: { type: "array", maxItems: 6, items: { type: "string", minLength: 1, maxLength: 100 } },
    ui: object({ entry: { type: "string", minLength: 1, maxLength: 500, pattern: UI_ENTRY_PATTERN }, title: text }),
    skills: array(object({ id: text, required: { type: "boolean" }, scope: { ...choices(["system"]), default: "system" } }, ["id", "required"])),
    tools: object({ allow: array({ type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_]{0,47}$" }) }),
    dataBindings: array(object({ sourceRef: text, actions: array(choices(["read", "create"])), methods: array(choices(["files"])), required: { type: "boolean" } })),
    knowledge: array(object({ kbId: { type: "string", pattern: "^[a-z0-9-]{1,64}$" }, mode: choices(["wiki", "rag"]), actions: array(choices(["read", "update", "index"])) })),
    executionRef: text,
    memory: object({ use: { type: "boolean" }, contribute: { type: "boolean" } }),
    outputs: object({ directory: text, formats: array(choices(["md", "txt", "html", "json", "js", "css", "png", "jpeg", "webp", "mp4"])), writeMode: { const: "create-only" }, requiredChecks: array(choices(["file-exists", "format"])) }),
    workflows: { type: "array", items: workflow, maxItems: 20 }
  }, ["id", "version", "instructions", "skills", "tools", "dataBindings", "executionRef", "memory", "outputs"]),
  bindings: object({
    workspaceDir: text,
    knowledgeBases: dictionary(object({ sourceRoot: text, wikiRoot: text })),
    sources: dictionary(object({ type: { const: "files" }, root: text, revision: text, readOnly: { type: "boolean" } }, ["type", "root"])),
    skills: dictionary(object({ path: text, requires: array(choices(["shell", "fileWrite", "assets"])) }, ["path"])),
    executions: dictionary(object({ sandbox: { const: "read-only" }, approvalPolicy: { const: "never" }, nativeShell: { const: false }, nativeFileWrite: { const: false } }))
  }, ["workspaceDir", "sources", "executions"])
});
const validate = new Ajv({ strict: true, allErrors: true, useDefaults: true }).compile(schema);
export function validateDefinition(value) {
  if (!validate(value)) throw new Error(`Agent 定义无效：${validate.errors.map(error => `${error.instancePath || "/"} ${error.message}`).join("；")}`);
  return value;
}
