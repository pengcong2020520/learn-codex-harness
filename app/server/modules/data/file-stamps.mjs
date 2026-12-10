import fs from 'node:fs';
import { createHash } from 'node:crypto';

const fields = ['dev', 'ino', 'mode', 'nlink', 'size', 'birthtimeNs', 'mtimeNs', 'ctimeNs'];
const identityFields = ['dev', 'ino', 'mode', 'birthtimeNs'];
const signatureFromStat = (stat, identityOnly = false) => {
  if (stat.isSymbolicLink()) throw new Error('受信路径不能使用符号链接。');
  return (identityOnly ? identityFields : fields).map(field => String(stat[field])).join(':');
};
const signature = (file, identityOnly = false) => signatureFromStat(fs.lstatSync(file, { bigint: true }), identityOnly);
const contentHash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const bufferHash = body => createHash('sha256').update(body).digest('hex');

// 路径元数据用于发现目录变化；文件内容每次核验，防止等长同时间戳改写漏过门禁。
export class FileStamps {
  constructor(contents, directories = new Map(), ancestors = []) {
    this.ancestors = new Set(ancestors);
    // 基线摘要只取版本和解析实际使用过的字节；目录状态取同一次发现遍历。
    this.stamps = new Map([...this.ancestors].map(file => [file, signature(file, true)]));
    this.directoryNames = new Map();
    for (const [directory, { stat, names }] of directories) {
      this.stamps.set(directory, signatureFromStat(stat));
      this.directoryNames.set(directory, names);
    }
    for (const file of contents.keys()) this.stamps.set(file, signature(file));
    this.digests = new Map([...contents].map(([file, body]) => [file, bufferHash(body)]));
    this.checkedDiscovery = false;
  }
  unchanged() {
    try {
      for (const [file, value] of this.stamps) if (signature(file, this.ancestors.has(file)) !== value) return false;
      if (!this.checkedDiscovery) {
        for (const [directory, names] of this.directoryNames) {
          const current = fs.readdirSync(directory).sort();
          if (current.length !== names.length || current.some((name, index) => name !== names[index])) return false;
        }
        this.checkedDiscovery = true;
      }
      for (const [file, value] of this.digests) if (contentHash(file) !== value) return false;
      return true;
    }
    catch { return false; }
  }
}
