// 每天用「专用小号」登录 Steam 社区，换取 web cookie 并写进 Worker secret。
// 需要的 secrets：STEAM_READER_ACCOUNT / STEAM_READER_PASSWORD / STEAM_READER_IMAP_USER
//               STEAM_READER_IMAP_PASS / STEAM_READER_IMAP_HOST / CF_API_TOKEN / CF_ACCOUNT_ID
// 没有配置小号时脚本直接跳过（不会让工作流标红）。
const { LoginSession, EAuthTokenPlatformType } = require('steam-session');
const https = require('https');

const ACC = process.env.STEAM_READER_ACCOUNT || '';
const PASS = process.env.STEAM_READER_PASSWORD || '';
const RT = process.env.STEAM_REFRESH_TOKEN || process.env.MINT_REFRESH_TOKEN || '';
const CF_TOKEN = process.env.CF_API_TOKEN || '';
const CF_ACC = process.env.CF_ACCOUNT_ID || '';
const WORKER = 'spire-workshop';

function log() { console.log.apply(console, arguments); }

async function fetchGuardCodeOnce(sinceMs) {
  const host = process.env.STEAM_READER_IMAP_HOST || 'imap.gmail.com';
  const user = process.env.STEAM_READER_IMAP_USER || '';
  const pass = process.env.STEAM_READER_IMAP_PASS || '';
  if (!user || !pass) throw new Error('IMAP credentials missing');
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({ host: host, port: 993, secure: true, auth: { user: user, pass: pass }, logger: false });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      // 最近 10 分钟内的 Steam 邮件
      const since = new Date(Math.max(Date.now() - 5 * 60 * 1000, (sinceMs || 0) - 60000));
      const msgs = [];
      for await (const msg of client.fetch({ since: since }, { envelope: true, source: true })) msgs.push(msg);
      msgs.sort(function (a, b) { return new Date(b.envelope.date || 0) - new Date(a.envelope.date || 0); });
      let code = null;
      for (const msg of msgs) {
        const from = (msg.envelope.from || []).map(function (a) { return (a.address || '').toLowerCase(); }).join(',');
        if (from.indexOf('steampowered.com') < 0) continue;
        const when = new Date(msg.envelope.date || 0).getTime();
        if (sinceMs && when < sinceMs - 60000) continue;
        const body = msg.source ? msg.source.toString('utf8') : '';
        const flat = body.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
        const near = /(?:Steam Guard[^A-Z0-9]{0,40}|code[^A-Z0-9]{0,20}|验证码[^A-Z0-9]{0,10})([A-Z0-9]{5})(?![A-Z0-9])/i.exec(flat);
        const any = near || /(?:^|[^A-Za-z0-9])([A-Z0-9]{5})(?:[^A-Za-z0-9]|$)/.exec(flat);
        if (any) { code = any[1].toUpperCase(); log('using code from ' + String(msg.envelope.date || '').slice(0, 25) + ': ' + code); break; }
      }
      return code;
    } finally { lock.release(); }
  } finally { await client.logout().catch(function () {}); }
}

