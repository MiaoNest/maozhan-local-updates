const net = require('net');

const vi = (n) => { const o=[]; let v=BigInt(n); while(v>127n){o.push(Number(v&127n)|128); v>>=7n;} o.push(Number(v)); return Buffer.from(o); };
const tg = (f,w) => vi((f<<3)|w);
const pbU = (f,v) => Buffer.concat([tg(f,0), vi(v)]);
const pbB = (f,v) => Buffer.concat([tg(f,0), vi(v?1:0)]);
const pbS = (f,s) => { const b=Buffer.from(s,'utf8'); return Buffer.concat([tg(f,2), vi(b.length), b]); };
const pbY = (f,b) => Buffer.concat([tg(f,2), vi(b.length), b]);
const fr = (emsg, body) => { const p=Buffer.concat([Buffer.from([emsg&255,(emsg>>8)&255,(emsg>>16)&255,(emsg>>24)&255]), Buffer.from([0,0,0,0]), body]); const pre=Buffer.alloc(4); pre.writeUInt32LE((p.length|0x80000000)>>>0,0); return Buffer.concat([pre,p]); };

async function cmList() {
  const r = await fetch('https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v1/?cellid=0');
  const j = await r.json();
  const l = (j.response && j.response.serverlist) || [];
  return l.map(x => {
    const ep = String(x.endpoint || '');
    const host = ep.split(':')[0];
    const port = Number(x.port) || Number(ep.split(':')[1]) || 27017;
    return { host, port };
  }).filter(x => x.host);
}

(async () => {
  let list = [];
  try { list = await cmList(); console.log('[ok] CM 端点 ' + list.length + ' 个'); }
  catch (e) { console.log('[xx] 列表失败 ' + e.message); }
  if (!list.length) list = [{ host: 'cm0.steampowered.com', port: 27017 }];
  const tryOne = (i) => {
    if (i >= Math.min(list.length, 5)) { console.log('[xx] 全部失败'); process.exit(1); }
    const t = list[i];
    console.log('[..] ' + t.host + ':' + t.port);
    const c = net.connect(t.port, t.host);
    c.setTimeout(12000);
    let buf = Buffer.alloc(0), done = false;
    c.on('connect', () => {
      console.log('[ok] connected');
      // 先握手：CMsgClientHello(4006) { protocol_version }
      c.write(fr(4006, pbU(1, 65580)));
      console.log('[>>] ClientHello');
      setTimeout(() => {
        const body = Buffer.concat([pbU(1,65580), pbB(24,1), pbS(6,'english'), pbU(5,1771)]);
        c.write(fr(5514, body));
        console.log('[>>] Logon anonymous');
      }, 600);
    });
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 8) {
        const len = buf.readUInt32LE(0) & 0x7fffffff;
        if (buf.length < len + 4) break;
        const pkt = buf.slice(4, 4 + len); buf = buf.slice(4 + len);
        const emsg = pkt.readUInt32LE(0), hl = pkt.readUInt32LE(4);
        console.log('[<<] EMsg=' + emsg);
        if (emsg === 751 && !done) {
          const b = pkt.slice(8 + hl);
          let r = -1;
          if (b.length >= 2 && b[0] === 8) { let sh=0,v=0,j=1; while(j<b.length){const x=b[j++]; v|=(x&127)<<sh; if(!(x&128))break; sh+=7;} r=v; }
          console.log('[!!] eresult=' + r);
          if (r !== 1) { c.destroy(); return; }
          done = true;
          const req = Buffer.concat([pbU(1,2868840), pbU(2,2868840), Buffer.concat([tg(3,0), vi(3189583547542308026n)]), pbS(4,'')]);
          const call = Buffer.concat([pbS(1,'ContentServerDirectory.GetManifestRequestCode#1'), pbY(2,req)]);
          c.write(fr(15146, call));
          console.log('[>>] GetManifestRequestCode');
        }
        if (emsg === 15147) {
          const b = pkt.slice(8 + hl);
          console.log('[!!] resp hex ' + b.toString('hex').slice(0,160));
          let i2=0, seg=null;
          while (i2 < b.length) {
            let f2=0,sh2=0,x; do { x=b[i2++]; f2|=(x&127)<<sh2; sh2+=7; } while(x&128);
            const f=f2>>3, w=f2&7;
            if (w===0){ let v=0n,s3=0n; do{x=b[i2++]; v|=BigInt(x&127)<<s3; s3+=7n;}while(x&128); }
            else if (w===2){ let l=0,s4=0; do{x=b[i2++]; l|=(x&127)<<s4; s4+=7;}while(x&128); const g=b.slice(i2,i2+l); i2+=l; if(f===3) seg=g; }
            else break;
          }
          if (seg) {
            console.log('     inner hex ' + seg.toString('hex'));
            if (seg.length>=2 && seg[0]===8) { let v=0n,s5=0n,j5=1,y; do{y=seg[j5++]; v|=BigInt(y&127)<<s5; s5+=7n;}while(y&128); console.log('     >>> requestCode=' + v.toString()); }
          }
          setTimeout(()=>process.exit(0), 300);
        }
      }
    });
    c.on('timeout', () => { console.log('[xx] timeout'); c.destroy(); tryOne(i+1); });
    c.on('error', (e) => { console.log('[xx] ' + e.message); tryOne(i+1); });
  };
  tryOne(0);
})();
setTimeout(() => { console.log('[xx] 总超时'); process.exit(3); }, 60000);
