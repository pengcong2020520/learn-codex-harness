import { AppError } from "../../../shared/errors.mjs";
import { postView } from "./project.mjs";

// 岗位任务在任务管线里的 workflow 名。只由编排层提交，用户请求体里出现它一律拒绝。
export const FLOW_STEP = "flow-step";
const KEYS = ["attempt", "flowId", "node", "runId"];

// 岗位任务的合成 workflow：参数足以同步重建岗位视图，派发、验收、重启后都按同一份参数重新解析。
// 单步、无额外授权、不注入 Skill；只能在本次尝试的暂存目录新建文件，产物检查由编排层做。
export function flowStepWorkflow(flows, params) {
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).sort().join() !== KEYS.join())
    throw new AppError("岗位任务参数无效。", 400);
  const flow = flows?.get(params.flowId);
  if (!flow) throw new AppError(`协作流程 ${params.flowId} 已不可用，请核对部署的流程配置。`, 409, "WORKFLOW_UNAVAILABLE");
  const node = flow.nodes.find(item => item.id === params.node && ["task", "review"].includes(item.type));
  if (!node) throw new AppError(`协作流程 ${flow.id} 没有岗位节点 ${params.node}。`, 409, "WORKFLOW_UNAVAILABLE");
  const project = postView(flow, node, params.runId, params.attempt);
  return Object.freeze({
    id: FLOW_STEP, label: `${flow.name} · ${node.label || node.id}`, params: Object.freeze({ ...params }), grants: Object.freeze([]),
    single: false, skill: null, agent: flow.posts[node.post].agent, project,
    steps: Object.freeze([Object.freeze({ id: node.id, goal: null, writes: Object.freeze([project.outputs.directory]), checks: Object.freeze([]), confirm: false })]),
  });
}
