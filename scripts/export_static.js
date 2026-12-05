'use strict';
// 把热门模组的详情/统计导出成静态 JSON，客户端优先读 CDN，Worker 只接长尾。
// 数据来源：我们自己的 Worker（GitHub 出口 IP，不受用户量影响）。
const fs = require('fs');
const path = require('path');
const API = process.env.STATIC_API_BASE || 'https://stsmod.com/api/workshop';
const LIMIT = Number(process.env.STATIC_LIMIT || 120);
const OUT = process.env.STATIC_OUT || 'out-static';

function log() { console.log.apply(console, ['[' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments))); }

async function getJson(url) {
  const r = await fetch(url, { headers: { 'user-agent': 'stsmod-static-export' } });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.json();
}

async function pickIds() {
  const ids = new Set();
  try {
    const hot = JSON.parse(fs.readFileSync('hot-ids.json', 'utf8'));
    (hot.ids || []).forEach(function (k) { ids.add(String(k)); });
  } catch (e) { log('no hot-ids.json'); }
  try {
    const prev = JSON.parse(fs.readFileSync('descriptors.json', 'utf8'));
    Object.keys(prev.items || {}).forEach(function (k) { ids.add(String(k)); });
  } catch (e) {}
  try {
    // 拉一次热门榜，扩充静态覆盖面
    const d = await getJson(API + '/mods?mode=trend&page=1&limit=100');
    (d.items || []).forEach(function (it) { const id = String(it.publishedFileId || ''); if (/^\d+$/.test(id)) ids.add(id); });
  } catch (e) { log('mods list failed', e.message); }
  return Array.from(ids).slice(0, LIMIT);
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  const ids = await pickIds();
  log('exporting', ids.length, 'mods');
  const index = { generatedAt: new Date().toISOString(), ids: [] };
  let ok = 0, fail = 0;
  for (const id of ids) {
    try {
      const item = await getJson(API + '/item?publishedFileId=' + id);
      const stats = await getJson(API + '/stats?publishedFileId=' + id).catch(function () { return null; });
      const dir = path.join(OUT, 'item');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ item: item.item || item, stats: stats }, null, 0));
      // 留言第 1 页一起快照（客户端先渲染快照，下拉时才实时拉取）
      try {
        const cm = await getJson(API + '/comments?publishedFileId=' + id + '&start=0&count=10');
        const cdir = path.join(OUT, 'comments');
        fs.mkdirSync(cdir, { recursive: true });
        fs.writeFileSync(path.join(cdir, id + '.json'), JSON.stringify({ items: cm.items || [], total: cm.total, more: cm.more, generatedAt: new Date().toISOString() }, null, 0));
      } catch (e) {}
      index.ids.push(id);
      ok++;
      if (ok % 20 === 0) log('  ...', ok);
    } catch (e) { fail++; }
  }
  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index, null, 1));
  log('done ok=' + ok + ' fail=' + fail);
}

main().catch(function (e) { console.error('FATAL', e && e.message || e); process.exit(1); });
