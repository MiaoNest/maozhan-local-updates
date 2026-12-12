(function () {
  'use strict';
  // 把 Cloudflare 的真实每日用量写成 quota.json 推到数据仓库。
  // 起因：worker 里的 healthz.quota 用 caches.default 计数，那是「按机房」的，
  // 不是账号全局值 —— 实测 12:12 显示 4107，而 CF 分析 API 显示当天 10847。
  // 自适应轮询读那个假数字就永远不会降级。
  const fs = require('fs');
  const https = require('https');

  // 环境变量优先（GitHub Actions 用），否则读本机 credentials.env（本地计划任务用）。
  // 这样计划任务不需要把 token 明文写进批处理。
  function loadLocalEnv() {
    const out = {};
    try {
      const p = require('path').join(__dirname, '..', 'credentials.env');
      require('fs').readFileSync(p, 'utf8').split(/\r?\n/).forEach(function (line) {
        const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
        if (m) out[m[1]] = m[2].trim();
      });
    } catch (e) {}
    return out;
  }
  const LOCAL = loadLocalEnv();
  // 仓库里已存的 secret 叫 CF_API_TOKEN / CF_ACCOUNT_ID，这里都兼容
  const TOKEN = process.env.CF_API_TOKEN || process.env.CF_TOKEN || LOCAL.CF_TOKEN || '';
  const ACCOUNT = process.env.CF_ACCOUNT_ID || process.env.CF_ACCOUNT || LOCAL.CF_ACCOUNT || '';
  const REPO = process.env.GH_REPO || LOCAL.GH_REPO || 'MiaoNest/maozhan-local-updates';
  const PAT = process.env.GH_PAT || LOCAL.GH_PAT || '';
  const FREE_LIMIT = 100000;   // Cloudflare Workers 免费版每日请求上限
  const DEGRADE_AT = 90000;    // 到这个数开始降级

  function gql(query) {
    return new Promise(function (resolve, reject) {
      const body = JSON.stringify({ query: query });
      const req = https.request({
        hostname: 'api.cloudflare.com',
        path: '/client/v4/graphql',
        method: 'POST',
        headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, function (res) {
        let buf = '';
        res.on('data', function (c) { buf += c; });
        res.on('end', function () {
          try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('bad json: ' + buf.slice(0, 120))); }
        });
      });
      req.on('error', reject);
      req.setTimeout(30000, function () { req.destroy(new Error('timeout')); });
      req.write(body);
      req.end();
    });
  }

  function ghPut(path, obj) {
    return new Promise(function (resolve, reject) {
      const content = Buffer.from(JSON.stringify(obj, null, 1) + '\n', 'utf8').toString('base64');
      const body = JSON.stringify({ message: 'chore: quota snapshot ' + obj.generatedAt, content: content, branch: 'main' });
      const req = https.request({
        hostname: 'api.github.com',
        path: '/repos/' + REPO + '/contents/' + path,
        method: 'PUT',
        headers: { authorization: 'Bearer ' + PAT, 'user-agent': 'quota-snapshot', accept: 'application/vnd.github+json', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, function (res) {
        let buf = '';
        res.on('data', function (c) { buf += c; });
        res.on('end', function () { res.statusCode < 300 ? resolve(buf) : reject(new Error('gh ' + res.statusCode + ': ' + buf.slice(0, 150))); });
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  async function existingSha(path) {
    try {
      const r = await new Promise(function (resolve, reject) {
        const req = https.request({ hostname: 'api.github.com', path: '/repos/' + REPO + '/contents/' + path + '?ref=main', method: 'GET',
          headers: { authorization: 'Bearer ' + PAT, 'user-agent': 'quota-snapshot', accept: 'application/vnd.github+json' } },
          function (res) { let b = ''; res.on('data', function (c) { b += c; }); res.on('end', function () { resolve({ status: res.statusCode, body: b }); }); });
        req.on('error', reject); req.end();
      });
      if (r.status === 200) return JSON.parse(r.body).sha;
    } catch (e) {}
    return null;
  }

  function ghPutWithSha(path, obj, sha) {
    return new Promise(function (resolve, reject) {
      const content = Buffer.from(JSON.stringify(obj, null, 1) + '\n', 'utf8').toString('base64');
      const payload = { message: 'chore: quota snapshot ' + obj.generatedAt, content: content, branch: 'main' };
      if (sha) payload.sha = sha;
      const body = JSON.stringify(payload);
      const req = https.request({
        hostname: 'api.github.com', path: '/repos/' + REPO + '/contents/' + path, method: 'PUT',
        headers: { authorization: 'Bearer ' + PAT, 'user-agent': 'quota-snapshot', accept: 'application/vnd.github+json', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, function (res) {
        let buf = ''; res.on('data', function (c) { buf += c; });
        res.on('end', function () { res.statusCode < 300 ? resolve(buf) : reject(new Error('gh ' + res.statusCode + ': ' + buf.slice(0, 150))); });
      });
      req.on('error', reject); req.write(body); req.end();
    });
  }

  async function gqlPost(gqlBody, authHeaders) {
    return await new Promise(function (resolve, reject) {
      const body = JSON.stringify({ query: gqlBody });
      const req = require('https').request({
        hostname: 'api.cloudflare.com', path: '/client/v4/graphql', method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, authHeaders),
      }, function (res) {
        let buf = ''; res.on('data', function (c) { buf += c; });
        res.on('end', function () { try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('bad json')); } });
      });
      req.on('error', reject); req.setTimeout(30000, function () { req.destroy(new Error('timeout')); });
      req.write(body); req.end();
    });
  }

  // 查一个账号今天的用量
  async function usageOf(accountId, authHeaders, label) {
    const today = new Date().toISOString().slice(0, 10);
    const q = 'query { viewer { accounts(filter:{accountTag:"' + accountId + '"}) { workersInvocationsAdaptive(limit:100, filter:{date:"' + today + '"}) { sum { requests } dimensions { scriptName } } } } }';
    try {
      const j = await gqlPost(q, authHeaders);
      if (j.errors) { console.log('  [' + label + '] GraphQL 错误: ' + JSON.stringify(j.errors).slice(0, 150)); return null; }
      const rows = (j.data && j.data.viewer && j.data.viewer.accounts && j.data.viewer.accounts[0] && j.data.viewer.accounts[0].workersInvocationsAdaptive) || [];
      const byScript = {}; let total = 0;
      rows.forEach(function (r) { const n = (r.sum && r.sum.requests) || 0; const sc = (r.dimensions && r.dimensions.scriptName) || 'unknown'; byScript[sc] = (byScript[sc] || 0) + n; total += n; });
      console.log('  [' + label + '] ' + total + ' 次  ' + JSON.stringify(byScript));
      return { accountId: accountId, label: label, total: total, byScript: byScript };
    } catch (e) { console.log('  [' + label + '] 查询失败 ' + String(e.message || e).slice(0, 60)); return null; }
  }

  async function main() {
    if (!TOKEN || !ACCOUNT) { console.log('缺少 CF_TOKEN 或 CF_ACCOUNT'); process.exit(2); }
    // 账号 A：用 Bearer token
    // 账号 B：用 Global API Key（X-Auth-Key + X-Auth-Email）—— 真正生产账号
    const ACC_A = ACCOUNT;
    // 环境变量优先（GitHub Actions），其次本机 credentials.env
    const ACC_B = process.env.CF_ACCOUNT_B || LOCAL.CF_ACCOUNT_B || '52f4979964b9dec78e8f4493410ce24a';
    const GKEY = process.env.CF_GLOBAL_KEY || LOCAL.CF_GLOBAL_KEY || '';
    const GMAIL = process.env.CF_GLOBAL_EMAIL || LOCAL.CF_GLOBAL_EMAIL || '';
    const authA = { authorization: 'Bearer ' + TOKEN };
    const authB = (GKEY && GMAIL) ? { 'x-auth-key': GKEY, 'x-auth-email': GMAIL } : null;
    console.log('查询两个 Cloudflare 账号...');
    const resA = await usageOf(ACC_A, authA, 'A(旧)');
    const resB = authB ? await usageOf(ACC_B, authB, 'B(生产)') : null;
    const list = [resA, resB].filter(Boolean);
    if (!list.length) { console.log('两个账号都查不到用量'); process.exit(1); }
    // 取用量最大的作为"当前压力"（最紧的那个决定降级）
    const today = new Date().toISOString().slice(0, 10);
    const worst = list.reduce(function (a, b) { return (b.total > a.total) ? b : a; });
    const total = worst.total;
    const byScript = worst.byScript;
    console.log('最紧的账号: ' + worst.label + '  ' + total + ' / ' + FREE_LIMIT + ' = ' + (total / FREE_LIMIT * 100).toFixed(1) + '%');
    const out = {
      generatedAt: new Date().toISOString(),
      day: today,
      used: total,
      limit: FREE_LIMIT,
      pct: Math.round(total / FREE_LIMIT * 1000) / 10,
      degraded: total >= DEGRADE_AT,
      byScript: byScript,
      accounts: list.map(function (x) { return { label: x.label, id: x.accountId, used: x.total }; }),
      bindingAccount: worst.label,
    };
    console.log('今日用量 ' + total + ' / ' + FREE_LIMIT + ' (' + out.pct + '%)  降级=' + out.degraded);
    console.log('分脚本: ' + JSON.stringify(byScript));
    const sha = await existingSha('quota.json');
    await ghPutWithSha('quota.json', out, sha);
    console.log('已写入 quota.json');
  }

  main().catch(function (e) { console.error('FATAL', (e && e.message) || e); process.exit(1); });
})();