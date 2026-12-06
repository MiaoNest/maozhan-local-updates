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
const A = load('steammessages_contentsystem.steamclient.json', ['CContentServerDirectory_GetManifestRequestCode_Request','CContentServerDirectory_GetManifestRequestCode_Response']);
const B = load('steammessages_clientserver_2.json', ['CMsgClientServiceMethodLegacy']);
const Req = A['CContentServerDirectory_GetManifestRequestCode_Request'];
const Res = A['CContentServerDirectory_GetManifestRequestCode_Response'];
const SM = B['CMsgClientServiceMethodLegacy'];

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
let msgCount = 0;
client.on('loggedOn', () => {
  console.log('[OK] 匿名 steamID=' + client.steamID);
  const conn = client._connection;
  // 兼容两种签名：可能 (msg) 也可能 (type, msg)
  conn.stream.on('message', (a, b) => {
    const payload = (b !== undefined && b !== null) ? b : a;
    if (!payload || typeof payload === 'number') return;
    let bBuf;
    try { bBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload); } catch (e) { return; }
    if (bBuf.length < 8) return;
    msgCount++;
    const emsg = bBuf.readUInt32LE(0);
    const hl = bBuf.readUInt32LE(4);
    console.log('[<< #' + msgCount + '] EMsg=' + emsg + ' len=' + bBuf.length);
    if (emsg === 152 || emsg === 15147 || emsg === 151) {
      const body = bBuf.slice(8 + hl);
      console.log('      body hex=' + body.toString('hex').slice(0, 220));
      let i = 0, seg = null;
      while (i < body.length) {
        let f=0,sh=0,x; do { x=body[i++]; f|=(x&127)<<sh; sh+=7; } while(x&128);
        const fld=f>>3, w=f&7;
        if (w===0){ let v=0n,s3=0n; do{x=body[i++]; v|=BigInt(x&127)<<s3; s3+=7n;}while(x&128); }
        else if (w===2){ let l=0,s4=0; do{x=body[i++]; l|=(x&127)<<s4; s4+=7;}while(x&128); const g=body.slice(i,i+l); i+=l; if(fld===1) console.log('      method=' + g.toString('utf8')); if(fld===2) seg=g; }
        else break;
      }
      if (seg) {
        try { const r = Res.decode(seg); console.log('[OK] requestCode = ' + r.manifest_request_code); process.exit(0); }
        catch (e) { console.log('      内层解码失败 ' + e.message + ' hex=' + seg.toString('hex')); }
      }
    }
  });
  const reqBuf = Buffer.from(Req.encode(Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' })).finish());
  const smBuf = Buffer.from(SM.encode(SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false })).finish());
  client._send(SteamUser.EMsg.ServiceMethodCallFromClient, ByteBuffer.wrap(smBuf), (body) => {
    console.log('[cb] 回调 len=' + (body ? body.length : 0));
    if (body) console.log('     hex=' + Buffer.from(body).toString('hex').slice(0, 200));
  });
  console.log('[>>] 已发送 MRC 请求');
  setTimeout(() => { console.log('[--] 结束，共收到 ' + msgCount + ' 条消息'); process.exit(0); }, 18000);
});
client.on('error', (e) => console.log('[xx] ' + e.message));
client.logOn({ anonymous: true });
setTimeout(() => process.exit(2), 70000);
