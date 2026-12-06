const path = require('path'), fs = require('fs');
const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');
const j = JSON.parse(fs.readFileSync(path.join(genDir, 'steammessages_contentsystem.steamclient.json'), 'utf8'));
const found = [];
function walk(node, prefix) {
  if (!node || typeof node !== 'object') return;
  const n = node.nested || {};
  for (const k of Object.keys(n)) {
    const full = prefix ? prefix + '.' + k : k;
    if (/ManifestRequestCode/.test(k)) found.push(full);
    walk(n[k], full);
  }
}
walk(j, '');
console.log('[..] 找到路径: ' + (found.join(' | ') || '（无）'));
const j2 = JSON.parse(fs.readFileSync(path.join(genDir, 'steammessages_clientserver_2.json'), 'utf8'));
const found2 = [];
function walk2(node, prefix) {
  if (!node || typeof node !== 'object') return;
  const n = node.nested || {};
  for (const k of Object.keys(n)) {
    const full = prefix ? prefix + '.' + k : k;
    if (/ServiceMethod/.test(k)) found2.push(full);
    walk2(n[k], full);
  }
}
walk2(j2, '');
console.log('[..] ServiceMethod 路径: ' + (found2.join(' | ') || '（无）'));
