# -*- coding: utf-8 -*-
"""在 GitHub Actions 里抓 Steam 工坊留言，写入 comments/<id>.json。

为什么放在 Actions 而不是 Worker：
  Cloudflare 的出口 IP 被 steamcommunity 持续 429，而 GitHub Actions（Azure）
  实测稳定 200（4/4 模组）。所以留言快照改由 Actions 定时抓，不需要任何人的电脑开机。
"""
import calendar, json, os, re, sys, threading, time, urllib.request, urllib.error
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
API = "https://spire-api-v1.maokk.top/api/workshop"
OUT = "comments"
# 快照最长复用时长（小时）。超过就重抓，保证留言能滚动更新。
MAX_AGE_H = float(os.environ.get("MAX_AGE_H") or "6")     # 长尾模组刷新周期
HOT_AGE_H = float(os.environ.get("HOT_AGE_H") or "6")     # 四榜模组刷新周期（实测 366 个 / 65 每小时 ≈ 5.6 小时，正好卡 6 小时）

def get(url, timeout=30):
    req = urllib.request.Request(url, headers={
        "user-agent": UA,
        "accept": "text/html,application/xhtml+xml",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read().decode("utf-8", "replace")

# 免费公共代理：直连被 429 时的兜底。
# 实测 api.allorigins.win 能连上 Steam（其它几个全挂或被限流），
# 成功率约 25%、单次 10~20 秒，所以只在直连失败时才用。
PROXIES = [
    ("allorigins", "https://api.allorigins.win/raw?url="),
]


def fetch_via_proxy(pid, timeout=35):
    target = "https://steamcommunity.com/sharedfiles/filedetails/comments/" + pid
    for name, pre in PROXIES:
        try:
            code, body = get(pre + urllib.parse.quote(target, safe=""), timeout=timeout)
            if code == 200 and body and "commentthread_comment" in body:
                return name, body
        except Exception:
            continue
    return None, None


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
    """枚举全量模组（分页拉 /mods），不再只取四个榜单的前 40 个。
    实测榜单只覆盖约 120 个模组，而全站有 6800+，覆盖不足 2%。"""
    ids = []
    # 1) 本地热门清单（若仓库里有）
    for pth in ("hot-ids.json", "repo/hot-ids.json"):
        if os.path.exists(pth):
            try:
                ids += [str(x) for x in (json.load(open(pth, encoding="utf-8")).get("ids") or [])]
            except Exception as e:
                print("read hot-ids failed:", e)
            break
    # 2) 全量枚举：按 pageSize=50 翻页，直到拿不到新 ID
    #    注意 days 必须是 90：实测 sort=popular&days=-1 会退化成「最新」，
    #    导致抓的一直是错的那批模组（3747xxx 老模组区段），热门榜前 100 只有 6% 有快照。
    page, seen_page, page_limit = 1, set(), int(os.environ.get("MAX_PAGES") or "200")
    # 够了就停：全站 6814 个没快照，只需要很少几页就能凑够本轮的量。
    # 每个分片都完整枚举 138 页纯属浪费时间（还拖慢 20 分钟一轮的节奏）。
    want = int(os.environ.get("ENUM_ENOUGH") or "0")
    while page <= page_limit:
        if want and len(seen_page) >= want:
            print("  enumerated", len(seen_page), "mods (enough, stopped)")
            break
        got = 0
        # 四个榜都要枚举。原来只有 popular，导致只出现在
        # 「最新」「最新更新」「最多人订阅」上的模组从来没进过候选名单
        # （实测这三榜的前 1 页覆盖率是 0~1%）。
        for sort in ("popular", "mostsubscribed", "updated", "newest"):
            try:
                # days 必须按榜区分：只有 popular 用 90（近 90 天趋势），
                # 另外三个榜必须用 -1（全时段）。写死 90 的话
                # mostsubscribed/updated/newest 会返回空或退化，
                # 实测只枚举到 90 个模组，三个稳定榜一个都没进来。
                _, body = get(API + "/mods?appId=2868840&page=" + str(page) +
                              "&pageSize=50&sort=" + sort +
                              "&days=" + ("90" if sort == "popular" else "-1"))
                items = json.loads(body).get("items") or []
            except Exception as e:
                print("fetch page", page, "failed:", e)
                items = []
            for it in items:
                pid = str(it.get("publishedFileId") or "")
                if pid and pid not in seen_page:
                    seen_page.add(pid)
                    ids.append(pid)
                    got += 1
        if got == 0:
            break
        if page % 20 == 0:
            print("  enumerated", len(seen_page), "mods (page", page, ")")
        page += 1
        time.sleep(0.15)
    out, seen = [], set()
    for i in ids:
        if i and i not in seen:
            seen.add(i)
            out.append(i)
    return out


def prioritize(ids):
    """按「该刷新的紧迫度」排序，保证每轮都有产出。

    以前直接 targets()[:limit] 取固定顺序的前 N 个，前面那批新鲜了就被跳过，
    后面的模组永远轮不到。现在分三档：
      0 档：完全没有快照            —— 最急
      1 档：热门榜模组（快照 > HOT_AGE_H 小时）—— 用户最常点
      2 档：其余（快照 > MAX_AGE_H 小时）
    档内按 fetchedAt 从旧到新排。"""
    hot = set()
    stable = set()   # 去掉「最新」后的稳定三榜
    try:
        # 四个榜各取前 5 页（100 个），并集当作「用户能看到的热门」
        for sort, n in (("popular", 100), ("mostsubscribed", 100), ("updated", 100), ("newest", 100)):
            _, body = get(API + "/mods?appId=2868840&page=1&pageSize=" + str(n) +
                          "&sort=" + sort + "&days=" + ("90" if sort == "popular" else "-1"), timeout=30)
            for it in (json.loads(body).get("items") or []):
                pid = str(it.get("publishedFileId") or "")
                if pid:
                    hot.add(pid)
                    if sort != "newest":
                        stable.add(pid)
    except Exception as e:
        print("hot list failed:", e)
    now = time.time()
    rows = []
    for pid in ids:
        age = None      # None = 没有快照
        path = os.path.join(OUT, pid + ".json")
        if os.path.exists(path):
            try:
                old = json.load(open(path, encoding="utf-8"))
                fetched = str(old.get("fetchedAt") or "")
                if fetched:
                    age = (now - calendar.timegm(time.strptime(fetched, "%Y-%m-%dT%H:%M:%SZ"))) / 3600.0
                if not old.get("items"):
                    age = None      # 空快照视为没抓过，要重试
            except Exception:
                pass
        if age is None:
            # 没有快照时再按榜分档。
            # 「最新」榜是个跑步机：每几十分钟就洗一遍，而且刚发布的模组
            # 通常还没有留言。实测最近 15 个新快照里 10 个是这类
            # （抓的时候在榜上，半小时后就被挤下去了），白白吃掉三分之二产能。
            # 所以稳定三榜（热门/订阅/更新）排 0 档，「仅最新榜」排 1 档。
            tier = 0 if pid in stable else 1
        elif pid in hot and age >= HOT_AGE_H:
            tier = 2
        elif age >= MAX_AGE_H:
            tier = 3
        else:
            continue            # 还新鲜，本轮不管
        rows.append((tier, age if age is not None else 1e9, pid))
    rows.sort(key=lambda r: (r[0], -r[1]))   # 档位升序；档内越旧越靠前
    print("待刷: " + str(len(rows)) +
          "（0档稳定榜无快照 " + str(sum(1 for r in rows if r[0] == 0)) +
          "，1档仅最新榜 " + str(sum(1 for r in rows if r[0] == 1)) +
          "，2档热门过期 " + str(sum(1 for r in rows if r[0] == 2)) +
          "，3档长尾 " + str(sum(1 for r in rows if r[0] == 3)) + "）")
    return [r[2] for r in rows]

def main():
    limit = int(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("LIMIT") or "8000")
    workers = int(os.environ.get("WORKERS") or "8")
    allids = targets()
    prio = prioritize(allids)
    # 分片：多个 runner 并行，每个拿自己的那一份。
    # 为什么这么干：Steam 按 IP 限流，每个 runner 出口 IP 不同，
    # 等于每个 job 都有一份新的额度（实测单 IP 只有 4~30 次）。
    total_shards = max(1, int(os.environ.get("TOTAL_SHARDS") or "1"))
    shard = max(0, int(os.environ.get("SHARD") or "0"))
    if total_shards > 1:
        prio = [x for i, x in enumerate(prio) if i % total_shards == shard]
        print("分片 " + str(shard + 1) + "/" + str(total_shards) + " → " + str(len(prio)) + " 个", flush=True)
    ids = prio[:limit]
    print("targets:", len(ids), "/ 待刷", len(prio), "/ 全站", len(allids), " workers:", workers, flush=True)
    os.makedirs(OUT, exist_ok=True)
    lock = threading.Lock()
    stat = {"ok": 0, "skipped": 0, "fail": 0, "done": 0, "proxy": 0}
    errs = {}       # 异常类型 → 次数
    samples = []    # 前 8 条原始错误，便于定位

    def one(pid):
        path = os.path.join(OUT, pid + ".json")
        # 按龄刷新：快照比 MAX_AGE_H 小时新就跳过
        if os.path.exists(path):
            try:
                old = json.load(open(path, encoding="utf-8"))
                fetched = str(old.get("fetchedAt") or "")
                if fetched and old.get("items"):
                    ts = calendar.timegm(time.strptime(fetched, "%Y-%m-%dT%H:%M:%SZ"))
                    if (time.time() - ts) < MAX_AGE_H * 3600:
                        with lock: stat["skipped"] += 1; stat["done"] += 1
                        return
            except Exception:
                pass
        try:
            code, body = None, None
            _err = ""
            try:
                code, body = get("https://steamcommunity.com/sharedfiles/filedetails/comments/" + pid, timeout=20)
                _pages, _total = [], 0
                if code == 200:
                    for _pg in range(1, int(os.environ.get("CMT_PAGES") or "6") + 1):
                        _u = "https://steamcommunity.com/sharedfiles/filedetails/comments/" + pid + ("" if _pg == 1 else ("?pagenum=%d" % _pg))
                        try:
                            _c, _b = (code, body) if _pg == 1 else get(_u, timeout=20)
                        except Exception:
                            break
                        if _c != 200 or not _b:
                            break
                        if _pg == 1:
                            _m = re.search(r"([0-9][0-9,]*)[ \t]*(?:条)?[ \t]*(?:留言|comments)", _b)
                            _total = int(_m.group(1).replace(",", "")) if _m else 0
                        _it = parse_blocks(_b)
                        if not _it:
                            break
                        _pages.extend(_it)
                        if len(_pages) >= 200:
                            break
                        time.sleep(0.4)
            except Exception as _e:
                code = 0
                _err = type(_e).__name__ + ": " + str(_e)[:60]
            # 直连失败（429 或异常）→ 试免费公共代理，多一条 IP 路径就多一次机会
            if code != 200:
                pname, pbody = fetch_via_proxy(pid)
                if pbody:
                    body = pbody
                    code = 200
                    with lock:
                        stat["proxy"] = stat.get("proxy", 0) + 1
            if code != 200:
                key = ("HTTP " + str(code)) if code else ("CONN " + (_err or "unknown"))
                with lock:
                    stat["fail"] += 1; stat["done"] += 1
                    errs[key] = errs.get(key, 0) + 1
                return
            items = _pages if _pages else parse_blocks(body)
            if items:
                _gen = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                with open(path, "w", encoding="utf-8") as f:
                    json.dump({"id": pid, "fetchedAt": _gen, "items": items,
                               "total": _total or len(items), "more": (_total or len(items)) > len(items),
                               "pageSize": 10, "generatedAt": _gen}, f, ensure_ascii=False)
                with lock: stat["ok"] += 1; stat["done"] += 1
            else:
                # 真空也算成功：写个空快照，避免下轮又白抓
                with open(path, "w", encoding="utf-8") as f:
                    json.dump({"id": pid, "fetchedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                               "items": []}, f, ensure_ascii=False)
                with lock: stat["skipped"] += 1; stat["done"] += 1
        except Exception as ex:
            key = type(ex).__name__ + ": " + str(ex)[:70]
            with lock:
                stat["fail"] += 1; stat["done"] += 1
                errs[key] = errs.get(key, 0) + 1
                if len(samples) < 8: samples.append(pid + " → " + key)
        time.sleep(float(os.environ.get("DELAY") or "0.6"))

    def progress():
        with lock: d = dict(stat)
        print("  progress " + str(d["done"]) + "/" + str(len(ids)) +
              "  ok=" + str(d["ok"]) + " skip=" + str(d["skipped"]) + " fail=" + str(d["fail"]), flush=True)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(one, pid) for pid in ids]
        last = 0
        for i, _ in enumerate(as_completed(futs), 1):
            if i - last >= 200:
                last = i
                progress()
    progress()
    print("done ok=" + str(stat["ok"]) + " (其中走代理 " + str(stat.get("proxy", 0)) + ") skipped=" + str(stat["skipped"]) + " fail=" + str(stat["fail"]))
    if errs:
        print("=== 失败原因汇总 ===")
        for k in sorted(errs, key=lambda x: -errs[x])[:10]:
            print("  " + str(errs[k]) + " ×  " + k)
        print("=== 样本 ===")
        for s in samples:
            print("  " + s)

if __name__ == "__main__":
    main()
