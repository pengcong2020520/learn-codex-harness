import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const fields = ['dev', 'ino', 'mode', 'nlink', 'size', 'birthtimeNs', 'mtimeNs', 'ctimeNs'];
const identityFields = ['dev', 'ino', 'mode', 'birthtimeNs'];
const signature = (file, identityOnly = false) => {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error('受信路径不能使用符号链接。');
  return (identityOnly ? identityFields : fields).map(field => String(stat[field])).join(':');
};
const contentHash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// 路径元数据用于发现目录变化；文件内容每次核验，防止等长同时间戳改写漏过门禁。
export class FileStamps {
  constructor(files, directories = [], ancestors = []) {
    this.ancestors = new Set(ancestors);
    this.refresh(files, directories);
  }
  refresh(files, directories = []) {
    this.files = new Set(files);
    const paths = new Set([...this.ancestors, ...files]);
    const walk = directory => {
      paths.add(directory);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(directory, entry.name));
    };
    for (const directory of directories) walk(directory);
    this.stamps = new Map([...paths].map(file => [file, signature(file, this.ancestors.has(file))]));
    this.digests = new Map([...this.files].map(file => [file, contentHash(file)]));
  }
  unchanged() {
    try {
      for (const [file, value] of this.stamps) if (signature(file, this.ancestors.has(file)) !== value) return false;
      for (const [file, value] of this.digests) if (contentHash(file) !== value) return false;
      return true;
    }
    catch { return false; }
  }
}
