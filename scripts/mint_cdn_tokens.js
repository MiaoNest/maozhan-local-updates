'use strict';
// 在 GitHub Actions 上取 Steam CDN 票据（Actions 的 IP 不被 Steam 限流，且掌握 TOTP 密钥）
const fs = require('fs');
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');

const APP_ID = 2868840, DEPOT_ID = 2868840;
const HOSTS = ['steampipe.akamaized.net', 'dl.steam.clngaa.com', 'st.dl.eccdnx.com', 'xz.pphimalayanrt.com'];
function log() { console.log.apply(console, ['[' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments))); }

(async () => {
  const ACC = process.env.MINT_ACCOUNT || process.env.STEAM_READER_ACCOUNT;
  const PASS = process.env.MINT_PASSWORD || process.env.STEAM_READER_PASSWORD;
  const SECRET = (process.env.MINT_SHARED_SECRET || process.env.STEAM_SHARED_SECRET || '').trim();
  if (!ACC || !PASS) { log('缺账号密码'); process.exit(2); }
  log('登录账号:', ACC, ' TOTP密钥:', SECRET ? '有(' + SECRET.length + '字符)' : '无');

  const user = new SteamUser();
  user.on('error', (e) => log('steam error:', e.message));
  user.on('steamGuard', (domain, cb) => {
    if (SECRET) { const code = SteamTotp.generateAuthCode(SECRET); log('用 TOTP 生成验证码'); return cb(code); }
    log('需要验证码但无密钥'); cb('');
  });
  user.on('refreshToken', (t) => { try { fs.writeFileSync('new_refresh_token.txt', t); } catch (e) {} });

  // 优先 refresh token：密码登录会被 Steam 限流（AccountLoginDeniedThrottle），
  // 而 refresh token 是 mint 工作流一直在用的有效凭据。
  const RT = (process.env.MINT_REFRESH_TOKEN || '').trim();
  function waitLogon(ms) {
    return new Promise(function (resolve, reject) {
      let done = false;
      const t = setTimeout(function () { if (!done) { done = true; cleanup(); reject(new Error('登录超时')); } }, ms);
      function onOk() { if (done) return; done = true; cleanup(); resolve(); }
      function onErr(e) { if (done) return; done = true; cleanup(); reject(e); }
      function cleanup() { clearTimeout(t); user.removeListener('loggedOn', onOk); user.removeListener('error', onErr); }
      user.once('loggedOn', onOk);
      user.once('error', onErr);
    });
  }
  let logged = false;
  if (RT) {
    log('尝试 refresh token 登录（长度 ' + RT.length + '）');
    try { user.logOn({ refreshToken: RT }); await waitLogon(40000); logged = true; }
    catch (e) { log('refresh token 失败:', e.message); try { user.logOff(); } catch (x) {} }
  }
  if (!logged) {
    log('回退账号密码登录');
    user.logOn({ accountName: ACC, password: PASS });
    await waitLogon(60000);
    logged = true;
  }
  log('已登录 steamID=' + String(user.steamID || ''));

  const out = { at: new Date().toISOString(), app: APP_ID, depot: DEPOT_ID, tokens: {} };
  for (const h of HOSTS) {
    try {
      const r = await user.getCDNAuthToken(APP_ID, DEPOT_ID, h);
      out.tokens[h] = { token: r.token, expires: r.expires.toISOString() };
      log('取票 OK', h, '长度', String(r.token).length);
    } catch (e) { log('取票失败', h, e.message); }
  }
  fs.writeFileSync('cn_tokens.json', JSON.stringify(out, null, 2));
  log('已写 cn_tokens.json，成功', Object.keys(out.tokens).length, '/', HOSTS.length);
  user.logOff();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { log('FATAL', e && e.message); process.exit(1); });
