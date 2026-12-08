// GitHub Actions 侧的描述符/分支刷新器（Node 18+，Actions runner 自带 node）。
// 依赖：npm i steam-user steam-session
//
// 环境变量（都放 repo Secrets）：
//   STEAM_REFRESH_TOKEN  - 网页登录一次拿到的 JWT refresh token（约 1 年有效）
//   STEAM_SHARED_SECRET  - 手机令牌的 base32 密钥，用来本地算 TOTP（可选；有它就能免交互过 2FA）
//   STEAM_ACCOUNT_NAME   - 账号名（日志里只打掩码）
//   REFRESH_LIMIT        - 本次最多签发多少条（默认 60）
//
// 产出：descriptors.json（requestCode 10 分钟有效，所以只落盘最近一次）
//       branches.json（manifestId/gameBranch，作者更新才变，可以长时间复用）
'use strict';

const fs = require('fs');
const SteamUser = require('steam-user');
const EMsg = SteamUser.EMsg || require('steam-user').EMsg;

const UA = 'maozhan-ops/1.0';
const APP_ID = 2868840;
const DEPOT_ID = 2868840;
const LIMIT = Number(process.env.REFRESH_LIMIT || 120);
const REFRESH_TOKEN = process.env.MINT_REFRESH_TOKEN || process.env.STEAM_REFRESH_TOKEN || '';
const SHARED_SECRET = process.env.STEAM_SHARED_SECRET || '';

async function fetchGuardCodeOnce(sinceMs) {
  const host = process.env.MINT_IMAP_HOST || process.env.STEAM_READER_IMAP_HOST || 'imap.gmail.com';
  const user = process.env.MINT_IMAP_USER || process.env.STEAM_READER_IMAP_USER || '';
  const pass = process.env.MINT_IMAP_PASS || process.env.STEAM_READER_IMAP_PASS || '';
  if (!user || !pass) throw new Error('IMAP credentials missing');
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({ host: host, port: 993, secure: true, auth: { user: user, pass: pass }, logger: false });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const since = new Date(Math.max(Date.now() - 8 * 60 * 1000, (sinceMs || 0) - 60000));
      let best = null;
      for await (const msg of client.fetch({ since: since }, { source: true, internalDate: true })) {
        const raw = msg.source ? msg.source.toString('utf8') : '';
        const m = /(?:Steam|steam)[\s\S]{0,400}?\b([A-Z0-9]{5})\b/.exec(raw) || /\b([A-Z0-9]{5})\b/.exec(raw);
        if (m) {
          const ts = msg.internalDate ? new Date(msg.internalDate).getTime() : 0;
          if (!best || ts > best.ts) best = { code: m[1], ts: ts };
        }
      }
      if (best) return best.code;
      throw new Error('no steam mail found');
    } finally { lock.release(); }
  } finally {
    try { await client.logout(); } catch (e) {}
  }
}

function log() {
  const args = Array.prototype.slice.call(arguments);
  console.log('[' + new Date().toISOString() + ']', args.join(' '));
}

// 从仓库里的历史记录挑要刷新的条目：热门 + 最近被请求过的。
async function fetchCatalogIds() {
  // 从静态快照目录取全站 id（index.json 由导出任务持续增长），用于轮转覆盖
  const urls = [
    'https://raw.githubusercontent.com/MiaoNest/maozhan-local-updates/data/index.json',
    'https://cdn.jsdelivr.net/gh/MiaoNest/maozhan-local-updates@data/index.json',
  ];
  for (const u of urls) {
    try {
      const r = await fetch(u + '?_=' + Date.now(), { headers: { 'user-agent': UA } });
      if (!r.ok) continue;
      const j = await r.json();
      const ids = (j.ids || []).map(String).filter(Boolean);
      if (ids.length) { log('catalog ids=' + ids.length); return ids; }
    } catch (e) {}
  }
  log('catalog unavailable');
  return [];
}

