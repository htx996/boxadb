#!/usr/bin/env node
// 把 CHANGELOG 转成应用内铃铛读的 json 文件。
// 为什么要生成文件而不是运行时读 GitHub API：
//   网页版在境内、NAS 内嵌页里访问 api.github.com 都不稳，靠不住的东西不该放在用户点击路径上。
// 两套形态各读各的那份：Pages 读 changelog.json，NAS 版读 changelog-docker.json。
// 每个中文条目会去同名 .en.md / .tw.md 找对应译文；找不到就退回中文原文，
// 这样漏译只是「这一条显示中文」，不会让铃铛整个空掉。
// 用法：node scripts/make-changelog.mjs   （改完任一 md 跑一次，产物一起提交）
import fs from 'node:fs';

const BLOB = 'https://github.com/wukongdaily/boxadb/blob/main/';
const PAIRS = [
  { md: 'CHANGELOG.md',         out: 'changelog.json' },
  { md: 'CHANGELOG-docker.md',  out: 'changelog-docker.json' },
];

function parse(mdPath) {
  if (!fs.existsSync(mdPath)) return null;
  const md = fs.readFileSync(mdPath, 'utf8');
  const entries = [];
  let cur = null;
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s*$/);
    if (h) { cur = { date: h[1], items: [] }; entries.push(cur); continue; }
    if (/^#\s/.test(line)) { cur = null; continue; }
    const top = cur && line.match(/^-\s+(.*)$/);
    if (top) { cur.items.push(top[1].replace(/\*\*/g, '').trim()); continue; }
    // 缩进的子条目并进父条目，否则铃铛里只剩「连不上时的提示分清了：」这种半截话
    const sub = cur && cur.items.length && line.match(/^\s{2,}-\s+(.*)$/);
    if (sub) cur.items[cur.items.length - 1] += '（' + sub[1].replace(/\*\*/g, '').trim() + '）';
  }
  if (!entries.length) return null;
  entries.sort((a, b) => b.date.localeCompare(a.date));   // 防止手写成乱序
  return entries;
}

const byDate = (list) => Object.fromEntries((list || []).map((e) => [e.date, e.items]));

let failed = false;
for (const { md, out } of PAIRS) {
  const zh = parse(md);
  if (!fs.existsSync(md)) { console.error(`找不到 ${md}`); failed = true; continue; }
  if (!zh) { console.error(`${md} 里没解析出任何日期段落，未生成 ${out}`); failed = true; continue; }
  const en = byDate(parse(md.replace(/\.md$/, '.en.md')));
  const tw = byDate(parse(md.replace(/\.md$/, '.tw.md')));
  const entries = zh.map((e) => ({
    date: e.date,
    items: { zh: e.items, en: en[e.date] || e.items, tw: tw[e.date] || e.items },
  }));
  const missEn = zh.filter((e) => !en[e.date]).map((e) => e.date);
  const missTw = zh.filter((e) => !tw[e.date]).map((e) => e.date);
  if (missEn.length) console.warn(`  ⚠ ${md} 这些日期没有英文译文，界面会退回中文：${missEn.join(', ')}`);
  if (missTw.length) console.warn(`  ⚠ ${md} 这些日期没有繁体译文，界面会退回中文：${missTw.join(', ')}`);
  const json = JSON.stringify({ generatedAt: entries[0].date, url: BLOB + md, entries }, null, 2) + '\n';
  fs.writeFileSync(out, json);
  const items = entries.reduce((n, e) => n + e.items.zh.length, 0);
  console.log(`  ${out}  ← ${md}：${entries.length} 个日期 / ${items} 条`);
}
process.exit(failed ? 1 : 0);
