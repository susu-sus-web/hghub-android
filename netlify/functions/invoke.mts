import type { Config, Context } from "@netlify/functions";
import {
  DEFAULT_BASE,
  FIXED_LINES,
  PUBLISH_PAGE,
  UA,
  edgeRequest,
  extractJsArray,
  normalizeBase,
  normalizePlayInfo,
  openMediaStore,
  validateRemoteUrl,
} from "../lib/upstream.mts";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 30;

function readUserCookie(raw?: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
}

function setSessionCookies(context: Context, token: string, user: unknown) {
  context.cookies.set({
    name: "hg_token",
    value: token,
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    maxAge: COOKIE_MAX_AGE,
  });
  context.cookies.set({
    name: "hg_user",
    value: encodeURIComponent(JSON.stringify(user ?? null)),
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    maxAge: COOKIE_MAX_AGE,
  });
}

function clearSessionCookies(context: Context) {
  context.cookies.delete({ name: "hg_token", path: "/" });
  context.cookies.delete({ name: "hg_user", path: "/" });
}

async function handleCmd(
  cmd: string,
  args: Record<string, unknown>,
  context: Context,
): Promise<unknown> {
  const base = normalizeBase(context.cookies.get("hg_base"));
  const strictSecurity = context.cookies.get("hg_strict") !== "0";
  const token = context.cookies.get("hg_token") || null;
  const cachedUser = readUserCookie(context.cookies.get("hg_user"));

  const get = (path: string) => edgeRequest(base, "GET", path, undefined, token, strictSecurity);
  const post = (path: string, body?: unknown) =>
    edgeRequest(base, "POST", path, body, token, strictSecurity);
  const authed = (method: string, path: string, body?: unknown) => {
    if (!token) throw new Error("请先登录");
    return edgeRequest(base, method, path, body, token, strictSecurity);
  };

  switch (cmd) {
    case "app_boot":
      return {
        user: token ? cachedUser : null,
        logged_in: Boolean(token),
        base,
        strict_security: strictSecurity,
        cli_relaxed: false,
      };

    case "security_set": {
      const next = Boolean(args.strict ?? true);
      context.cookies.set({
        name: "hg_strict",
        value: next ? "1" : "0",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
        maxAge: COOKIE_MAX_AGE,
      });
      return next;
    }

    case "debug_log":
    case "set_orientation":
    case "open_url":
      return null;

    case "playback_log_status":
    case "playback_log_set":
      return { enabled: false, path: "", bytes: 0 };

    case "playback_log_write":
    case "playback_log_read":
      return "";

    case "cache_clear": {
      const store = openMediaStore();
      if (store) {
        try {
          await store.deleteAll();
        } catch {
          return null;
        }
      }
      return null;
    }

    case "net_diag":
      return {
        mode: "netlify-web",
        base,
        region: context.server?.region ?? "edge",
      };

    case "check_update":
      return {
        current: "1.2.3",
        latest: "1.2.3",
        has_update: false,
        url: "",
      };

    case "line_state":
      return {
        base,
        default: DEFAULT_BASE,
        fixed: FIXED_LINES.map(([name, url]) => ({ name, url })),
      };

    case "line_set": {
      const rawUrl = String(args.url ?? "").trim();
      const parsed = validateRemoteUrl(rawUrl, true);
      if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
        throw new Error("线路地址无效（需要纯 HTTPS 站点地址）");
      }
      const next = parsed.origin;
      if (next !== base) {
        clearSessionCookies(context);
      }
      context.cookies.set({
        name: "hg_base",
        value: next,
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
        maxAge: COOKIE_MAX_AGE,
      });
      return next;
    }

    case "line_mirrors": {
      const r1 = await fetch(PUBLISH_PAGE, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(12000),
      });
      if (!r1.ok) throw new Error(`HTTP ${r1.status}`);
      const html = await r1.text();
      const m = /<script[^>]+src=["']([^"']+\.js[^"']*)["']/i.exec(html);
      const jsUrl = new URL(m?.[1] || "publish.js", PUBLISH_PAGE).toString();
      const r2 = await fetch(jsUrl, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(12000),
      });
      if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
      const js = await r2.text();
      const domains = extractJsArray(js, "var urls");
      const subs = extractJsArray(js, "var subdomains");
      if (domains.length === 0) {
        throw new Error("地址发布页格式有变化：没找到镜像域名");
      }
      const items: Array<{ url: string; host: string }> = [];
      const seen = new Set<string>();
      outer: for (const rawDomain of domains) {
        const d = rawDomain.replace(/\/+$/, "").trim();
        if (!d) continue;
        const hosts = subs.length > 0 ? subs.map((s) => `${s}.${d}`) : [d];
        for (const host of hosts) {
          if (seen.has(host)) continue;
          seen.add(host);
          items.push({ url: `https://${host}`, host });
          if (items.length >= 60) break outer;
        }
      }
      return { source: PUBLISH_PAGE, script: jsUrl, items };
    }

    case "line_probe": {
      const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
      const probeOne = async (u: string) => {
        const t0 = Date.now();
        try {
          const target = validateRemoteUrl(u, true);
          const resp = await fetch(`${target.origin}/`, {
            headers: {
              "User-Agent": UA,
              Accept: "text/html,application/xhtml+xml",
            },
            signal: AbortSignal.timeout(8000),
          });
          return {
            url: u,
            ok: resp.status < 400,
            status: resp.status,
            ms: Date.now() - t0,
          };
        } catch (err) {
          return {
            url: u,
            ok: false,
            ms: Date.now() - t0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };
      const out = [];
      for (let i = 0; i < urls.length; i += 6) {
        const batch = await Promise.all(urls.slice(i, i + 6).map(probeOne));
        out.push(...batch);
      }
      return out;
    }

    case "api_login": {
      const data = (await edgeRequest(
        base,
        "POST",
        "/api/account/loginByPassword",
        {
          username: String(args.username ?? ""),
          password: String(args.password ?? ""),
        },
        null,
        strictSecurity,
      )) as Record<string, unknown> | null;
      const tok = typeof data?.token === "string" ? data.token : "";
      if (!tok) throw new Error("登录返回缺少 token");
      const user = data?.user ?? null;
      setSessionCookies(context, tok, user);
      return { user };
    }

    case "api_register": {
      const password = String(args.password ?? "");
      const body: Record<string, unknown> = {
        username: String(args.username ?? ""),
        password,
        confirm_password: password,
      };
      const email = String(args.email ?? "").trim();
      if (email) body.email = email;
      const data = (await edgeRequest(
        base,
        "POST",
        "/api/account/registerByPassword",
        body,
        null,
        strictSecurity,
      )) as Record<string, unknown> | null;
      const tok = typeof data?.token === "string" ? data.token : "";
      if (!tok) throw new Error("注册返回缺少 token");
      const user = data?.user ?? null;
      setSessionCookies(context, tok, user);
      return { user };
    }

    case "api_logout": {
      if (token) {
        try {
          await edgeRequest(base, "POST", "/api/account/logout", undefined, token, strictSecurity);
        } catch {
          clearSessionCookies(context);
        }
      }
      clearSessionCookies(context);
      return { ok: true };
    }

    case "api_me": {
      const me = await get("/api/account/me");
      if (token) {
        setSessionCookies(context, token, me);
      }
      return me;
    }

    case "api_feed":
      return await get(`/api/videos?page=${Number(args.page) || 1}&size=${Number(args.size) || 20}`);

    case "api_category": {
      const cate = encodeURIComponent(String(args.cate ?? ""));
      return await get(
        `/api/videos/category/${cate}?page=${Number(args.page) || 1}&size=${Number(args.size) || 20}`,
      );
    }

    case "api_rank": {
      const kind =
        args.kind === "recommend" || args.kind === "potential" ? args.kind : "hot";
      return await get(`/api/ranks/${kind}`);
    }

    case "api_search": {
      const params = new URLSearchParams({
        q: String(args.q ?? ""),
        page: String(Number(args.page) || 1),
        size: String(Number(args.size) || 20),
      });
      return await get(`/api/search?${params.toString()}`);
    }

    case "api_posts":
      return await get(`/api/posts?page=${Number(args.page) || 1}&size=${Number(args.size) || 20}`);

    case "api_post":
      return await get(`/api/posts/${Number(args.id)}`);

    case "api_video":
      return await get(`/api/videos/${Number(args.id)}`);

    case "api_play": {
      const id = Number(args.id);
      const ep = Number(args.ep) || 1;
      let primaryErr: unknown = null;
      let primaryInfo: Record<string, unknown> | null = null;
      try {
        primaryInfo = normalizePlayInfo(
          (await post(`/api/videos/${id}/episodes/${ep}/playback`, {})) as Record<string, unknown>,
        );
        if (primaryInfo && typeof primaryInfo.video_url === "string" && primaryInfo.video_url) {
          return primaryInfo;
        }
      } catch (err) {
        primaryErr = err;
      }
      try {
        const legacy = normalizePlayInfo(
          (await get(`/api/videos/${id}/play?ep=${ep}&page_texts=0`)) as Record<string, unknown>,
        );
        if ((legacy && typeof legacy.video_url === "string" && legacy.video_url) || primaryErr) {
          return legacy;
        }
        return primaryInfo;
      } catch {
        if (primaryErr) {
          throw primaryErr;
        }
        return primaryInfo;
      }
    }

    case "api_comments":
      return await get(
        `/api/videos/${Number(args.id)}/comments?ep=${Number(args.ep) || 1}&page=${Number(args.page) || 1}&size=${Number(args.size) || 20}`,
      );

    case "api_comment_send": {
      const id = Number(args.id);
      const ep = Number(args.ep) || 1;
      const body: Record<string, unknown> = { text: String(args.text ?? "") };
      const replyId = Number(args.replyId ?? args.reply_id ?? 0);
      let path = `/api/videos/${id}/comments?ep=${ep}`;
      if (replyId > 0) {
        body.reply_id = replyId;
        path = `/api/videos/${id}/comments`;
      }
      return await authed("POST", path, body);
    }

    case "api_post_comments":
      return await get(
        `/api/posts/${Number(args.id)}/comments?page=${Number(args.page) || 1}&size=${Number(args.size) || 20}`,
      );

    case "api_like":
      return await authed(
        args.on ? "POST" : "DELETE",
        `/api/videos/${Number(args.id)}/like?ep=${Number(args.ep) || 1}`,
      );

    case "api_collect":
      return await authed(
        args.on ? "POST" : "DELETE",
        `/api/videos/${Number(args.id)}/collect`,
      );

    case "api_follow":
      return await authed(
        args.on ? "POST" : "DELETE",
        `/api/users/${Number(args.uid)}/follow`,
      );

    case "api_post_like":
      return await authed(
        args.on ? "POST" : "DELETE",
        `/api/posts/${Number(args.id)}/like`,
      );

    case "api_post_collect":
      return await authed(
        args.on ? "POST" : "DELETE",
        `/api/posts/${Number(args.id)}/collect`,
      );

    default:
      throw new Error(`未知命令: ${cmd}`);
  }
}

export default async (req: Request, context: Context) => {
  try {
    const payload = (await req.json()) as { cmd?: string; args?: Record<string, unknown> };
    const cmd = String(payload?.cmd ?? "");
    const args = payload?.args && typeof payload.args === "object" ? payload.args : {};
    const result = await handleCmd(cmd, args, context);
    return Response.json(result ?? null, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { __err: message },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
};

export const config: Config = {
  path: "/_tauri/invoke",
  method: "POST",
};
