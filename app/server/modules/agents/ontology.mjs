const normalizeNewlines = text => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
const withoutComments = text => text.replace(/<!--[\s\S]*?-->/g, comment => comment.match(/\n/g)?.join('') || '');
const withoutZeroWidth = text => text.replace(/[\u200B\u200C\u200D\u2060\uFEFF]/g, '');

function sectionProblems(text, names) {
  const lines = withoutComments(normalizeNewlines(text)).split('\n'), problems = [], headings = [];
  let fence = null;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence.character && marker[1].length >= fence.length && /^[ \t]*$/.test(line.slice(marker[0].length))) fence = null;
      continue;
    }
    if (marker) { fence = { character: marker[1][0], length: marker[1].length }; continue; }
    if (/^#{1,2} [^\n]*$/.test(line)) headings.push(index);
  }
  for (const name of names) {
    const heading = new RegExp(`^## ${name}[ \t]*$`);
    const start = headings.find(index => heading.test(lines[index]));
    if (start === undefined) { problems.push(`缺少 ## ${name} 小节。`); continue; }
    const end = headings.find(index => index > start) ?? lines.length;
    if (!withoutZeroWidth(lines.slice(start + 1, end).join('\n')).trim()) problems.push(`## ${name} 小节正文为空。`);
  }
  return problems;
}

export function roleProblems(text) {
  return sectionProblems(text, ['立场', '规程']);
}

export function skillProblems(text) {
  const normalized = normalizeNewlines(text);
  const body = normalized.replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/, '');
  const problems = [];
  const countedBody = withoutZeroWidth(body.replace(/<!--[\s\S]*?-->/g, '')).replace(/\s/gu, '');
  if ([...countedBody].length < 500) problems.push('正文少于 500 个非空白字符。');
  problems.push(...sectionProblems(body, ['触发条件', '执行步骤', '正反例', '验收清单']));
  if (/TODO[:：]|待补充/.test(normalized)) problems.push('含 TODO 或待补充标记。');
  return problems;
}
