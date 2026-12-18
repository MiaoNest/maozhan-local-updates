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
HOT_AGE_H = float(os.environ.get("HOT_AGE_H") or "1")     # 热门模组刷新周期
# 每个模组只存前 20 条（App 每页 10 条 → 正好覆盖前两页）。
# 快照的作用是“不翻页时不消耗 Worker/CF 配额”，不可能覆盖全站全量留言。
SNAP_LIMIT = int(os.environ.get("SNAP_LIMIT") or "20")
# 热门榜单枚举页数：50 条/页，默认 12 页 = 每个榜 600 个模组
HOT_PAGES = int(os.environ.get("HOT_PAGES") or "12")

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
        items.append({
            "id": cid,
            "author": name[:32],
            "steamId": sid,
            "avatar": pick_avatar(chunk),
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts)) if ts else None,
            "tsText": "",
            "text": text[:1200],
        })
    return items


# ── 2026-12-18 头像与作者标记修复 ──────────────────────────────
# 以前 av = 所有 <img> 的最后一个，而留言块末尾那个 <img> 是「举报/国旗」小图标
# （public/images/skin_1/notification_icon_flag_light.png），真头像被顶掉。
# App 端从这份快照首屏渲染（jsDelivr 直连，不经过 Worker），错误头像 = 灰剪影。
ICON_RE = re.compile(r"notification_icon|avatar_frame|/public/images/|/placeholder|blank\.gif|x9x9\.gif|/economy/emoticon/", re.I)
AVA_RE = re.compile(r"avatars\.[a-z.]+\.steamstatic\.com/|/(?:economy/image|ugc)/|steamuserimages", re.I)

def pick_avatar(chunk):
    urls = re.findall(r'<img[^>]*src="([^"]+)"', chunk) + \
           re.findall(r'<img[^>]*srcset="([^"\s]+)', chunk)
    urls = [u.replace("\\/", "/") for u in urls]
    urls = [("https:" + u) if u.startswith("//") else u for u in urls]
    good = [u for u in urls if AVA_RE.search(u) and not ICON_RE.search(u)]
    if good:
        return good[0]
    ni = [u for u in urls if not ICON_RE.search(u)]
    return ni[-1] if ni else ""

_vanity_cache = {}
_vanity_lock = threading.Lock()

def resolve_profile(path):
    """steamcommunity.com/profiles/<sid> 或 /id/<vanity> 的 ?xml=1 一次拿 steamID64 + avatarFull。
    Actions（Azure IP）访问 Steam 稳定；结果全 run 缓存，同一用户只请求一次。"""
    with _vanity_lock:
        if path in _vanity_cache:
            return _vanity_cache[path]
    sid64, ava = "", ""
    try:
        code, body = get("https://steamcommunity.com/" + path.strip("/") + "/?xml=1", timeout=15)
        if code == 200:
            m = re.search(r"<steamID64>(\d{17})</steamID64>", body)
            if m:
                sid64 = m.group(1)
            a = re.search(r"<avatarFull><!\[CDATA\[(.*?)\]\]></avatarFull>", body)
            if a:
                ava = a.group(1)
    except Exception:
        pass
    with _vanity_lock:
        _vanity_cache[path] = (sid64, ava)
    time.sleep(0.2)
    return (sid64, ava)

