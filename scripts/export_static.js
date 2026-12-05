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

// 分层选取：热门固定全量，次热按时间轮转（每次只导一小片，攒满覆盖面）
async function pickIds() {
  const hot = new Set();
  try {
    const h = JSON.parse(fs.readFileSync('hot-ids.json', 'utf8'));
    (h.ids || []).forEach(function (k) { hot.add(String(k)); });
  } catch (e) { log('no hot-ids.json'); }
  try {
    const p = JSON.parse(fs.readFileSync('descriptors.json', 'utf8'));
    Object.keys(p.items || {}).forEach(function (k) { hot.add(String(k)); });
  } catch (e) {}

  const HOT_MAX = Number(process.env.STATIC_HOT || 200);
  const hotList = Array.from(hot).slice(0, HOT_MAX);

  // 次热：从榜单拉一批，去掉热门的，再按时间轮转切片
  let warmAll = [];
  const WARM_MAX = Number(process.env.STATIC_WARM || 800);
  try {
    const pages = Math.ceil(WARM_MAX / 100);
    for (let p = 1; p <= pages; p++) {
      const d = await getJson(API + '/mods?mode=trend&page=' + p + '&pageSize=100');
      (d.items || []).forEach(function (it) {
        const id = String(it.publishedFileId || it.id || '');
        if (/^\d+$/.test(id) && !hot.has(id)) warmAll.push(id);
      });
    }
  } catch (e) { log('warm list failed', e.message); }
  warmAll = Array.from(new Set(warmAll)).slice(0, WARM_MAX);

  const SLICE = Number(process.env.STATIC_WARM_SLICE || 67);
  const slots = Math.max(1, Math.ceil(warmAll.length / SLICE));
  const slot = Math.floor(Date.now() / (20 * 60 * 1000)) % slots;
  const warmSlice = warmAll.slice(slot * SLICE, slot * SLICE + SLICE);
  log('tiers: hot=' + hotList.length + ' warmAll=' + warmAll.length + ' slice=' + warmSlice.length + ' slot=' + slot + '/' + slots);

  const out = [];
  const seen = new Set();
  hotList.concat(warmSlice).forEach(function (k) { if (!seen.has(k)) { seen.add(k); out.push(k); } });
  return out.slice(0, Number(process.env.STATIC_LIMIT || 300));
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  const ids = await pickIds();
  log('exporting', ids.length, 'mods');
  const index = { generatedAt: new Date().toISOString(), ids: [] };
  let ok = 0, fail = 0;
  async function processOne(id) {
    try {
      const b = await getJson(API + '/bundle?id=' + id + '&n=30');
      const dir = path.join(OUT, 'item');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ item: b.item || {}, stats: b.stats || null }, null, 0));
      const cm = b.comments || null;
      if (cm && (cm.items || []).length) {
        const cdir = path.join(OUT, 'comments');
        fs.mkdirSync(cdir, { recursive: true });
        fs.writeFileSync(path.join(cdir, id + '.json'), JSON.stringify({ items: cm.items, total: cm.total, more: cm.more, pageSize: 10, generatedAt: new Date().toISOString() }, null, 0));
      }
      index.ids.push(id);
      ok++;
      if (ok % 20 === 0) log('  ...', ok);
    } catch (e) { fail++; }

  }
  const CONC = Number(process.env.STATIC_CONCURRENCY || 6);
  const queue = ids.slice();
  async function drain() { while (queue.length) { const id = queue.shift(); await processOne(id); } }
  await Promise.all(Array.from({ length: Math.min(CONC, ids.length) }, drain));

  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index, null, 1));
  log('done ok=' + ok + ' fail=' + fail);
}

main().catch(function (e) { console.error('FATAL', e && e.message || e); process.exit(1); });