async function pickIds() {
  // hot-ids 里是「用户真正点过的模组」，优先级最高；上一轮快照只用来填空
  const hot = [];
  const prev = [];
  try {
    const h = JSON.parse(fs.readFileSync('hot-ids.json', 'utf8'));
    (h.ids || []).forEach(function (k) { hot.push(String(k)); });
  } catch (e) { log('no hot-ids.json'); }
  try {
    const p = JSON.parse(fs.readFileSync('descriptors.json', 'utf8'));
    Object.keys(p.items || {}).forEach(function (k) { prev.push(k); });
  } catch (e) { log('no previous descriptors.json'); }
  const seen = new Set();
  const out = [];
  hot.concat(prev).forEach(function (k) { if (!seen.has(k)) { seen.add(k); out.push(k); } });
  // 轮转补位：每一轮取目录里不同的一段，让常备签发集随时间覆盖全站
  const catalog = await fetchCatalogIds();
  if (catalog.length) {
    const room = Math.max(0, LIMIT - out.length);
    if (room > 0) {
      const windowSize = Math.min(catalog.length, Math.max(room * 8, 400));
      const step = Math.max(1, Math.floor(Date.now() / 120000));
      const start = (step * room) % Math.max(1, catalog.length);
      let added = 0;
      for (let i = 0; i < catalog.length && added < room; i++) {
        const k = catalog[(start + i) % catalog.length];
        if (!seen.has(k)) { seen.add(k); out.push(k); added++; }
      }
      log('rotation start=' + start + ' added=' + added + ' window=' + windowSize);
    }
  }
  log('pickIds: hot=' + hot.length + ' prev=' + prev.length + ' -> ' + Math.min(out.length, LIMIT));
  return out.slice(0, LIMIT);
}

// Steam CDN 节点列表：客户端要靠它拉分块，必须在描述符里给出来
// 全球候选节点：签发机在美国，只能拿到美洲节点；国内用户需要亚洲节点，所以固定补几个
const CURATED_CDN = [
  'https://steampipe.akamaized.net',
  'https://cache1-hkg1.steamcontent.com',
  'https://cache1-hkg2.steamcontent.com',
  'https://cache2-hkg1.steamcontent.com',
  'https://cache1-tyo1.steamcontent.com',
  'https://cache1-sgp1.steamcontent.com',
  'https://cache1-lax1.steamcontent.com',
  'https://cache1-fra1.steamcontent.com',
];

async function fetchCdnEndpoints() {
  const key = process.env.STEAM_API_KEY;
  if (!key) { log('no STEAM_API_KEY, endpoints empty'); return []; }
  try {
    const u = 'https://api.steampowered.com/IContentServerDirectoryService/GetServersForSteamPipe/v1/?key=' + key + '&cellid=0&max_servers=20&qos_level=2';
    const r = await fetch(u);
    if (!r.ok) { log('cdn list http', r.status); return []; }
    const j = await r.json();
    const list = ((j.response || {}).servers) || [];
    const hosts = list
      .filter(function (x) { return x.host && String(x.type || '') !== 'SteamCacheGDS'; })
      .slice(0, 8)
      .map(function (x) { return 'https://' + x.host; });
    const merged = Array.from(new Set(CURATED_CDN.concat(hosts))).slice(0, 14);   // 亚洲节点优先，国内才快
    log('cdn endpoints', merged.length, merged[0] || '');
    return merged;
  } catch (e) { log('cdn list failed', e.message); return []; }
}

/* 把中国区节点的 CDN 票据推到 Worker。
 * 无票时这些节点对 manifest/chunk 一律 403（实测），有票才能下载。
 * 票据只能由拥有游戏的 Steam 会话签发，所以复用本进程已有的登录态。 */
