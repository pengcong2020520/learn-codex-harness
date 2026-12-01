import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionGate } from '../server/modules/permissions/index.mjs';
import { bm25, fuse, tokenize, chunks, Embeddings } from '../server/modules/knowledge/rag.mjs';
const agent = { assertCurrent() {}, allowsTool: n => ['read_file','kb_read'].includes(n), sources: [{ locator: 'inputs', actions: ['read'] }, { locator: 'research', actions: ['read','create'] }], outputs: { directory: 'outputs' },
  definition: { agent: { id: 'a', knowledge: [{ kbId: 'private', actions: ['read','update'] }] }, bindings: { knowledgeBases: {
    private: { sourceRoot: 'inputs/private', wikiRoot: 'research/private/wiki' }, foreign: { sourceRoot: 'inputs/foreign', wikiRoot: 'research/foreign/wiki' }
  } } } };
test('统一门禁：伪造身份、未挂载 KB、普通任务更新、普通文件绕 Wiki 均拒绝', async () => {
  const gate = new PermissionGate({ scope: { ownerId: 'owner' }, agent });
  await assert.rejects(gate.run({ ownerId: 'owner' }, () => gate.current()), /未授权/);
  gate.start({ id: 'one', threadId: 't' }); gate.started('t','v1'); const ctx = gate.forTurn('t','v1');
  await gate.run(ctx, async () => {
    assert.throws(() => gate.check('tool.call', { name: 'shell' }), /未授权/);
    assert.throws(() => gate.check('read', { path: 'inputs/foreign/secret.md' }), /未授权/);
    assert.throws(() => gate.check('read', { kbId: 'private', ownerId: 'other' }), /未授权/);
    assert.throws(() => gate.check('update', { kbId: 'private' }), /未授权/);
    assert.throws(() => gate.check('create', { path: 'research/private/wiki/page.md' }), /未授权/);
    gate.check('read', { kbId: 'private' });
  });
  gate.end('t','v1'); gate.start({ id: 'two', threadId: 't' }, [{ type: 'knowledge.update', kbId: 'other' }]); gate.started('t','v2');
  await assert.rejects(gate.run(gate.forTurn('t','v2'), async () => gate.check('update', { kbId: 'private' })), /未授权/, '授权只覆盖它点名的知识库');
  gate.end('t','v2'); gate.start({ id: 'three', threadId: 't' }, [{ type: 'knowledge.update', kbId: 'private' }]); gate.started('t','v2');
  await assert.rejects(gate.run(ctx, () => gate.check('read', { kbId: 'private' })), /已结束|未授权/);
  assert.throws(() => gate.forTurn('t','v1'), /未授权/);
  await gate.run(gate.forTurn('t','v2'), () => gate.check('update', { kbId: 'private' }));
  await gate.run(gate.user(), async () => {
    assert.deepEqual(gate.authorize([{ type: 'knowledge.update', kbId: 'private' }]), [{ type: 'knowledge.update', kbId: 'private' }]);
    assert.throws(() => gate.authorize([{ type: 'knowledge.update', kbId: 'foreign' }]), /未授权/, '未挂载的知识库不能授权');
    assert.throws(() => gate.authorize([{ type: 'files.delete', path: 'inputs' }]), /未授权/, '未知授权类型一律拒绝');
  });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(gate.run(gate.forTurn('t','v2'), () => gate.current(), controller.signal));
});
test('中文 BM25 与 RRF：精确词命中、跨召回重合加权、分块 ID 绑定来源版本', () => {
  const docs = chunks([{ resourceId:'one',versionId:'v1',content:'门店经营和现金流管理' }, { resourceId:'two',versionId:'v2',content:'火星探测与航天技术' }]);
  assert.ok(tokenize('现金流管理').length > 1);
  assert.equal(bm25(docs,'火星探测')[0],docs[1].id);
  assert.equal(fuse(['a','b'],['b','c'])[0].id,'b');
  assert.notEqual(chunks([{resourceId:'one',versionId:'v2',content:'门店经营和现金流管理'}])[0].id, docs[0].id);
  assert.throws(() => new Embeddings({url:'http://untrusted.example',model:'m',dimensions:3}),/HTTPS/);
});

import { KnowledgeService } from '../server/modules/knowledge/index.mjs';

test('知识库列表返回 visibility；private/system 均不改变 owner 与任务门禁', async () => {
  const gate = new PermissionGate({ scope: { instanceId: 'instance', ownerId: 'owner' }, agent });
  for (const visibility of ['private', 'system']) {
    const pool = { async query(sql, values) {
      assert.match(sql, /owner_id=\$2/); assert.equal(values[1], 'owner');
      return { rows: [{ id: 'private', owner_id: 'owner', visibility, index_revision: null }] };
    } };
    const knowledge = new KnowledgeService(pool, gate.scope, { agent, gate }); knowledge.modes = { private: 'wiki' };
    gate.start({ id: 'visibility', threadId: 'visibility' }); gate.started('visibility', 'turn');
    await gate.run(gate.forTurn('visibility', 'turn'), async () => {
      assert.equal((await knowledge.list())[0].visibility, visibility);
      assert.doesNotThrow(() => gate.check('read', { kbId: 'private', ownerId: 'owner', visibility }));
      assert.throws(() => gate.check('read', { kbId: 'private', ownerId: 'other', visibility }), /未授权/);
      assert.throws(() => gate.check('update', { kbId: 'private', visibility }), /未授权/);
      assert.throws(() => gate.check('read', { kbId: 'foreign', visibility }), /未授权/);
    });
    gate.end('visibility', 'turn');
  }
});

test('多 Agent：非默认 Agent 的资料源带 agents/<id>/ 前缀，凭挂载的 read 读取共享知识库原文；未挂载、写入与普通文件照旧拒绝', async () => {
  const shared = { sourceRoot: 'inputs/shared', wikiRoot: 'research/shared/wiki' }, foreign = { sourceRoot: 'inputs/foreign', wikiRoot: 'research/foreign/wiki' };
  const side = (pathPrefix) => ({ assertCurrent() {}, allowsTool: () => true, pathPrefix, sources: [{ locator: 'agents/side/inputs', actions: ['read', 'create'] }], outputs: { directory: 'agents/side/outputs' },
    definition: { agent: { id: 'side', knowledge: [{ kbId: 'shared', actions: ['read'] }] }, bindings: { knowledgeBases: { shared, foreign } } } });
  const check = async (agent, action, path) => {
    const gate = new PermissionGate({ scope: { ownerId: 'owner' }, agent });
    gate.start({ id: 'job', threadId: 't' }); gate.started('t', 'turn');
    return gate.run(gate.forTurn('t', 'turn'), async () => gate.check(action, { path }));
  };
  await check(side('agents/side'), 'read', 'inputs/shared/a.md');
  await check(side('agents/side'), 'read', 'agents/side/inputs/own.md');
  await assert.rejects(check(side('agents/side'), 'read', 'inputs/foreign/a.md'), /未授权/, '未挂载的知识库');
  await assert.rejects(check(side('agents/side'), 'create', 'inputs/shared/new.md'), /未授权/, '知识库原文只读');
  await assert.rejects(check(side('agents/side'), 'read', 'inputs/other.md'), /未授权/, '其他普通文件');
  await assert.rejects(check(side(null), 'read', 'inputs/shared/a.md'), /未授权/, '没有前缀的 Agent 仍需资料源覆盖原文目录');
});
