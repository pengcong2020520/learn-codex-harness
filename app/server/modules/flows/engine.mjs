import { AppError } from "../../../shared/errors.mjs";

// 运行的单游标状态机：只回答"下一步做什么"，不碰数据库、文件和模型，便于离线覆盖全部分支。
// 状态：running 正在执行游标所指的 task/review；waiting 停在关口等主人；needs-review 停下待核对；
// completed、cancelled 结束；invalidated 是版本钉住不一致后作废（由调用方判定后写入）。
export const RUN_STATUS = Object.freeze(["running", "waiting", "needs-review", "completed", "cancelled", "invalidated"]);
export const RUN_ACTIVE = Object.freeze(["running", "waiting", "needs-review"]);
export const COMMENT_LIMIT = 4000;

const nodeOf = (flow, id) => {
  const node = flow.nodes.find(item => item.id === id);
  if (!node) throw new AppError(`流程 ${flow.id} 没有节点 ${id}。`, 409, "RUN_STATE");
  return node;
};
const review = (state, cursor, reason) => ({ state: { ...state, status: "needs-review", cursor, reason }, action: { type: "needs-review", node: cursor, reason } });

// 进入一个节点：done 结束；gate 停下；task/review 执行。done 不计步，其余节点累计到 maxSteps 为止。
function enter(flow, state, id, { force = false } = {}) {
  const node = nodeOf(flow, id);
  if (node.type === "done") return { state: { ...state, status: "completed", cursor: id, reason: null }, action: { type: "done", node: id } };
  if (!force && state.stepCount >= flow.maxSteps)
    return review(state, id, `已执行 ${state.stepCount} 个节点，达到流程的 maxSteps=${flow.maxSteps} 上限，请核对后决定继续或结束。`);
  const next = { ...state, cursor: id, stepCount: state.stepCount + 1, reason: null };
  if (node.type === "gate") return { state: { ...next, status: "waiting" }, action: { type: "gate", node: id } };
  return { state: { ...next, status: "running" }, action: { type: "step", node: id } };
}

const expect = (state, status, verb) => {
  if (state.status !== status) throw new AppError(`运行当前是 ${state.status}，不能${verb}。`, 409, "RUN_STATE");
};

export function startRun(flow) {
  return enter(flow, { status: "running", cursor: null, stepCount: 0, retries: {}, reason: null }, flow.entry);
}

// 一个 task/review 节点的轮次结束后：passed 表示检查全部通过；review 另给 verdict（结论字段的原值）。
// 不通过或出错一律停下待核对，不自动重试；只有 review 的 fail 在 maxRetries 内自动返工。
export function afterStep(flow, state, { passed, verdict, reason } = {}) {
  expect(state, "running", "记录步骤结果");
  const node = nodeOf(flow, state.cursor);
  if (!["task", "review"].includes(node.type)) throw new AppError(`节点 ${node.id} 不是干活节点。`, 409, "RUN_STATE");
  if (!passed) return review(state, node.id, reason || `节点 ${node.id} 的检查没有通过，请核对产物。`);
  if (node.type === "task") return enter(flow, state, node.next);
  if (verdict === "pass") return enter(flow, state, node.pass);
  if (verdict !== "fail") return review(state, node.id, `节点 ${node.id} 的结论字段 ${node.verdict.field} 是 ${JSON.stringify(verdict ?? null)}，只接受 "pass" 或 "fail"，请核对结论文件。`);
  const used = (state.retries[node.id] || 0) + 1;
  if (used > node.maxRetries)
    return review({ ...state, retries: { ...state.retries, [node.id]: used } }, node.fail,
      `节点 ${node.id} 已返工 ${node.maxRetries} 次仍未通过，超过 maxRetries，请核对后决定继续返工或结束。`);
  return enter(flow, { ...state, retries: { ...state.retries, [node.id]: used } }, node.fail);
}

// 打回目标本身，加上从它出发、又能回到关口的节点：这些节点的书签作废，重新执行。
// 打回目标一定在内：即使它走不回这个关口，主人的意见也要让它重做，不能按书签跳过。
export function reworkPath(flow, from, gate) {
  const forward = id => { const node = nodeOf(flow, id); return ["next", "pass", "fail", "reject"].filter(key => node[key]).map(key => node[key]); };
  const reach = (start, next) => { const seen = new Set([start]), queue = [start]; while (queue.length) for (const id of next(queue.shift())) if (!seen.has(id)) { seen.add(id); queue.push(id); } return seen; };
  const after = reach(from, forward);
  const before = reach(gate, id => flow.nodes.filter(node => forward(node.id).includes(id)).map(node => node.id));
  return flow.nodes.map(node => node.id).filter(id => id !== gate && (id === from || (after.has(id) && before.has(id))));
}

// 关口拍板：批准走 next；打回必须带意见，作废返工路径上的书签，review 的返工计数清零。
export function decide(flow, state, { decision, comment } = {}) {
  expect(state, "waiting", "拍板");
  const node = nodeOf(flow, state.cursor);
  if (decision === "approve") return { ...enter(flow, state, node.next), cleared: [] };
  if (decision !== "reject") throw new AppError("decision 只能是 approve 或 reject。", 400);
  if (typeof comment !== "string" || !comment.trim() || comment.length > COMMENT_LIMIT)
    throw new AppError(`打回必须写意见（1–${COMMENT_LIMIT} 个字符），说明要改什么。`, 400);
  return { ...enter(flow, { ...state, retries: {} }, node.reject), cleared: reworkPath(flow, node.reject, node.id) };
}

// 待核对后由主人决定继续：重新进入游标节点，不再受 maxSteps 限制这一次（主人已明确同意）。
export function resume(flow, state) {
  expect(state, "needs-review", "继续");
  return enter(flow, state, state.cursor, { force: true });
}

export function cancelRun(state) {
  if (!RUN_ACTIVE.includes(state.status)) throw new AppError(`运行已经是 ${state.status}，不能再结束。`, 409, "RUN_STATE");
  return { state: { ...state, status: "cancelled", reason: null }, action: { type: "cancelled" } };
}
