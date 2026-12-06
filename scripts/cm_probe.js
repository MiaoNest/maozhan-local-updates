// 匿名 CM 登录 + GetManifestRequestCode 探针（原生 TCP + 手写 protobuf，零依赖）
const net = require('net');

function varint(n) {
  const out = [];
  let v = BigInt(n);
  while (v > 127n) { out.push(Number(v & 127n) | 128); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
}
const tag = (f, w) => varint((f << 3) | w);
const pbUint = (f, v) => Buffer.concat([tag(f, 0), varint(v)]);
const pbBool = (f, v) => Buffer.concat([tag(f, 0), varint(v ? 1 : 0)]);
const pbStr = (f, s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([tag(f, 2), varint(b.length), b]); };
const pbBytes = (f, b) => Buffer.concat([tag(f, 2), varint(b.length), b]);

function frame(emsg, body) {
  const header = Buffer.alloc(0);
  const payload = Buffer.concat([
    Buffer.from([emsg & 255, (emsg >> 8) & 255, (emsg >> 16) & 255, (emsg >> 24) & 255]),
    Buffer.from([0, 0, 0, 0]),
    header, body,
  ]);
  const pre = Buffer.alloc(4);
  pre.writeUInt32LE((payload.length | 0x80000000) >>> 0, 0);
  return Buffer.concat([pre, payload]);
}

const APP = 2868840, MANIFEST = Number(process.env.MANIFEST_ID || '3189583547542308026');
const sock = net.connect(27017, 'cm0.steampowered.com');
sock.setTimeout(20000);
let buf = Buffer.alloc(0);
let loggedOn = false;

sock.on('connect', () => {
  console.log('[ok] 已连接 cm0.steampowered.com:27017');
  const body = Buffer.concat([
    pbUint(1, 65580),      // protocol_version
    pbUint(3, 0),          // cell_id
    pbUint(5, 1771),       // client_package_version
    pbStr(6, 'english'),   // client_language
    pbUint(7, 20),         // client_os_type = linux? (20=linux)
    pbBool(24, 1),         // anonymous_user
  ]);
  sock.write(frame(5514, body));
  console.log('[>>] CMsgClientLogon (anonymous)');
});

sock.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 8) {
    const len = buf.readUInt32LE(0) & 0x7fffffff;
    if (buf.length < len + 4) break;
    const pkt = buf.slice(4, 4 + len);
    buf = buf.slice(4 + len);
    const emsg = pkt.readUInt32LE(0);
    const hlen = pkt.readUInt32LE(4);
    console.log('[<<] EMsg=' + emsg + ' bodyLen=' + (pkt.length - 8 - hlen));
    if (emsg === 751 && !loggedOn) {
      const b = pkt.slice(8 + hlen);
      let eresult = -1;
      if (b.length >= 2 && b[0] === 0x08) {
        let shift = 0, v = 0, j = 1;
        while (j < b.length) { const x = b[j++]; v |= (x & 127) << shift; if (!(x & 128)) break; shift += 7; }
        eresult = v;
      }
      console.log('[!!] 登录 eresult=' + eresult + (eresult === 1 ? ' => 成功' : ' => 失败'));
      if (eresult !== 1) { sock.destroy(); return; }
      loggedOn = true;
      // ContentServerDirectory.GetManifestRequestCode#1
      const req = Buffer.concat([
        pbUint(1, APP),        // app_id
        pbUint(2, APP),        // depot_id
        Buffer.concat([tag(3, 0), varint(MANIFEST)]),  // manifest_id (uint64)
        pbStr(4, ''),          // app_branch
      ]);
      const method = 'ContentServerDirectory.GetManifestRequestCode#1';
      const call = Buffer.concat([
        pbStr(1, method),
        pbBytes(2, req),
      ]);
      sock.write(frame(15146, call));
      console.log('[>>] ServiceMethodCallFromClient ' + method);
    }
    if (emsg === 15147) {
      const b = pkt.slice(8 + hlen);
      // 打印十六进制，人工判断 requestCode
      console.log('[!!] ServiceMethodResponse hex: ' + b.toString('hex').slice(0, 200));
      // 尝试解析 field 3 = serialized_method (bytes)
      let i = 0, out = null;
      while (i < b.length) {
        let fld = 0, sh = 0, x;
        do { x = b[i++]; fld |= (x & 127) << sh; sh += 7; } while (x & 128);
        const f = fld >> 3, w = fld & 7;
        if (w === 0) { let v = 0n, s2 = 0n; do { x = b[i++]; v |= BigInt(x & 127) << s2; s2 += 7n; } while (x & 128); if (f === 1) console.log('     eresult=' + v); }
        else if (w === 2) { let l = 0, s3 = 0; do { x = b[i++]; l |= (x & 127) << s3; s3 += 7; } while (x & 128); const seg = b.slice(i, i + l); i += l; if (f === 3) out = seg; }
        else break;
      }
      if (out) {
        console.log('     resp hex: ' + out.toString('hex'));
        if (out.length >= 2 && out[0] === 0x08) {
          let v = 0n, sh2 = 0n, j2 = 1, y;
          do { y = out[j2++]; v |= BigInt(y & 127) << sh2; sh2 += 7n; } while (y & 128);
          console.log('     >>> requestCode = ' + v.toString());
        }
      }
      setTimeout(() => { sock.end(); process.exit(0); }, 500);
    }
  }
});
sock.on('timeout', () => { console.log('[xx] 超时'); sock.destroy(); process.exit(2); });
sock.on('error', (e) => { console.log('[xx] ' + e.message); process.exit(1); });
setTimeout(() => { console.log('[xx] 总超时'); process.exit(3); }, 45000);
