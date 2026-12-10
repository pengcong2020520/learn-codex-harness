import fs from 'node:fs';
import path from 'node:path';

const fields = ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
const signature = file => {
  const stat = fs.lstatSync(file, { bigint: true });
  return fields.map(field => String(stat[field])).join(':');
};

// 首次遍历目录；热路径只 lstat 已知文件与目录。目录时间戳能触发新增/删除文件的重新哈希。
export class FileStamps {
  constructor(files, directories = []) { this.refresh(files, directories); }
  refresh(files, directories = []) {
    const paths = new Set(files);
    const walk = directory => {
      paths.add(directory);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(directory, entry.name));
    };
    for (const directory of directories) walk(directory);
    this.stamps = new Map([...paths].map(file => [file, signature(file)]));
  }
  unchanged() {
    try { return [...this.stamps].every(([file, value]) => signature(file) === value); }
    catch { return false; }
  }
}
