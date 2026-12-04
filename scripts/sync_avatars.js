// 同步评论/作者头像到仓库：avatars/<steamId>.jpg
// 由 GitHub Actions 定时跑；App 通过 jsDelivr 读取，和 authors.json 同一条路。
const fs = require('fs');
const path = require('path');

const API = 'https://stsmod.com/api/workshop';
const DIR = 'avatars';
const MAX_NEW = Number(process.env.MAX_NEW || 80);

const UA = 'maozhan-avatar-sync/1.0';
async function jget(u) { const r = await fetch(u, { headers: { 'user-agent': UA } }); if (!r.ok) throw new Error(u + ' -> ' + r.status); return r.json(); }
async function bget(u) { const r = await fetch(u, { headers: { 'user-agent': UA } }); if (!r.ok) throw new Error(u + ' -> ' + r.status); return Buffer.from(await r.arrayBuffer()); }

(async () => {
  const hot = JSON.parse(fs.readFileSync('hot-ids.json', 'utf8'));
  const ids = (hot.ids || []).slice(0, 60);
  fs.mkdirSync(DIR, { recursive: true });
  const have = new Set(fs.readdirSync(DIR).filter((f) => f.endsWith('.jpg')).map((f) => f.replace('.jpg', '')));
  let added = 0, seen = 0, failed = 0;
  for (const id of ids) {
    if (added >= MAX_NEW) break;
    let d;
    try { d = await jget(API + '/comments?publishedFileId=' + id + '&count=10'); } catch (e) { console.error('comments fail ' + id + ': ' + e.message); continue; }
    for (const it of (d.items || [])) {
      const sid = String(it.steamId || '').replace(/\D/g, '');
      const av = String(it.avatar || '');
      if (!sid || !av) continue;
      seen++;
      if (have.has(sid)) continue;
      if (added >= MAX_NEW) break;
      try {
        const buf = await bget(av);
        if (buf.length < 200 || buf.length > 300000) { failed++; continue; }
        fs.writeFileSync(path.join(DIR, sid + '.jpg'), buf);
        have.add(sid); added++;
      } catch (e) { failed++; console.error('avatar fail ' + sid + ': ' + e.message); }
    }
  }
  console.log('avatars: seen=' + seen + ' added=' + added + ' failed=' + failed + ' total=' + have.size);
})().catch((e) => { console.error('FATAL ' + (e && e.message)); process.exit(1); });