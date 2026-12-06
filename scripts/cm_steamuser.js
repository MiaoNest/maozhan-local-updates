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
const B = load('steammessages_clientserver_2.json', ['CMsgClientServiceMethodLegacy','CMsgClientServiceMethodLegacyResponse']);
const Req = A['CContentServerDirectory_GetManifestRequestCode_Request'];
const Res = A['CContentServerDirectory_GetManifestRequestCode_Response'];
const SM  = B['CMsgClientServiceMethodLegacy'];
const SMR = B['CMsgClientServiceMethodLegacyResponse'];
console.log('[ok] 类型就绪 Request=' + !!Req + ' Response=' + !!Res + ' SM=' + !!SM + ' SMR=' + !!SMR);

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] steamID=' + client.steamID);
  const reqBuf = Buffer.from(Req.encode(Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' })).finish());
  const smObj = SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false });
  const smBuf = Buffer.from(SM.encode(smObj).finish());
  console.log('[..] SM 编码 ' + smBuf.length + ' 字节');
  const EMSG = SteamUser.EMsg.ServiceMethodCallFromClient;
  console.log('[..] 使用 EMsg=' + EMSG);
  const wv = (n) => { const o=[]; let v=BigInt(n); if(v<0n)v=0n; while(v>127n){o.push(Number(v&127n)|128); v>>=7n;} o.push(Number(v)); return Buffer.from(o); };
  const tg2 = (f,w) => wv((f<<3)|w);
  const pU = (f,v) => Buffer.concat([tg2(f,0), wv(v)]);
  const pF = (f,v) => { const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return Buffer.concat([tg2(f,1), b]); };
  const hdr = Buffer.concat([pF(1, client.steamID.getSteamID64())]);
  const payload = Buffer.concat([
    Buffer.from([EMSG&255,(EMSG>>8)&255,(EMSG>>16)&255,(EMSG>>24)&255]),
    Buffer.from([hdr.length&255,(hdr.length>>8)&255,(hdr.length>>16)&255,(hdr.length>>24)&255]),
    hdr, smBuf]);
  const pre = Buffer.alloc(4); pre.writeUInt32LE((payload.length|0x80000000)>>>0,0);
  const full = Buffer.concat([pre, payload]);
  console.log('[>>] 写入 ' + full.length + ' 字节');
  try { client._connection.send(full); console.log('[ok] 已写入 socket'); }
  catch (e) { console.log('[xx] 写失败 ' + e.message); }
});
client.on('error', (e) => { console.log('[xx] ' + e.message); });
client.on('_debug', () => {});
// 监听所有入站消息
client.on('receivedFromCM', () => {});
const origEmit = client.emit.bind(client);
client.emit = function (ev, ...args) {
  if (typeof ev === 'string' && ev !== 'error') { /* 静默 */ }
  return origEmit(ev, ...args);
};
client.logOn({ anonymous: true });
setTimeout(() => { console.log('[--] 结束'); process.exit(0); }, 30000);
