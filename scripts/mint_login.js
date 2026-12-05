'use strict';
// 探测：用买了游戏的账号走一次 steam-session 登录，确认 Steam 要求哪种验证，
// 成功后把 client 平台的 refresh token 写成 MINT_REFRESH_TOKEN secret。
const { LoginSession } = require('steam-session');
const PLATFORM_WEB = 3; // EAuthTokenPlatformType.WebBrowser
const https = require('https');
const ACC = process.env.MINT_ACCOUNT || '';
const PASS = process.env.MINT_PASSWORD || '';
const PAT = process.env.GH_PAT || '';
const REPO = 'MiaoNest/maozhan-local-updates';
function log(){ console.log.apply(console, ['[' + new Date().toISOString().slice(11,19) + ']'].concat([].slice.call(arguments))); }
async function imapCode(sinceMs) {
  const { ImapFlow } = require('imapflow');
  const host = process.env.MINT_IMAP_HOST || 'imap.qq.com';
  const user = process.env.MINT_IMAP_USER || '';
  const pass = process.env.MINT_IMAP_PASS || '';
  if (!user || !pass) throw new Error('IMAP missing');
  const c = new ImapFlow({ host: host, port: 993, secure: true, auth: { user: user, pass: pass }, logger: false });
  await c.connect();
  try {
    const lock = await c.getMailboxLock('INBOX');
    try {
      const since = new Date(Math.max(Date.now() - 15 * 60 * 1000, (sinceMs || 0) - 60000));
      let best = null;
      for await (const m of c.fetch({ since: since }, { source: true, internalDate: true })) {
        const raw = m.source ? m.source.toString('utf8') : '';
        const mm = /\b([A-Z0-9]{5})\b/.exec(raw);
        if (mm) { const ts = m.internalDate ? new Date(m.internalDate).getTime() : 0; if (!best || ts > best.ts) best = { code: mm[1], ts: ts }; }
      }
      if (best) return best.code;
      throw new Error('no mail');
    } finally { lock.release(); }
  } finally { try { await c.logout(); } catch(e) {} }
}
function putSecret(name, value) {
  return new Promise(function (res) {
    const pub = require('crypto').createPublicKey({ key: Buffer.from('LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQklqQU5CZ2txaGtpRzl3MEJBUUVGQUFPQkFnOEFNNElCQ3dLQ0FRRQ==','base64'), format: 'der', type: 'spki' });
    res(0);
  });
}
async function ghSecret(name, value) {
  const { execSync } = require('child_process');
  execSync('gh secret set ' + name + ' --repo ' + REPO, { input: value, stdio: ['pipe','ignore','pipe'], env: Object.assign({}, process.env, { GH_TOKEN: PAT }) });
}
(async function main(){
  if (!ACC || !PASS) { log('missing creds'); process.exit(2); }
  const s = new LoginSession({ platformType: PLATFORM_WEB });
  s.on('authenticated', async function(){
    try {
      const rt = s.refreshToken;
      log('AUTHENTICATED, refreshToken len=' + String(rt||'').length);
      if (rt) { await ghSecret('MINT_REFRESH_TOKEN', rt); log('MINT_REFRESH_TOKEN written'); }
    } catch(e) { log('token write failed', e.message); }
    process.exit(0);
  });
  s.on('timeout', function(){ log('session timeout'); process.exit(5); });
  s.on('error', function(e){ log('session error', e.message); });
  const start = await s.startWithCredentials({ accountName: ACC, password: PASS });
  log('actionRequired =', start.actionRequired);
  log('validActions =', JSON.stringify((start.validActions||[]).map(a => a.type)));
  if (!start.actionRequired) { log('no action needed'); return; }
  const types = (start.validActions||[]).map(a => a.type);
  if (types.indexOf(2) >= 0) {
    log('Steam 要求【邮箱验证码 EmailCode】，开始轮询邮箱');
    for (let i=0;i<30;i++){
      try { const code = await imapCode(Date.now()-15*60*1000); log('code from mail:', code); await s.submitSteamGuardCode(code); return; }
      catch(e) { await new Promise(r=>setTimeout(r,8000)); }
    }
    log('no email code after 4 minutes'); process.exit(6);
  }
  log('Steam 要求其它验证方式（很可能是设备确认），无法自动完成');
  process.exit(7);
})().catch(e => { log('FATAL', e && e.message || e); process.exit(1); });
