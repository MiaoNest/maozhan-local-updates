// 每天用「专用小号」登录 Steam 社区，换取 web cookie 并写进 Worker secret。
// 需要的 secrets：STEAM_READER_ACCOUNT / STEAM_READER_PASSWORD / STEAM_READER_IMAP_USER
//               STEAM_READER_IMAP_PASS / STEAM_READER_IMAP_HOST / CF_API_TOKEN / CF_ACCOUNT_ID
// 没有配置小号时脚本直接跳过（不会让工作流标红）。
const { LoginSession, EAuthTokenPlatformType } = require('steam-session');
const https = require('https');

const ACC = process.env.STEAM_READER_ACCOUNT || '';
const PASS = process.env.STEAM_READER_PASSWORD || '';
const CF_TOKEN = process.env.CF_API_TOKEN || '';
const CF_ACC = process.env.CF_ACCOUNT_ID || '';
const WORKER = 'spire-workshop';

function log() { console.log.apply(console, arguments); }

async function fetchGuardCode() {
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
      const since = new Date(Date.now() - 10 * 60 * 1000);
      let code = null;
      for await (const msg of client.fetch({ since: since }, { envelope: true, source: true })) {
        const from = (msg.envelope.from || []).map(function (a) { return (a.address || '').toLowerCase(); }).join(',');
        if (from.indexOf('steampowered.com') < 0) continue;
        const body = msg.source ? msg.source.toString('utf8') : '';
        const m = /(?:[^A-Za-z0-9])([A-Z0-9]{5})(?:[^A-Za-z0-9]|$)/.exec(body.replace(/<[^>]+>/g, ' '));
        if (m) { code = m[1]; }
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

(async function main() {
  if (!ACC || !PASS) { log('no reader account configured, skip'); return; }
  if (!CF_TOKEN || !CF_ACC) { log('no CF credentials, skip'); return; }
  const s = new LoginSession(EAuthTokenPlatformType.WebBrowser);
  s.on('steamGuard', function (domain, callback) {
    log('steam guard required, fetching code from mailbox (domain=' + (domain || 'app') + ')');
    fetchGuardCode().then(function (code) {
      if (!code) { log('no code found'); process.exit(3); }
      log('code acquired'); callback(code);
    }).catch(function (e) { log('imap fail', e.message); process.exit(3); });
  });
  s.on('error', function (e) { log('login error', e.message, e.eresult || ''); process.exit(1); });
  s.on('authenticated', async function () {
    try {
      const cookies = await s.getWebCookies();
      const header = cookies.join('; ');
      log('cookies: ' + cookies.length + ' bytes=' + header.length);
      if (!/steamLoginSecure/.test(header)) { log('no steamLoginSecure'); process.exit(2); }
      const r = await putSecret('STEAM_WEB_COOKIE', header);
      log('secret write: ' + r.status);
      if (r.status !== 200 && r.status !== 201) { log(r.body); process.exit(4); }
      process.exit(0);
    } catch (e) { log('cookie fail', e.message); process.exit(2); }
  });
  const start = await s.startWithCredentials({ accountName: ACC, password: PASS });
  if (start.actionRequired) {
    const types = (start.validActions || []).map(function (a) { return a.type; });
    log('action required: ' + JSON.stringify(types));
    if (types.indexOf(2) >= 0) { log('需要手机确认，无法无人值守'); process.exit(5); }
  }
  setTimeout(function () { log('timeout'); process.exit(6); }, 180000);
})().catch(function (e) { log('fatal', e.message); process.exit(7); });