const CN_CDN_HOSTS = ['st.dl.eccdnx.com', 'dl.steam.clngaa.com', 'xz.pphimalayanrt.com'];
async function pushCdnTokens(user) {
  const hosts = {};
  for (const h of CN_CDN_HOSTS) {
    try {
      // steam-user 的 getCDNAuthToken 硬编码 10 秒超时，实测三个节点全部超时。
      // 这里直接发 EMsg 并放宽到 45 秒，同时打印 eresult 便于定位。
      const r = await new Promise(function (resolve, reject) {
        const timer = setTimeout(function () { reject(new Error('timeout 45000ms')); }, 45000);
        try {
          user._send(EMsg.ClientGetCDNAuthToken,
            { app_id: APP_ID, depot_id: DEPOT_ID, host_name: h },
            function (body) {
              clearTimeout(timer);
              if (body.eresult !== 1) return reject(new Error('eresult=' + body.eresult));
              resolve({ token: body.token, expires: new Date(Number(body.expiration_time) * 1000) });
            });
        } catch (e) { clearTimeout(timer); reject(e); }
      });
      const expSec = r.expires instanceof Date ? Math.floor(r.expires.getTime() / 1000) : 0;
      hosts[h] = { token: String(r.token), expiresSec: expSec };
      log('cdn token ok ' + h + ' exp=' + expSec + ' len=' + String(r.token).length);
    } catch (e) {
      log('cdn token fail ' + h + ' -> ' + (e && e.message || e));
    }
  }
  const n = Object.keys(hosts).length;
  if (!n) { log('cdn token: 一个都没取到'); return; }
  const base = process.env.SPIRE_BASE || 'https://spire-api-v1.maokk.top';
  try {
    const res = await fetch(base + '/api/downloads/browser/cdn/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-spire-key': 'spire-cdn-push-7f3a9c21' },
      body: JSON.stringify({ hosts: hosts }),
    });
    log('cdn token pushed ' + n + ' 个 -> ' + res.status + ' ' + (await res.text()).slice(0, 100));
  } catch (e) {
    log('cdn token push failed ' + (e && e.message || e));
  }
}

