const path = require('path'), fs = require('fs');
const pkgRoot = path.dirname(require.resolve('steam-user/package.json'));
const genDir = path.join(pkgRoot, 'protobufs', 'generated');
const all = fs.readdirSync(genDir).filter(f => f.endsWith('.json'));
const hitsMRC = [], hitsSM = [];
for (const f of all) {
  const t = fs.readFileSync(path.join(genDir, f), 'utf8');
  if (t.includes('GetManifestRequestCode')) hitsMRC.push(f);
  if (t.includes('ServiceMethod')) hitsSM.push(f);
}
console.log('[..] 含 GetManifestRequestCode 的文件: ' + hitsMRC.join(', '));
console.log('[..] 含 ServiceMethod 的文件: ' + hitsSM.join(', '));
if (hitsMRC.length) {
  const j = JSON.parse(fs.readFileSync(path.join(genDir, hitsMRC[0]), 'utf8'));
  const ns = Object.keys(j.nested || {});
  console.log('[..] ' + hitsMRC[0] + ' 顶层: ' + ns.join(', '));
  for (const k of ns) {
    const sub = Object.keys(j.nested[k].nested || {});
    const m = sub.filter(x => /ManifestRequestCode/.test(x));
    if (m.length) console.log('     ' + k + ' -> ' + m.join(', '));
  }
}
if (hitsSM.length) {
  const j2 = JSON.parse(fs.readFileSync(path.join(genDir, hitsSM[0]), 'utf8'));
  const ns2 = Object.keys(j2.nested || {});
  for (const k of ns2) {
    const sub = Object.keys(j2.nested[k].nested || {});
    const m = sub.filter(x => /ServiceMethod/.test(x));
    if (m.length) console.log('     [SM] ' + k + ' -> ' + m.join(', '));
  }
  const top = ns2.filter(x => /ServiceMethod/.test(x));
  if (top.length) console.log('     [SM-top] ' + top.join(', '));
}
