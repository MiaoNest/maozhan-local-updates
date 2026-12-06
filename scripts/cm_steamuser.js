const SteamUser = require('steam-user');
const path = require('path');
const protobuf = require('protobufjs');
const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');
function load(f, names) {
  const root = protobuf.Root.fromJSON(require(path.join(genDir, f)));
  const o = {};
  for (const n of names) { try { o[n] = root.lookupType(n); } catch (e) {} }
  return o;
}
const A = load('steammessages_contentsystem.steamclient.json', ['CContentServerDirectory_GetManifestRequestCode_Request','CContentServerDirectory_GetManifestRequestCode_Response']);
const B = load('steammessages_clientserver_2.json', ['CMsgClientServiceMethodLegacy']);
const Req = A['CContentServerDirectory_GetManifestRequestCode_Request'];
const Res = A['CContentServerDirectory_GetManifestRequestCode_Response'];
const SM = B['CMsgClientServiceMethodLegacy'];

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] steamID=' + client.steamID);
  const conn = client._connection;
  console.log('[..] conn 自有属性: ' + Object.getOwnPropertyNames(conn).join(','));
  console.log('[..] send 源码: ' + String(conn.send).slice(0, 400).replace(/\s+/g, ' '));
  console.log('[..] client._send 存在: ' + (typeof client._send));
  console.log('[..] EMsg.ServiceMethodCallFromClient = ' + (SteamUser.EMsg && SteamUser.EMsg.ServiceMethodCallFromClient));
  const reqBuf = Buffer.from(Req.encode(Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' })).finish());
  const smObj = { method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false };
  // 尝试 1：传对象
  try { conn.send(SM, smObj, (er, body) => { console.log('[1] cb er=' + er + ' len=' + (body?body.length:0)); if(body){ try{console.log('[OK] requestCode=' + Res.decode(body).manifest_request_code);}catch(e){} } process.exit(0); }); console.log('[>>] 尝试1 已调用'); }
  catch (e) { console.log('[1x] ' + e.message.slice(0,100)); }
  setTimeout(() => {
    // 尝试 2：client._send
    if (typeof client._send === 'function') {
      try { client._send(SM, smObj, (er, body) => { console.log('[2] cb er=' + er + ' len=' + (body?body.length:0)); process.exit(0); }); console.log('[>>] 尝试2 已调用'); }
      catch (e) { console.log('[2x] ' + e.message.slice(0,100)); }
    }
  }, 3000);
  setTimeout(() => { console.log('[--] 结束'); process.exit(0); }, 14000);
});
client.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
client.logOn({ anonymous: true });
setTimeout(() => process.exit(2), 60000);
