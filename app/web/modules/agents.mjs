// 多 Agent 时网页的当前 Agent 只来自 GET /agents 的列表；地址里的 id 只是偏好，不在列表里就不用。
// 有自带前端（ui）的 Agent 在通用页里点选后跳转过去，不在通用页里对话。
export function pickAgent(agents, requested) {
  const chat = agents.filter(agent => !agent.ui);
  return chat.find(agent => agent.id === requested) || chat.find(agent => agent.isDefault) || chat[0] || null;
}

// 给请求附上当前 Agent；带会话的接口由服务端按会话记录选 Agent，附上的 id 不参与选择。
export function withAgent(route, agentId) {
  if (!agentId) return route;
  const url = new URL(route, 'http://agent.invalid');
  url.searchParams.set('agent', agentId);
  return `${url.pathname}${url.search}${url.hash}`;
}

// 自带前端的入口只接受本站绝对路径：拒绝协议相对地址、反斜杠（浏览器会当成 /）、空白与控制字符。
export const safeEntry = value => typeof value === 'string' && /^\/(?![/\\])[^\\\s\x00-\x1f]*$/.test(value) ? value : null;

// 旧会话没有 agentId，归默认 Agent。
export const sessionsOf = (sessions, agentId, defaultId) => sessions.filter(session => (session.agentId ?? defaultId) === agentId);

// 头像只用文字与已校验的颜色；颜色不合格就不上色，不拼 HTML 或样式字符串。
export function avatarOf(agent) {
  const color = agent.identity?.color;
  return { text: agent.identity?.emoji || [...(agent.name || agent.id)][0] || '?', color: /^#[0-9a-fA-F]{6}$/.test(color || '') ? color : null };
}
