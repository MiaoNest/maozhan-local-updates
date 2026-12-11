# -*- coding: utf-8 -*-
"""在 GitHub Actions 里抓 Steam 工坊留言，写入 comments/<id>.json。

为什么放在 Actions 而不是 Worker：
  Cloudflare 的出口 IP 被 steamcommunity 持续 429，而 GitHub Actions（Azure）
  实测稳定 200（4/4 模组）。所以留言快照改由 Actions 定时抓，不需要任何人的电脑开机。
"""
import json, os, re, sys, time, urllib.request, urllib.error

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
API = "https://spire-api-v1.maokk.top/api/workshop"
OUT = "comments"

def get(url, timeout=30):
    req = urllib.request.Request(url, headers={
        "user-agent": UA,
        "accept": "text/html,application/xhtml+xml",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read().decode("utf-8", "replace")

def strip_tags(s):
    s = re.sub(r"<br\s*/?>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    for a, b in (("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'), ("&#39;", "'"), ("&nbsp;", " ")):
        s = s.replace(a, b)
    return re.sub(r"\n{3,}", "\n\n", s).strip()

def parse_blocks(html):
    items = []
    parts = re.split(r'<div[^>]*class="commentthread_comment(?:\s[^"]*)?"[^>]*id="comment_(\d+)"', html)
    for i in range(1, len(parts), 2):
        cid, chunk = parts[i], parts[i + 1] or ""
        m = re.search(r'<div[^>]*class="commentthread_comment_text"[^>]*>([\s\S]*?)</div>', chunk)
        if not m:
            continue
        text = strip_tags(m.group(1))
        if not text:
            continue
        name = ""
        nm = re.search(r'<bdi>([\s\S]*?)</bdi>', chunk) or re.search(r'class="commentthread_author_link"[^>]*>([\s\S]*?)</a>', chunk)
        if nm:
            name = strip_tags(nm.group(1))
        sid = ""
        sm = re.search(r'/profiles/(\d{17})', chunk) or re.search(r'/id/([A-Za-z0-9_\-]+)', chunk)
        if sm:
            sid = sm.group(1)
        ts = 0
        tm = re.search(r'data-timestamp="(\d+)"', chunk)
        if tm:
            ts = int(tm.group(1))
        av = ""
        am = re.findall(r'<img[^>]*src="([^"]+)"', chunk)
        if am:
            av = am[-1]
        items.append({
            "id": cid,
            "author": name[:32],
            "steamId": sid,
            "avatar": av,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts)) if ts else None,
            "tsText": "",
            "text": text[:1200],
        })
    return items

def targets():
    ids = []
    # 1) 本地热门清单（若仓库里有）
    for p in ("hot-ids.json", "repo/hot-ids.json"):
        if os.path.exists(p):
            try:
                ids += [str(x) for x in (json.load(open(p, encoding="utf-8")).get("ids") or [])]
            except Exception as e:
                print("read hot-ids failed:", e)
            break
    # 2) 最新 / 最新更新 / 最热门 / 最多人订阅
    #    原来只有 newest+updated，热门榜（用户最常点的）覆盖不到。
    for sort, n in (("newest", 40), ("updated", 40), ("popular", 40), ("mostsubscribed", 40)):
        try:
            _, body = get(API + "/mods?appId=2868840&page=1&pageSize=" + str(n) + "&sort=" + sort)
            for it in (json.loads(body).get("items") or []):
                pid = str(it.get("publishedFileId") or "")
                if pid:
                    ids.append(pid)
        except Exception as e:
            print("fetch", sort, "failed:", e)
    seen, out = set(), []
    for i in ids:
        if i and i not in seen:
            seen.add(i)
            out.append(i)
    return out

def main():
    limit = int(sys.argv[1] if len(sys.argv) > 1 else 80)
    ids = targets()[:limit]
    print("targets:", len(ids))
    os.makedirs(OUT, exist_ok=True)
    ok = skipped = fail = 0
    for pid in ids:
        path = os.path.join(OUT, pid + ".json")
        if os.path.exists(path):
            try:
                old = json.load(open(path, encoding="utf-8"))
                # 原来只要 items 非空就永远跳过 → 已有快照的模组永远不更新，
                # 新留言/楼中楼回复永远抓不到。改成按龄刷新（MAX_AGE_H 小时）。
                fetched = str(old.get("fetchedAt") or "")
                fresh = False
                if fetched and old.get("items"):
                    try:
                        import calendar
                        ts = calendar.timegm(time.strptime(fetched, "%Y-%m-%dT%H:%M:%SZ"))
                        fresh = (time.time() - ts) < MAX_AGE_H * 3600
                    except Exception:
                        fresh = False
                if fresh:
                    skipped += 1
                    continue
            except Exception:
                pass
        try:
            code, body = get("https://steamcommunity.com/sharedfiles/filedetails/comments/" + pid)
            if code != 200:
                fail += 1
                print("  " + pid + " -> HTTP " + str(code))
                time.sleep(1.5)
                continue
            items = parse_blocks(body)
            if items:
                json.dump({"id": pid, "fetchedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                           "items": items}, open(path, "w", encoding="utf-8"), ensure_ascii=False)
                ok += 1
                print("  " + pid + " -> " + str(len(items)) + " 条")
            else:
                skipped += 1
                print("  " + pid + " -> 0 条")
            time.sleep(1.2)
        except Exception as e:
            fail += 1
            print("  " + pid + " -> ERR " + str(e)[:60])
            time.sleep(1.5)
    print("done ok=" + str(ok) + " skipped=" + str(skipped) + " fail=" + str(fail))

if __name__ == "__main__":
    main()
