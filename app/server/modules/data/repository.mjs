import { businessQuery } from './write.mjs';
import { lossStateSql, replicaSessionMissing } from '../replication/loss.mjs';
import { markMissingConversation } from '../replication/store.mjs';
import { can } from '../hub/policy.mjs';
import { AppError } from "../../../shared/errors.mjs";
import { transaction } from "./database.mjs";

const missingConversationSql = 'c.replica_missing';
const missingTurnsSql = `(SELECT coalesce(jsonb_agg(jsonb_build_object('taskId',t.id,'turnId',t.turn_id,'message',t.error) ORDER BY t.sequence),'[]'::jsonb)
  FROM agent_data.tasks t WHERE t.instance_id=c.instance_id AND t.thread_id=c.id AND t.status='replica_missing')`;

export class Repository {
  constructor(pool, scope) {
    Object.assign(this, { pool, scope, instanceId: scope.instanceId });
  }
  get ownerId() { return this.scope.ownerId; }
  // 仅实例级维护可用；业务查询必须走 query 的 owner 过滤。
  systemQuery(sql, values = [], client = this.pool) { return businessQuery(client, sql, [this.instanceId, this.instanceId, ...values]); }
  query(sql, values = [], client = this.pool) {
    return businessQuery(client, sql, [this.instanceId, this.ownerId, ...values]);
  }
  async initialize() {
    if ((await this.query('SELECT 1 FROM agent_data.users WHERE instance_id=$1 AND id=$2')).rows.length) return;
    await this.query(
      "INSERT INTO agent_data.users(instance_id,id,name) VALUES($1,$2,'local-owner') ON CONFLICT DO NOTHING",
    );
  }
  async saveAgent(descriptor) {
    await this.systemQuery(
      "INSERT INTO agent_data.agent_versions(instance_id,hash,descriptor) SELECT $1,$3,$4 WHERE $2::uuid IS NOT NULL ON CONFLICT DO NOTHING",
      [descriptor.hash, descriptor],
    );
  }
  async agentDescriptor(hash) {
    return (await this.query('SELECT descriptor FROM agent_data.agent_versions WHERE instance_id=$1 AND hash=$3 AND $2::uuid IS NOT NULL', [hash])).rows[0]?.descriptor;
  }
  // agentId 只在多 Agent 时写入；单 Agent 部署保持为空。runId 只有协作流程岗位任务的会话才有，绑定后不能改。
  async bind(threadId, hash, cwd, name = "", agentId = null, runId = null) {
    const result = await this.query(
      `INSERT INTO agent_data.conversations(instance_id,id,owner_id,agent_hash,cwd,name,agent_id,run_id)
      VALUES($1,$3,$2,$4,$5,$6,$7,$8) ON CONFLICT(instance_id,id) DO UPDATE SET updated_at=now()
      WHERE conversations.owner_id=$2 AND conversations.agent_hash IS NOT DISTINCT FROM $4
        AND conversations.agent_id IS NOT DISTINCT FROM $7 AND conversations.run_id IS NOT DISTINCT FROM $8 RETURNING id`,
      [threadId, hash, cwd, name, agentId, runId],
    );
    if (!result.rowCount)
      throw new AppError("会话归属或 Agent 版本冲突。", 409);
  }
  async conversation(id) {
    const row = (
      await this.query(
        `SELECT c.*,${missingConversationSql} AS replica_missing,${missingTurnsSql} AS "missingTurns" FROM agent_data.conversations c WHERE c.instance_id=$1 AND c.owner_id=$2 AND c.id=$3`,
        [id],
      )
    ).rows[0];
    if (!row)
      throw new AppError("未找到本项目的这个会话。", 404, "THREAD_NOT_FOUND");
    can({ id: this.ownerId }, 'read', { ...row, type: 'personal' });
    return row;
  }
  async listConversations(keyword = "") {
    return (
      await this.query(
        `SELECT id,name,cwd,updated_at AS "updatedAt",${missingConversationSql} AS "replicaMissing",agent_id AS "agentId" FROM agent_data.conversations c
      WHERE instance_id=$1 AND owner_id=$2 AND run_id IS NULL AND (strpos(lower(name),lower($3))>0 OR strpos(lower(id),lower($3))>0)
      ORDER BY updated_at DESC LIMIT 200`,
        [keyword],
      )
    ).rows;
  }
  async markReplicaMissingAfterResume(id) {
    return transaction(this.pool, async db => {
      const row = (await this.query(lossStateSql + ' AND c.id=$3', [id], db)).rows[0];
      if (!row || !replicaSessionMissing(row)) return false;
      await markMissingConversation(db, this.instanceId, this.ownerId, row);
      return true;
    });
  }
  async preferences() {
    return (
      await this.query(
        "SELECT key,value,updated_at FROM agent_data.preferences WHERE instance_id=$1 AND owner_id=$2 ORDER BY key",
      )
    ).rows;
  }
  async setPreference(key, value) {
    if (
      !/^[a-zA-Z0-9_-]{1,80}$/.test(key) ||
      typeof value !== "string" ||
      value.length > 4000
    )
      throw new AppError("偏好 key 或 value 无效。");
    await this.query(
      `INSERT INTO agent_data.preferences(instance_id,owner_id,key,value) VALUES($1,$2,$3,$4)
      ON CONFLICT(instance_id,owner_id,key) DO UPDATE SET value=$4,updated_at=now()`,
      [key, value],
    );
  }
  async recordArtifacts(threadId, turn) {
    await this.conversation(threadId);
    await transaction(this.pool, async (client) => {
      for (const [itemId, artifact] of Object.entries(turn.artifacts || {})) {
        if (!artifact.resourceId || !artifact.versionId) continue;
        const result = await this.query(
          `INSERT INTO agent_data.artifacts(instance_id,thread_id,turn_id,item_id,resource_id,version_id)
          SELECT $1,$3,$4,$5,r.id,v.id FROM agent_data.resources r JOIN agent_data.resource_versions v
          ON v.instance_id=r.instance_id AND v.resource_id=r.id
          WHERE r.instance_id=$1 AND r.owner_id=$2 AND r.id=$6 AND v.id=$7
          ON CONFLICT DO NOTHING`,
          [threadId, turn.id, itemId, artifact.resourceId, artifact.versionId],
          client,
        );
        if (!result.rowCount) {
          const known = await this.query(
            "SELECT 1 FROM agent_data.artifacts WHERE instance_id=$1 AND thread_id=$3 AND turn_id=$4 AND item_id=$5 AND $2::uuid IS NOT NULL",
            [threadId, turn.id, itemId],
            client,
          );
          if (!known.rowCount) throw new Error("产物版本不属于当前数据范围。");
        }
      }
    });
  }
}
