'use strict';
const fs = require('fs');
const { execSync } = require('child_process');
const { LoginSession } = require('steam-session');
const REPO = 'MiaoNest/maozhan-local-updates';
const PAT = process.env.GH_PAT || '';
function log(){ console.log.apply(console, ['[' + new Date().toISOString().slice(11,19) + ']'].concat([].slice.call(arguments))); }
function publish(url) {
  const b64 = Buffer.from(url).toString('base64');
  const env = Object.assign({}, process.env, { GH_TOKEN: PAT });
  let sha = '';
  try { sha = execSync('gh api "/repos/' + REPO + '/contents/qr.txt?ref=qrs" --jq .sha', { env: env }).toString().trim(); } catch (e) {}
  const args = ['api', '-X', 'PUT', '/repos/' + REPO + '/contents/qr.txt', '-f', 'message=qr', '-f', 'content=' + b64, '-f', 'branch=qrs'];
  if (/^[0-9a-f]{40}$/.test(sha)) args.push('-f', 'sha=' + sha);
  try { execSync('gh ' + args.map(a => /[\s]/.test(a) ? '"' + a + '"' : a).join(' '), { env: env, stdio: 'ignore' }); log('published'); }
  catch (e) { log('publish failed', String(e.message).split('\n')[0]); }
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
  const deadline = Date.now() + 25 * 60 * 1000;
  let round = 0;
  while (Date.now() < deadline) {
    round++;
    log('round ' + round);
    try { const ok = await oneRound(); if (ok) return; } catch (e) { log('round failed', e.message); await new Promise(r => setTimeout(r, 2000)); }
  }
  log('gave up after 25 minutes');
  process.exit(6);
})().catch(e => { log('FATAL', e && e.message || e); process.exit(1); });
