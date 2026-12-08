'use strict';
// 在主工作流里取 CN 节点票据（复用刚轮换出的 refresh token，避免与主流程抢登录）
const fs = require('fs');
const SteamUser = require('steam-user');

const APP_ID = 2868840, DEPOT_ID = 2868840;
const HOSTS = ['steampipe.akamaized.net', 'dl.steam.clngaa.com', 'st.dl.eccdnx.com', 'xz.pphimalayanrt.com'];
function log() { console.log.apply(console, ['[' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments))); }

(async () => {
  let rt = '';
  try { if (fs.existsSync('new_refresh_token.txt')) rt = fs.readFileSync('new_refresh_token.txt', 'utf8').trim(); } catch (e) {}
  if (!rt) rt = (process.env.STEAM_REFRESH_TOKEN || '').trim();
  if (!rt) { log('没有可用 refresh token，跳过'); process.exit(0); }
  log('用 refresh token 登录（长度 ' + rt.length + '）');

  const user = new SteamUser();
  user.on('error', (e) => log('steam error:', e.message));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('登录超时')), 45000);
    user.once('loggedOn', () => { clearTimeout(t); resolve(); });
    user.once('error', (e) => { clearTimeout(t); reject(e); });
    user.logOn({ refreshToken: rt });
  });
  log('已登录 steamID=' + String(user.steamID || ''));

  const out = { at: new Date().toISOString(), app: APP_ID, depot: DEPOT_ID, tokens: {} };
  for (const h of HOSTS) {
    try {
      const r = await user.getCDNAuthToken(APP_ID, DEPOT_ID, h);
      out.tokens[h] = { token: r.token, expires: r.expires.toISOString() };
      log('取票 OK ' + h + ' 长度=' + String(r.token).length + ' 到期=' + r.expires.toISOString());
    } catch (e) { log('取票失败 ' + h + ' -> ' + e.message); }
  }
  fs.writeFileSync('cn_tokens.json', JSON.stringify(out, null, 2));
  log('写出 cn_tokens.json，成功 ' + Object.keys(out.tokens).length + '/' + HOSTS.length);
  user.logOff();
  setTimeout(() => process.exit(0), 800);
})().catch((e) => { log('FATAL', e && e.message); process.exit(0); });
