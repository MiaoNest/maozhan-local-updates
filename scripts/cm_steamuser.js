const fs = require('fs'), path = require('path');
const pkg = path.dirname(require.resolve('steam-user/package.json'));
function dump(file, pats, span) {
  const p = path.join(pkg, file);
  if (!fs.existsSync(p)) { console.log('[..] 缺 ' + file); return; }
  const t = fs.readFileSync(p, 'utf8');
  console.log('===== ' + file + ' (' + t.length + ') =====');
  for (const pat of pats) {
    const i = t.indexOf(pat);
    if (i >= 0) { console.log('--- ' + pat); console.log(t.slice(Math.max(0, i - 150), i + (span || 600))); }
    else console.log('--- ' + pat + ' (无)');
  }
}
dump('components/02-connection.js', ['send(', '_readMessage'], 550);
const cdir = path.join(pkg, 'components/connection_protocols');
console.log('[..] protocols: ' + fs.readdirSync(cdir).join(','));
const wf = fs.readdirSync(cdir).find(f => /websocket/i.test(f));
if (wf) dump('components/connection_protocols/' + wf, ['onmessage', 'message', 'send('], 600);
