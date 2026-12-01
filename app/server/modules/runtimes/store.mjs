import { businessQuery } from '../data/write.mjs';
import { runOwner } from '../accounts/context.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { transaction } from '../data/database.mjs';
import { AppError } from '../../../shared/errors.mjs';
import { prepareDirectories, migrateLegacyTree, uidHasProcesses, runtimeHome } from './directories.mjs';

export class RuntimeStore {
  constructor(pool, instanceId, root) { Object.assign(this, { pool, instanceId, root }); }
  async assertEnabled(owner, client = this.pool) {
    const { rows } = await businessQuery(client, 'SELECT disabled_at,username FROM agent_data.users WHERE instance_id=$1 AND id=$2', [this.instanceId, owner]);
    if (!rows[0]?.username || rows[0].disabled_at) throw new AppError('账号不存在或已禁用。', 403, 'ACCOUNT_DISABLED');
  }
  async ensure(owner) {
    return transaction(this.pool, async client => {
      // 全库分配锁；多个实例也不能拿到相同 uid。事务失败不消耗编号。
      await businessQuery(client, "SELECT pg_advisory_xact_lock(hashtext('agent_user_runtime_uid'))");
      await this.assertEnabled(owner, client);
      const existing = await businessQuery(client, 'SELECT * FROM agent_data.user_runtimes WHERE instance_id=$1 AND user_id=$2', [this.instanceId, owner]);
      if (existing.rows[0]) return existing.rows[0];
      const first = await businessQuery(client, "SELECT id FROM agent_data.users WHERE instance_id=$1 AND role='admin' AND username IS NOT NULL ORDER BY created_at,id LIMIT 1", [this.instanceId]);
      const home = first.rows[0]?.id === owner ? path.join(this.root, '.data/codex') : path.join(this.root, '.data/users', owner, 'codex');
      return (await businessQuery(client, `INSERT INTO agent_data.user_runtimes(instance_id,user_id,uid,codex_home)
        SELECT $1,$2,COALESCE(MAX(uid)+1,10001),$3 FROM agent_data.user_runtimes RETURNING *`, [this.instanceId, owner, home])).rows[0];
    });
  }
  // 多 Agent 模式下原来的用户目录（会话、记忆、文件）只归一个 Agent；按部署记一次，之后改 defaultAgent 也不搬家。
  async claimHomeOwner(agentId) {
    return transaction(this.pool, async client => {
      await businessQuery(client, 'INSERT INTO agent_data.agent_home_owner(instance_id, agent_id) VALUES($1,$2) ON CONFLICT (instance_id) DO NOTHING', [this.instanceId, agentId]);
      const owner = (await businessQuery(client, 'SELECT agent_id FROM agent_data.agent_home_owner WHERE instance_id=$1', [this.instanceId])).rows[0].agent_id;
      if (owner !== agentId) throw new Error(`多 Agent 模式的默认 Agent 已固定为 ${owner}，它继承了原来的会话、记忆与文件；改默认 Agent 需要先迁移数据，当前不支持自动迁移。`);
      return owner;
    });
  }
  async migrateLegacy(record, options, { hasProcesses = uidHasProcesses, migrateTree = migrateLegacyTree } = {}) {
    if (!options.isolated || !record.codex_home?.endsWith('/.data/codex')) return;
    runtimeHome(this.root, record); // validate the legacy layout before entering migration
    await transaction(this.pool, async client => {
      const { rows } = await businessQuery(client, 'SELECT * FROM agent_data.user_runtimes WHERE instance_id=$1 AND user_id=$2 FOR UPDATE', [this.instanceId, record.user_id]);
      const current = rows[0];
      if (!current) throw new Error('运行环境映射不存在。');
      if (current.migrated_at) return;
      if (hasProcesses(current.uid)) throw new Error('用户 uid 尚有运行中进程，拒绝移交旧目录。');
      // 旧根本身可能还是他人 0700；先按路径移交，之后才能 O_DIRECTORY 打开。
      const home = runtimeHome(this.root, current);
      fs.mkdirSync(home, { recursive: true });
      migrateTree(home, current.uid);
      prepareDirectories(this.root, current, options);
      await businessQuery(client, 'UPDATE agent_data.user_runtimes SET migrated_at=now() WHERE instance_id=$1 AND user_id=$2', [this.instanceId, current.user_id]);
    });
  }
  async migrateDirectories(options) {
    if (this.sharding) return this.sharding.eachOwner(async owner => { const record = await this.ensure(owner); await this.migrateLegacy(record, options); });
    const { rows } = await businessQuery(this.pool, `SELECT id FROM agent_data.users WHERE instance_id=$1 AND username IS NOT NULL AND disabled_at IS NULL
      ORDER BY (role='admin') DESC,created_at,id`, [this.instanceId]);
    for (const row of rows) {
      const record = await this.ensure(row.id);
      // 迁移只立即接管原 admin 原生目录；其他用户目录在首次请求时创建。
      await this.migrateLegacy(record, options);
    }
  }
  async listen(onDisabled, onError) {
    const client = await this.pool.connect();
    const notification = message => {
      if (message.channel !== 'agent_runtime_disabled') return;
      try {
        const event = JSON.parse(message.payload);
        if (event.instanceId === this.instanceId) Promise.resolve(onDisabled(event.userId)).catch(onError);
      } catch (error) { onError(error); }
    };
    const ended = () => onError(new Error('账号禁用通知连接已断开，停止执行器。'));
    client.on('notification', notification); client.on('error', onError); client.on('end', ended);
    try { await businessQuery(client, 'LISTEN agent_runtime_disabled'); }
    catch (error) { client.release(true); throw error; }
    return async () => {
      try { await client.query('UNLISTEN agent_runtime_disabled'); }
      finally { client.off('notification', notification); client.off('error', onError); client.off('end', ended); client.release(); }
    };
  }
}
