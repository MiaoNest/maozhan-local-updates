const SteamUser = require('steam-user');
const path = require('path');
const protobuf = require('protobufjs');
const ByteBuffer = require('bytebuffer');
const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');
function load(f, names) {
  const root = protobuf.Root.fromJSON(require(path.join(genDir, f)));
  const o = {};
  for (const n of names) { try { o[n] = root.lookupType(n); } catch (e) {} }
  return o;
}
const A = load('steammessages_contentsystem.steamclient.json', ['CContentServerDirectory_GetServersForSteamPipe_Request','CContentServerDirectory_GetServersForSteamPipe_Response']);
const B = load('steammessages_clientserver_2.json', ['CMsgClientServiceMethodLegacy']);
const SReq = A['CContentServerDirectory_GetServersForSteamPipe_Request'];
const SM = B['CMsgClientServiceMethodLegacy'];
console.log('[ok] 对照实验类型就绪: ' + !!SReq + ' / ' + !!SM);

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] 匿名 steamID=' + client.steamID);
  const conn = client._connection;
  conn.stream.on('message', (type, msg) => {
    if (!msg || typeof msg === 'number') return;
    const b = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
    if (b.length < 8) return;
    const emsg = b.readUInt32LE(0);
    console.log('[<<] 收到 EMsg=' + emsg + ' len=' + b.length);
  });
  // 对照：GetServersForSteamPipe（公开接口，不需要拥有游戏）
  const reqBuf = Buffer.from(SReq.encode(SReq.create({ cell_id: 0, max_servers: 10 })).finish());
  const smBuf = Buffer.from(SM.encode(SM.create({ method_name: 'ContentServerDirectory.GetServersForSteamPipe#1', serialized_method: reqBuf, is_notification: false })).finish());
  const EMSG = SteamUser.EMsg.ServiceMethodCallFromClient;
  console.log('[..] 调用 GetServersForSteamPipe，body ' + reqBuf.length + ' 字节');
  client._send(EMSG, ByteBuffer.wrap(smBuf), (body) => {
    console.log('[cb] 回调触发 len=' + (body ? body.length : 0));
    if (body) console.log('     hex=' + Buffer.from(body).toString('hex').slice(0, 160));
    process.exit(0);
  });
  console.log('[>>] 已发送对照请求');
  setTimeout(() => { console.log('[--] 15 秒无响应（说明管道本身有问题）'); process.exit(0); }, 15000);
});
client.on('error', (e) => console.log('[xx] ' + e.message));
client.logOn({ anonymous: true });
setTimeout(() => process.exit(2), 60000);