def enrich(items, pid):
    """补 steamId64（自定义 URL 用户）/ 真头像 / isAuthor 标记。
    App 首屏直接吃这份快照：头像空 = 灰剪影，steamId 空 = 作者标记永远出不来。"""
    creator = ""
    try:
        _, body = get("https://cdn.jsdelivr.net/gh/MiaoNest/maozhan-local-updates@data/item/" + pid + ".json", timeout=15)
        creator = str(((json.loads(body).get("item") or {}).get("creatorSteamId")) or "")
    except Exception:
        pass
    for it in items:
        sid = str(it.get("steamId") or "")
        av = str(it.get("avatar") or "")
        bad_av = (not av) or bool(ICON_RE.search(av))
        if re.fullmatch(r"\d{17}", sid):
            if bad_av:
                _, a2 = resolve_profile("profiles/" + sid)
                if a2:
                    it["avatar"] = a2
        elif sid:
            # 自定义 URL 用户：快照里只有名字没有数字 ID，头像也常是空的。
            # 一次 /id/<name>/?xml=1 同时补 steamId64 和头像。
            s2, a2 = resolve_profile("id/" + sid)
            if s2:
                it["steamId"] = s2
                it["profileUrl"] = "https://steamcommunity.com/profiles/" + s2
            if a2:
                it["avatar"] = a2
        if creator and str(it.get("steamId") or "") == creator:
            it["isAuthor"] = True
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

    2026-12-18：改成以「本周热门 → 近三个月热门 → 其余榜 → 长尾」为序。
    快照只存前 20 条（前两页），目标是让用户不翻页时完全不碰 Worker/CF 配额，
    所以优先把用户最可能点开的高热模组铺满。"""
    week, hot90 = set(), set()
    stable = set()   # 去掉「最新」后的稳定三榜
    try:
        # 本周热门 + 近三个月热门：多翻几页，能覆盖多少覆盖多少
        for days, bucket in ((7, week), (90, hot90)):
            for p in range(1, HOT_PAGES + 1):
                try:
                    _, body = get(API + "/mods?appId=2868840&page=" + str(p) + "&pageSize=50&sort=popular&days=" + str(days), timeout=30)
                    items = json.loads(body).get("items") or []
                except Exception:
                    items = []
                if not items:
                    break
                for it in items:
                    pid = str(it.get("publishedFileId") or "")
                    if pid:
                        bucket.add(pid)
                time.sleep(0.1)
            print("hot days=" + str(days) + " → " + str(len(bucket)), flush=True)
        for sort, n in (("mostsubscribed", 100), ("updated", 100), ("newest", 100)):
            _, body = get(API + "/mods?appId=2868840&page=1&pageSize=" + str(n) +
                          "&sort=" + sort + "&days=-1", timeout=30)
            for it in (json.loads(body).get("items") or []):
                pid = str(it.get("publishedFileId") or "")
                if pid:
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
            tier = 0 if pid in week else (1 if pid in hot90 else (2 if pid in stable else 3))
        elif pid in week and age >= HOT_AGE_H:
            tier = 0
        elif pid in hot90 and age >= HOT_AGE_H * 2:
            tier = 1
        elif pid in stable and age >= MAX_AGE_H:
            tier = 2
        elif age >= MAX_AGE_H:
            tier = 4
        else:
            continue            # 还新鲜，本轮不管
        rows.append((tier, age if age is not None else 1e9, pid))
    rows.sort(key=lambda r: (r[0], -r[1]))   # 档位升序；档内越旧越靠前
    print("待刷: " + str(len(rows)) +
          "（0档本周热门 " + str(sum(1 for r in rows if r[0] == 0)) +
          "，1档三月热门 " + str(sum(1 for r in rows if r[0] == 1)) +
          "，2档稳定榜 " + str(sum(1 for r in rows if r[0] == 2)) +
          "，3档其它新模组 " + str(sum(1 for r in rows if r[0] == 3)) +
          "，4档长尾 " + str(sum(1 for r in rows if r[0] == 4)) + "）")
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
            items = parse_blocks(body)
            # 只保留前 20 条（App 每页 10 条 → 覆盖前两页）。
            # 首页通常就有 20 条；不足且还有更多页时补抓第 2 页，保证两页都够用。
            total = 0
            mt = re.search(r'_totalcount"[^>]*>(\d[\d,]*)<', body) or re.search(r'(\d[\d,]*)\s*条留言', body)
            if mt:
                total = int(mt.group(1).replace(",", ""))
            if len(items) < SNAP_LIMIT and total > len(items):
                try:
                    _, body2 = get("https://steamcommunity.com/sharedfiles/filedetails/comments/" + pid + "/?ctp=2", timeout=20)
                    extra = parse_blocks(body2)
                    known = set(x["id"] for x in items)
                    items += [x for x in extra if x["id"] not in known]
                except Exception:
                    pass
            items = items[:SNAP_LIMIT]
            items = enrich(items, pid)
            if items:
                with open(path, "w", encoding="utf-8") as f:
                    json.dump({"id": pid, "fetchedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                               "total": total or len(items), "items": items}, f, ensure_ascii=False)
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
