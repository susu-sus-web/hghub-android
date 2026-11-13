import asyncio
import json
import os
import re
import time
import urllib.parse
from collections import OrderedDict
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, web
from Crypto.Cipher import AES

DIST_DIR = Path(os.environ.get("HGHUB_DIST_DIR", Path(__file__).resolve().parent / "dist"))
PORT = int(os.environ.get("PORT", "8765"))

FIXED_LINES = [
    ("固定线路 1", "https://huangguoai.com"),
    ("固定线路 2", "https://huangguoai.ai"),
]
PUBLISH_PAGE = "https://huangguoai.pages.dev/"
IMG_KEY = b"f5d965df75336270"
IMG_IV = b"97b60394abc2fbe1"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

SHIM_SCRIPT = """<script>
window.__HG_WEB_PROXY__ = true;
if (!window.__TAURI_INTERNALS__) {
  var _cbId = 1;
  var _cbs = {};
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" }
    },
    transformCallback: function(cb) {
      var id = _cbId++;
      _cbs[id] = cb;
      return id;
    },
    unregisterCallback: function(id) {
      delete _cbs[id];
    },
    convertFileSrc: function(p) { return p; },
    invoke: function(cmd, args) {
      if (cmd && cmd.indexOf("plugin:") === 0) {
        if (cmd === "plugin:event|listen") return Promise.resolve(0);
        if (cmd === "plugin:event|unlisten") return Promise.resolve();
        if (cmd === "plugin:window|is_maximized") return Promise.resolve(false);
        if (cmd === "plugin:window|is_fullscreen") return Promise.resolve(false);
        return Promise.resolve(null);
      }
      return fetch("/_tauri/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd: cmd, args: args || {} })
      }).then(function(r) { return r.json(); }).then(function(d) {
        if (d && typeof d === "object" && "__err" in d) throw d.__err;
        return d;
      });
    }
  };
}
</script>"""


class BoundedCache:
    def __init__(self, max_items):
        self.max_items = max_items
        self.data = OrderedDict()

    def get(self, key):
        val = self.data.get(key)
        if val is not None:
            self.data.move_to_end(key)
        return val

    def put(self, key, val):
        self.data[key] = val
        self.data.move_to_end(key)
        while len(self.data) > self.max_items:
            self.data.popitem(last=False)

    def clear(self):
        self.data.clear()


STATE = {
    "base": FIXED_LINES[0][1],
    "strict_security": True,
    "tokens": {},
    "users": {},
}

IMG_CACHE = BoundedCache(240)
PL_CACHE = BoundedCache(60)
SEG_CACHE = BoundedCache(48)
HTTP_SESSION = None


async def get_session():
    global HTTP_SESSION
    if HTTP_SESSION is None or HTTP_SESSION.closed:
        HTTP_SESSION = ClientSession(timeout=ClientTimeout(total=25, connect=10))
    return HTTP_SESSION


def aes_cbc_decrypt(data):
    if not data or len(data) % 16 != 0:
        return None
    cipher = AES.new(IMG_KEY, AES.MODE_CBC, IMG_IV)
    out = cipher.decrypt(data)
    pad = out[-1]
    if 0 < pad <= 16 and len(out) >= pad and all(b == pad for b in out[-pad:]):
        out = out[:-pad]
    return out


def detect_image_mime(buf):
    if len(buf) < 12:
        return None
    if buf[0] == 0xFF and buf[1] == 0xD8:
        return "image/jpeg"
    if buf.startswith(b"\x89PNG"):
        return "image/png"
    if buf.startswith(b"GIF8"):
        return "image/gif"
    if buf.startswith(b"RIFF") and buf[8:12] == b"WEBP":
        return "image/webp"
    return None


def absolutize(base, target):
    if target.startswith("http://") or target.startswith("https://"):
        return target
    return urllib.parse.urljoin(base, target)


def split_hls_attrs(line):
    if ":" not in line:
        return None
    tag, rest = line.split(":", 1)
    attrs = []
    quoted = False
    start = 0
    for i, ch in enumerate(rest):
        if ch == '"':
            quoted = not quoted
        elif ch == "," and not quoted:
            attrs.append(rest[start:i])
            start = i + 1
    attrs.append(rest[start:])
    return tag, attrs


