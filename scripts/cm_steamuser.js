const SteamUser = require('steam-user');
const path = require('path');
const protobuf = require('protobufjs');
const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');

function load(f, names) {
  const j = require(path.join(genDir, f));
  const root = protobuf.Root.fromJSON(j);
  const out = {};
  for (const n of names) {
    try { out[n] = root.lookupType(n); console.log('[ok] ' + f + ' -> ' + n); }
    catch (e) { console.log('[xx] ' + n + ': ' + e.message.slice(0, 60)); }
  }
  return out;
}
const A = load('steammessages_contentsystem.steamclient.json', ['CContentServerDirectory_GetManifestRequestCode_Request','CContentServerDirectory_GetManifestRequestCode_Response']);
const B = load('steammessages_clientserver_2.json', ['CMsgClientServiceMethodLegacy']);
const Req = A['CContentServerDirectory_GetManifestRequestCode_Request'];
const Res = A['CContentServerDirectory_GetManifestRequestCode_Response'];
const SM = B['CMsgClientServiceMethodLegacy'];
if (!Req || !SM) { console.log('[xx] 类型缺失，退出'); process.exit(1); }

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] 匿名登录 steamID=' + client.steamID);
  const conn = client._connection;
  const reqBuf = Buffer.from(Req.encode(Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' })).finish());
  const smMsg = SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false });
  console.log('[..] 请求体 ' + reqBuf.length + ' 字节');
  let done = false;
  try {
    conn.send(SM, smMsg, (eresult, body) => {
      done = true;
      console.log('[<<] 回调 eresult=' + eresult + ' bodyLen=' + (body ? body.length : 0));
      if (body) {
        try { const r = Res.decode(body); console.log('[OK] requestCode = ' + r.manifest_request_code); }
        catch (e) { console.log('[..] 解码失败 ' + e.message); }
      }
      process.exit(0);
    });
    console.log('[>>] conn.send 已调用');
  } catch (e) {
    console.log('[xx] conn.send 异常: ' + e.message);
  }
  setTimeout(() => {
    if (done) return;
    console.log('[--] 回调未触发，尝试原始 socket');
    const sock = conn._socket;
    if (!sock) { console.log('[xx] 无 socket'); process.exit(1); }
    const wv = (n) => { const o=[]; let v=BigInt(n); if(v<0n)v=0n; while(v>127n){o.push(Number(v&127n)|128); v>>=7n;} o.push(Number(v)); return Buffer.from(o); };
    const tg2 = (f,w) => wv((f<<3)|w);
    const pU = (f,v) => Buffer.concat([tg2(f,0), wv(v)]);
    const pF = (f,v) => { const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return Buffer.concat([tg2(f,1), b]); };
    const hdr = Buffer.concat([pF(1, client.steamID.getSteamID64()), pU(2, 0)]);
    const sm = Buffer.from(SM.encode(smMsg).finish());
    const payload = Buffer.concat([Buffer.from([15146&255,(15146>>8)&255,0,0]), Buffer.from([hdr.length&255,(hdr.length>>8)&255,0,0]), hdr, sm]);
    const pre = Buffer.alloc(4); pre.writeUInt32LE((payload.length|0x80000000)>>>0,0);
    sock.write(Buffer.concat([pre,payload]));
    console.log('[>>] 原始帧已写入 ' + (payload.length+4) + ' 字节');
    setTimeout(() => { console.log('[--] 结束'); process.exit(0); }, 15000);
  }, 8000);
});
client.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
client.logOn({ anonymous: true });
setTimeout(() => { console.log('[xx] 总超时'); process.exit(2); }, 70000);
