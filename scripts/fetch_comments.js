#!/usr/bin/env node
// 直接从 Steam 抓留言（在 GitHub runner 上跑，出口 IP 不是 Cloudflare，不会被 429 限速）
'use strict';
const fs = require('fs');
const path = require('path');
const { parseCommentBlocks } = require('./lib/steam_comments');

const OUT = process.env.STATIC_OUT || 'static';
const LIMIT = Number(process.env.COMMENT_LIMIT || 300);
const PAGES = Number(process.env.COMMENT_PAGES || 3);
const CONC = Number(process.env.COMMENT_CONCURRENCY || 4);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const COOKIE = process.env.STEAM_WEB_COOKIE || '';
const COMMUNITY = 'https://steamcommunity.com';

function log(...a) { console.log(...a); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function page(id, ctp) {
  const url = COMMUNITY + '/sharedfiles/filedetails/?id=' + id + '&ctp=' + ctp + '&l=schinese';
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    try {
      r = await fetch(url, {
        headers: Object.assign(
          { 'user-agent': UA, accept: 'text/html,application/xhtml+xml', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
          COOKIE ? { cookie: COOKIE } : {}
        ),
      });
    } catch (e) {
      await sleep(800 * (attempt + 1));
      continue;
    }
    if (r.ok) return await r.text();
    if (r.status === 429 || r.status >= 500) {
      log('    ' + id + ' ctp' + ctp + ' http=' + r.status + ' retry');
      await sleep(1500 * (attempt + 1));
      continue;
    }
    return '';
  }
  return null;   // 三次都失败
}

function totalFrom(html) {
  const m = /(\d+)\s*(?:条)?(?:留言|comments)/i.exec(html || '');
  return m ? Number(m[1]) : 0;
}

async function grab(id) {
  const all = [];
  let total = 0;
  let failed = false;
  for (let ctp = 1; ctp <= PAGES; ctp++) {
    const html = await page(id, ctp);
    if (html === null) { failed = true; break; }
    if (!html) break;
    if (ctp === 1) total = totalFrom(html);
    const items = parseCommentBlocks(html, 10);
    if (!items.length) break;
    all.push(...items);
    if (all.length >= PAGES * 10) break;
    await sleep(250);
  }
  return { items: all.slice(0, PAGES * 10), total: total || all.length, failed };
}

async function main() {
  const idsFile = path.join(OUT, 'index.json');
  let ids = [];
  try {
    ids = (JSON.parse(fs.readFileSync(idsFile, 'utf8')).ids || []).map(String);
  } catch (e) { log('no index.json, nothing to do'); return; }
  ids = ids.slice(0, LIMIT);
  const dir = path.join(OUT, 'comments');
  fs.mkdirSync(dir, { recursive: true });

  let ok = 0, empty = 0, fail = 0;
  const queue = ids.slice();
  async function worker() {
    while (queue.length) {
      const id = queue.shift();
      const r = await grab(id);
      if (r.failed) { fail++; log('  ' + id + ' FAILED (rate limited)'); continue; }
      if (!r.items.length) { empty++; continue; }
      fs.writeFileSync(
        path.join(dir, id + '.json'),
        JSON.stringify({ items: r.items, total: r.total, more: r.total > r.items.length, pageSize: 10, generatedAt: new Date().toISOString() }),
        'utf8'
      );
      ok++;
      if (ok % 20 === 0) log('  comments ok=' + ok);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, ids.length) }, worker));
  log('comments done: ok=' + ok + ' empty=' + empty + ' failed=' + fail + ' of ' + ids.length);
  if (fail > ids.length * 0.5) { log('WARN: over half rate limited'); process.exitCode = 1; }
}

main().catch((e) => { console.error(e); process.exit(1); });
