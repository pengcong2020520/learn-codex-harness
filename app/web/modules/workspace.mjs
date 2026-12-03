// 工作区目录约定只在这里定义；非默认 Agent 由服务端用 AgentDefinition.scope() 加上 agents/<id>/ 前缀，
// 网页从 GET /workbench 的 paths 取当前 Agent 的实际目录，不自己拼。
export const UPLOADS_DIR = 'inputs/uploads';
export const DRAFTS_DIR = 'inputs/drafts';
export const ARTIFACT_ROOTS = Object.freeze(['outputs', 'inputs']);
// 协作流程每次运行的项目工作区：projects/<运行号>/，只由编排层读写，Agent 的资料源与产物不能覆盖它。
export const PROJECTS_DIR = 'projects';
