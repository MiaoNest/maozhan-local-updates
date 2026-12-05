'use strict';
const fs = require('fs');
const { execSync } = require('child_process');
const { LoginSession } = require('steam-session');
const REPO = 'MiaoNest/maozhan-local-updates';
const PAT = process.env.GH_PAT || '';
function log(){ console.log.apply(console, ['[' + new Date().toISOString().slice(11,19) + ']'].concat([].slice.call(arguments))); }
function publish(url) {
  const fs2 = require('fs');
  const https = require('https');
  const body = JSON.stringify({ url: url });
  const req = https.request('https://stsmod.com/api/workshop/_qr', { method: 'POST', headers: { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(url) } }, function (res) {
    let d = ''; res.on('data', c => d += c); res.on('end', () => log('publish status', res.statusCode, d.slice(0, 60)));
  });
  req.on('error', e => log('publish error', e.message));
  req.write(url); req.end();
}
async function oneRound() {
  const s = new LoginSession(1);
  let authed = false;
  s.on('authenticated', function () {
    authed = true;
    const rt = s.refreshToken;
    log('AUTHENTICATED len=' + String(rt || '').length);
    if (rt) {
      try {
        execSync('gh secret set MINT_REFRESH_TOKEN --repo ' + REPO, { input: rt, stdio: ['pipe', 'ignore', 'inherit'], env: Object.assign({}, process.env, { GH_TOKEN: PAT }) });
        log('MINT_REFRESH_TOKEN written');
      } catch (e) { log('secret write failed', e.message); }
    }
    process.exit(0);
  });
  s.on('error', function (e) { log('session error', e.message); });
  const start = await s.startWithQR();
  log('QR ' + start.qrChallengeUrl);
  try { publish(start.qrChallengeUrl); log('published to qrs branch'); } catch (e) { log('publish failed', e.message.split('\n')[0]); }
  await new Promise(function (res) {
    s.once('timeout', res);
    setTimeout(res, 27000);
  });
  if (authed) return true;
  try { s.cancelLoginAttempt(); } catch (e) {}
  return false;
}
(async function main(){
  const deadline = Date.now() + 9 * 60 * 1000;
  let round = 0;
  while (Date.now() < deadline) {
    round++;
    log('round ' + round);
    try { const ok = await oneRound(); if (ok) return; } catch (e) { log('round failed', e.message); await new Promise(r => setTimeout(r, 2000)); }
  }
  log('gave up after 9 minutes');
  process.exit(6);
})().catch(e => { log('FATAL', e && e.message || e); process.exit(1); });
