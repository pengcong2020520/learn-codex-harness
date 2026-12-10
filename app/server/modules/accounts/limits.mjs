import { AppError } from '../../../shared/errors.mjs';
import { normalizeUsername } from './password.mjs';
import { RedisGuard } from '../data/redis-guard.mjs';

const WINDOW = 15 * 60 * 1000;
export class LoginLimits {
  constructor({ now = Date.now, client = null, maxEntries = 10000, namespace } = {}) {
    this.guard = new RedisGuard({ client, now, maxEntries, namespace });
    this.buckets = this.guard.limits;
  }
  keys(username, source) { return [JSON.stringify(['name', normalizeUsername(username), source]), JSON.stringify(['source', source])]; }
  // 先预占再做异步 scrypt；并发请求不能一起穿过失败次数检查。
  begin(username, source) {
    const [name, peer] = this.keys(username, source);
    const finish = result => {
      if (!result.allowed) {
        const error = new AppError('登录尝试过于频繁，请稍后重试。', 429, 'RATE_LIMITED');
        error.retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
        throw error;
      }
      return success => { if (success) return result.release(); };
    };
    const result = this.guard.checkLimit([{ key: `login:${name}`, limit: 5 }, { key: `login:${peer}`, limit: 20 }], WINDOW);
    return result instanceof Promise ? result.then(finish) : finish(result);
  }
}
