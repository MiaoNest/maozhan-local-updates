(function () {
  'use strict';
  // 统计两个 Cloudflare 账号的 Worker 用量，写入 quota.json 供 App 读。
  //
  // 2026-12-12 重要更正：生产账号是 Workers **付费版**（$5/月含 1000 万请求/月），
  // 不是免费版 10 万/天。之前用 100,000 当分母，导致 App 以为额度用了 33%，
  // 实际只有 10% —— 会误触发轮询降级（15 秒 → 30 秒），白白牺牲数据新鲜度。
  //
  // 现在按月统计，分母 10,000,000，并算出超量费用。
  const fs = require('fs');
  const https = require('https');

  const PAID_INCLUDED = 10000000;   // 付费版每月含 1000 万请求
  const OVERAGE_PER_M = 0.30;       // 超出部分 $0.30/百万
  const BASE_USD = 5;               // 每账号每月基础费
  const DEGRADE_RATIO = 0.90;       // 用到 90% 才降级

  function loadLocalEnv() {
    const out = {};
    try {
      const p = require('path').join(__dirname, '..', 'credentials.env');
      fs.readFileSync(p, 'utf8').split(/\r?\n/).forEach(function (line) {
        const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
        if (m) out[m[1]] = m[2].trim();
      });
    } catch (e) {}
    return out;
  }
  const LOCAL = loadLocalEnv();

  const TOKEN = process.env.CF_API_TOKEN || process.env.CF_TOKEN || LOCAL.CF_TOKEN || '';
  const ACCOUNT_A = process.env.CF_ACCOUNT_ID || process.env.CF_ACCOUNT || LOCAL.CF_ACCOUNT || '';
  const ACCOUNT_B = process.env.CF_ACCOUNT_B || LOCAL.CF_ACCOUNT_B || '52f4979964b9dec78e8f4493410ce24a';
  const GKEY = process.env.CF_GLOBAL_KEY || LOCAL.CF_GLOBAL_KEY || '';
  const GMAIL = process.env.CF_GLOBAL_EMAIL || LOCAL.CF_GLOBAL_EMAIL || '';
  const PAT = process.env.GH_PAT || LOCAL.GH_PAT || '';
  const REPO = process.env.GH_REPO || LOCAL.GH_REPO || 'MiaoNest/maozhan-local-updates';

  function httpsJson(options, body) {
    return new Promise(function (resolve, reject) {
      const req = https.request(options, function (res) {
        let buf = '';
        res.on('data', function (c) { buf += c; });
        res.on('end', function () { try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('bad json: ' + buf.slice(0, 100))); } });
      });
      req.on('error', reject);
      req.setTimeout(30000, function () { req.destroy(new Error('timeout')); });
      if (body) req.write(body);
      req.end();
    });
  }

  async function usageOf(accountId, authHeaders, label) {
    const monthStart = new Date().toISOString().slice(0, 7) + '-01';
    const query = 'query { viewer { accounts(filter:{accountTag:"' + accountId + '"}) { workersInvocationsAdaptive(limit:500, filter:{date_geq:"' + monthStart + '"}) { sum { requests } dimensions { scriptName } } } } }';
    const body = JSON.stringify({ query: query });
    try {
      const j = await httpsJson({
        hostname: 'api.cloudflare.com', path: '/client/v4/graphql', method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, authHeaders),
      }, body);
      if (j.errors) { console.log('  [' + label + '] GraphQL 错误: ' + JSON.stringify(j.errors).slice(0, 150)); return null; }
      const rows = (j.data && j.data.viewer && j.data.viewer.accounts && j.data.viewer.accounts[0] && j.data.viewer.accounts[0].workersInvocationsAdaptive) || [];
      const byScript = {};
      let total = 0;
      rows.forEach(function (r) {
        const n = (r.sum && r.sum.requests) || 0;
        const sc = (r.dimensions && r.dimensions.scriptName) || 'unknown';
        byScript[sc] = (byScript[sc] || 0) + n;
        total += n;
      });
      console.log('  [' + label + '] 本月 ' + total + ' 次  ' + JSON.stringify(byScript));
      return { label: label, accountId: accountId, total: total, byScript: byScript };
    } catch (e) {
      console.log('  [' + label + '] 查询失败 ' + String(e.message || e).slice(0, 60));
      return null;
    }
  }

  function ghPut(path, obj) {
    return new Promise(async function (resolve, reject) {
      let sha = null;
      try {
        const cur = await httpsJson({ hostname: 'api.github.com', path: '/repos/' + REPO + '/contents/' + path + '?ref=main', method: 'GET',
          headers: { authorization: 'Bearer ' + PAT, 'user-agent': 'quota-snapshot', accept: 'application/vnd.github+json' } });
        if (cur && cur.sha) sha = cur.sha;
      } catch (e) {}
      const content = Buffer.from(JSON.stringify(obj, null, 1) + '\n', 'utf8').toString('base64');
      const payload = { message: 'chore: quota snapshot ' + obj.generatedAt, content: content, branch: 'main' };
      if (sha) payload.sha = sha;
      const body = JSON.stringify(payload);
      try {
        const r = await httpsJson({ hostname: 'api.github.com', path: '/repos/' + REPO + '/contents/' + path, method: 'PUT',
          headers: { authorization: 'Bearer ' + PAT, 'user-agent': 'quota-snapshot', accept: 'application/vnd.github+json', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, body);
        resolve(r);
      } catch (e) { reject(e); }
    });
  }

  async function main() {
    if (!TOKEN || !ACCOUNT_A) { console.log('缺少 CF_TOKEN 或 CF_ACCOUNT'); process.exit(2); }
    const authA = { authorization: 'Bearer ' + TOKEN };
    const authB = (GKEY && GMAIL) ? { 'x-auth-key': GKEY, 'x-auth-email': GMAIL } : null;
    console.log('查询两个 Cloudflare 账号（按本月统计）...');
    const resA = await usageOf(ACCOUNT_A, authA, 'A(旧)');
    const resB = authB ? await usageOf(ACCOUNT_B, authB, 'B(生产)') : null;
    const list = [resA, resB].filter(Boolean);
    if (!list.length) { console.log('两个账号都查不到用量'); process.exit(1); }
    const worst = list.reduce(function (a, b) { return (b.total > a.total) ? b : a; });
    const total = worst.total;
    const byScript = worst.byScript;
    const overage = Math.max(0, total - PAID_INCLUDED);
    const overageUsd = overage / 1e6 * OVERAGE_PER_M;
    console.log('最紧的账号: ' + worst.label + '  ' + total + ' / ' + PAID_INCLUDED + ' = ' + (total / PAID_INCLUDED * 100).toFixed(1) + '%（本月口径）');
    const out = {
      generatedAt: new Date().toISOString(),
      period: 'month',
      day: new Date().toISOString().slice(0, 10),
      used: total,
      limit: PAID_INCLUDED,
      pct: Math.round(total / PAID_INCLUDED * 1000) / 10,
      degraded: total >= PAID_INCLUDED * DEGRADE_RATIO,
      overageUsd: Math.round(overageUsd * 100) / 100,
      baseUsd: BASE_USD,
      byScript: byScript,
      accounts: list.map(function (x) { return { label: x.label, id: x.accountId, used: x.total }; }),
      bindingAccount: worst.label,
    };
    console.log('本月用量 ' + total + ' / ' + PAID_INCLUDED + ' (' + out.pct + '%) 超量费 USD ' + out.overageUsd + ' 降级=' + out.degraded);
    await ghPut('quota.json', out);
    console.log('已写入 quota.json');
  }

  main().catch(function (e) { console.error('FATAL', (e && e.message) || e); process.exit(1); });
})();