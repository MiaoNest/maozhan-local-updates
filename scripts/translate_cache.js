// 预翻译：把热门模组的简介与留言译成中文，落到仓库 zh/<id>.json 与 zhc/<id>.json
// 由 GitHub Actions 定时跑（runner 的出口 IP 能访问翻译服务；Cloudflare Worker 出口被限流）。
const fs = require('fs');
const path = require('path');
const API = 'https://stsmod.com/api/workshop';
const MAX_MODS = Number(process.env.MAX_MODS || 40);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

const hasCJK = (s) => /[\u4e00-\u9fff]/.test(String(s || ''));
const isChinese = (s) => { const t = String(s || '').trim(); if (!t) return true; return hasCJK(t) && !/[A-Za-z]{20,}/.test(t); };

async function gtx(text, tl) {
  const u = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + (tl || 'zh-CN') + '&dt=t&q=' + encodeURIComponent(text.slice(0, 1800));
  for (let i = 0; i < 3; i++) {
    const r = await fetch(u, { headers: { 'user-agent': UA } });
    if (r.ok) { const j = await r.json(); return (j[0] || []).map((x) => x[0]).join(''); }
    await new Promise((s) => setTimeout(s, 1200 * (i + 1)));
  }
  return '';
}

(async () => {
  fs.mkdirSync('zh', { recursive: true });
  fs.mkdirSync('zhc', { recursive: true });
  const ids = (JSON.parse(fs.readFileSync('hot-ids.json', 'utf8')).ids || []).slice(0, MAX_MODS);
  let zh = 0, zhc = 0;
  for (const id of ids) {
    try {
      const item = await (await fetch(API + '/item?appId=2868840&publishedFileId=' + id, { headers: { 'user-agent': UA } })).json();
      if (item && item.description && !isChinese(item.description)) {
        const out = await gtx(item.description);
        if (out) { fs.writeFileSync(path.join('zh', id + '.json'), JSON.stringify({ id, title: item.title || '', description: out, src: 'gtx' }), 'utf8'); zh++; }
      }
    } catch (e) { console.error('item ' + id + ': ' + e.message); }
    try {
      const cs = await (await fetch(API + '/comments?publishedFileId=' + id + '&count=10', { headers: { 'user-agent': UA } })).json();
      const items = (cs.items || []).filter((c) => c.text && !isChinese(c.text));
      if (items.length) {
        const map = {};
        for (const c of items.slice(0, 8)) { const t = await gtx(c.text); if (t) map[c.id] = t; }
        if (Object.keys(map).length) { fs.writeFileSync(path.join('zhc', id + '.json'), JSON.stringify({ id, map }), 'utf8'); zhc++; }
      }
    } catch (e) { console.error('comments ' + id + ': ' + e.message); }
    await new Promise((s) => setTimeout(s, 400));
  }
  console.log('translated: descriptions=' + zh + ' comment sets=' + zhc);
})().catch((e) => { console.error('FATAL ' + (e && e.message)); process.exit(1); });