function putSecret(name, value) {
  return new Promise(function (resolve, reject) {
    const body = JSON.stringify({ name: name, text: value, type: 'secret_text' });
    const req = https.request({
      host: 'api.cloudflare.com',
      path: '/client/v4/accounts/' + CF_ACC + '/workers/scripts/' + WORKER + '/secrets',
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + CF_TOKEN, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, function (res) {
      let d = '';
      res.on('data', function (c) { d += c; });
      res.on('end', function () { resolve({ status: res.statusCode, body: d.slice(0, 200) }); });
    });
    req.on('error', reject);
    req.write(body); req.end();
  });
}

async function fetchGuardCode(sinceMs) {
  for (let i = 0; i < 24; i++) {
    const c = await fetchGuardCodeOnce(sinceMs).catch(function (e) { log('imap attempt ' + i + ' failed: ' + e.message); return null; });
    if (c) return c;
    await new Promise(function (r) { setTimeout(r, 5000); });
  }
  return null;
}


async function crawlComments(header) {
  const fs2 = require('fs');
  const hotFile = 'hot-ids.json';
  if (!fs2.existsSync(hotFile)) { log('no hot-ids.json, skip crawl'); return; }
  const hot = (JSON.parse(fs2.readFileSync(hotFile, 'utf8')).ids || []);
  // 优先重试上次失败的，再补热门
  let pending = [];
  try { if (fs2.existsSync('comments/pending.json')) pending = JSON.parse(fs2.readFileSync('comments/pending.json', 'utf8')).ids || []; } catch (e) {}
  const ids = Array.from(new Set(pending.concat(hot))).slice(0, 20);
  fs2.mkdirSync('comments', { recursive: true });
  const failed = [];
  let ok = 0;
  for (const id of ids) {
    try {
      const r = await fetch('https://steamcommunity.com/sharedfiles/filedetails/comments/' + id, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          cookie: header,
          referer: 'https://steamcommunity.com/sharedfiles/filedetails/?id=' + id,
          accept: 'text/html,application/xhtml+xml',
        },
      });
      if (!r.ok) { failed.push(id); await new Promise(function (x) { setTimeout(x, 2000); }); continue; }
      const html = await r.text();
      const items = parseBlocks(html);
      if (items.length) {
        fs2.writeFileSync('comments/' + id + '.json', JSON.stringify({ id: id, fetchedAt: new Date().toISOString(), total: items.length, items: items }));
        ok++;
      } else failed.push(id);
      await new Promise(function (x) { setTimeout(x, 1200); });
    } catch (e) { failed.push(id); }
  }
  fs2.writeFileSync('comments/pending.json', JSON.stringify({ updatedAt: new Date().toISOString(), ids: failed.slice(0, 200) }));
  log('crawl done ok=' + ok + ' fail=' + failed.length + ' pending=' + failed.length);
}
function parseBlocks(html) {
  const items = [];
  const parts = html.split(/<div[^>]*class="commentthread_comment(?:\s[^"]*)?"[^>]*id="comment_(\d+)"/);
  for (let i = 1; i < parts.length; i += 2) {
    const cid = parts[i], chunk = parts[i + 1] || '';
    const t = /<div[^>]*class="commentthread_comment_text"[^>]*>([\s\S]*?)<\/div>/.exec(chunk);
    if (!t) continue;
    const text = t[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
    if (!text) continue;
    const sid = (/\/profiles\/(\d{17})/.exec(chunk) || [])[1] || '';
    const nm = /class="[^"]*commentthread_author_link[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(chunk);
    const name = nm ? nm[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim() : '';
    const ts = Number((/data-timestamp="(\d+)"/.exec(chunk) || [])[1] || 0);
    const av = (/<div class="commentthread_comment_avatar[^"]*">([\s\S]*?)<\/div>\s*<div class="author_name_group"/.exec(chunk) || [])[1] || '';
    const imgs = (av.match(/<img[^>]*>/g) || []).map(function (tag) { let u = (/src="([^"]+)"/.exec(tag) || [])[1] || (/srcset="([^"\s]+)/.exec(tag) || [])[1] || ''; return u; }).filter(Boolean);
    items.push({ id: cid, author: name.slice(0, 32), steamId: sid, avatar: imgs.length ? imgs[imgs.length - 1] : '', ts: ts ? new Date(ts * 1000).toISOString() : null, tsText: '', text: text.slice(0, 1200) });
  }
  return items;
}
// 从已认证的 session 提取 web cookie、抓留言、写 Worker secret。成功则 process.exit(0)。
async function saveCookiesAndExit(session) {
  const cookies = await session.getWebCookies();
  const pick = {};
  cookies.forEach(function (c) {
    const pair = String(c).split(';')[0].trim();
    const m = /^([A-Za-z0-9_]+)=(.+)$/.exec(pair);
    if (!m) return;
    if (m[1] === 'steamLoginSecure' || m[1] === 'sessionid') pick[m[1]] = m[2];
  });
  const keep = Object.keys(pick).map(function (k) { return k + '=' + pick[k]; });
  const header = keep.join('; ');
  log('cookies: ' + cookies.length + ' kept=' + keep.length + ' bytes=' + header.length);
  log('names: ' + Object.keys(pick).join(','));
  if (!/steamLoginSecure/.test(header)) { log('no steamLoginSecure'); process.exit(2); }
  await crawlComments(header).catch(function (e) { log('crawl failed: ' + e.message); });
  const r = await putSecret('STEAM_WEB_COOKIE', header);
  log('secret write: ' + r.status);
  // 续期后的 refresh token 写回 secret，下次直接用
  try {
    const rt = session && session.refreshToken;
    if (rt) {
      const r2 = await putSecret('STEAM_REFRESH_TOKEN', rt);
      log('token write: ' + r2.status);
    } else {
      log('token write: skipped (no refreshToken on session)');
    }
  } catch (e) { log('token write fail: ' + e.message); }
  if (r.status !== 200 && r.status !== 201) { log(r.body); process.exit(4); }
  process.exit(0);
}

// 用 refresh token 直接续 cookie，不走密码登录（避开 Steam 对云 IP 的密码登录封锁）。
async function refreshTokenLogin() {
  if (!RT) { log('no refresh token configured'); return false; }
  const s = new LoginSession(EAuthTokenPlatformType.WebBrowser);
  s.refreshToken = RT;
  try {
    const renewed = await s.renewRefreshToken();
    log('refresh token login ok, renewed=' + renewed);
  } catch (e) {
    log('refresh token login failed: ' + e.message + ' eresult=' + (e.eresult || ''));
    return false;
  }
  await saveCookiesAndExit(s);
  return true;
}

async function passwordLogin() {
  if (!ACC || !PASS) { log('no reader account configured, skip password login'); return false; }
  const startedAt = Date.now();
  const s = new LoginSession(EAuthTokenPlatformType.WebBrowser);
  s.on('steamGuard', function (domain, callback, lastCodeWrong) {
    log('steam guard required (domain=' + (domain || 'app') + ', lastCodeWrong=' + !!lastCodeWrong + '), polling mailbox…');
    fetchGuardCode().then(function (code) {
      if (!code) { log('no code found'); process.exit(3); }
      log('code acquired'); callback(code);
    }).catch(function (e) { log('imap fail', e.message); process.exit(3); });
  });
  s.on('error', function (e) { log('login error', e.message, e.eresult || ''); process.exit(1); });
  s.on('authenticated', async function () {
    try { await saveCookiesAndExit(s); }
    catch (e) { log('cookie fail', e.message); process.exit(2); }
  });
  const start = await s.startWithCredentials({ accountName: ACC, password: PASS });
  if (start.actionRequired) {
    const types = (start.validActions || []).map(function (a) { return a.type; });
    const names = { 1: 'None', 2: 'EmailCode(邮件码)', 3: 'DeviceCode(手机动态码)', 4: 'DeviceConfirmation(手机确认)', 5: 'EmailConfirmation', 6: 'MachineToken', 7: 'LegacyMachineAuth' };
    log('action required: ' + types.map(function (t) { return t + '=' + (names[t] || '?'); }).join(', '));
    if (types.indexOf(3) >= 0 || types.indexOf(4) >= 0) { log('需要手机动态码/手机确认，无法无人值守'); process.exit(5); }
    if (types.indexOf(2) >= 0) {
      log('email code required, polling mailbox…');
      const code = await fetchGuardCode(startedAt);
      if (!code) { log('no code found in mailbox'); process.exit(3); }
      log('code acquired, submitting');
      try { await s.submitSteamGuardCode(code); log('code submitted ok'); } catch (e) { log('submit failed: ' + e.message + ' eresult=' + (e.eresult || '')); process.exit(4); }
    }
  }
}

(async function main() {
  if (!CF_TOKEN || !CF_ACC) { log('no CF credentials, skip'); return; }
  // 优先 refresh token（稳定，不触发 Steam Guard，不受云 IP 密码登录封锁影响）
  const ok = await refreshTokenLogin();
  if (ok) return;
  // 回退到密码登录（仅当 refresh token 失效时）
  log('falling back to password login');
  await passwordLogin();
  setTimeout(function () { log('timeout'); process.exit(6); }, 300000);
})().catch(function (e) { log('fatal', e.message); process.exit(7); });