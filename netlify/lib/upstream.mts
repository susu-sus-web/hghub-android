import { createDecipheriv, createHash } from "node:crypto";
import { getDeployStore } from "@netlify/blobs";

export const FIXED_LINES: ReadonlyArray<readonly [string, string]> = [
  ["固定线路 1", "https://huangguoai.com"],
  ["固定线路 2", "https://huangguoai.ai"],
];

export const DEFAULT_BASE = FIXED_LINES[0][1];
export const PUBLISH_PAGE = "https://huangguoai.pages.dev/";
export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const IMG_KEY = Buffer.from("f5d965df75336270", "utf8");
const IMG_IV = Buffer.from("97b60394abc2fbe1", "utf8");

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local")
  ) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) {
    return true;
  }
  return false;
}

export function validateRemoteUrl(raw: string, httpsOnly = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("无效的目标地址");
  }
  if (httpsOnly && parsed.protocol !== "https:") {
    throw new Error("线路地址必须使用 HTTPS");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("不支持的协议");
  }
  if (parsed.username || parsed.password || !parsed.hostname || isPrivateHost(parsed.hostname)) {
    throw new Error("禁止访问受限主机");
  }
  return parsed;
}

export function normalizeBase(raw?: string | null): string {
  if (!raw) return DEFAULT_BASE;
  try {
    const parsed = validateRemoteUrl(raw, true);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return DEFAULT_BASE;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_BASE;
  }
}

export function trustedAuthOrigin(origin: string): boolean {
  return origin === "https://huangguoai.com" || origin === "https://huangguoai.ai";
}

export function openMediaStore() {
  try {
    return getDeployStore("media-cache");
  } catch {
    return null;
  }
}

