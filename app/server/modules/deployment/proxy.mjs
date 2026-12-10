import { BlockList, isIP } from 'node:net';

const cleanIp = value => {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  const ip = value.startsWith('::ffff:') && isIP(value.slice(7)) === 4 ? value.slice(7) : value;
  return isIP(ip) ? ip : null;
};

export function trustedProxies(value = '') {
  const list = new BlockList();
  if (!value?.trim()) return list;
  for (const raw of value.split(',')) {
    const item = raw.trim(), parts = item.split('/'), ip = cleanIp(parts[0]), type = isIP(ip) === 4 ? 'ipv4' : 'ipv6';
    const max = type === 'ipv4' ? 32 : 128;
    if (!ip || parts.length > 2 || parts.length === 2 && (!/^\d+$/.test(parts[1]) || Number(parts[1]) > max))
      throw new Error('AGENT_TRUSTED_PROXIES 只能填写逗号分隔的 IP 或 CIDR。');
    if (parts.length === 2) list.addSubnet(ip, Number(parts[1]), type);
    else list.addAddress(ip, type);
  }
  return list;
}

const trusted = (list, ip) => Boolean(ip && list.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6'));

export function clientAddress(request, proxies = trustedProxies()) {
  const remote = cleanIp(request.socket?.remoteAddress) || request.socket?.remoteAddress || 'unknown';
  if (!trusted(proxies, cleanIp(remote))) return remote;
  const real = cleanIp(request.headers?.['x-real-ip']);
  if (real && !trusted(proxies, real)) return real;
  const forwarded = request.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    for (const raw of forwarded.split(',').reverse()) {
      const ip = cleanIp(raw.trim());
      if (!ip) return remote;
      if (!trusted(proxies, ip)) return ip;
    }
  }
  return remote;
}