def rewrite_uri_attr(base_url, line, prefix):
    parsed = split_hls_attrs(line)
    if not parsed:
        return line
    tag, attrs = parsed
    mapped = []
    for attr in attrs:
        if "=" in attr:
            k, v = attr.split("=", 1)
            if k.strip() == "URI":
                val = v.strip()
                if val.startswith('"') and val.endswith('"'):
                    raw_uri = val[1:-1]
                    abs_uri = absolutize(base_url, raw_uri)
                    enc_u = urllib.parse.quote(abs_uri, safe="")
                    mapped.append(f'{k}="{prefix}/seg?u={enc_u}"')
                    continue
        mapped.append(attr)
    return f"{tag}:{','.join(mapped)}"


def rewrite_playlist(base_url, text, prefix):
    out = []
    for raw in text.lstrip("\ufeff").splitlines():
        line = raw.rstrip()
        if not line:
            out.append("")
            continue
        if line.startswith("#"):
            if line.startswith("#EXT-X-CONTENT-STEERING:"):
                continue
            if line.startswith("#EXT-X-DATERANGE:"):
                parsed = split_hls_attrs(line)
                if parsed:
                    tag, attrs = parsed
                    safe = [
                        a for a in attrs
                        if "URI" not in a.split("=", 1)[0].strip().upper()
                        and a.split("=", 1)[0].strip().upper() != "X-ASSET-LIST"
                    ]
                    out.append(f"{tag}:{','.join(safe)}")
                continue
            if 'URI="' in line:
                out.append(rewrite_uri_attr(base_url, line, prefix))
            else:
                out.append(line)
        else:
            abs_u = absolutize(base_url, line)
            enc_u = urllib.parse.quote(abs_u, safe="")
            out.append(f"{prefix}/seg?u={enc_u}")
    return "\n".join(out) + "\n"


async def fetch_bytes(url):
    session = await get_session()
    headers = {
        "User-Agent": UA,
        "Referer": f"{STATE['base']}/",
        "Origin": STATE["base"],
    }
    async with session.get(url, headers=headers, allow_redirects=True) as resp:
        if resp.status >= 400:
            raise RuntimeError(f"HTTP {resp.status}")
        ctype = resp.headers.get("Content-Type")
        data = await resp.read()
        return ctype, data


async def api_request(method, path, body=None):
    session = await get_session()
    base = STATE["base"].rstrip("/")
    url = f"{base}{path}"
    headers = {
        "User-Agent": UA,
        "Accept": "application/json",
        "Referer": f"{base}/",
        "Origin": base,
    }
    token = STATE["tokens"].get(base)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    kwargs = {"headers": headers, "allow_redirects": (method == "GET")}
    if body is not None:
        kwargs["json"] = body
    async with session.request(method, url, **kwargs) as resp:
        text = await resp.text()
        if resp.status >= 400:
            try:
                j = json.loads(text)
                msg = j.get("msg") or j.get("message") or ""
            except Exception:
                msg = ""
            raise RuntimeError(f"HTTP {resp.status} {msg}".strip())
        data = json.loads(text)
        if isinstance(data, dict) and data.get("status") == 0 and data.get("msg"):
            raise RuntimeError(str(data["msg"]))
        if isinstance(data, dict) and "data" in data and len(data) <= 5 and ("status" in data or "req_time" in data):
            return data["data"]
        return data


def normalize_play_info(info):
    if not isinstance(info, dict):
        return info
    streams = info.get("streams")
    if isinstance(streams, dict):
        main = streams.get("main")
        hevc = streams.get("hevc")
        if main and not info.get("video_url"):
            info["video_url"] = main
        if hevc and not info.get("video_url_hevc"):
            info["video_url_hevc"] = hevc
    return info


