import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ReplicaPublication } from '../server/modules/replication/publication.mjs';
import { tempRoot } from './helpers.mjs';
function fixture(t) {
 const root=tempRoot(t),p=new ReplicaPublication(root,'user',{});
 p.start('token');
 for(const kind of ['home','workspace','blob']) {
  const target=path.join(root,kind),stage=path.join(root,kind+'-stage');
  if(kind==='blob'){fs.writeFileSync(target,'old');fs.writeFileSync(stage,'new');}
  else for(const [dir,value] of [[target,'old'],[stage,'new']]){fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'value'),value);}
  p.add({kind,target,stage,...(kind==='blob'?{file:'content'}:{})});
 }
 const value=kind=>fs.readFileSync(kind==='blob'?path.join(root,kind):path.join(root,kind,'value'),'utf8');
 return {p,root,value};
}
test('全部暂存及校验后才发布，缺失内容不能移动旧副本',t=>{
 const {p,value}=fixture(t);
 assert.throws(()=>p.publish([{kind:'index',file:'missing'}]),/不完整/);
 assert.equal(value('home'),'old');assert.equal(value('workspace'),'old');
});
test('workspace 发布失败回滚 home 和内容，重试仍能成对发布',t=>{
 const {p,value}=fixture(t),rename=fs.renameSync;
 t.mock.method(fs,'renameSync',(source,target)=>{
  if(source.endsWith('workspace-stage'))throw Object.assign(Error('workspace publish failed'),{code:'EIO'});
  return rename(source,target);
 });
 assert.throws(()=>p.publish([{kind:'blob',file:'content'}]),/workspace publish failed/);t.mock.restoreAll();
 for(const kind of ['home','workspace','blob'])assert.equal(value(kind),'old');
 p.publish([{kind:'blob',file:'content'}]);for(const kind of ['home','workspace','blob'])assert.equal(value(kind),'new');
});
test('位点提交前保留旧副本，失败恢复；重启读取本地记录后也能恢复',async t=>{
 const {p,root,value}=fixture(t);p.publish([]);
 for(const e of p.batch.entries)assert.ok(fs.existsSync(e.previous));
 const restarted=new ReplicaPublication(root,'user',{});await restarted.settle(false);
 for(const kind of ['home','workspace','blob'])assert.equal(value(kind),'old');
 assert.equal(fs.existsSync(p.file),false);
});
test('位点提交成功后才清理旧副本，保留新快照',async t=>{
 const {p,value}=fixture(t);p.publish([]);const backups=p.batch.entries.map(e=>e.previous);
 await p.settle(true);for(const name of backups)assert.equal(fs.existsSync(name),false);
 for(const kind of ['home','workspace','blob'])assert.equal(value(kind),'new');
});

test('hash 子进程拒绝超限目录，顶层 home/tmp 不参与计算',async t=>{
 const {spawnSync}=await import('node:child_process');
 const {fileURLToPath}=await import('node:url');
 const root=path.join(tempRoot(t),'hash-home'),worker=fileURLToPath(new URL('../server/modules/replication/hash-worker.mjs',import.meta.url));
 fs.mkdirSync(path.join(root,'tmp'),{recursive:true});fs.writeFileSync(path.join(root,'tmp/large'),'x'.repeat(100));
 const run=()=>spawnSync(process.execPath,[worker,root,'home','32'],{encoding:'utf8'});
 assert.equal(run().status,0);fs.writeFileSync(path.join(root,'large'),'x'.repeat(33));
 const result=run();assert.notEqual(result.status,0);assert.match(result.stderr,/TRANSFER_TOO_LARGE/);
});

test('真实 worker/store 事务边界：COMMIT 前旧副本仍在，COMMIT 失败恢复整组',async t=>{
 const {ReplicationWorker}=await import('../server/modules/replication/worker.mjs');
 const {ReplicationStore}=await import('../server/modules/replication/store.mjs');
 for(const fail of [false,true]) {
  const {p,value}=fixture(t);let committed=false;const queries=[];
  const db={release(){},async query(sql,args){
   queries.push(sql);
   if(sql.startsWith('INSERT INTO agent_data.replication_positions')){assert.equal(args[5],p.batch.token);assert.equal(args[6],'2026-01-01T00:00:00.000Z');assert.match(sql,/replicated_at=EXCLUDED.replicated_at/);}
   if(sql==='COMMIT') {
    for(const e of p.batch.entries)assert.ok(fs.existsSync(e.previous),'backup retained until PG COMMIT');
    if(fail)throw Error('PG COMMIT failed');committed=true;
   }
   return {rows:[],rowCount:1};
  }};
  const store=new ReplicationStore({connect:async()=>db,query:db.query},'instance');
  store.boundary=async()=>({busy:0,sequence:'2',captured_at:'2026-01-01T00:00:00.000Z'});store.position=async()=>null;store.unfinished=async()=>null;
  const route={primary:'node-a',replica:'node-b',epoch:1,shardId:'0'};
  const worker=new ReplicationWorker({runtime:{owns:()=>true,cache:{routeOf:()=>route},coordination:{members:new Map([['node-b',{}]])}},store,
   snapshot:async()=>({hash:'new'}),quiesce:async()=>true,release:async()=>{},log(){},
   send:async(user,r,token)=>{p.batch.token=token;p.publish([]);return {settle:()=>p.settle(committed)};}});
  if(fail)await assert.rejects(worker.sync('user'),/PG COMMIT failed/);else await worker.sync('user');
  for(const kind of ['home','workspace','blob'])assert.equal(value(kind),fail?'old':'new');
  assert.equal(queries.includes('ROLLBACK'),fail);await worker.close();
 }
});
test('内容文件发布失败也恢复两棵目录和上一版内容',t=>{
 const {p,value}=fixture(t),rename=fs.renameSync;
 t.mock.method(fs,'renameSync',(source,target)=>{if(source.endsWith('blob-stage'))throw Error('content failed');return rename(source,target);});
 assert.throws(()=>p.publish([{kind:'blob',file:'content'}]),/content failed/);t.mock.restoreAll();
 for(const kind of ['home','workspace','blob'])assert.equal(value(kind),'old');
});

