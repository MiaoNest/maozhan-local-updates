// 用 steam-user 验证匿名 CM 登录，并试探能否发自定义服务调用
const SteamUser = require('steam-user');
const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });

client.on('loggedOn', async () => {
  console.log('[OK] 匿名登录成功 steamID=' + client.steamID);
  console.log('[..] 可用的发送方法:', Object.keys(client).filter(k => /send|_net|call|service/i.test(k)).join(', ').slice(0, 300));
  if (client._net && client._net.send) console.log('[ok] _net.send 存在');
  process.exit(0);
});
client.on('error', (e) => { console.log('[xx] error: ' + e.message); process.exit(1); });
client.on('disconnected', (r, m) => { console.log('[xx] disconnected: ' + m); });

console.log('[..] 匿名登录中...');
client.logOn({ anonymous: true });
setTimeout(() => { console.log('[xx] 超时'); process.exit(2); }, 40000);
