(function () {
  'use strict';
  // 把 Cloudflare 的真实每日用量写成 quota.json 推到数据仓库。
  // 起因：worker 里的 healthz.quota 用 caches.default 计数，那是「按机房」的，
  // 不是账号全局值 —— 实测 12:12 显示 4107，而 CF 分析 API 显示当天 10847。
  // 自适应轮询读那个假数字就永远不会降级。
  const fs = require('fs');
  const https = require('https');

  // 仓库里已存的 secret 叫 CF_API_TOKEN / CF_ACCOUNT_ID，这里都兼容
  const TOKEN = process.env.CF_API_TOKEN || process.env.CF_TOKEN || '';
  const ACCOUNT = process.env.CF_ACCOUNT_ID || process.env.CF_ACCOUNT || '';
  const REPO = process.env.GH_REPO || 'MiaoNest/maozhan-local-updates';
  const PAT = process.env.GH_PAT || '';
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

  async function main() {
    if (!TOKEN || !ACCOUNT) { console.log('缺少 CF_TOKEN 或 CF_ACCOUNT'); process.exit(2); }
    const today = new Date().toISOString().slice(0, 10);
    // 按 worker 分组取今天的请求数
    const q = 'query { viewer { accounts(filter:{accountTag:"' + ACCOUNT + '"}) { workersInvocationsAdaptive(limit:100, filter:{date:"' + today + '"}) { sum { requests } dimensions { scriptName } } } } }';
    const j = await gql(q);
    if (j.errors) { console.log('GraphQL 错误: ' + JSON.stringify(j.errors).slice(0, 300)); process.exit(1); }
    const rows = (j.data && j.data.viewer && j.data.viewer.accounts && j.data.viewer.accounts[0] && j.data.viewer.accounts[0].workersInvocationsAdaptive) || [];
    const byScript = {};
    let total = 0;
    rows.forEach(function (r) {
      const n = (r.sum && r.sum.requests) || 0;
      const s = (r.dimensions && r.dimensions.scriptName) || 'unknown';
      byScript[s] = (byScript[s] || 0) + n;
      total += n;
    });
    const out = {
      generatedAt: new Date().toISOString(),
      day: today,
      used: total,
      limit: FREE_LIMIT,
      pct: Math.round(total / FREE_LIMIT * 1000) / 10,
      degraded: total >= DEGRADE_AT,
      byScript: byScript,
    };
    console.log('今日用量 ' + total + ' / ' + FREE_LIMIT + ' (' + out.pct + '%)  降级=' + out.degraded);
    console.log('分脚本: ' + JSON.stringify(byScript));
    const sha = await existingSha('quota.json');
    await ghPutWithSha('quota.json', out, sha);
    console.log('已写入 quota.json');
  }

  main().catch(function (e) { console.error('FATAL', (e && e.message) || e); process.exit(1); });
})();