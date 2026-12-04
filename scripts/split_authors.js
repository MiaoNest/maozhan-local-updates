// 把 authors.json 按 steamId 前 3 位切成 authors/<prefix>.json（每片约 5 KB）
// 由 GitHub Actions 定时跑；App 只拉当前页面用到的那几片。
const fs = require('fs');
const path = require('path');

const SRC = 'authors.json';
const OUT = 'authors';

function main() {
  const raw = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  fs.mkdirSync(OUT, { recursive: true });
  const buckets = new Map();
  let total = 0;
  for (const id of Object.keys(raw)) {
    const v = raw[id];
    if (!v) continue;
    const name = v.name || v[0] || '';
    if (!name) continue;
    const p = String(id).slice(0, 3);
    if (p.length < 3) continue;
    if (!buckets.has(p)) buckets.set(p, {});
    buckets.get(p)[id] = v.avatar ? { name: name, avatar: v.avatar } : { name: name };
    total++;
  }
  let written = 0, bytes = 0;
  const index = {};
  for (const [p, obj] of buckets) {
    const file = path.join(OUT, p + '.json');
    const text = JSON.stringify(obj);
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (prev !== text) { fs.writeFileSync(file, text, 'utf8'); written++; }
    bytes += text.length;
    index[p] = Object.keys(obj).length;
  }
  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify({ generatedAt: new Date().toISOString(), authors: total, shards: index }), 'utf8');
  console.log('authors: ' + total + ' -> ' + buckets.size + ' shards, changed=' + written + ', total=' + (bytes / 1024).toFixed(1) + ' KB');
}

main();