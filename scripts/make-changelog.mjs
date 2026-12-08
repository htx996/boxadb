#!/usr/bin/env node
// 把 CHANGELOG 转成应用内铃铛读的 json 文件。
// 为什么要生成文件而不是运行时读 GitHub API：
//   网页版在境内、NAS 内嵌页里访问 api.github.com 都不稳，靠不住的东西不该放在用户点击路径上。
// 两套形态各读各的那份：Pages 读 changelog.json，NAS 版读 changelog-docker.json。
// 用法：node scripts/make-changelog.mjs   （改完任一 md 跑一次，产物一起提交）
import fs from 'node:fs';

const BLOB = 'https://github.com/wukongdaily/boxadb/blob/main/';
const PAIRS = [
  { md: 'CHANGELOG.md',         out: 'changelog.json' },
  { md: 'CHANGELOG-docker.md',  out: 'changelog-docker.json' },
];

function parse(mdPath) {
  const md = fs.readFileSync(mdPath, 'utf8');
  const entries = [];
  let cur = null;
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s*$/);
    if (h) { cur = { date: h[1], items: [] }; entries.push(cur); continue; }
    if (/^#\s/.test(line)) { cur = null; continue; }
    const it = cur && line.match(/^-\s+(.*)$/);
    if (it) cur.items.push(it[1].replace(/\*\*/g, '').trim());
  }
  if (!entries.length) return null;
  entries.sort((a, b) => b.date.localeCompare(a.date));   // 防止手写成乱序
  return entries;
}

let failed = false;
for (const { md, out } of PAIRS) {
  if (!fs.existsSync(md)) { console.error(`找不到 ${md}`); failed = true; continue; }
  const entries = parse(md);
  if (!entries) { console.error(`${md} 里没解析出任何日期段落，未生成 ${out}`); failed = true; continue; }
  const json = JSON.stringify({ generatedAt: entries[0].date, url: BLOB + md, entries }, null, 2) + '\n';
  fs.writeFileSync(out, json);
  const items = entries.reduce((n, e) => n + e.items.length, 0);
  console.log(`  ${out}  ← ${md}：${entries.length} 个日期 / ${items} 条`);
}
process.exit(failed ? 1 : 0);
