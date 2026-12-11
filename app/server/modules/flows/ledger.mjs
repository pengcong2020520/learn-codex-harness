import { Repository } from "../data/repository.mjs";
import { transaction } from "../data/database.mjs";
import { AppError } from "../../../shared/errors.mjs";
import { RUN_ACTIVE } from "./engine.mjs";

// 运行账本：运行、步骤、产物版本、关口决议。所有查询都按当前身份的 owner_id 过滤（$2），
// 别人的运行查不到；状态迁移带期望状态，并发的两次推进只有一次生效。
const RUN = `id,kind,flow_id AS "flowId",flow_hash AS "flowHash",agent_versions AS "agentVersions",status,cursor,
  step_count AS "stepCount",retries,reason,input,created_at AS "createdAt",updated_at AS "updatedAt",finished_at AS "finishedAt"`;
const STEP = `node,attempt,status,lineage,task_id AS "taskId",thread_id AS "threadId",checks,verdict,error,
  publish_started_at AS "publishStartedAt",publish_finished_at AS "publishFinishedAt",created_at AS "createdAt",finished_at AS "finishedAt"`;
const FINISHED = ["completed", "cancelled", "invalidated"];
export const RUN_LIST_LIMIT = 50;

export class RunLedger extends Repository {
  async create({ id, flow, agentVersions, input, state }) {
    const result = await this.query(`INSERT INTO agent_data.runs(instance_id,id,owner_id,kind,flow_id,flow_hash,agent_versions,status,cursor,step_count,retries,reason,input)
      VALUES($1,$3,$2,'flow',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${RUN}`,
      [id, flow.id, flow.hash, agentVersions, state.status, state.cursor, state.stepCount, state.retries, state.reason, input]);
    return result.rows[0];
  }
  async get(id) {
    return (await this.query(`SELECT ${RUN} FROM agent_data.runs WHERE instance_id=$1 AND owner_id=$2 AND id=$3`, [id])).rows[0];
  }
  async list({ limit = RUN_LIST_LIMIT } = {}) {
    return (await this.query(`SELECT ${RUN} FROM agent_data.runs WHERE instance_id=$1 AND owner_id=$2 ORDER BY created_at DESC LIMIT $3`,
      [Math.min(Math.max(1, limit), RUN_LIST_LIMIT)])).rows;
  }
  async recoverable() {
    return (await this.systemQuery(`SELECT owner_id AS "ownerId",id FROM agent_data.runs
      WHERE instance_id=$1 AND $2::uuid IS NOT NULL AND status='running' ORDER BY created_at`)).rows;
  }
  // 状态迁移：只有当前状态在 expected 里才写入；返回新记录，没写入返回 null。
  async transition(id, expected, state, client = this.pool, guard = null) {
    const result = await this.query(`UPDATE agent_data.runs SET status=$4,cursor=$5,step_count=$6,retries=$7,reason=$8,updated_at=now(),
      finished_at=CASE WHEN $4=ANY($9::text[]) THEN now() ELSE NULL END
      WHERE instance_id=$1 AND owner_id=$2 AND id=$3 AND status=ANY($10::text[])
      AND ($11::text IS NULL OR cursor IS NOT DISTINCT FROM $11) AND ($12::integer IS NULL OR step_count=$12)
      RETURNING ${RUN}`,
      [id, state.status, state.cursor, state.stepCount, state.retries, state.reason ?? null, FINISHED, expected, guard?.cursor ?? null, guard?.stepCount ?? null], client);
    return result.rows[0] || null;
  }
  // 版本钉住不一致：运行作废，需要重新开始。只改状态与原因，游标与计数保持作废时的实际值。
  async invalidate(id, reason) {
    return (await this.query(`UPDATE agent_data.runs SET status='invalidated',reason=$4,updated_at=now(),finished_at=now()
      WHERE instance_id=$1 AND owner_id=$2 AND id=$3 AND status=ANY($5::text[]) RETURNING ${RUN}`, [id, reason, RUN_ACTIVE])).rows[0] || null;
  }
  async nextAttempt(runId, node) {
    return (await this.query(`SELECT coalesce(max(attempt),0)+1 AS n FROM agent_data.run_steps WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 AND node=$4`, [runId, node])).rows[0].n;
  }
  async startStep({ runId, node, attempt, lineage }) {
    return (await this.query(`INSERT INTO agent_data.run_steps(instance_id,run_id,owner_id,node,attempt,status,lineage)
      SELECT $1,$3,$2,$4,$5,'running',$6 WHERE EXISTS(SELECT 1 FROM agent_data.runs WHERE instance_id=$1 AND owner_id=$2 AND id=$3 AND status='running' AND cursor=$4)
      RETURNING ${STEP}`, [runId, node, attempt, lineage])).rows[0] || null;
  }
  async bindStep(runId, node, attempt, { taskId, threadId }) {
    return (await this.query(`UPDATE agent_data.run_steps SET task_id=$6,thread_id=$7 WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 AND node=$4 AND attempt=$5
      AND status='running' AND task_id IS NULL AND thread_id IS NULL RETURNING ${STEP}`, [runId, node, attempt, taskId, threadId])).rows[0] || null;
  }
  async publishPhase(runId, node, attempt, phase) {
    if (!["started", "finished"].includes(phase)) throw new TypeError("发布阶段无效。");
    const column = phase === "started" ? "publish_started_at" : "publish_finished_at";
    const previous = phase === "started" ? "publish_started_at IS NULL" : "publish_started_at IS NOT NULL AND publish_finished_at IS NULL";
    return (await this.query(`UPDATE agent_data.run_steps SET ${column}=now() WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3
      AND node=$4 AND attempt=$5 AND status='running' AND ${previous} RETURNING ${STEP}`, [runId, node, attempt])).rows[0] || null;
  }
  async finishStep(runId, node, attempt, { status, checks = null, verdict = null, error = null }, expected = ["running"], client = this.pool) {
    return (await this.query(`UPDATE agent_data.run_steps SET status=$6,checks=$7,verdict=$8,error=$9,finished_at=now()
      WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 AND node=$4 AND attempt=$5 AND status=ANY($10::text[]) RETURNING ${STEP}`,
      [runId, node, attempt, status, checks === null ? null : JSON.stringify(checks), verdict === undefined || verdict === null ? null : String(verdict), error, expected], client)).rows[0] || null;
  }
  // 步骤与运行一起停下：恢复时绝不能看到“步骤待核对、运行仍可派发”的半成品。
  async halt(id, reason, step = null, checks = null) {
    return transaction(this.pool, async client => {
      const run = (await this.query(`SELECT ${RUN} FROM agent_data.runs WHERE instance_id=$1 AND owner_id=$2 AND id=$3 FOR UPDATE`, [id], client)).rows[0];
      if (!run || run.status !== "running") return null;
      if (step) await this.finishStep(id, step.node, step.attempt, { status: "needs-review", checks, error: reason }, ["running"], client);
      return this.transition(id, ["running"], { status: "needs-review", cursor: run.cursor, stepCount: run.stepCount,
        retries: run.retries, reason }, client, run);
    });
  }
  // 取消与当前尝试同一事务提交；运行终止后不会留下表面上仍在执行的步骤。
  async cancel(id, expectedRun, state, step = null) {
    return transaction(this.pool, async client => {
      const updated = await this.transition(id, [expectedRun.status], state, client, expectedRun);
      if (!updated) return null;
      if (step) await this.finishStep(id, step.node, step.attempt, { status: "cancelled" }, ["running"], client);
      return updated;
    });
  }
  async steps(runId) {
    return (await this.query(`SELECT ${STEP} FROM agent_data.run_steps WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 ORDER BY created_at, node, attempt`, [runId])).rows;
  }
  async step(runId, node, attempt) {
    return (await this.query(`SELECT ${STEP} FROM agent_data.run_steps WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 AND node=$4 AND attempt=$5`,
      [runId, node, attempt])).rows[0] || null;
  }
  // 书签：同一节点同一输入血缘已经通过，就不再调用模型。
  async bookmark(runId, node, lineage) {
    return (await this.query(`SELECT ${STEP} FROM agent_data.run_steps WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 AND node=$4 AND lineage=$5 AND status='passed'
      ORDER BY attempt DESC LIMIT 1`, [runId, node, lineage])).rows[0] || null;
  }
  // 关口打回：返工路径上已通过的书签作废，这些节点会重新执行。
  async clearBookmarks(runId, nodes, client = this.pool) {
    if (!nodes.length) return 0;
    return (await this.query(`UPDATE agent_data.run_steps SET status='cleared' WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 AND node=ANY($4::text[]) AND status='passed'`,
      [runId, nodes], client)).rowCount;
  }
  // 发布后记版本：每个产物在本运行里的版本号递增，内容哈希供下游血缘使用。
  async recordArtifacts(runId, node, attempt, files) {
    return transaction(this.pool, async client => {
      // 先锁住自己的运行，版本号在这把锁里算；不是自己的运行就什么都不写。
      const run = await this.query("SELECT id FROM agent_data.runs WHERE instance_id=$1 AND owner_id=$2 AND id=$3 FOR UPDATE", [runId], client);
      if (!run.rowCount) throw new AppError("资源不存在。", 404);
      const rows = [];
      for (const file of files) {
        const existing = (await this.query(`SELECT artifact,version,sha256,node,attempt FROM agent_data.run_artifacts
          WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 AND artifact=$4 AND node=$5 AND attempt=$6`,
        [runId, file.artifact, node, attempt], client)).rows[0];
        if (existing) {
          if (existing.sha256 !== file.sha256) throw new AppError("步骤产物版本与暂存内容不一致，请核对。", 409, "RUN_STATE");
          rows.push(existing); continue;
        }
        rows.push((await this.query(`INSERT INTO agent_data.run_artifacts(instance_id,run_id,owner_id,artifact,version,sha256,node,attempt)
        SELECT $1,$3,$2,$4,coalesce(max(version),0)+1,$5,$6,$7 FROM agent_data.run_artifacts WHERE instance_id=$1 AND run_id=$3 AND artifact=$4
        RETURNING artifact,version,sha256,node,attempt`, [runId, file.artifact, file.sha256, node, attempt], client)).rows[0]);
      }
      return rows;
    });
  }
  // 每个产物的最新版本。
  async artifacts(runId) {
    return (await this.query(`SELECT DISTINCT ON (artifact) artifact,version,sha256,node,attempt,published_at AS "publishedAt" FROM agent_data.run_artifacts
      WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 ORDER BY artifact, version DESC`, [runId])).rows;
  }
  // 关口拍板：决议与运行状态在同一事务里写入；运行已不在等这个关口（含 node 与游标不符）时什么都不写。
  async decide({ id, runId, node, decision, comment, decidedBy, expectedCursor, state, cleared = [] }) {
    return transaction(this.pool, async client => {
      const run = (await this.query(`SELECT status,cursor FROM agent_data.runs WHERE instance_id=$1 AND owner_id=$2 AND id=$3 FOR UPDATE`, [runId], client)).rows[0];
      if (!run) throw new AppError("资源不存在。", 404);
      if (run.status !== "waiting" || run.cursor !== expectedCursor || node !== expectedCursor) return null;
      await this.query(`INSERT INTO agent_data.run_decisions(instance_id,id,run_id,owner_id,node,decision,comment,decided_by)
        VALUES($1,$3,$4,$2,$5,$6,$7,$8)`, [id, runId, node, decision, comment ?? null, decidedBy], client);
      await this.clearBookmarks(runId, cleared, client);
      return this.transition(runId, ["waiting"], state, client);
    });
  }
  async decisions(runId) {
    return (await this.query(`SELECT id,node,decision,comment,decided_by AS "decidedBy",decided_at AS "decidedAt" FROM agent_data.run_decisions
      WHERE instance_id=$1 AND owner_id=$2 AND run_id=$3 ORDER BY decided_at`, [runId])).rows;
  }
}
