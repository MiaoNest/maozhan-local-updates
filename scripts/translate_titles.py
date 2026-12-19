# -*- coding: utf-8 -*-
"""给标题表里「不含中文」的模组补机器翻译，写进 KV 的 tr:t:<前缀> 叠加层。

为什么单独一层：大表 up:t:* 由 build_titlemap.js 每轮整体覆盖，
直接往里塞翻译会被冲掉。Worker 的 upShard() 会把 tr:t:* 合并在大表之上。

为什么不直连 Cloudflare：Actions 里没有可用的 KV 凭证（两个 token 都 401）。
改成走 Worker 的三个中转端点（Worker 自带 KV 绑定）：
  GET  /api/workshop/_trshard?pref=XXX   读大表分片
  GET  /api/workshop/_trget?pref=XXX     读已有叠加层
  POST /api/workshop/_trput              写入叠加层（要 x-spire-key）

环境变量：
  SPIRE_BASE   默认 https://spire-api-v1.maokk.top
  SPIRE_PUSH_KEY  Worker 的 _trput 写权限
  LIMIT        本次最多翻多少个（默认 150）
  PREFS        只跑这些前缀，逗号分隔（默认 373-385）
"""
import json, os, re, sys, time, urllib.request, urllib.error, urllib.parse

BASE = (os.environ.get("SPIRE_BASE") or "https://spire-api-v1.maokk.top").rstrip("/")
PUSH = os.environ.get("SPIRE_PUSH_KEY") or "spire-cdn-push-7f3a9c21"
LIMIT = int(os.environ.get("LIMIT") or "150")
# 默认按「新 ID 优先」倒序处理（385 → 373）。
# 原因：榜单上显示的是较新发布的模组（382~385 段），按 373 正序翻的话
# 前几轮全花在老模组上，用户能看到的那些一个都没轮到（实测翻了 300 条榜单中文率零变化）。
PREFS = [p.strip() for p in (os.environ.get("PREFS") or ",".join(str(x) for x in range(385, 372, -1))).split(",") if p.strip()]

CJK = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")
def log(*a): print(*a, flush=True)

BILIBILI_API = "https://index-translate.bilibili.com/v1/chat/completions"
BILIBILI_MODEL = "Index-Translate-35B-A3B"
SPLIT_MARKER = "<<<SPLIT>>>"

def http(url, data=None, headers=None, timeout=60):
    h = {"user-agent": "stsmod-title-translate/1.0"}
    if headers: h.update(headers)
    body = None
    if data is not None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        h["content-type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=h, method="POST" if body else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read().decode("utf-8", "replace")

def get_json(url):
    code, body = http(url)
    return json.loads(body) if code == 200 else None

def translate_bilibili(texts):
    """主线路：Bilibili Index-Translate（从 GitHub Actions 直连）。
    单条直接翻译；多条用分隔符拼接后一次翻译。"""
    is_multi = len(texts) > 1
    content = (
        "将以下每一段文本翻译为简体中文，直接输出翻译结果，不要解释。段落之间用 "
        + SPLIT_MARKER + " 分隔，输出时也用同样的分隔符分隔，不要添加额外内容。\n\n"
        + ("\n" + SPLIT_MARKER + "\n").join(texts)
    ) if is_multi else (
        "将以下文本翻译为简体中文，直接输出翻译结果，不要进行任何解释。\n\n" + texts[0]
    )
    try:
        code, body = http(BILIBILI_API,
                          data={"model": BILIBILI_MODEL, "messages": [{"role": "user", "content": content}]},
                          headers={"user-agent": "Index-Translate-Client/1.0"})
        if code != 200:
            return None
        j = json.loads(body)
        result = j.get("choices", [{}])[0].get("message", {}).get("content", "")
        if not result:
            return None
        if not is_multi:
            return [result.strip()]
        parts = [s.strip() for s in result.split(SPLIT_MARKER)]
        if len(parts) >= len(texts):
            return parts[:len(texts)]
        lines = [s.strip() for s in result.split("\n") if s.strip()]
        if len(lines) >= len(texts):
            return lines[:len(texts)]
        return None
    except Exception:
        return None

def translate_worker(texts):
    """备用线路：Worker 的 /translate（Edge 翻译）"""
    code, body = http(BASE + "/api/workshop/translate?to=zh-Hans", data=texts)
    if code != 200: return None
    j = json.loads(body)
    arr = j.get("texts") if isinstance(j, dict) else j
    if not isinstance(arr, list) or not arr: return None
    return arr[:len(texts)]

def translate(texts):
    """主线路 Bilibili，失败回退 Worker Edge。"""
    out = translate_bilibili(texts)
    if out:
        return out
    return translate_worker(texts)

def main():
    total_done = 0
    for pref in PREFS:
        if total_done >= LIMIT: break
        try:
            sh = get_json(BASE + "/api/workshop/_trshard?pref=" + pref)
        except Exception as e:
            log("  shard " + pref + " 失败: " + str(e)[:60]); continue
        if not sh or not sh.get("n"):
            log("  shard " + pref + " 空"); continue
        ent = sh.get("shard") or {}
        todo = {mid: str((v or [""])[0] or "") for mid, v in ent.items()
                if not CJK.search(str((v or [""])[0] or ""))}
        if not todo:
            log("  " + pref + " 已全部含中文"); continue
        # 已有叠加层跳过
        try:
            cur = get_json(BASE + "/api/workshop/_trget?pref=" + pref) or {}
            have = cur.get("overlay") or {}
        except Exception:
            have = {}
        todo = {k: v for k, v in todo.items() if k not in have}
        log("  " + pref + " 分片 " + str(sh["n"]) + " 条，待翻 " + str(len(todo)))
        if not todo: continue

        items = list(todo.items())
        room = LIMIT - total_done
        items = items[:room]
        payload = {}
        for i in range(0, len(items), 10):
            batch = items[i:i+10]
            titles = [t for _, t in batch]
            try:
                arr = translate(titles)
                if not arr:
                    log("    批次返回异常，跳过"); time.sleep(2); continue
                for (mid, orig), zh in zip(batch, arr):
                    zh = str(zh or "").strip()
                    # 翻译结果本身是中文才计数；但如果翻译后还是英文（像 Mplib 2.0
                    # 这类专有名词），也要写进叠加层，否则每轮都会重新翻一遍，
                    # 白白消耗额度。写进去的值与原标题相同，对展示无影响。
                    if zh and CJK.search(zh):
                        payload[mid] = [zh, ""]
                    elif zh:
                        payload[mid] = [zh, ""]   # 已尝试标记，内容不变
                log("    批次 " + str(i//10+1) + " OK → 累计 " + str(len(payload)))
            except Exception as e:
                log("    翻译失败: " + str(e)[:80])
            time.sleep(0.8)
        if payload:
            try:
                code, body = http(BASE + "/api/workshop/_trput",
                                  data={"pref": pref, "items": payload},
                                  headers={"x-spire-key": PUSH})
                log("  写入 tr:t:" + pref + " → " + body[:100])
                total_done += len(payload)
            except Exception as e:
                log("  写入失败: " + str(e)[:80])
        time.sleep(0.5)
    log("完成，本次新翻 " + str(total_done) + " 条")
    return 0

if __name__ == "__main__":
    sys.exit(main())
