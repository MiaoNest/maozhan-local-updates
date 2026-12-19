#!/usr/bin/env node
// 在 GitHub Actions 上预热「模组作者列表」到 Worker 的 KV（coa:v1:<id>）。
//
// 为什么不在 Worker 里直接抓？
//   Steam 对 Cloudflare 出口 IP 一律 429，Worker 抓不到工坊页。
//   GitHub Actions 的出口 IP 不在 Steam 黑名单里，可以正常抓取。
//
// 为什么不用本机 warm_authors.py？
//   本机需要手动跑，且家宽 IP 也会被 Steam 限速（密集请求时 429）。
//   GitHub Actions 可以定时自动跑，且 IP 不被限速。
//
// 用法：
//   node scripts/warm_authors_gh.js [limit]   # 默认 40
//
// 环境变量：
//   CF_GLOBAL_KEY    Cloudflare 全局 API Key
//   CF_GLOBAL_EMAIL  Cloudflare 账号邮箱
//   CF_ACCOUNT_ID    Cloudflare Account ID
//   CF_KV_NS         KV Namespace ID
'use strict';

const CF_KEY = process.env.CF_GLOBAL_KEY || '';
const CF_EMAIL = process.env.CF_GLOBAL_EMAIL || '';
const ACC = process.env.CF_ACCOUNT_ID || '52f4979964b9dec78e8f4493410ce24a';
const NS = process.env.CF_KV_NS || 'de3e3b46ac5f452a9d6bce6a575d0c77';
const API = 'https://spire-api-v1.maokk.top';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LIMIT = Number(process.argv[2] || 40);
const TTL = 604800; // 7 天

if (!CF_KEY || !CF_EMAIL) {
  console.error('缺少 CF_GLOBAL_KEY 或 CF_GLOBAL_EMAIL 环境变量');
  process.exit(1);
}

// ---- HTML 解析（与 Worker parseCreatorsBlockAuthors 一致）----
function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function stripTags(s) { return s.replace(/<[^>]+>/g, ''); }

function parseCreatorsBlockAuthors(html) {
  const at = html.search(/class\s*=\s*["'][^"']*\bcreatorsBlock\b/i);
  if (at < 0) return [];
  const seg = html.slice(at, at + 12000);
  const cut = seg.search(/class\s*=\s*["'][^"']*\bparentCollectionsNumOthers\b/i);
  const block = cut > 0 ? seg.slice(0, cut) : seg;
  const out = [], seen = new Set();
  const parts = block.split(/class\s*=\s*["'][^"']*\bfriendBlock\b/i);
  for (let i = 1; i < parts.length; i++) {
    const body = parts[i];
    const hm = /href\s*=\s*["']([^"']*steamcommunity\.com\/(?:profiles|id)\/[^"'?#]+)[^"']*/i.exec(body);
    if (!hm) continue;
    const profileUrl = decodeEntities(hm[1]).replace(/&amp;/g, '&');
    const pm = /steamcommunity\.com\/(profiles|id)\/([^\/?#]+)/i.exec(profileUrl);
    if (!pm) continue;
    const value = decodeURIComponent(pm[2] || '');
    const steamId = pm[1].toLowerCase() === 'profiles' && /^\d{17}$/.test(value) ? value : '';
    const vanity = pm[1].toLowerCase() === 'id' ? value : '';
    const key = steamId || vanity.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const im = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(body);
    let avatar = im ? decodeEntities(im[1]).replace(/&amp;/g, '&') : '';
    if (avatar.indexOf('//') === 0) avatar = 'https:' + avatar;
    const nm = /class\s*=\s*["'][^"']*\bfriendBlockContent\b[^"']*["'][^>]*>([\s\S]*?)(?:<br\b|<\/div>)/i.exec(body);
    const name = stripTags(nm ? nm[1] : '').replace(/\s+/g, ' ').trim();
    out.push({ steamId, vanity, profileUrl, name, avatar });
  }
  return out;
}

// ---- Cloudflare KV 写入 ----
async function kvPut(key, value) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${ACC}/storage/kv/namespaces/${NS}/values/${encodeURIComponent(key)}?expiration_ttl=${TTL}`;
  const r = await fetch(url, {
    method: 'PUT',
    headers: { 'X-Auth-Key': CF_KEY, 'X-Auth-Email': CF_EMAIL, 'Content-Type': 'text/plain' },
    body: value,
  });
  if (!r.ok) throw new Error(`KV PUT ${key} failed: ${r.status}`);
}

// ---- 获取热门模组 ID ----
async function fetchModIds(limit) {
  const ids = [];
  for (let page = 1; page <= 12 && ids.length < limit; page++) {
    const url = `${API}/api/workshop/mods?appId=2868840&page=${page}&pageSize=20&sort=trend`;
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
    if (!r.ok) break;
    const d = await r.json();
    for (const it of (d.items || [])) {
      const pid = String(it.publishedFileId || '');
      if (pid && !ids.includes(pid)) ids.push(pid);
      if (ids.length >= limit) break;
    }
  }
  return ids;
}

// ---- 主流程 ----
(async () => {
  console.log(`获取热门模组 ID（目标 ${LIMIT} 个）...`);
  const ids = await fetchModIds(LIMIT);
  console.log(`目标 ${ids.length} 个模组`);

  let ok = 0, empty = 0, failed = 0;
  for (let i = 0; i < ids.length; i++) {
    const pid = ids[i];
    const url = `https://steamcommunity.com/sharedfiles/filedetails/?id=${pid}&l=schinese`;
    let status = 0, authors = [];
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', 'Cookie': 'Steam_Language=schinese' },
      });
      status = r.status;
      if (status === 200) {
        const html = await r.text();
        authors = parseCreatorsBlockAuthors(html);
      }
    } catch (e) {
      console.log(`  [${i + 1}/${ids.length}] ${pid} 抓取异常: ${e.message}`);
    }

    if (authors.length) {
      try {
        await kvPut(`coa:v1:${pid}`, JSON.stringify({ authors, httpStatus: 200 }));
        ok++;
        console.log(`  [${i + 1}/${ids.length}] ${pid} -> ${authors.length} 位作者 ${authors.map(a => a.name).join('/')}`);
      } catch (e) {
        failed++;
        console.log(`  [${i + 1}/${ids.length}] ${pid} KV 写入失败: ${e.message}`);
      }
    } else {
      empty++;
      console.log(`  [${i + 1}/${ids.length}] ${pid} http=${status} 无作者`);
    }
    // GitHub IP 不被限速，但仍留小间隔避免触发 Steam 风控
    if (i < ids.length - 1) await new Promise(r => setTimeout(r, 1500));
  }
  console.log(`\n完成：写入 ${ok}，无作者 ${empty}，失败 ${failed}`);
})();
