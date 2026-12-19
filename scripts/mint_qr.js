'use strict';
// 扫码登录：每 18 秒开一个新会话并发布挑战码，但【不取消旧会话】，
// 这样你看到的码在之后 ~60 秒内都还能被扫成功。
const fs = require('fs');
const { execSync } = require('child_process');
const { LoginSession, EAuthTokenPlatformType } = require('steam-session');
const REPO = 'MiaoNest/maozhan-local-updates';
const PAT = process.env.GH_PAT || '';
// MINT_PLATFORM: 1=SteamClient(默认，给 descriptors/CDN 用)，2=WebBrowser(给 web cookie 用)
const PLATFORM = Number(process.env.MINT_PLATFORM || 1);
const PLATFORM_NAME = { 1: 'SteamClient', 2: 'WebBrowser', 3: 'MobileApp' }[PLATFORM] || String(PLATFORM);
const SECRET_NAME = PLATFORM === 2 ? 'STEAM_REFRESH_TOKEN' : 'MINT_REFRESH_TOKEN';
function log(){ console.log.apply(console, ['[' + new Date().toISOString().slice(11,19) + ']'].concat([].slice.call(arguments))); }
const ENV = Object.assign({}, process.env, { GH_TOKEN: PAT });
function publish(url) {
  const b64 = Buffer.from(url).toString('base64');
  let sha = '';
  try { sha = execSync('gh api "/repos/' + REPO + '/contents/qr.txt?ref=qrs" --jq .sha', { env: ENV }).toString().trim(); } catch (e) {}
  const args = ['api','-X','PUT','/repos/' + REPO + '/contents/qr.txt','-f','message=qr','-f','content=' + b64,'-f','branch=qrs'];
  if (/^[0-9a-f]{40}$/.test(sha)) args.push('-f','sha=' + sha);
  try { execSync('gh ' + args.map(a => /\s/.test(a) ? '"' + a + '"' : a).join(' '), { env: ENV, stdio: 'ignore' }); log('published'); }
  catch (e) { log('publish failed', String(e.message).split('\n')[0]); }
}
function writeToken(rt) {
  try {
    execSync('gh secret set ' + SECRET_NAME + ' --repo ' + REPO, { input: rt, stdio: ['pipe','ignore','inherit'], env: ENV });
    log(SECRET_NAME + ' written');
  } catch (e) { log('secret write failed', e.message); }
}
async function main() {
  const deadline = Date.now() + 25 * 60 * 1000;
  let round = 0;
  log('platform=' + PLATFORM_NAME + ' secret=' + SECRET_NAME);
  while (Date.now() < deadline) {
    round++;
    try {
      const s = new LoginSession(PLATFORM);
      s.on('authenticated', function () {
        const rt = s.refreshToken;
        log('AUTHENTICATED round=' + round + ' len=' + String(rt || '').length);
        if (rt) writeToken(rt);
        process.exit(0);
      });
      s.on('error', function (e) { log('session error', e.message); });
      const start = await s.startWithQR();
      log('round ' + round + ' QR ' + start.qrChallengeUrl);
      publish(start.qrChallengeUrl);
    } catch (e) { log('round failed', e.message); }
    await new Promise(r => setTimeout(r, 18000));
  }
  log('window closed');
  process.exit(6);
}
main().catch(e => { log('FATAL', e && e.message || e); process.exit(1); });
