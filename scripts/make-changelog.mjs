#!/usr/bin/env node
// 把 CHANGELOG.md 转成应用内用的 changelog.json。
// 为什么要生成文件而不是运行时读 GitHub API：
//   网页版在境内、NAS 内嵌页里访问 api.github.com 都不稳，靠不住的东西不该放在用户点击路径上。
// 用法：node scripts/make-changelog.mjs   （改完 CHANGELOG.md 跑一次，产物一起提交）
import fs from 'node:fs';

const SRC = 'CHANGELOG.md';
const OUT = 'changelog.json';
const URL = 'https://github.com/wukongdaily/boxadb/blob/main/CHANGELOG.md';

const md = fs.readFileSync(SRC, 'utf8');
const entries = [];
let cur = null;
for (const line of md.split(/\r?\n/)) {
  const h = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s*$/);
  if (h) { cur = { date: h[1], items: [] }; entries.push(cur); continue; }
  if (/^#\s/.test(line)) { cur = null; continue; }
  const it = cur && line.match(/^-\s+(.*)$/);
  if (it) cur.items.push(it[1].replace(/\*\*/g, '').trim());
}

if (!entries.length) {
  console.error('CHANGELOG.md 里没解析出任何日期段落，未生成文件。');
  process.exit(1);
}
// 只按日期倒序保留，防止有人手写成乱序
entries.sort((a, b) => b.date.localeCompare(a.date));

const json = JSON.stringify({ generatedAt: entries[0].date, url: URL, entries }, null, 2) + '\n';
fs.writeFileSync(OUT, json);
console.log(`已生成 ${OUT}：${entries.length} 个日期，共 ${entries.reduce((n, e) => n + e.items.length, 0)} 条`);
for (const e of entries.slice(0, 3)) console.log(`  ${e.date}  ${e.items.length} 条`);
