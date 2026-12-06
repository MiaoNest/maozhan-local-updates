const SteamUser = require('steam-user');
const path = require('path'), fs = require('fs');
const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] steamID=' + client.steamID);
  const conn = client._connection;
  console.log('[..] _connection 原型方法: ' + Object.getOwnPropertyNames(Object.getPrototypeOf(conn)).join(','));
  const root = path.dirname(require.resolve('steam-user/package.json'));
  console.log('[..] 包根: ' + root);
  const pbDir = path.join(root, 'protobufs');
  if (fs.existsSync(pbDir)) {
    const walk = (d, depth) => {
      if (depth > 2) return;
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p, depth + 1);
        else console.log('     ' + p.replace(root, '') + ' (' + st.size + ')');
      }
    };
    walk(pbDir, 0);
  } else { console.log('[..] 无 protobufs 目录'); }
  process.exit(0);
});
client.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
client.logOn({ anonymous: true });
setTimeout(() => process.exit(2), 40000);
