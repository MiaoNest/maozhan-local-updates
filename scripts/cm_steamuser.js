const SteamUser = require('steam-user');
const path = require('path'), fs = require('fs');
const protobuf = require('protobufjs');

const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');
const all = fs.readdirSync(genDir).filter(f => f.endsWith('.json'));
console.log('[..] json 定义 ' + all.length + ' 个');
const hits = all.filter(f => /contentsystem|content_server|service/i.test(f));
console.log('[..] 相关: ' + hits.join(', '));

const root = new protobuf.Root();
for (const f of all) {
  try { root.addJSON(require(path.join(genDir, f))); } catch (e) {}
}
root.resolveAll();
const names = Object.keys(root.nested || {});
const want = ['CContentServerDirectory_GetManifestRequestCode_Request','CContentServerDirectory_GetManifestRequestCode_Response','CMsgClientServiceMethod','CMsgClientServiceMethodLegacy'];
const found = {};
for (const w of want) {
  try { const t = root.lookupType(w); found[w] = t; console.log('[ok] 找到 ' + w); }
  catch (e) { console.log('[xx] 缺 ' + w); }
}

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', async () => {
  console.log('[OK] 匿名登录 steamID=' + client.steamID);
  const conn = client._connection;
  if (!found['CContentServerDirectory_GetManifestRequestCode_Request']) { console.log('[xx] 无请求类型，退出'); process.exit(1); }
  const Req = found['CContentServerDirectory_GetManifestRequestCode_Request'];
  const reqMsg = Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' });
  const reqBuf = Req.encode(reqMsg).finish();
  console.log('[..] 请求体 ' + reqBuf.length + ' 字节');
  // 找到 service method 消息
  const SM = found['CMsgClientServiceMethod'] || found['CMsgClientServiceMethodLegacy'];
  if (!SM) { console.log('[xx] 无 ServiceMethod 类型'); process.exit(1); }
  const smMsg = SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false });
  try {
    conn.send(SM, smMsg);
    console.log('[>>] 已发送 ServiceMethod');
  } catch (e) { console.log('[xx] 发送失败: ' + e.message); process.exit(1); }
  client.on('receivedFromCM', () => {});
});
client.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
client.logOn({ anonymous: true });
setTimeout(() => { console.log('[--] 结束'); process.exit(0); }, 30000);
