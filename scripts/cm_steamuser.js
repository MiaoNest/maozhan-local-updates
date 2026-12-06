const SteamUser = require('steam-user');
const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] steamID=' + client.steamID);
  console.log('=== client._send 源码 ===');
  console.log(String(client._send).slice(0, 900));
  const conn = client._connection;
  console.log('=== conn.send 源码 ===');
  console.log(String(conn.send).slice(0, 300));
  console.log('=== stream.send 源码 ===');
  console.log(String(conn.stream.send).slice(0, 500));
  console.log('=== 是否有 _write / _sendRaw ===');
  console.log(Object.getOwnPropertyNames(Object.getPrototypeOf(client)).filter(k => /send|write/i.test(k)).join(','));
  process.exit(0);
});
client.on('error', (e) => console.log('[xx] ' + e.message));
client.logOn({ anonymous: true });
setTimeout(() => process.exit(2), 50000);
