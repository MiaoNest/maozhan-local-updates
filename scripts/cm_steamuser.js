const fs = require('fs'), path = require('path');
const pkg = path.dirname(require.resolve('steam-user/package.json'));
function show(file, patterns) {
  const p = path.join(pkg, file);
  if (!fs.existsSync(p)) { console.log('[..] 缺 ' + file); return; }
  const t = fs.readFileSync(p, 'utf8');
  console.log('===== ' + file + ' (' + t.length + ' bytes) =====');
  for (const pat of patterns) {
    const i = t.indexOf(pat);
    if (i >= 0) { console.log('--- ' + pat + ' ---'); console.log(t.slice(Math.max(0, i - 200), i + 700).replace(/\n{2,}/g, '\n')); }
  }
}
show('components/connection.js', ['send(', 'onmessage', 'stream.on']);
const files = fs.readdirSync(path.join(pkg, 'components'));
console.log('[..] components: ' + files.join(','));
