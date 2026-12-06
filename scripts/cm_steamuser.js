const SteamUser = require('steam-user');
const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });

client.on('loggedOn', () => {
  console.log('[OK] 匿名登录 steamID=' + client.steamID);
  const own = Object.getOwnPropertyNames(client);
  console.log('[..] 属性数量 ' + own.length);
  console.log('[..] 含 send/net 的: ' + own.filter(k => /send|net|conn|proto/i.test(k)).join(', '));
  console.log('[..] _net 类型: ' + (client._net ? typeof client._net : 'undefined'));
  if (client._net) console.log('[..] _net 方法: ' + Object.getOwnPropertyNames(Object.getPrototypeOf(client._net)).join(', ').slice(0,300));
  try {
    const pb = require('steam-user/protobufs');
    const names = Object.keys(pb).filter(k => /ServiceMethod/i.test(k));
    console.log('[..] protobuf 中 ServiceMethod 相关: ' + names.join(', ').slice(0,300));
  } catch (e) { console.log('[xx] protobufs: ' + e.message); }
  try {
    const gen = require('steam-user/protobufs/generated/steamclient_pb.js');
    const n2 = Object.keys(gen).filter(k => /ServiceMethod|ContentServer/i.test(k));
    console.log('[..] generated/steamclient_pb: ' + n2.join(', ').slice(0,300));
  } catch (e) { console.log('[xx] generated: ' + e.message.slice(0,80)); }
  process.exit(0);
});
client.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
client.logOn({ anonymous: true });
setTimeout(() => { console.log('[xx] 超时'); process.exit(2); }, 40000);