def extract_js_array(js_text, var_name):
    m = re.search(rf"{re.escape(var_name)}\s*=\s*\[([^\]]*)\]", js_text)
    if not m:
        return []
    return re.findall(r"['\"]([^'\"]+)['\"]", m.group(1))


async def handle_cmd(cmd, args):
    base = STATE["base"]
    if cmd == "app_boot":
        return {
            "user": STATE["users"].get(base),
            "logged_in": bool(STATE["tokens"].get(base)),
            "base": base,
            "strict_security": STATE["strict_security"],
            "cli_relaxed": False,
        }
    if cmd == "security_set":
        STATE["strict_security"] = bool(args.get("strict", True))
        return STATE["strict_security"]
    if cmd in ("debug_log", "set_orientation", "open_url"):
        return None
    if cmd == "playback_log_status":
        return {"enabled": False, "path": "", "bytes": 0}
    if cmd == "playback_log_set":
        return {"enabled": False, "path": "", "bytes": 0}
    if cmd in ("playback_log_write", "playback_log_read"):
        return ""
    if cmd == "cache_clear":
        IMG_CACHE.clear()
        PL_CACHE.clear()
        SEG_CACHE.clear()
        return None
    if cmd == "net_diag":
        return {"mode": "colab-web", "base": base}
    if cmd == "check_update":
        return {"current": "1.2.3-colab", "latest": "1.2.3-colab", "has_update": False, "url": ""}
    if cmd == "line_state":
        return {
            "base": base,
            "default": FIXED_LINES[0][1],
            "fixed": [{"name": n, "url": u} for n, u in FIXED_LINES],
        }
    if cmd == "line_set":
        u = str(args.get("url", "")).strip().rstrip("/")
        if not u.startswith("https://"):
            raise RuntimeError("线路地址必须以 https:// 开头")
        STATE["base"] = u
        return u
    if cmd == "line_mirrors":
        session = await get_session()
        async with session.get(PUBLISH_PAGE, headers={"User-Agent": UA}) as r1:
            html = await r1.text()
        m = re.search(r'<script[^>]+src=["\']([^"\']+)["\']', html)
        js_rel = m.group(1) if m else "publish.js"
        js_url = urllib.parse.urljoin(PUBLISH_PAGE, js_rel)
        async with session.get(js_url, headers={"User-Agent": UA}) as r2:
            js = await r2.text()
        domains = extract_js_array(js, "var urls")
        subs = extract_js_array(js, "var subdomains")
        items = []
        seen = set()
        for d in domains:
            d = d.strip().rstrip("/")
            if not d:
                continue
            hosts = [f"{s}.{d}" for s in subs] if subs else [d]
            for h in hosts:
                if h in seen:
                    continue
                seen.add(h)
                items.append({"url": f"https://{h}", "host": h})
                if len(items) >= 60:
                    break
            if len(items) >= 60:
                break
        return {"source": PUBLISH_PAGE, "script": js_url, "items": items}
    if cmd == "line_probe":
        urls = args.get("urls") or []
        session = await get_session()

        async def probe_one(u):
            t0 = time.monotonic()
            try:
                async with session.get(
                    f"{str(u).rstrip('/')}/api/videos/feed?page=1&size=1",
                    headers={"User-Agent": UA},
                    timeout=ClientTimeout(total=8),
                ) as resp:
                    ms = int((time.monotonic() - t0) * 1000)
                    return {"url": u, "ok": resp.status < 400, "status": resp.status, "ms": ms}
            except Exception as e:
                ms = int((time.monotonic() - t0) * 1000)
                return {"url": u, "ok": False, "ms": ms, "error": str(e)}

        return await asyncio.gather(*(probe_one(u) for u in urls))
    if cmd == "api_login":
        res = await api_request("POST", "/api/account/loginByPassword", {
            "username": args.get("username", ""),
            "password": args.get("password", ""),
        })
        if isinstance(res, dict) and res.get("token"):
            STATE["tokens"][base] = res["token"]
            STATE["users"][base] = res.get("user")
        return {"user": res.get("user") if isinstance(res, dict) else res}
    if cmd == "api_register":
        res = await api_request("POST", "/api/account/registerByPassword", {
            "username": args.get("username", ""),
            "password": args.get("password", ""),
            "email": args.get("email", ""),
        })
        if isinstance(res, dict) and res.get("token"):
            STATE["tokens"][base] = res["token"]
            STATE["users"][base] = res.get("user")
        return {"user": res.get("user") if isinstance(res, dict) else res}
    if cmd == "api_logout":
        STATE["tokens"].pop(base, None)
        STATE["users"].pop(base, None)
        return {"ok": True}
    if cmd == "api_me":
        u = await api_request("GET", "/api/account/me")
        STATE["users"][base] = u
        return u
    if cmd == "api_feed":
        return await api_request("GET", f"/api/videos/feed?page={args.get('page', 1)}&size={args.get('size', 20)}")
    if cmd == "api_category":
        cate = urllib.parse.quote(str(args.get("cate", "")), safe="")
        return await api_request("GET", f"/api/videos/category/{cate}?page={args.get('page', 1)}&size={args.get('size', 20)}")
    if cmd == "api_rank":
        kind = args.get("kind", "hot")
        if kind not in ("hot", "recommend", "potential"):
            kind = "hot"
        return await api_request("GET", f"/api/ranks/{kind}")
    if cmd == "api_search":
        q = urllib.parse.quote(str(args.get("q", "")), safe="")
        return await api_request("GET", f"/api/videos/search?q={q}&page={args.get('page', 1)}&size={args.get('size', 20)}")
    if cmd == "api_posts":
        return await api_request("GET", f"/api/posts?page={args.get('page', 1)}&size={args.get('size', 20)}")
    if cmd == "api_post":
        return await api_request("GET", f"/api/posts/{args.get('id')}")
    if cmd == "api_video":
        return await api_request("GET", f"/api/videos/{args.get('id')}")
    if cmd == "api_play":
        vid = args.get("id")
        ep = args.get("ep", 1)
        try:
            info = normalize_play_info(await api_request("POST", f"/api/videos/{vid}/episodes/{ep}/playback", {}))
            if isinstance(info, dict) and info.get("video_url"):
                return info
        except Exception:
            info = None
        legacy = normalize_play_info(await api_request("GET", f"/api/videos/{vid}/play?ep={ep}&page_texts=0"))
        return legacy
    if cmd == "api_comments":
        return await api_request("GET", f"/api/videos/{args.get('id')}/comments?ep={args.get('ep', 1)}&page={args.get('page', 1)}&size={args.get('size', 20)}")
    if cmd == "api_comment_send":
        body = {"ep": args.get("ep", 1), "content": args.get("text", "")}
        if args.get("replyId") is not None:
            body["reply_id"] = args["replyId"]
        return await api_request("POST", f"/api/videos/{args.get('id')}/comments", body)
    if cmd == "api_post_comments":
        return await api_request("GET", f"/api/posts/{args.get('id')}/comments?page={args.get('page', 1)}&size={args.get('size', 20)}")
    if cmd == "api_like":
        m = "POST" if args.get("on") else "DELETE"
        return await api_request(m, f"/api/videos/{args.get('id')}/like?ep={args.get('ep', 1)}")
    if cmd == "api_collect":
        m = "POST" if args.get("on") else "DELETE"
        return await api_request(m, f"/api/videos/{args.get('id')}/collect")
    if cmd == "api_follow":
        m = "POST" if args.get("on") else "DELETE"
        return await api_request(m, f"/api/authors/{args.get('uid')}/follow")
    if cmd == "api_post_like":
        m = "POST" if args.get("on") else "DELETE"
        return await api_request(m, f"/api/posts/{args.get('id')}/like")
    if cmd == "api_post_collect":
        m = "POST" if args.get("on") else "DELETE"
        return await api_request(m, f"/api/posts/{args.get('id')}/collect")
    raise RuntimeError(f"未知命令: {cmd}")


