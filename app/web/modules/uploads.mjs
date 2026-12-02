// 浏览器、命令行与服务端共用文件名和类型约束；正文校验只在服务端完成。
import { UPLOADS_DIR } from './workspace.mjs';
export const UPLOAD_TYPES = Object.freeze({ md: 'text/markdown', txt: 'text/plain', png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', webp: 'image/webp' });
// directory 是当前 Agent 的上传目录：默认 Agent 为 UPLOADS_DIR，其他 Agent 带 agents/<id>/ 前缀。
export function uploadInfo(locator, directory = UPLOADS_DIR) {
  const name = typeof locator === 'string' && locator.startsWith(directory + '/') ? locator.slice(directory.length + 1) : null;
  if (name === null || !/^[A-Za-z0-9\p{Script=Han}_-][A-Za-z0-9\p{Script=Han}_.-]*$/u.test(name))
    throw new Error(`路径必须是 ${directory}/文件名；文件名只允许字母、数字、中文、-、_、.，不能以 . 开头。`);
  const extension = name.split('.').at(-1).toLowerCase();
  if ([...name].length > 100) throw new Error('文件名长度必须为 1–100 个字符。');
  const contentType = Object.hasOwn(UPLOAD_TYPES, extension) ? UPLOAD_TYPES[extension] : null;
  if (!contentType || !name.includes('.')) throw new Error('只允许 md、txt、png、jpeg、jpg、webp 文件。');
  const image = contentType.startsWith('image/');
  return { contentType, image, limit: image ? 5 * 1024 * 1024 : 256 * 1024 };
}
