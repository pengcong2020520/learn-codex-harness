import { fixedAccounts } from './accounts-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHttpService } from '../server/modules/http/index.mjs';
import { createReadiness, RequestLimits, deploymentConfig, gracefulShutdown, clientAddress, trustedProxies } from '../server/modules/deployment/index.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { root, launch: { router: {}, catalog: { models: [{}] } }, registry: {}, media: { endpoint: { baseUrl: 'http://gateway:8080/v1' } }, deployment: deploymentConfig() };
  const data = { pool: { query: async () => {} }, queue: { healthy: true } };
  const messages = {}, tools = {};
  return { config, data, messages, tools };
}
class Response extends EventEmitter {
  headers = {};
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers); this.headersSent = true; }
  end(body) { this.body = body ? JSON.parse(body) : null; this.emit('close'); }
  flushHeaders() {}
  write() {}
}
async function request(http, url, authorization) {
  const response = new Response();
  await http.handle({ method: 'GET', url, headers: authorization ? { authorization } : {}, socket: { remoteAddress: '127.0.0.1' } }, response);
  return response;
}
test('ready: 网关、数据库、目录与关闭状态分别影响 503，health 只报告存活和版本', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.config.root, 'REVISION'), 'test-revision\n');
  let healthy = false;
  const ready = createReadiness({ ...f, fetcher: async () => ({ ok: healthy }) });
  const http = createHttpService({ ...f, accounts: fixedAccounts('test-token'), sessions: {}, hub: new EventEmitter(), redact: JSON.stringify, readiness: ready });
  let result = await request(http, '/ready');
  assert.equal(result.statusCode, 503); assert.equal(result.body.version, 'test-revision');
  assert.deepEqual((await request(http, '/health')).body, { status: 'alive', version: 'test-revision' });
  healthy = true;
  assert.equal((await request(http, '/ready')).statusCode, 200);
  f.data.pool.query = async () => { throw new Error('private database credential'); };
  result = await request(http, '/ready');
  assert.equal(result.statusCode, 503); assert.doesNotMatch(JSON.stringify(result.body), /credential/);
  f.data.pool.query = async () => {};
  f.config.registry = null;
  assert.equal((await request(http, '/ready')).statusCode, 503);
  f.config.registry = {}; f.messages.stopping = true;
  assert.equal((await request(http, '/ready')).statusCode, 503);
});
test('limits: 每分钟 120 次，Retry-After 秒数、来源隔离与窗口恢复', () => {
  let now = 0;
  const limits = new RequestLimits({ now: () => now });
  for (let i = 0; i < 120; i++) limits.request('token', 'peer');
  assert.throws(() => limits.request('token', 'peer'), e => e.status === 429 && e.retryAfter === 60);
  now = 1500;
  assert.throws(() => limits.request('token', 'peer'), e => e.retryAfter === 59);
  assert.throws(() => limits.request('token', 'other'), e => e.status === 429); limits.request('other', 'peer');
  limits.request(null, 'source-one'); limits.request(null, 'source-two');
  now = 60000; limits.request('token', 'peer');
});
test('limits: HTTP 层 429 和 Retry-After；health/ready 不扣额度；SSE 第 21 个拒绝并释放', async t => {
  const f = fixture(t);
  const hub = new EventEmitter(); hub.setMaxListeners(0); hub.since = () => []; hub.eventId = () => '0';
  const http = createHttpService({ ...f, accounts: fixedAccounts('test-token'), sessions: { ensure: async () => {} }, hub, redact: JSON.stringify,
    readiness: async () => ({ status: 'ready', version: 'dev' }) });
  for (let i = 0; i < 121; i++) { assert.equal((await request(http, '/health')).statusCode, 200); assert.equal((await request(http, '/ready')).statusCode, 200); }
  for (let i = 0; i < 120; i++) assert.equal((await request(http, '/missing', 'Bearer test-token')).statusCode, 404);
  const denied = await request(http, '/missing', 'Bearer test-token');
  assert.equal(denied.statusCode, 429); assert.equal(denied.headers['retry-after'], '60');
  http.limits.windows.clear();
  const connections = [];
  t.after(() => connections.forEach(r => r.end()));
  for (let i = 0; i < 20; i++) { const r = await request(http, '/events?threadId=test', 'Bearer test-token'); assert.equal(r.statusCode, 200); connections.push(r); }
  const full = await request(http, '/events?threadId=test', 'Bearer test-token');
  assert.equal(full.statusCode, 429);
  assert.equal(full.headers['retry-after'], '5');
  connections.pop().end();
  const next = await request(http, '/events?threadId=test', 'Bearer test-token'); assert.equal(next.statusCode, 200); connections.push(next);
  connections.forEach(r => r.end()); assert.equal(http.limits.sse, 0);
});
test('shutdown: 同步停止派发、先标待核对、后清理，截止时间固定 30 秒且幂等', async () => {
  const calls = []; let deadline;
  const close = gracefulShutdown({ stopDispatch: () => calls.push('stop'), markUnconfirmed: async () => calls.push('unconfirmed'), close: async () => calls.push('close'),
    timer: (fn, ms) => { assert.equal(ms, 30000); deadline = fn; return 1; }, clear: id => { assert.equal(id, 1); calls.push('clear'); }, exit: code => calls.push(code) });
  const first = close(); assert.equal(calls[0], 'stop'); assert.equal(close(), first); await first;
  assert.deepEqual(calls, ['stop', 'unconfirmed', 'close', 'clear']); deadline(); assert.equal(calls.at(-1), 1);
});
test('defaults: 所有部署数值固定且拒绝无效覆盖', () => {
  assert.deepEqual(deploymentConfig(), { maxConcurrentTurns: 2, maxQueued: 200, rateLimit: 120, maxSse: 20 });
  for (const key of ['AGENT_MAX_CONCURRENT_TURNS', 'AGENT_MAX_QUEUED', 'AGENT_RATE_LIMIT_PER_MINUTE', 'AGENT_MAX_SSE']) assert.throws(() => deploymentConfig({ [key]: '-1' }));
  assert.equal(deploymentConfig({ AGENT_MAX_CONCURRENT_TURNS: '3' }).maxConcurrentTurns, 3);
  assert.throws(() => deploymentConfig({ AGENT_MAX_CONCURRENT_TURNS: '9' }), /AGENT_MAX_CONCURRENT_TURNS/);
});
test('反代来源：只信任配置中的上一跳，真实 IP 必须是单个合法地址，转发链从右向左解析', () => {
  const proxies = trustedProxies('127.0.0.1,::1,172.16.0.0/12');
  const req = (remote, headers) => ({ socket: { remoteAddress: remote }, headers });
  assert.equal(clientAddress(req('10.0.0.5', { 'x-real-ip': '10.0.0.99', 'x-forwarded-for': '10.0.0.98' }), proxies), '10.0.0.5');
  assert.equal(clientAddress(req('127.0.0.1', { 'x-real-ip': '10.0.0.6' }), proxies), '10.0.0.6');
  assert.equal(clientAddress(req('::ffff:127.0.0.1', { 'x-real-ip': '10.0.0.7' }), proxies), '10.0.0.7');
  assert.equal(clientAddress(req('172.18.0.3', { 'x-real-ip': '172.18.0.2', 'x-forwarded-for': '10.0.0.8, 172.18.0.2' }), proxies), '10.0.0.8');
  assert.equal(clientAddress(req('127.0.0.1', { 'x-real-ip': '10.0.0.9, 10.0.0.10' }), proxies), '127.0.0.1');
  assert.equal(clientAddress(req('127.0.0.1', { 'x-forwarded-for': '10.0.0.8, invalid' }), proxies), '127.0.0.1');
  for (const value of ['not-an-ip', '10.0.0.0/33', '::1/129']) assert.throws(() => trustedProxies(value), /AGENT_TRUSTED_PROXIES/);
});
test('Compose 仅信任固定 Caddy 地址，内网真实客户端保留且其他容器不能伪造来源', () => {
  const compose = fs.readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8');
  const caddy = fs.readFileSync(new URL('../deploy/Caddyfile', import.meta.url), 'utf8');
  const edge = fs.readFileSync(new URL('../deploy/Caddyfile.edge', import.meta.url), 'utf8');
  assert.match(compose, /AGENT_TRUSTED_PROXIES: \$\{AGENT_CADDY_PROXY_IP:-172\.29\.18\.10\}/);
  assert.match(compose, /^  caddy:\n[\s\S]*?ipv4_address: \$\{AGENT_CADDY_PROXY_IP:-172\.29\.18\.10\}/m);
  assert.match(compose, /^  edge:\n[\s\S]*?ipv4_address: \$\{AGENT_EDGE_PROXY_IP:-172\.29\.18\.11\}/m);
  assert.match(caddy, /trusted_proxies static \{\$AGENT_EDGE_PROXY_IP:172\.29\.18\.11\}/);
  assert.match(caddy, /header_up X-Real-IP \{client_ip\}/);
  assert.match(edge, /header_up X-Real-IP \{remote_host\}/);
  const proxies = trustedProxies('172.29.18.10');
  const req = (remote, headers) => ({ socket: { remoteAddress: remote }, headers });
  assert.equal(clientAddress(req('172.29.18.10', { 'x-real-ip': '172.18.1.25' }), proxies), '172.18.1.25');
  assert.equal(clientAddress(req('172.29.18.12', { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '198.51.100.7' }), proxies), '172.29.18.12');
});
test('IPv4 映射 IPv6 CIDR 按 96 位前缀转换', () => {
  const proxies = trustedProxies('::ffff:192.0.2.0/120');
  const req = remoteAddress => ({ socket: { remoteAddress }, headers: { 'x-real-ip': '203.0.113.8' } });
  assert.equal(clientAddress(req('::ffff:192.0.2.7'), proxies), '203.0.113.8');
  assert.equal(clientAddress(req('::ffff:198.51.100.7'), proxies), '198.51.100.7');
  for (const prefix of [95, 129]) assert.throws(() => trustedProxies(`::ffff:192.0.2.0/${prefix}`), /AGENT_TRUSTED_PROXIES/);
});
test('本机限流表有上限，旧键清理每次最多扫描固定数量', () => {
  let now = 0;
  const limits = new RequestLimits({ now: () => now, maxEntries: 32 });
  for (let i = 0; i < 32; i++) limits.request(null, `peer-${i}`);
  assert.equal(limits.windows.size, 32);
  let checked = 0;
  const original = limits.windows[Symbol.iterator].bind(limits.windows);
  limits.windows[Symbol.iterator] = function* () { for (const item of original()) { checked++; yield item; } };
  now = 60000; limits.request(null, 'new-peer');
  assert.ok(checked <= 9, `扫描了 ${checked} 个键`);
  assert.ok(limits.windows.size <= 32);
});
test('Redis 在请求检查途中断开时退回本机计数，不把请求变成 500', async () => {
  const limits = new RequestLimits({ rateLimit: 1, client: { isReady: true } });
  let probes = 0;
  limits.guard.available = () => ++probes === 1;
  await limits.request(null, 'peer');
  assert.equal(limits.guard.limits.size, 1);
});
