import fs from "node:fs";
import { fileURLToPath } from "node:url";

import path from "node:path";
import { selectDefaultAgentFile } from "../agents/selection.mjs";
function defaultRole() {
  const definitionFile = selectDefaultAgentFile(fileURLToPath(new URL("../../../", import.meta.url)));
  return path.resolve(path.dirname(definitionFile), JSON.parse(fs.readFileSync(definitionFile)).agent.instructions);
}
export function loadRole(file = defaultRole(), body = null) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error("角色必须是小于 128 KiB 的独立文本文件。");
  const text = (body ?? fs.readFileSync(file)).toString("utf8").trim();
  if (!text) throw new Error("角色指令不能为空。");
  return text;
}
