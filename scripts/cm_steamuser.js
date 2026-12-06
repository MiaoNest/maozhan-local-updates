// 纯手写 CM 客户端：TCP + protobuf，全程可见
const net = require('net');
const wv = (n) => { const o=[]; let v=BigInt(n); if(v<0n)v=0n; while(v>127n){o.push(Number(v&127n)|128); v>>=7n;} o.push(Number(v)); return Buffer.from(o); };
const tg = (f,w) => wv((f<<3)|w);
const pU = (f,v) => Buffer.concat([tg(f,0), wv(v)]);
const pB = (f,v) => Buffer.concat([tg(f,0), wv(v?1:0)]);
const pS = (f,s) => { const b=Buffer.from(s,'utf8'); return Buffer.concat([tg(f,2), wv(b.length), b]); };
const pY = (f,b) => Buffer.concat([tg(f,2), wv(b.length), b]);
const pF = (f,v) => { const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return Buffer.concat([tg(f,1), b]); };
function frame(emsg, hdr, body) {
  const p = Buffer.concat([Buffer.from([emsg&255,(emsg>>8)&255,(emsg>>16)&255,(emsg>>24)&255]),
    Buffer.from([hdr.length&255,(hdr.length>>8)&255,(hdr.length>>16)&255,(hdr.length>>24)&255]), hdr, body]);
  const pre = Buffer.alloc(4); pre.writeUInt32LE((p.length|0x80000000)>>>0,0);
  return Buffer.concat([pre,p]);
}
const APP = 2868840, MAN = 3189583547542308026n;

(async () => {
  const lr = await fetch('https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v1/?cellid=0');
  const lj = await lr.json();
  const list = (lj.response.serverlist || []).filter(x => !x.type || x.type === 'netfilter' || x.type === 'websockets');
  console.log('[ok] CM 端点 ' + list.length + ' 个');
  const targets = list.slice(0, 6).map(x => ({ host: String(x.endpoint).split(':')[0], port: Number(String(x.endpoint).split(':')[1]) || 27017 }));
  let idx = 0, steamID = 0n, sessionID = 0;
  const connect = () => {
    if (idx >= targets.length) { console.log('[xx] 全部失败'); process.exit(1); }
    const t = targets[idx++];
    console.log('[..] 连 ' + t.host + ':' + t.port);
    const s = net.connect(t.port, t.host);
    s.setTimeout(12000);
    let buf = Buffer.alloc(0), helloed = false;
    s.on('connect', () => {
      console.log('[ok] TCP 已连');
      s.write(frame(4006, Buffer.alloc(0), pU(1, 65580)));
      console.log('[>>] ClientHello');
      setTimeout(() => {
        s.write(frame(5514, Buffer.alloc(0), Buffer.concat([pU(1,65580), pB(24,1), pS(6,'english')])));
        console.log('[>>] Logon anonymous');
      }, 400);
    });
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 8) {
        const len = buf.readUInt32LE(0) & 0x7fffffff;
        if (buf.length < len + 4) break;
        const pkt = buf.slice(4, 4+len); buf = buf.slice(4+len);
        const emsg = pkt.readUInt32LE(0);
        const hl = pkt.readUInt32LE(4);
        const body = pkt.slice(8+hl);
        console.log('[<<] EMsg=' + emsg + ' body=' + body.length);
        if (emsg === 751) {
          // 解析 eresult(1) 和 client_supplied_steamid(20, fixed64)
          let i=0, er=-1;
          while (i < body.length) {
            let f=0,sh=0,x; do { x=body[i++]; f|=(x&127)<<sh; sh+=7; } while(x&128);
            const fld=f>>3, w=f&7;
            if (w===0) { let v=0n,s2=0n; do{x=body[i++]; v|=BigInt(x&127)<<s2; s2+=7n;}while(x&128); if(fld===1) er=Number(v); }
            else if (w===1) { const b=body.slice(i, i+8); i+=8; if (fld===20) steamID=b.readBigUInt64LE(0); }
            else if (w===2) { let l=0,s3=0; do{x=body[i++]; l|=(x&127)<<s3; s3+=7;}while(x&128); i+=l; }
            else break;
          }
          console.log('[!!] 登录 eresult=' + er + ' steamID=' + steamID);
          if (er !== 1) { s.destroy(); return connect(); }
          // 发服务调用
          const jobId = BigInt(Date.now()) * 1000n;
          const hdr = Buffer.concat([pF(1, steamID), pU(2, sessionID), pF(10, jobId), pU(24, 2)]);
          const req = Buffer.concat([pU(1, APP), pU(2, APP), pF(3, MAN), pS(4, '')]);
          const sm = Buffer.concat([pS(1, 'ContentServerDirectory.GetManifestRequestCode#1'), pY(2, req), pB(3, 0)]);
          s.write(frame(151, hdr, sm));
          console.log('[>>] ServiceMethodCallFromClient(151) jobId=' + jobId);
        }
        if (emsg === 152 || emsg === 15147) {
          console.log('[OK] 收到服务响应! body hex=' + body.toString('hex').slice(0,240));
          process.exit(0);
        }
      }
    });
    s.on('timeout', () => { console.log('[xx] timeout'); s.destroy(); connect(); });
    s.on('error', (e) => { console.log('[xx] ' + e.message); connect(); });
  };
  connect();
})();
setTimeout(() => { console.log('[--] 总超时'); process.exit(3); }, 70000);
