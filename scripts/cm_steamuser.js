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

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] steamID=' + client.steamID);
  const conn = client._connection;
  const stream = conn.stream;
  console.log('[..] stream 类型: ' + (stream ? stream.constructor.name : 'null'));
  let seen = 0;
  if (stream && stream.on) {
    stream.on('message', (data) => {
      const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (b.length < 8) return;
      const emsg = b.readUInt32LE(0);
      const hl = b.readUInt32LE(4);
      seen++;
      if (seen <= 6) console.log('[<<] WS msg EMsg=' + emsg + ' len=' + b.length);
      if (emsg === 152 || emsg === 15147) {
        const body = b.slice(8 + hl);
        console.log('[!!] 收到 ServiceMethodResponse len=' + body.length + ' hex=' + body.toString('hex').slice(0,200));
        // 解析 CMsgClientServiceMethodLegacyResponse { method_name=1, serialized_method=2 }
        let i = 0, seg = null;
        while (i < body.length) {
          let f=0,sh=0,x; do { x=body[i++]; f|=(x&127)<<sh; sh+=7; } while(x&128);
          const fld=f>>3, w=f&7;
          if (w===0){ let v=0n,s3=0n; do{x=body[i++]; v|=BigInt(x&127)<<s3; s3+=7n;}while(x&128); }
          else if (w===2){ let l=0,s4=0; do{x=body[i++]; l|=(x&127)<<s4; s4+=7;}while(x&128); const g=body.slice(i,i+l); i+=l; if(fld===2) seg=g; else if(fld===1) console.log('     method=' + g.toString('utf8')); }
          else break;
        }
        if (seg) {
          try { const r = Res.decode(seg); console.log('[OK] requestCode = ' + r.manifest_request_code); }
          catch (e) { console.log('[..] 内层解码失败: ' + e.message + ' | hex=' + seg.toString('hex')); }
        }
        process.exit(0);
      }
    });
    console.log('[ok] 已挂载 message 监听');
  }
  const reqBuf = Buffer.from(Req.encode(Req.create({ app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' })).finish());
  const smBuf = Buffer.from(SM.encode(SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false })).finish());
  const wv = (n) => { const o=[]; let v=BigInt(n); if(v<0n)v=0n; while(v>127n){o.push(Number(v&127n)|128); v>>=7n;} o.push(Number(v)); return Buffer.from(o); };
  const tg2 = (f,w) => wv((f<<3)|w);
  const pF = (f,v) => { const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return Buffer.concat([tg2(f,1), b]); };
  const hdr = pF(1, client.steamID.getSteamID64());
  const payload = Buffer.concat([Buffer.from([151,0,0,0]), Buffer.from([hdr.length&255,(hdr.length>>8)&255,0,0]), hdr, smBuf]);
  const pre = Buffer.alloc(4); pre.writeUInt32LE((payload.length|0x80000000)>>>0,0);
  conn.send(Buffer.concat([pre, payload]));
  console.log('[>>] 已发送');
  setTimeout(() => { console.log('[--] 无响应，共收到 ' + seen + ' 条消息'); process.exit(0); }, 20000);
});
client.on('error', (e) => console.log('[xx] ' + e.message));
client.logOn({ anonymous: true });
setTimeout(() => process.exit(2), 70000);
