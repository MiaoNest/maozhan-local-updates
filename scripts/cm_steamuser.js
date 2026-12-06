const SteamUser = require('steam-user');
const path = require('path');
const protobuf = require('protobufjs');
const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');
const root = new protobuf.Root();
root.addJSON(require(path.join(genDir, 'steammessages_contentsystem.steamclient.json')));
root.addJSON(require(path.join(genDir, 'steammessages_clientserver_2.json')));
root.resolveAll();
const Req = root.lookupType('CContentServerDirectory_GetManifestRequestCode_Request');
const Res = root.lookupType('CContentServerDirectory_GetManifestRequestCode_Response');
const SM = root.lookupType('CMsgClientServiceMethodLegacy');
console.log('[ok] 三个类型全部加载成功');
console.log('[..] EMsg.ServiceMethodCallFromClient = ' + (SteamUser.EMsg ? SteamUser.EMsg.ServiceMethodCallFromClient : 'n/a'));

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] 匿名登录 steamID=' + client.steamID);
  const conn = client._connection;
  const req = Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' });
  const reqBuf = Buffer.from(Req.encode(req).finish());
  const sm = SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false });
  let sent = false;
  try {
    conn.send(SM, sm, (eresult, body) => {
      console.log('[<<] 回调 eresult=' + eresult);
      if (body) {
        try { const r = Res.decode(body); console.log('[OK] requestCode = ' + r.manifest_request_code); }
        catch (e) { console.log('[..] 响应解码失败: ' + e.message); }
      }
      process.exit(0);
    });
    sent = true;
    console.log('[>>] 已发送（带回调）');
  } catch (e) {
    console.log('[xx] send 失败: ' + e.message);
  }
  setTimeout(() => { console.log('[--] 等待结束 sent=' + sent); process.exit(sent ? 0 : 1); }, 20000);
});
client.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
client.logOn({ anonymous: true });
setTimeout(() => { console.log('[xx] 总超时'); process.exit(2); }, 50000);
