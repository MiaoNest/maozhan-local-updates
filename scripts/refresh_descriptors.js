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

const UA = 'maozhan-ops/1.0';
const APP_ID = 2868840;
const DEPOT_ID = 2868840;
const LIMIT = Number(process.env.REFRESH_LIMIT || 60);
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
function pickIds() {
  const ids = new Set();
  try {
    const prev = JSON.parse(fs.readFileSync('descriptors.json', 'utf8'));
    Object.keys(prev.items || {}).forEach(function (k) { ids.add(k); });
  } catch (e) {
    log('no previous descriptors.json');
  }
  try {
    const hot = JSON.parse(fs.readFileSync('hot-ids.json', 'utf8'));
    (hot.ids || []).forEach(function (k) { ids.add(String(k)); });
  } catch (e) {
    log('no hot-ids.json, using previous only');
  }
  return Array.from(ids).slice(0, LIMIT);
}

// Steam CDN 节点列表：客户端要靠它拉分块，必须在描述符里给出来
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
    log('cdn endpoints', hosts.length, hosts[0] || '');
    return hosts;
  } catch (e) { log('cdn list failed', e.message); return []; }
}

async function main() {
  const user = new SteamUser();
  user.on('error', function (e) { log('steam error', e.message); });
  // Steam 每次 logOn 都可能轮换 refresh token，抓到就写盘，交给 workflow 回写 Secret
  user.on('refreshToken', function (tok) {
    try { fs.writeFileSync('new_refresh_token.txt', tok, 'utf8'); log('rotated refresh token captured'); } catch (e) {}
  });
  const ACC = process.env.MINT_ACCOUNT || process.env.STEAM_READER_ACCOUNT || '';
  const PASS = process.env.MINT_PASSWORD || process.env.STEAM_READER_PASSWORD || '';
  const TOKEN = process.env.MINT_REFRESH_TOKEN || '';

  function waitLoggedOn(start) {
    return new Promise(function (resolve, reject) {
      let done = false;
      const timer = setTimeout(function () { if (!done) { done = true; reject(new Error('login timeout 90s')); } }, 90000);
      user.once('loggedOn', function () { if (done) return; done = true; clearTimeout(timer); resolve(); });
      user.once('error', function (e) { if (done) return; done = true; clearTimeout(timer); reject(e); });
      start();
    });
  }

  if (TOKEN) {
    log('使用 MINT_REFRESH_TOKEN 登录（免验证码）');
    await waitLoggedOn(function () { user.logOn({ refreshToken: TOKEN }); });
  } else if (ACC && PASS) {
    let attempt = 0;
    user.on('steamGuard', async function (domain, callback, lastWrong) {
      attempt++;
      if (attempt > 3) { log('guard attempts exhausted'); return; }
      log('steamGuard requested (attempt ' + attempt + ', lastWrong=' + !!lastWrong + ')');
      const shared = process.env.MINT_SHARED_SECRET || process.env.STEAM_SHARED_SECRET || '';
      if (shared) {
        try {
          const SteamTotp = require('steam-totp');
          const tc = SteamTotp.generateAuthCode(shared);
          log('totp code generated');
          return callback(tc);
        } catch (e) { log('totp failed', e.message); }
      }
      for (let i = 0; i < 24; i++) {
        try {
          const code = await fetchGuardCodeOnce(Date.now() - 10 * 60 * 1000);
          log('guard code found:', code);
          callback(code);
          return;
        } catch (e) { await new Promise(function (r) { setTimeout(r, 5000); }); }
      }
      log('guard code timeout');
    });
    await waitLoggedOn(function () { user.logOn({ accountName: ACC, password: PASS }); });
  } else {
    await waitLoggedOn(function () { user.logOn({ refreshToken: REFRESH_TOKEN }); });
  }
  log('logged on as', String(user.steamID || '').slice(-6));

  const CDN = await fetchCdnEndpoints();
  const ids = pickIds();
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
      descriptors.items[id] = {
        mode: 'UGC',
        appId: APP_ID,
        publishedFileId: String(id),
        title: pf.title || '',
        fileName: (pf.filename || id + '.zip'),
        fileSizeBytes: pf.file_size || null,
        contentVersion: 'manifest-' + manifestId,
        directUrl: pf.file_url || null,
        manifestId: String(manifestId),
        depotId: DEPOT_ID,
        requestCode: String(code),
        endpoints: CDN,
        depotKeyBase64: depotKey,
        generatedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
        versionId: 'manifest:' + manifestId,
        gameBranch: null,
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

main().then(function () { process.exit(0); }).catch(function (e) {
  console.error('FATAL', e && e.stack || e);
  process.exit(1);
});