async def route_invoke(request):
    try:
        payload = await request.json()
        cmd = payload.get("cmd", "")
        args = payload.get("args") or {}
        res = await handle_cmd(cmd, args)
        return web.json_response(res)
    except Exception as e:
        return web.json_response({"__err": str(e)}, status=400)


def media_headers(ctype):
    return {
        "Content-Type": ctype,
        "Accept-Ranges": "bytes",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=3600",
    }


async def route_media(request):
    kind = request.match_info["kind"]
    target = request.query.get("u", "")
    if not target:
        return web.Response(status=400, text="missing u")
    prefix = "/_hg"
    try:
        if kind == "img":
            hit = IMG_CACHE.get(target)
            if hit:
                return web.Response(body=hit[1], headers=media_headers(hit[0]))
            ctype, raw = await fetch_bytes(target)
            mime = detect_image_mime(raw)
            if mime:
                IMG_CACHE.put(target, (mime, raw))
                return web.Response(body=raw, headers=media_headers(mime))
            dec = aes_cbc_decrypt(raw)
            if dec:
                dec_mime = detect_image_mime(dec)
                if dec_mime:
                    IMG_CACHE.put(target, (dec_mime, dec))
                    return web.Response(body=dec, headers=media_headers(dec_mime))
            fallback = ctype or "application/octet-stream"
            return web.Response(body=raw, headers=media_headers(fallback))

        if kind == "hls":
            hit = PL_CACHE.get(target)
            if hit:
                return web.Response(text=hit, headers=media_headers("application/vnd.apple.mpegurl"))
            _, raw = await fetch_bytes(target)
            text = raw.decode("utf-8", errors="replace").lstrip("\ufeff")
            if not text.startswith("#EXTM3U"):
                return web.Response(status=502, text="not m3u8")
            rewritten = rewrite_playlist(target, text, prefix)
            PL_CACHE.put(target, rewritten)
            return web.Response(text=rewritten, headers=media_headers("application/vnd.apple.mpegurl"))

        if kind == "seg":
            hit = SEG_CACHE.get(target)
            if hit:
                ctype, raw = hit
            else:
                ctype, raw = await fetch_bytes(target)
                if len(raw) <= 4 * 1024 * 1024:
                    SEG_CACHE.put(target, (ctype, raw))
            is_pl = (ctype and "mpegurl" in ctype.lower()) or raw.startswith(b"#EXTM3U") or raw.startswith(b"\xef\xbb\xbf#EXTM3U")
            if is_pl:
                text = raw.decode("utf-8", errors="replace").lstrip("\ufeff")
                rewritten = rewrite_playlist(target, text, prefix)
                return web.Response(text=rewritten, headers=media_headers("application/vnd.apple.mpegurl"))
            if not ctype:
                low = target.split("?", 1)[0].lower()
                if low.endswith(".ts"):
                    ctype = "video/mp2t"
                elif low.endswith(".mp4") or low.endswith(".m4s"):
                    ctype = "video/mp4"
                else:
                    ctype = "application/octet-stream"
            return web.Response(body=raw, headers=media_headers(ctype))

        return web.Response(status=404, text="not found")
    except Exception as e:
        return web.Response(status=502, text=str(e))


async def route_index(request):
    index_file = DIST_DIR / "index.html"
    if not index_file.exists():
        return web.Response(status=500, text="dist/index.html missing")
    html = index_file.read_text(encoding="utf-8")
    if "__HG_WEB_PROXY__" not in html:
        html = html.replace("<head>", f"<head>\n{SHIM_SCRIPT}", 1)
    return web.Response(text=html, content_type="text/html", charset="utf-8")


async def on_cleanup(app):
    global HTTP_SESSION
    if HTTP_SESSION and not HTTP_SESSION.closed:
        await HTTP_SESSION.close()


def create_app():
    app = web.Application()
    app.on_cleanup.append(on_cleanup)
    app.router.add_post("/_tauri/invoke", route_invoke)
    app.router.add_get("/_hg/{kind}", route_media)
    app.router.add_get("/", route_index)
    if DIST_DIR.exists():
        app.router.add_static("/", DIST_DIR, show_index=False)
    return app


if __name__ == "__main__":
    web.run_app(create_app(), host="127.0.0.1", port=PORT)
