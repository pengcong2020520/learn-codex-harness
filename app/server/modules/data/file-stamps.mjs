import fs from 'node:fs';
import path from 'node:path';

const fields = ['dev', 'ino', 'mode', 'nlink', 'size', 'birthtimeNs', 'mtimeNs', 'ctimeNs'];
const identityFields = ['dev', 'ino', 'mode', 'birthtimeNs'];
const signature = (file, identityOnly = false) => {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error('受信路径不能使用符号链接。');
  return (identityOnly ? identityFields : fields).map(field => String(stat[field])).join(':');
};

// 首次遍历目录；热路径只 lstat 已知文件与目录。目录时间戳能触发新增/删除文件的重新哈希。
export class FileStamps {
  constructor(files, directories = [], ancestors = []) { this.ancestors = new Set(ancestors); this.refresh(files, directories); }
  refresh(files, directories = []) {
    const paths = new Set([...this.ancestors, ...files]);
    const walk = directory => {
      paths.add(directory);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(directory, entry.name));
    };
    for (const directory of directories) walk(directory);
    this.stamps = new Map([...paths].map(file => [file, signature(file, this.ancestors.has(file))]));
  }
  unchanged() {
    try { return [...this.stamps].every(([file, value]) => signature(file, this.ancestors.has(file)) === value); }
    catch { return false; }
  }
}
