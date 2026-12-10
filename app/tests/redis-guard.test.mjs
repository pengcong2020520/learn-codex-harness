import test from 'node:test';
import assert from 'node:assert/strict';
import { RedisGuard } from '../server/modules/data/redis-guard.mjs';
import { RedisQueue } from '../server/modules/data/queue.mjs';

test('Redis 不可用时限流、幂等键和短缓存退回有上限的本机表', () => {
  let now = 0;
  const guard = new RedisGuard({ client: { isReady: false }, now: () => now, maxEntries: 3 });
  const item = [{ key: '同一来源', limit: 1 }];
  const first = guard.checkLimit(item, 1000);
  assert.equal(first.allowed, true);
  assert.deepEqual(guard.checkLimit(item, 1000), { allowed: false, retryAfterMs: 1000 });
  first.release(); assert.equal(guard.checkLimit(item, 1000).allowed, true);
  assert.equal(typeof guard.acquireIdempotencyKey('task', 1000), 'function');
  assert.equal(guard.acquireIdempotencyKey('task', 1000), null);
  guard.setJson('item', { value: 1 }, 1000);
  assert.deepEqual(guard.getJson('item'), { value: 1 });
  now = 1001;
  assert.equal(guard.getJson('item'), null);
  assert.equal(typeof guard.acquireIdempotencyKey('task', 1000), 'function');
  for (let i = 0; i < 10; i++) guard.checkLimit([{ key: `peer-${i}`, limit: 1 }], 1000);
  assert.ok(guard.limits.size <= 3);
  for (let i = 0; i < 10; i++) guard.setJson(`cache-${i}`, i, 1000);
  assert.ok(guard.cache.size <= 3);
});
test('Redis 恢复后本机兜底幂等键在 TTL 内仍拒绝，并同步剩余期限', async () => {
  let now = 100;
  const writes = [], client = { isReady: false, async set(key, value, options) {
    writes.push({ key, value, options }); return 'OK';
  }, async eval() { return 1; } };
  const guard = new RedisGuard({ client, now: () => now });
  const release = guard.acquireIdempotencyKey('same-task', 1000);
  assert.equal(typeof release, 'function');
  client.isReady = true; now = 400;
  assert.equal(await guard.acquireIdempotencyKey('same-task', 1000), null);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].options, { NX: true, PX: 700 });
  now = 1101;
  assert.equal(typeof await guard.acquireIdempotencyKey('same-task', 1000), 'function');
});
test('幂等键 release 等待 Redis 删除后才允许重新取得', async () => {
  const entries = new Map(); let finishDelete;
  const client = { isReady: true, async set(key, value, options) {
    if (options.NX && entries.has(key)) return null;
    entries.set(key, value); return 'OK';
  }, eval(_, { keys, arguments: args }) {
    return new Promise(resolve => { finishDelete = () => {
      if (entries.get(keys[0]) === args[0]) entries.delete(keys[0]);
      resolve(1);
    }; });
  } };
  const guard = new RedisGuard({ client });
  const release = await guard.acquireIdempotencyKey('same-task', 1000);
  const done = release();
  assert.equal(typeof done?.then, 'function');
  assert.equal(await guard.acquireIdempotencyKey('same-task', 1000), null);
  finishDelete();
  await done;
  assert.equal(typeof await guard.acquireIdempotencyKey('same-task', 1000), 'function');
});

test('Redis 队列空闲时指数退避，工作或唤醒立即回到基础间隔，自定义间隔保持原值', async () => {
  const queue = new RedisQueue('redis://127.0.0.1:1', 'unit', {}, { pollInterval: 5, maxPollInterval: 40 });
  let work = false, calls = 0;
  queue.poll = async () => { calls++; return work; };
  queue.start(() => {}, error => { throw error; });
  await queue.running; assert.equal(queue.nextDelay, 5);
  for (const delay of [10, 20, 40, 40]) { await queue.tick(); assert.equal(queue.nextDelay, delay); }
  work = true; await queue.tick(); assert.equal(queue.nextDelay, 5);
  work = false; queue.wake();
  assert.equal(queue.nextDelay, 5);
  await queue.tick();
  assert.equal(calls, 7);
  await queue.close();
  const custom = new RedisQueue('redis://127.0.0.1:1', 'unit-2', {}, { pollInterval: 7 });
  custom.poll = async () => false;
  custom.start(() => {}, error => { throw error; });
  await custom.running; await custom.tick();
  assert.equal(custom.nextDelay, 7);
  await custom.close();
});
