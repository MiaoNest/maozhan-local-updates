// 匿名 CM 登录（WebSocket 版，Node 22 原生 WebSocket）
const vi = (n) => { const o=[]; let v=BigInt(n); while(v>127n){o.push(Number(v&127n)|128); v>>=7n;} o.push(Number(v)); return Buffer.from(o); };
const tg = (f,w) => vi((f<<3)|w);
const pbU = (f,v) => Buffer.concat([tg(f,0), vi(v)]);
const pbB = (f,v) => Buffer.concat([tg(f,0), vi(v?1:0)]);
const pbS = (f,s) => { const b=Buffer.from(s,'utf8'); return Buffer.concat([tg(f,2), vi(b.length), b]); };
const pbY = (f,b) => Buffer.concat([tg(f,2), vi(b.length), b]);
const fr = (emsg, body, hdr) => {
  const h = hdr || Buffer.alloc(0);
  const p = Buffer.concat([Buffer.from([emsg&255,(emsg>>8)&255,(emsg>>16)&255,(emsg>>24)&255]),
    Buffer.from([h.length&255,(h.length>>8)&255,(h.length>>16)&255,(h.length>>24)&255]), h, body]);
  const pre = Buffer.alloc(4); pre.writeUInt32LE((p.length|0x80000000)>>>0,0);
  return Buffer.concat([pre,p]);
};

async function cmList() {
  const r = await fetch('https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v1/?cellid=0');
  const j = await r.json();
  const list = (j.response && j.response.serverlist) || [];
  if (process.env.DUMP) console.log('raw: ' + JSON.stringify(list[0] || {}).slice(0, 300));
  return list.filter(x => !x.type || x.type === 'websockets').map(x => {
    const ep = String(x.endpoint || '');
    return { host: ep.split(':')[0], wss: 443 };
  }).filter(x => x.host);
}

(async () => {
  let list = [];
  try { list = await cmList(); console.log('[ok] WSS 端点 ' + list.length + ' 个'); }
  catch (e) { console.log('[xx] 列表失败 ' + e.message); process.exit(1); }
  if (!list.length) { console.log('[xx] 无端点'); process.exit(1); }

  const tryOne = (i) => {
    if (i >= Math.min(list.length, 4)) { console.log('[xx] 全部失败'); process.exit(1); }
    const t = list[i];
    const url = 'wss://' + t.host + ':' + t.wss + '/cmsocket/';
    console.log('[..] ' + url);
    let ws2;
    try { ws2 = new WebSocket(url); } catch (e) { console.log('[xx] 创建失败 ' + e.message); return tryOne(i+1); }
    ws2.binaryType = 'arraybuffer';
    let done = false;
    const guard = setTimeout(() => { console.log('[xx] 超时'); try { ws2.close(); } catch(e){}; if(!done) tryOne(i+1); }, 15000);
    ws2.onopen = () => {
      console.log('[ok] WS 已连接');
      const hdr = Buffer.concat([pbU(1, 0)]);  // steamid = 0
      ws2.send(fr(4006, pbU(1, 65580), hdr));
      console.log('[>>] ClientHello');
      setTimeout(() => {
        const body = Buffer.concat([pbU(1,65580), pbB(24,1), pbS(6,'english')]);
        ws2.send(fr(5514, body, hdr));
        console.log('[>>] Logon anonymous');
      }, 500);
    };
    ws2.onmessage = (ev) => {
      const buf = Buffer.from(ev.data);
      if (buf.length < 8) return;
      const len = buf.readUInt32LE(0) & 0x7fffffff;
      const emsg = buf.readUInt32LE(4);
      const hl = buf.readUInt32LE(8);
      console.log('[<<] EMsg=' + emsg + ' len=' + len);
      if (emsg === 751) {
        const b = buf.slice(12 + hl, 4 + len);
        let r = -1;
        if (b.length >= 2 && b[0] === 8) { let sh=0,v=0,j=1; while(j<b.length){const x=b[j++]; v|=(x&127)<<sh; if(!(x&128))break; sh+=7;} r=v; }
        console.log('[!!] eresult=' + r + (r===1?' => 登录成功':' => 失败'));
        if (r !== 1) { clearTimeout(guard); try{ws2.close();}catch(e){}; return; }
        done = true;
        const req = Buffer.concat([pbU(1,2868840), pbU(2,2868840), Buffer.concat([tg(3,0), vi(3189583547542308026n)]), pbS(4,'')]);
        const call = Buffer.concat([pbS(1,'ContentServerDirectory.GetManifestRequestCode#1'), pbY(2,req)]);
        ws2.send(fr(15146, call, hdr));
        console.log('[>>] GetManifestRequestCode');
      }
      if (emsg === 15147) {
        const b = buf.slice(12 + hl, 4 + len);
        console.log('[!!] resp ' + b.toString('hex').slice(0,140));
        let i2=0, seg=null;
        while (i2 < b.length) {
          let f2=0,sh2=0,x; do { x=b[i2++]; f2|=(x&127)<<sh2; sh2+=7; } while(x&128);
          const f=f2>>3, w=f2&7;
          if (w===0){ let v=0n,s3=0n; do{x=b[i2++]; v|=BigInt(x&127)<<s3; s3+=7n;}while(x&128); }
          else if (w===2){ let l=0,s4=0; do{x=b[i2++]; l|=(x&127)<<s4; s4+=7;}while(x&128); const g=b.slice(i2,i2+l); i2+=l; if(f===3) seg=g; }
          else break;
        }
        if (seg && seg.length>=2 && seg[0]===8) {
          let v=0n,s5=0n,j5=1,y; do{y=seg[j5++]; v|=BigInt(y&127)<<s5; s5+=7n;}while(y&128);
          console.log('[OK] requestCode = ' + v.toString());
        }
        clearTimeout(guard);
        setTimeout(()=>process.exit(0), 300);
      }
    };
    ws2.onerror = (e) => { console.log('[xx] WS error'); clearTimeout(guard); tryOne(i+1); };
    ws2.onclose = () => { clearTimeout(guard); if (!done) tryOne(i+1); };
  };
  tryOne(0);
})();
setTimeout(() => { console.log('[xx] 总超时'); process.exit(3); }, 75000);
