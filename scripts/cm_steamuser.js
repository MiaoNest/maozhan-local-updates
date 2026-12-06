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
const SM  = B['CMsgClientServiceMethodLegacy'];

function tryDecode(buf, tag) {
  if (!buf) return;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  console.log('[' + tag + '] 响应 ' + b.length + ' 字节 hex=' + b.toString('hex').slice(0, 200));
  // CMsgClientServiceMethodLegacyResponse { method_name=1(string), serialized_method=2(bytes) }
  let i = 0, seg = null;
  while (i < b.length) {
    let f=0,sh=0,x; do { x=b[i++]; f|=(x&127)<<sh; sh+=7; } while(x&128);
    const fld=f>>3, w=f&7;
    if (w===0){ let v=0n,s3=0n; do{x=b[i++]; v|=BigInt(x&127)<<s3; s3+=7n;}while(x&128); }
    else if (w===2){ let l=0,s4=0; do{x=b[i++]; l|=(x&127)<<s4; s4+=7;}while(x&128); const g=b.slice(i,i+l); i+=l; if(fld===1) console.log('     method=' + g.toString('utf8')); if(fld===2) seg=g; }
    else break;
  }
  if (seg) {
    try { const r = Res.decode(seg); console.log('[OK] requestCode = ' + r.manifest_request_code); return true; }
    catch (e) { console.log('[..] 内层解码失败 ' + e.message); }
  }
  return false;
}

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] steamID=' + client.steamID);
  const conn = client._connection;
  conn.stream.on('message', (type, msg) => {
    if (!msg || typeof msg === 'number') return;
    const b = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
    if (b.length < 8) return;
    const emsg = b.readUInt32LE(0);
    const hl = b.readUInt32LE(4);
    if (emsg !== 152 && emsg !== 15147) return;
    console.log('[<<] EMsg=' + emsg);
    if (tryDecode(b.slice(8 + hl), 'ws')) process.exit(0);
  });
  const reqBuf = Buffer.from(Req.encode(Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' })).finish());
  const smBuf = Buffer.from(SM.encode(SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false })).finish());
  const EMSG = SteamUser.EMsg.ServiceMethodCallFromClient;
  console.log('[..] 带 callback 调用 _send(' + EMSG + ', ' + smBuf.length + ' 字节)');
  try {
    client._send(EMSG, { method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false }, (body) => { console.log('[cb] 回调触发'); tryDecode(body, 'cb'); process.exit(0); });
    console.log('[>>] 已发送（带 callback，会分配 jobId）');
  } catch (e) {
    console.log('[xx] _send 异常: ' + e.message);
  }
  setTimeout(() => { console.log('[--] 20 秒无响应'); process.exit(0); }, 20000);
});
client.on('error', (e) => console.log('[xx] ' + e.message));
client.logOn({ anonymous: true });
setTimeout(() => process.exit(2), 70000);
