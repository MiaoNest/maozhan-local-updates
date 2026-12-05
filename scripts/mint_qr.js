'use strict';
// 扫码登录：生成 Steam 二维码挑战，等待手机 App 确认，成功后把 refresh token 写成 secret。
const { LoginSession } = require('steam-session');
const { execSync } = require('child_process');
const REPO = 'MiaoNest/maozhan-local-updates';
const PAT = process.env.GH_PAT || '';
function log(){ console.log.apply(console, ['[' + new Date().toISOString().slice(11,19) + ']'].concat([].slice.call(arguments))); }
function ghSecret(name, value) {
  execSync('gh secret set ' + name + ' --repo ' + REPO, { input: value, stdio: ['pipe', 'ignore', 'inherit'], env: Object.assign({}, process.env, { GH_TOKEN: PAT }) });
}
(async function main(){
  const s = new LoginSession(1); // 1 = SteamClient，扫码拿到的 token 可以直接给 steam-user 用
  s.on('authenticated', async function(){
    const rt = s.refreshToken;
    log('AUTHENTICATED, token len=' + String(rt || '').length);
    try { if (rt) { ghSecret('MINT_REFRESH_TOKEN', rt); log('MINT_REFRESH_TOKEN written'); } }
    catch (e) { log('secret write failed', e.message); }
    process.exit(0);
  });
  s.on('timeout', function(){ log('QR timeout'); process.exit(5); });
  s.on('error', function(e){ log('session error', e.message); });
  const start = await s.startWithQR();
  log('QR_URL=' + start.qrChallengeUrl);
  log('请用手机 Steam App 扫描上面这个链接生成的二维码');
  for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 5000)); }
  log('gave up after 5 minutes');
  process.exit(6);
})().catch(e => { log('FATAL', e && e.message || e); process.exit(1); });