async function mintOnce(user, CDN) {
  const ids = await pickIds();
  log('refreshing', ids.length, 'items');

  let depotKey = null;
  try {
    const dk = await Promise.race([
      user.getDepotDecryptionKey(DEPOT_ID, APP_ID),
      new Promise((_, rej) => setTimeout(() => rej(new Error('depotKey timeout')), 20000)),
    ]);
    depotKey = dk.key.toString('base64');
    log('depot key fetched (constant per app, cached in repo)');
  } catch (e) {
    log('depot key failed:', e.message);
  }

  const descriptors = { generatedAt: new Date().toISOString(), appId: APP_ID, items: {} };
  const branches = { generatedAt: new Date().toISOString(), appId: APP_ID, items: {} };

  // Steam Web API 取发布文件详情：比 CM 稳定得多，且能拿到 hcontent_file / file_url
  async function steamWebDetails(id) {
    const key = process.env.STEAM_API_KEY;
    if (!key) return null;
    const body = new URLSearchParams({ itemcount: '1', 'publishedfileids[0]': String(id) });
    const r = await fetch('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const d = j && j.response && j.response.publishedfiledetails && j.response.publishedfiledetails[0];
    if (!d || d.result !== 1) return null;
    return {
      title: d.title,
      filename: d.filename,
      file_size: d.file_size,
      file_url: d.file_url,
      hcontent_file: d.hcontent_file,
      hcontent_manifest: d.hcontent_manifest,
    };
  }
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms)),
  ]);
  // 增量发布：每 5 项就把 descriptors.json 推到 descriptors 分支，
  // 这样即使整轮跑不完，下载也能立刻用上已经拿到的那些模组。
  const cp = require('child_process');
  let publishCount = 0;
  function publishNow() {
    try {
      fs.writeFileSync('descriptors.json', JSON.stringify(descriptors, null, 1));
      cp.execSync('git add -f descriptors.json', { stdio: 'ignore' });
      cp.execSync('git -c user.name=maozhan-bot -c user.email=maozhan-bot@users.noreply.github.com commit -m "chore: descriptors checkpoint" --no-verify', { stdio: 'ignore' });
      cp.execSync('git push -f origin HEAD:descriptors', { stdio: 'ignore' });
      log('published checkpoint', ++publishCount);
    } catch (e) { log('publish skip', e.message.split('\n')[0]); }
  }
  let doneCount = 0;
  async function processOne(id) {
    try {
      let pf = null;
      try { pf = await steamWebDetails(id); } catch (e) { log('web details fail', id, e.message); }
      if (!pf) {
        try {
          const detail = await withTimeout(user.getPublishedFileDetails([Number(id)]), 20000, 'details');
          pf = (detail && detail.publishedfiledetails && detail.publishedfiledetails[0]) || null;
        } catch (e) { log('details fail', id, e.message); }
      }
      let manifestId = pf && (pf.hcontent_file || pf.hcontent_manifest) ? (pf.hcontent_file || pf.hcontent_manifest) : null;
      if (!manifestId) {
        // 兜底：从当前线上的公开描述符里取一次 manifestId（只在首次/更新时用）
        try {
          const r = await fetch('https://stsmod.com/api/downloads/browser/descriptor?appId=' + APP_ID + '&publishedFileId=' + id, { headers: { 'user-agent': UA } });
          const j = await r.json();
          manifestId = j && j.manifestId ? j.manifestId : null;
          if (!pf) pf = j;
        } catch (e) { log('bootstrap fail', id, e.message); }
      }
      if (!manifestId) { log('skip', id, 'no manifest'); return; }
      const rc = await withTimeout(user.getManifestRequestCode(APP_ID, DEPOT_ID, manifestId, 'public'), 20000, 'requestCode');
      const code = rc && rc.requestCode ? rc.requestCode : rc;
      const now = Date.now();
      // 严格按 Kotlin @Serializable 的 Descriptor 定义构造，字段名/类型/数量都必须精确
      descriptors.items[id] = {
        mode: 'UGC',
        appId: APP_ID,
        publishedFileId: String(id),
        title: String(pf.title || ''),
        fileName: String(pf.filename || (id + '.zip')),
        fileSizeBytes: Number(pf.file_size || 0),
        contentVersion: 'manifest-' + manifestId,
        directUrl: String(pf.file_url || ''),
        manifestId: String(manifestId),
        depotId: APP_ID,
        requestCode: String(code),
        endpoints: CDN.map(function (u) { return { origin: u, query: '' }; }),
        depotKeyBase64: String(depotKey || ''),
        expiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
      };
      log('ok', id, 'manifest', String(manifestId).slice(-6));
      if (++doneCount % 5 === 0) {
        try { log('checkpoint', Object.keys(descriptors.items).length); publishNow(); } catch (e) {}
      }
    } catch (e) {
      log('fail', id, e.message);
    }
  }

  // 并发抓取：单个模组约 20~40 秒，串行跑 40 个必然超过作业上限
  const CONCURRENCY = Number(process.env.REFRESH_CONCURRENCY || 6);
  // 作业上限 28 分钟；留出收尾余量，20 分钟必须自己停下来，保证 Publish 能跑
  const GLOBAL_DEADLINE = Date.now() + 20 * 60 * 1000;
  const queue = ids.slice();
  async function drain() {
    while (queue.length) {
      if (Date.now() > GLOBAL_DEADLINE) { log('deadline reached, stopping'); break; }
      const id = queue.shift();
      await processOne(id);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, drain));
  log('refreshed', Object.keys(descriptors.items).length, '/', ids.length, 'concurrency', CONCURRENCY);

  // 轮换 refresh token：每次登录都换一枚新的，写进 token.json 供 workflow 回写 Secret
  try {
    const session = require('steam-session');
    void session;
  } catch (e) {}
  // 一个都没签成（登录失败/无权）时不要覆盖旧快照，避免把可用数据冲掉
  const minted = Object.keys(descriptors.items).length;
  if (minted === 0) {
    log('nothing minted, keeping previous descriptors (login or permission problem)');
    try { user.logOff(); } catch (e) {}
    setTimeout(function () { process.exit(0); }, 500);
    return;
  }
  fs.writeFileSync('descriptors.json', JSON.stringify(descriptors, null, 1));
  fs.writeFileSync('branches.json', JSON.stringify(branches, null, 1));
  log('written descriptors=' + Object.keys(descriptors.items).length);
  user.logOff();
}

