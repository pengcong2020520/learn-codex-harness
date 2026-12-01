// 由 npm run test:data 启动的临时 PostgreSQL 运行；不读取任何真实 .env。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, migrate, identity } from '../server/modules/data/database.mjs';
import { RuntimeStore } from '../server/modules/runtimes/store.mjs';

const url = process.env.DATA_TEST_DATABASE_URL;
if (!url) throw new Error('请通过 npm run test:data 启动隔离服务。');

test('PG 家园主人：按部署固定一次，并发认领只有一个结果，改默认 Agent 被拒', async t => {
  const db = await openDatabase(url); t.after(() => db.end());
  const roots = [0, 1].map(() => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-pg-home-owner-'))));
  t.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
  await migrate(db);
  const [store, other] = roots.map(root => new RuntimeStore(db, identity(root).instanceId, root));
  const results = await Promise.allSettled([store.claimHomeOwner('alpha'), store.claimHomeOwner('beta')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const winner = results.find(result => result.status === 'fulfilled').value, loser = winner === 'alpha' ? 'beta' : 'alpha';
  assert.match(results.find(result => result.status === 'rejected').reason.message, new RegExp(`默认 Agent 已固定为 ${winner}`));
  assert.equal(await store.claimHomeOwner(winner), winner, '同一默认 Agent 重复启动照常');
  await assert.rejects(() => store.claimHomeOwner(loser), /改默认 Agent 需要先迁移数据/);
  assert.equal(await other.claimHomeOwner(loser), loser, '另一个部署实例独立记录');
});