export function aesCbcDecrypt(raw: Uint8Array): Buffer | null {
  if (!raw || raw.byteLength === 0 || raw.byteLength % 16 !== 0) {
    return null;
  }
  try {
    const decipher = createDecipheriv("aes-128-cbc", IMG_KEY, IMG_IV);
    decipher.setAutoPadding(false);
    const out = Buffer.concat([decipher.update(raw), decipher.final()]);
    if (out.length === 0) return null;
    const pad = out[out.length - 1];
    if (pad > 0 && pad <= 16 && out.length >= pad) {
      let validPad = true;
      for (let i = out.length - pad; i < out.length; i++) {
        if (out[i] !== pad) {
          validPad = false;
          break;
        }
      }
      if (validPad) {
        return out.subarray(0, out.length - pad);
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function detectImageMime(buf: Uint8Array): string | null {
  if (buf.byteLength < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function absolutize(base: string, target: string): string {
  if (target.startsWith("http://") || target.startsWith("https://")) {
    return target;
  }
  return new URL(target, base).toString();
}

function splitHlsAttrs(line: string): [string, string[]] | null {
  const idx = line.indexOf(":");
  if (idx === -1) return null;
  const tag = line.slice(0, idx);
  const rest = line.slice(idx + 1);
  const attrs: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '"') {
      quoted = !quoted;
    } else if (ch === "," && !quoted) {
      attrs.push(rest.slice(start, i));
      start = i + 1;
    }
  }
  attrs.push(rest.slice(start));
  return [tag, attrs];
}

function rewriteUriAttr(baseUrl: string, line: string, prefix: string): string {
  const parsed = splitHlsAttrs(line);
  if (!parsed) return line;
  const [tag, attrs] = parsed;
  const mapped = attrs.map((attr) => {
    const eq = attr.indexOf("=");
    if (eq !== -1) {
      const k = attr.slice(0, eq);
      const v = attr.slice(eq + 1).trim();
      if (k.trim() === "URI" && v.startsWith('"') && v.endsWith('"')) {
        const rawUri = v.slice(1, -1);
        const absUri = absolutize(baseUrl, rawUri);
        return `${k}="${prefix}/seg?u=${encodeURIComponent(absUri)}"`;
      }
    }
    return attr;
  });
  return `${tag}:${mapped.join(",")}`;
}

export function rewritePlaylist(baseUrl: string, text: string, prefix = "/_hg"): string {
  const cleaned = text.replace(/^\ufeff/, "");
  const out: string[] = [];
  for (const raw of cleaned.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) {
      out.push("");
      continue;
    }
    if (line.startsWith("#")) {
      if (line.startsWith("#EXT-X-CONTENT-STEERING:")) {
        continue;
      }
      if (line.startsWith("#EXT-X-DATERANGE:")) {
        const parsed = splitHlsAttrs(line);
        if (parsed) {
          const [tag, attrs] = parsed;
          const safe = attrs.filter((a) => {
            const key = a.split("=", 1)[0].trim().toUpperCase();
            return !key.includes("URI") && key !== "X-ASSET-LIST";
          });
          out.push(`${tag}:${safe.join(",")}`);
        }
        continue;
      }
      if (line.includes('URI="')) {
        out.push(rewriteUriAttr(baseUrl, line, prefix));
      } else {
        out.push(line);
      }
    } else {
      const absU = absolutize(baseUrl, line);
      out.push(`${prefix}/seg?u=${encodeURIComponent(absU)}`);
    }
  }
  return `${out.join("\n")}\n`;
}

export function normalizePlayInfo<T>(info: T): T {
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    return info;
  }
  const obj = info as Record<string, unknown>;
  const streams = obj.streams;
  if (streams && typeof streams === "object" && !Array.isArray(streams)) {
    const s = streams as Record<string, unknown>;
    if (typeof s.main === "string" && s.main && !obj.video_url) {
      obj.video_url = s.main;
    }
    if (typeof s.hevc === "string" && s.hevc && !obj.video_url_hevc) {
      obj.video_url_hevc = s.hevc;
    }
  }
  return info;
}

export function extractJsArray(jsText: string, decl: string): string[] {
  const at = jsText.indexOf(decl);
  if (at === -1) return [];
  const rest = jsText.slice(at);
  const open = rest.indexOf("[");
  if (open === -1) return [];
  const close = rest.indexOf("]", open);
  if (close === -1) return [];
  const body = rest.slice(open + 1, close);
  const matches = body.match(/['"]([^'"]+)['"]/g);
  if (!matches) return [];
  return matches.map((m) => m.slice(1, -1).trim()).filter(Boolean);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function edgeRequest(
  origin: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string | null,
  strictSecurity = true,
): Promise<unknown> {
  const cur = normalizeBase(origin);
  if (
    strictSecurity &&
    (Boolean(token) ||
      path === "/api/account/loginByPassword" ||
      path === "/api/account/registerByPassword") &&
    !trustedAuthOrigin(cur)
  ) {
    throw new Error("镜像线路仅供游客浏览；登录/注册请切换到固定线路");
  }
  const hasBody = body !== undefined && body !== null;
  const envelope = {
    method,
    path,
    body: hasBody ? Buffer.from(JSON.stringify(body), "utf8").toString("base64") : "",
    content_type: hasBody ? "application/json" : "",
  };
  const url = `${cur}/api/edge/request`;
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Accept: "application/json",
    "Content-Type": "application/json",
    Referer: `${cur}/`,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const upper = method.toUpperCase();
  const canRetry = (upper === "GET" && !hasBody) || (upper === "POST" && path.endsWith("/playback"));
  const attempts = canRetry ? 3 : 1;
  let lastErr = "请求失败";

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(envelope),
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
      if (resp.status === 401 || resp.status === 403) {
        throw new Error("401");
      }
      const text = await resp.text();
      if (!resp.ok) {
        lastErr = `HTTP ${resp.status}: ${text.slice(0, 160)}`;
        const retryable = resp.status === 408 || resp.status === 425 || resp.status === 429 || resp.status >= 500;
        if (canRetry && retryable && attempt + 1 < attempts) {
          await sleep(350 * (attempt + 1));
          continue;
        }
        throw new Error(lastErr);
      }
      if (!text.trim()) {
        return null;
      }
      const value = JSON.parse(text) as Record<string, unknown> | null;
      if (value === null) {
        return null;
      }
      if (value.status === 1) {
        return value.data ?? null;
      }
      const msg = typeof value.msg === "string" && value.msg ? value.msg : "接口返回失败";
      throw new Error(msg);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "401" || (!message.startsWith("HTTP ") && !message.includes("fetch") && !message.includes("timeout") && !message.includes("aborted"))) {
        throw err instanceof Error ? err : new Error(message);
      }
      lastErr = message;
      if (canRetry && attempt + 1 < attempts) {
        await sleep(350 * (attempt + 1));
        continue;
      }
      throw new Error(lastErr);
    }
  }
  throw new Error(lastErr);
}

export async function fetchUpstream(
  rawUrl: string,
  baseOrigin: string,
  rangeHeader?: string | null,
): Promise<Response> {
  const target = validateRemoteUrl(rawUrl, false);
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Referer: `${normalizeBase(baseOrigin)}/`,
  };
  if (rangeHeader) {
    headers.Range = rangeHeader;
  }
  let lastErr = "媒体加载失败";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(target.toString(), {
        method: "GET",
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(22000),
      });
      if (resp.status >= 400) {
        lastErr = `HTTP ${resp.status}`;
        if ((resp.status === 408 || resp.status === 425 || resp.status === 429 || resp.status >= 500) && attempt < 2) {
          await sleep(350 * (attempt + 1));
          continue;
        }
        throw new Error(lastErr);
      }
      return resp;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (lastErr.startsWith("HTTP 4") && lastErr !== "HTTP 408" && lastErr !== "HTTP 425" && lastErr !== "HTTP 429") {
        throw new Error(lastErr);
      }
      if (attempt < 2) {
        await sleep(350 * (attempt + 1));
        continue;
      }
      throw new Error(lastErr);
    }
  }
  throw new Error(lastErr);
}