// 结束前派发下一个作业，形成「接力」，避免断档
async function scheduleSuccessor() {
  const pat = process.env.GH_PAT || '';
  if (!pat) { log('no GH_PAT, cannot schedule successor'); return false; }
  try {
    const r = await fetch('https://api.github.com/repos/MiaoNest/maozhan-local-updates/actions/workflows/refresh-workshop.yml/dispatches', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + pat, accept: 'application/vnd.github+json', 'user-agent': 'mint-daemon', 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'main' }),
    });
    log('successor dispatched', r.status);
    return r.ok || r.status === 204;
  } catch (e) { log('successor failed', e.message); return false; }
}

async function main() {
  const LOOP_MIN = Number(process.env.MINT_LOOP_MINUTES || 330);
  const INTERVAL_S = Number(process.env.MINT_INTERVAL_SECONDS || 300);
  const deadline = Date.now() + LOOP_MIN * 60 * 1000;
  const user = new SteamUser();
  user.on('error', function (e) { log('steam error', e.message); });
  user.on('refreshToken', function (tok) {
    try { fs.writeFileSync('new_refresh_token.txt', tok, 'utf8'); log('rotated refresh token captured'); } catch (e) {}
  });
  const TOKEN = process.env.MINT_REFRESH_TOKEN || '';
  if (!TOKEN) { log('缺少 MINT_REFRESH_TOKEN'); process.exit(3); }
  log('使用 MINT_REFRESH_TOKEN 登录（免验证码）');
  await new Promise(function (resolve, reject) {
    let done = false;
    const timer = setTimeout(function () { if (!done) { done = true; reject(new Error('login timeout 90s')); } }, 90000);
    user.once('loggedOn', function () { if (done) return; done = true; clearTimeout(timer); resolve(); });
    user.once('error', function (e) { if (done) return; done = true; clearTimeout(timer); reject(e); });
    user.logOn({ refreshToken: TOKEN });
  });
  log('登录取成功，进入常驻签发循环（每 ' + INTERVAL_S + 's，共 ' + LOOP_MIN + ' 分钟）');
  const CDN = await fetchCdnEndpoints();
  let round = 0;
  while (Date.now() < deadline) {
    round++;
    log('=== 第 ' + round + ' 轮 ===');
    try {
      await mintOnce(user, CDN);
    if (round === 1 || round % 8 === 0) {
      try { await pushCdnTokens(user); } catch (e) { log('cdn token round failed', e && e.message || e); }
    }
    } catch (e) { log('round failed', e && e.message || e); }
    if (!global.__succ && (deadline - Date.now()) < 6 * 60 * 1000) {
      global.__succ = true;
      await scheduleSuccessor();
    }
    const left = Math.floor((deadline - Date.now()) / 1000);
    log('next round in ' + INTERVAL_S + 's (remaining ' + left + 's)');
    await new Promise(function (r) { setTimeout(r, INTERVAL_S * 1000); });
  }
  log('loop finished');
  try { user.logOff(); } catch (e) {}
  process.exit(0);
}

main().then(function () { process.exit(0); }).catch(function (e) {
  console.error('FATAL', e && e.stack || e);
  process.exit(1);
});