test('发布固定边界内容清单：发送期间新增内容不阻塞旧快照，未授权清单拒绝',async t=>{
 const {attachReplication}=await import('../server/modules/replication/index.mjs');
 const {root,value}=fixture(t),files=[{file:'content',kind:'blob',digest:'old-digest'}];
 const db={release(){},async query(sql){
  if(sql.includes('SELECT s.*,x.token'))return {rows:[{node_id:'node-a',replica:'node-b',epoch:1,token:'token'}]};
  if(sql.includes('SELECT v.blob'))return {rows:[...files,{file:'new-file',kind:'blob',digest:'new-digest'}]};
  return {rows:[{}]};
 }};
 const app={config:{root,generation:{assert(){}}},data:{pool:{query:db.query,connect:async()=>db},scope:{instanceId:'test'},jobs:{patch:async()=>{}}},close:async()=>{}};
 const api=attachReplication(app,{nodeId:'node-b'},{});
 try {
  await assert.rejects(api.publish({userId:'user',epoch:1,token:'token',files:[{file:'foreign',kind:'blob'}]},'node-a'),/未授权/);
  assert.equal(value('home'),'old');
  await api.publish({userId:'user',epoch:1,token:'token',files},'node-a');
  assert.equal(value('home'),'new');assert.equal(value('blob'),'new');
 } finally {await api.close();}
});

test('多 Agent：发布要求每个 Agent 家园都已暂存，提交后按目录清理旧副本',async t=>{
 const root=tempRoot(t),p=new ReplicaPublication(root,'user',{},console.warn,['home','workspace','agent:reviewer']);
 p.start('token');
 const add=kind=>{
  const target=path.join(root,kind.replace(':','-')),stage=target+'-stage';
  for(const [dir,value] of [[target,'old'],[stage,'new']]){fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'value'),value);}
  p.add({kind,target,stage});return target;
 };
 add('home');add('workspace');
 assert.throws(()=>p.publish([]),/不完整/,'缺少 Agent 家园时不移动任何旧副本');
 const reviewer=add('agent:reviewer');p.publish([]);
 assert.equal(fs.readFileSync(path.join(reviewer,'value'),'utf8'),'new');
 const backups=p.batch.entries.map(e=>e.previous);await p.settle(true);
 for(const name of backups)assert.equal(fs.existsSync(name),false);
});
test('hash 子进程：Agent 家园与 home 一样跳过顶层 tmp/',async t=>{
 const {spawnSync}=await import('node:child_process');
 const {fileURLToPath}=await import('node:url');
 const root=path.join(tempRoot(t),'agent-home'),worker=fileURLToPath(new URL('../server/modules/replication/hash-worker.mjs',import.meta.url));
 fs.mkdirSync(path.join(root,'tmp'),{recursive:true});fs.writeFileSync(path.join(root,'value'),'same');
 const run=kind=>spawnSync(process.execPath,[worker,root,kind,'1024'],{encoding:'utf8'});
 const before=run('agent:reviewer');assert.equal(before.status,0,before.stderr);
 fs.writeFileSync(path.join(root,'tmp/scratch'),'changes every start');
 assert.equal(run('agent:reviewer').stdout,before.stdout);
 assert.notEqual(run('workspace').stdout,before.stdout,'workspace 不跳过 tmp/');
});
test('副本接收只认本节点注册表里的 Agent 家园：其他目录类型在授权之前拒绝',async t=>{
 const {attachReplication}=await import('../server/modules/replication/index.mjs');
 let queries=0;
 const db={release(){},async query(){queries++;return {rows:[]};}};
 const app={config:{root:tempRoot(t),generation:{assert(){}}},runtimes:{agentHomes:['reviewer']},data:{pool:{query:db.query,connect:async()=>db},scope:{instanceId:'test'},jobs:{patch:async()=>{}}},close:async()=>{}};
 const api=attachReplication(app,{nodeId:'node-b'},{});
 try {
  const request=kind=>({url:`/internal/replication/tree?user=user&epoch=1&operationId=token&kind=${encodeURIComponent(kind)}`});
  for(const kind of ['agent:unknown','agent:../x','other'])
   await assert.rejects(api.receive(request(kind),()=>{},'node-a','tree'),{status:400},kind);
  assert.equal(queries,0);
  // 注册表里有的类型进入副本授权（这里没有复制操作单，拒绝为 REPLICA_AUTH）。
  await assert.rejects(api.receive(request('agent:reviewer'),()=>{},'node-a','tree'),{code:'REPLICA_AUTH'});
 } finally {await api.close();}
});
