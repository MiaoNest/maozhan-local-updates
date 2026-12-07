'use strict';
// 重抓上游全量索引（workshop.apricityx.top），按 id 前三位切片写进 Cloudflare KV。
// Worker 侧按前缀读 shard 拿中文标题/简介，完全不依赖抓 steamcommunity.com。
//
// 环境变量：
//   CF_ACCOUNT      账号 ID
//   CF_KV_API_KEY   API Token（需要 Workers KV Storage:Edit）
//   CF_EMAIL        账号邮箱（与 API Key 或 Token 搭配）
//   CF_KV_NS        KV 命名空间 ID
//   UPSTREAM        可选，默认 https://workshop.apricityx.top
const fs = require('fs');

const ACC = process.env.CF_ACCOUNT || '';
const KEY = process.env.CF_KV_API_KEY || '';
const EMAIL = process.env.CF_EMAIL || '';
const NS = process.env.CF_KV_NS || '';
const UP = (process.env.UPSTREAM || 'https://workshop.apricityx.top').replace(/\/+$/, '');
const APP = process.env.APP_ID || '2868840';
const PAGE_SIZE = Number(process.env.PAGE_SIZE || 100);
const MAX_PAGES = Number(process.env.MAX_PAGES || 200);
const DRY = process.env.DRY === '1';

function log() { console.log.apply(console, ['[' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments))); }

async function fetchPage(p) {
  const url = UP + '/api/workshop/mods?appId=' + APP + '&page=' + p + '&pageSize=' + PAGE_SIZE;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'stsmod-titlemap/1.0' } });
      if (r.ok) return await r.json();
      if (r.status >= 500 && attempt < 3) { await new Promise(function (x) { setTimeout(x, 800 * attempt); }); continue; }
      throw new Error('http ' + r.status);
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise(function (x) { setTimeout(x, 800 * attempt); });
    }
  }
}

async function kvPut(key, value) {
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + ACC + '/storage/kv/namespaces/' + NS + '/values/' + encodeURIComponent(key);
  const headers = { 'Content-Type': 'application/json' };
  // cfk_ 开头是 Global API Key，必须配 X-Auth-Key + X-Auth-Email；
  // 其它（cfut_ 之类）是 API Token，走 Bearer。
  if (KEY && KEY.indexOf('cfk_') === 0) {
    headers['X-Auth-Key'] = KEY;
    if (EMAIL) headers['X-Auth-Email'] = EMAIL;
  } else if (KEY) {
    headers['Authorization'] = 'Bearer ' + KEY;
  }
  const r = await fetch(url, { method: 'PUT', headers: headers, body: value });
  const txt = await r.text();
  if (!r.ok || txt.indexOf('"success":true') < 0) throw new Error('kv put ' + key + ' failed: ' + r.status + ' ' + txt.slice(0, 120));
}

async function main() {
  if (!ACC || !NS) { log('missing CF_ACCOUNT / CF_KV_NS'); process.exit(1); }
  const shards = Object.create(null);
  const seen = new Set();
  let total = 0, pages = 0, lastCount = -1;
  for (let p = 1; p <= MAX_PAGES; p++) {
    let d;
    try { d = await fetchPage(p); } catch (e) { log('page ' + p + ' failed: ' + e.message); break; }
    const arr = (d && d.items) || [];
    if (!arr.length) break;
    if (arr.length === lastCount && p > 80) { /* 上游可能忽略 pageSize，继续走 */ }
    lastCount = arr.length;
    for (const it of arr) {
      const id = String(it.publishedFileId || '');
      if (!/^\d+$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      const pref = id.slice(0, 3);
      (shards[pref] = shards[pref] || Object.create(null))[id] = [String(it.title || ''), String(it.description || '').slice(0, 200)];
      total++;
    }
    pages = p;
    if (p % 20 === 0) log('  page ' + p + '  items=' + total);
  }
  log('collected ' + total + ' mods from ' + pages + ' pages');

  // 安全阀：分片是全量覆盖写，抓取不完整（比如翻页中途失败）会造成大面积丢失。
  // 少于 MIN_MODS 就拒绝上传，除非显式 FORCE=1。
  const MIN_MODS = Number(process.env.MIN_MODS || 3000);
  if (!DRY && total < MIN_MODS && process.env.FORCE !== '1') {
    log('ABORT: only ' + total + ' mods collected (< ' + MIN_MODS + '). Refusing to overwrite KV. Set FORCE=1 to override.');
    process.exit(2);
  }
  // 落盘备份：工作流会把这些文件提交进仓库，KV 万一被清空也能从 CDN 兜底
  const DUMP_DIR = process.env.DUMP_DIR || '';
  if (DUMP_DIR) {
    fs.mkdirSync(DUMP_DIR, { recursive: true });
    for (const k of Object.keys(shards).sort()) {
      fs.writeFileSync(DUMP_DIR + '/t' + k + '.json', JSON.stringify(shards[k]), 'utf8');
    }
    log('dumped ' + Object.keys(shards).length + ' shards to ' + DUMP_DIR);
  }
  const keys = Object.keys(shards).sort();
  let bytes = 0;
  for (const k of keys) {
    const body = JSON.stringify(shards[k]);
    bytes += body.length;
    if (DRY) { log('  [dry] up:t:' + k + '  ' + Math.round(body.length / 1024) + 'KB  ' + Object.keys(shards[k]).length + ' items'); continue; }
    try { await kvPut('up:t:' + k, body); log('  up:t:' + k + '  ' + Math.round(body.length / 1024) + 'KB  ' + Object.keys(shards[k]).length + ' items  OK'); }
    catch (e) { log('  up:t:' + k + '  FAILED ' + e.message); process.exitCode = 1; }
  }
  // 记录一次成功构建，Worker 可据此判断表是否新鲜
  if (!DRY) {
    try { await kvPut('up:meta', JSON.stringify({ builtAt: Date.now(), mods: total, pages: pages, shards: keys.length })); } catch (e) {}
  }
  log('done: ' + keys.length + ' shards, ' + Math.round(bytes / 1024) + 'KB, ' + total + ' mods');
}

main().catch(function (e) { log('FATAL ' + (e && e.stack || e)); process.exit(1); });
