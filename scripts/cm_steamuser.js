const SteamUser = require('steam-user');
const path = require('path');
const protobuf = require('protobufjs');
const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');

// 1) 载入需要的三个类型
const root = new protobuf.Root();
for (const f of ['steammessages_contentsystem.steamclient.json','steammessages_clientserver_2.json','steammessages_base.json']) {
  try { root.addJSON(require(path.join(genDir, f))); } catch (e) { console.log('[..] 跳过 ' + f + ': ' + e.message.slice(0,60)); }
}
root.resolveAll();
const Req = root.lookupType('CContentServerDirectory_GetManifestRequestCode_Request');
const Res = root.lookupType('CContentServerDirectory_GetManifestRequestCode_Response');
const SM  = root.lookupType('CMsgClientServiceMethodLegacy');
const Hdr = root.lookupType('CMsgProtoBufHeader');
console.log('[ok] 类型加载完成（含 CMsgProtoBufHeader）');

// 2) 帧编解码
const vi = (n) => { const o=[]; let v=BigInt(n); if (v<0n) v=0n; while(v>127n){o.push(Number(v&127n)|128); v>>=7n;} o.push(Number(v)); return Buffer.from(o); };
function writeVarint(n) {
  const out = [];
  let v = BigInt(n);
  if (v < 0n) v = 0n;
  while (v > 127n) { out.push(Number(v & 127n) | 128); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
}
const tg = (f,w) => writeVarint((f<<3)|w);
const pbU = (f,v) => Buffer.concat([tg(f,0), writeVarint(v)]);
const pbF64 = (f,v) => { const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return Buffer.concat([tg(f,1), b]); };
const pbS = (f,s) => { const b=Buffer.from(s,'utf8'); return Buffer.concat([tg(f,2), writeVarint(b.length), b]); };
const pbY = (f,b) => Buffer.concat([tg(f,2), writeVarint(b.length), b]);

function frame(emsg, header, body) {
  const payload = Buffer.concat([
    Buffer.from([emsg&255,(emsg>>8)&255,(emsg>>16)&255,(emsg>>24)&255]),
    Buffer.from([header.length&255,(header.length>>8)&255,(header.length>>16)&255,(header.length>>24)&255]),
    header, body]);
  const pre = Buffer.alloc(4);
  pre.writeUInt32LE((payload.length|0x80000000)>>>0, 0);
  return Buffer.concat([pre, payload]);
}

const client = new SteamUser({ enablePicsCache: false, autoRelogin: false });
client.on('loggedOn', () => {
  console.log('[OK] 匿名登录 steamID=' + client.steamID);
  const conn = client._connection;
  console.log('[..] _connection 属性: ' + Object.getOwnPropertyNames(conn).join(','));
  const sock = conn._socket || conn.socket;
  const sid = conn._sessionID || conn.sessionID;
  console.log('[..] socket=' + (sock ? 'yes' : 'no') + ' sessionID=' + sid);
  if (!sock) { console.log('[xx] 拿不到 socket'); process.exit(1); }

  const jobId = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random()*1000));
  const hdrBuf = Buffer.concat([
    pbF64(1, client.steamID.getSteamID64()),
    pbU(2, sid || 0),
    pbF64(10, jobId),
  ]);

  const reqObj = { app_id: 2868840, depot_id: 2868840, manifest_id: 3189583547542308026, app_branch: '' };
  const reqBuf = Buffer.from(Req.encode(Req.create(reqObj)).finish());
  const smBuf = Buffer.from(SM.encode(SM.create({ method_name: 'ContentServerDirectory.GetManifestRequestCode#1', serialized_method: reqBuf, is_notification: false })).finish());
  console.log('[..] 请求 ' + reqBuf.length + ' 字节, SM ' + smBuf.length + ' 字节, header ' + hdrBuf.length + ' 字节');

  // 自己接管数据流解析
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 8) {
      const len = buf.readUInt32LE(0) & 0x7fffffff;
      if (buf.length < len + 4) break;
      const pkt = buf.slice(4, 4+len);
      buf = buf.slice(4+len);
      const emsg = pkt.readUInt32LE(0);
      const hl = pkt.readUInt32LE(4);
      if (emsg === 15147) {
        const body = pkt.slice(8+hl);
        console.log('[<<] 收到 ServiceMethodResponse ' + body.length + ' 字节');
        console.log('     hex ' + body.toString('hex').slice(0,160));
        let i=0, seg=null, eres=null;
        while (i < body.length) {
          let f=0,sh=0,x; do { x=body[i++]; f|=(x&127)<<sh; sh+=7; } while(x&128);
          const fld=f>>3, w=f&7;
          if (w===0) { let v=0n,s2=0n; do{x=body[i++]; v|=BigInt(x&127)<<s2; s2+=7n;}while(x&128); if(fld===1) eres=v; }
          else if (w===2) { let l=0,s3=0; do{x=body[i++]; l|=(x&127)<<s3; s3+=7;}while(x&128); const g=body.slice(i,i+l); i+=l; if(fld===3) seg=g; }
          else break;
        }
        console.log('     eresult=' + eres);
        if (seg) {
          try { const r = Res.decode(seg); console.log('[OK] requestCode = ' + r.manifest_request_code); }
          catch (e) { console.log('[..] 内层解码失败 ' + e.message + ' hex=' + seg.toString('hex')); }
        }
        process.exit(0);
      }
    }
  });

  sock.write(frame(15146, hdrBuf, smBuf));
  console.log('[>>] 已写入 15146 ServiceMethodCallFromClient');
  setTimeout(() => { console.log('[--] 20 秒内无响应'); process.exit(0); }, 20000);
});
client.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
client.logOn({ anonymous: true });
setTimeout(() => { console.log('[xx] 总超时'); process.exit(2); }, 60000);
