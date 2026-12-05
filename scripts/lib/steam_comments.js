// Steam 留言解析（从 worker 移植，纯正则，Node 直接可用）
'use strict';

function stripTags(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function decodeEntities(s) {
  return String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(Number(d)); });
}

function zhTimeFromTs(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000 + 8 * 3600 * 1000);
  const h = d.getUTCHours(), m = String(d.getUTCMinutes()).padStart(2, '0');
  return (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日 ' + (h < 12 ? '上午' : '下午') + (h % 12 === 0 ? 12 : h % 12) + ':' + m;
}

function parseCommentBlocks(html, limit) {
  const items = [];
  const parts = html.split(/<div[^>]*class="commentthread_comment(?:\s[^"]*)?"[^>]*id="comment_(\d+)"/);
  for (let i = 1; i < parts.length && items.length < limit; i += 2) {
    const cid = parts[i];
    const chunk = parts[i + 1] || '';
    const textM = /<div[^>]*class="commentthread_comment_text"[^>]*>([\s\S]*?)<\/div>/.exec(chunk);
    if (!textM) continue;
    const text = stripTags(textM[1]);
    if (!text) continue;
    const sid = (/\/profiles\/(\d{17})/.exec(chunk) || [])[1] || '';
    const vanity = (!sid && (/steamcommunity\.com\/id\/([A-Za-z0-9_-]+)/.exec(chunk) || [])[1]) || '';
    const head = chunk.slice(0, chunk.indexOf('commentthread_comment_text'));
    // 头像：优先取 playerAvatar 里的链接 img（跳过头像框 profile_avatar_frame 的图）
    let avatar = '';
    const avM = /<div class="commentthread_comment_avatar[^"]*">([\s\S]*?)<\/div>\s*<div class="author_name_group"/.exec(head) || /<div class="commentthread_comment_avatar[^"]*">([\s\S]*?)<\/div>\s*<div class="flex_row"/.exec(head);
    const avBlock = avM ? avM[1] : head;
    const imgs = (avBlock.match(/<img[^>]*>/g) || []).map(function (tag) {
      let u = (/src="([^"]+)"/.exec(tag) || [])[1] || '';
      if (!u) u = (/srcset="([^"\s]+)/.exec(tag) || [])[1] || '';
      if (u.indexOf('//') === 0) u = 'https:' + u;
      return u;
    }).filter(Boolean);
    if (imgs.length) avatar = imgs[imgs.length - 1];
    if (!avatar) {
      const fb = (/<a[^>]*href="[^"]*\/profiles\/\d{17}"[^>]*>\s*<img[^>]*src="([^"]+)"/.exec(head) || [])[1] || '';
      avatar = fb ? (fb.indexOf('//') === 0 ? 'https:' + fb : fb) : '';
    }
    // 作者名：优先 commentthread_author_link 里的 bdi
    let name = '';
    const nm = /class="[^"]*commentthread_author_link[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(head);
    if (nm) name = decodeEntities(stripTags(nm[1])).replace(/\s+/g, ' ').trim();
    const ts = Number((/data-timestamp="(\d+)"/.exec(chunk) || [])[1] || 0);
    let tsText = zhTimeFromTs(ts);
    if (!name) {
      const headRaw = head.slice(Math.max(0, head.indexOf('>') + 1)).replace(/<[^>]*$/, '');
      const flat = decodeEntities(stripTags(headRaw.replace(/<img[^>]*>/g, ' '))).replace(/\s+/g, ' ').trim();
      const dateM = /(\d{1,2}\s*月\s*\d{1,2}\s*日[^<]{0,12})\s*$/.exec(flat) || /(\d{4}[-\/]\d{1,2}[-\/]\d{1,2}[^<]{0,8})/.exec(flat);
      const tail = dateM ? dateM[1].trim() : '';
      if (tail && !tsText) tsText = tail;
      name = (tail ? flat.slice(0, flat.indexOf(tail)) : flat).trim();
    }
    items.push({
      id: cid, author: name.slice(0, 32), steamId: sid,
      profileUrl: sid ? ('https://steamcommunity.com/profiles/' + sid) : (vanity ? ('https://steamcommunity.com/id/' + vanity) : ''),
      avatar: avatar, ts: ts ? new Date(ts * 1000).toISOString() : null, tsText: tsText,
      text: text.slice(0, 1200),
    });
  }
  return items;
}

module.exports = { parseCommentBlocks, stripTags, decodeEntities, zhTimeFromTs };
