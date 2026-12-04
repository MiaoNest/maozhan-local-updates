// 通过 Chrome 调试协议抓取热门模组留言（借浏览器的代理环境）
// 用法： node scripts/crawl_comments_cdp.js [数量]
const http = require('http'), crypto = require('crypto'), fs = require('fs');
function getJson(u) { return new Promise((res, rej) => { http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)) } catch (e) { rej(e) } }) }).on('error', rej) }) }
function connect(wsUrl) { return new Promise((resolve, reject) => { const u = new URL(wsUrl); const key = crypto.randomBytes(16).toString('base64');
  const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
  req.on('upgrade', (res, socket) => { const send = (o) => { const p = Buffer.from(JSON.stringify(o)); const m = crypto.randomBytes(4); let h;
    if (p.length < 126) h = Buffer.from([0x81, 0x80 | p.length]); else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 0x80 | 126; h.writeUInt16BE(p.length, 2); } else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 0x80 | 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
    const mm = Buffer.alloc(p.length); for (let i = 0; i < p.length; i++) mm[i] = p[i] ^ m[i % 4]; socket.write(Buffer.concat([h, m, mm])); };
    let onMsg = () => {}; socket.on('data', (chunk) => { let off = 0; while (off + 2 <= chunk.length) { const l0 = chunk[off + 1] & 0x7f; let len = l0, hdr = 2;
      if (l0 === 126) { len = chunk.readUInt16BE(off + 2); hdr = 4; } else if (l0 === 127) { len = Number(chunk.readBigUInt64BE(off + 2)); hdr = 10; }
      if (off + hdr + len > chunk.length) break; const t = chunk.slice(off + hdr, off + hdr + len).toString('utf8'); off += hdr + len;
      try { onMsg(JSON.parse(t)) } catch (e) {} } });
    resolve({ send, setHandler: f => { onMsg = f }, close: () => socket.destroy() }); });
  req.on('error', reject); req.end(); }) }

const EXTRACT = `(function(){
  const out=[...document.querySelectorAll('.commentthread_comment')].map(function(el){
    const a=el.querySelector('.commentthread_author_link');
    const pa=el.querySelector('.commentthread_comment_avatar a');
    const img=el.querySelector('.commentthread_comment_avatar img');
    const tsEl=el.querySelector('[data-timestamp]');
    const tx=el.querySelector('.commentthread_comment_text');
    return {
      id:(el.id||'').replace('comment_',''),
      author:(a?a.textContent:'').trim().slice(0,32),
      steamId:((pa&&pa.href)||'').match(/(\\d{17})/)?.[1]||'',
      avatar:(img&&(img.getAttribute('src')||img.getAttribute('srcset')))||'',
      ts:tsEl?Number(tsEl.getAttribute('data-timestamp')):0,
      text:tx?tx.innerText.trim().slice(0,1200):''
    };
  }).filter(function(c){return c.id&&c.text;});
  return JSON.stringify(out);
})()`;

(async () => {
  const limit = Number(process.argv[2] || 20);
  const ids = (JSON.parse(fs.readFileSync('hot-ids.json', 'utf8')).ids || []).slice(0, limit);
  const ts = await getJson('http://127.0.0.1:9222/json');
  const page = (ts || []).find(t => t.type === 'page');
  if (!page) { console.log('NO_PAGE_TARGET'); process.exit(1); }
  const ws = await connect(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.setHandler(m => { if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result || m.error); pending.delete(m.id); } });
  const call = (method, params) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send({ id: i, method, params }); });
  fs.mkdirSync('comments', { recursive: true });
  let ok = 0, fail = 0;
  for (const mid of ids) {
    try {
      await call('Page.navigate', { url: 'https://steamcommunity.com/sharedfiles/filedetails/comments/' + mid });
      await new Promise(r => setTimeout(r, 5000));
      const res = await call('Runtime.evaluate', { expression: EXTRACT, returnByValue: true });
      const raw = res && res.result ? res.result.value : '';
      const items = raw ? JSON.parse(raw) : [];
      if (items.length) {
        const mapped = items.map(c => ({ id: c.id, author: c.author, steamId: c.steamId, avatar: c.avatar, ts: c.ts ? new Date(c.ts * 1000).toISOString() : null, tsText: '', text: c.text }));
        fs.writeFileSync('comments/' + mid + '.json', JSON.stringify({ id: mid, fetchedAt: new Date().toISOString(), total: mapped.length, items: mapped }));
        ok++; console.log('  ' + mid + ' -> ' + mapped.length + ' 条');
      } else { fail++; console.log('  ' + mid + ' -> 0 条'); }
    } catch (e) { fail++; console.log('  ' + mid + ' -> ERR ' + e.message); }
    await new Promise(r => setTimeout(r, 5000));
  }
  console.log('done ok=' + ok + ' fail=' + fail);
  process.exit(0);
})();