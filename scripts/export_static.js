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
  // 先把目录建出来：全部批次失败时 index.json 仍要能写，
  // 否则报 ENOENT 把真正的失败原因（批次全挂）盖掉。
  fs.mkdirSync(OUT, { recursive: true });
  const ids = await pickIds();
  log('exporting', ids.length, 'mods');
  const index = { generatedAt: new Date().toISOString(), ids: [] };
  let ok = 0, fail = 0;
  // 批量导出：一次请求拿 15 个模组的 bundle。
  // 原来每个模组一次请求，每次导 320 个、约 6 次/小时 —— 实测每天约 3 万次调用，
  // 占 Cloudflare 免费额度 31%，是账号里最大的一笔开销（不是外部爬虫，是这条管线）。
  // Worker 侧已支持 ?ids=a,b,c，每批最多 15 个（子请求 45/50）。
  // 320 个模组：320 次调用 → 22 次，省 93%。
  async function writeOne(id, b) {
    const dir = path.join(OUT, 'item');
    fs.mkdirSync(dir, { recursive: true });
    // 图集单独取一次（/gallery 只有 1.3KB，190 个/天 = 190 次调用，可忽略）。
    // 试过并进 /bundle，但 12×4=48 个子请求触到 CF 限制，批量失败率从 0 涨到 36/190，所以改回独立取。
    let gal = [];
    try {
      const g = await getJson(API + '/gallery?id=' + id);
      if (g && Array.isArray(g.imageUrls)) gal = g.imageUrls;
    } catch (e) {}
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ item: b.item || {}, stats: b.stats || null, imageUrls: gal }, null, 0));
    const cm = b.comments || null;
    if (cm && (cm.items || []).length) {
      const cdir = path.join(OUT, 'comments');
      fs.mkdirSync(cdir, { recursive: true });
      fs.writeFileSync(path.join(cdir, id + '.json'), JSON.stringify({ items: cm.items, total: cm.total, more: cm.more, pageSize: 10, generatedAt: new Date().toISOString() }, null, 0));
    }
    index.ids.push(id);
  }
  const BATCH = Number(process.env.STATIC_BATCH || 15);
  const batches = [];
  for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH));
  async function processBatch(batchIds) {
    try {
      const j = await getJson(API + '/bundle?ids=' + batchIds.join(',') + '&n=30');
      const map = (j && j.items) || {};
      for (const id of batchIds) {
        const b = map[id];
        if (b && b.item && Object.keys(b.item).length) { await writeOne(id, b); ok++; }
        else { fail++; }
      }
    } catch (e) { fail += batchIds.length; }
    log('  ...ok=' + ok + ' fail=' + fail + ' / ' + ids.length);
  }
  const CONC = Number(process.env.STATIC_CONCURRENCY || 3);
  const queue = batches.slice();
  async function drain() { while (queue.length) { const b = queue.shift(); await processBatch(b); } }
  await Promise.all(Array.from({ length: Math.min(CONC, batches.length) }, drain));

  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index, null, 1));
  log('done ok=' + ok + ' fail=' + fail);
}

main().catch(function (e) { console.error('FATAL', e && e.message || e); process.exit(1); });
