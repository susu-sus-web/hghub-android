import type { Config, Context } from "@netlify/functions";
import {
  aesCbcDecrypt,
  detectImageMime,
  fetchUpstream,
  normalizeBase,
  openMediaStore,
  rewritePlaylist,
  sha256Hex,
} from "../lib/upstream.mts";

const IMG_TTL_MS = 24 * 60 * 60 * 1000;
const HLS_TTL_MS = 10 * 60 * 1000;

interface CacheMeta {
  mime?: string;
  exp?: number;
}

function startsWithExtM3u(chunk: Uint8Array): boolean {
  if (chunk.byteLength >= 7) {
    const ascii = Buffer.from(chunk.subarray(0, 7)).toString("utf8");
    if (ascii === "#EXTM3U") return true;
  }
  if (
    chunk.byteLength >= 10 &&
    chunk[0] === 0xef &&
    chunk[1] === 0xbb &&
    chunk[2] === 0xbf
  ) {
    const ascii = Buffer.from(chunk.subarray(3, 10)).toString("utf8");
    if (ascii === "#EXTM3U") return true;
  }
  return false;
}

function inferSegmentMime(targetUrl: string, upstreamType?: string | null): string {
  if (upstreamType && upstreamType !== "binary/octet-stream") {
    return upstreamType;
  }
  const clean = targetUrl.split("?", 1)[0].toLowerCase();
  if (clean.endsWith(".ts")) return "video/mp2t";
  if (clean.endsWith(".mp4") || clean.endsWith(".m4s")) return "video/mp4";
  return "application/octet-stream";
}

export default async (req: Request, context: Context) => {
  const kind = context.params.kind;
  const reqUrl = new URL(req.url);
  const target = reqUrl.searchParams.get("u") ?? "";
  if (!target) {
    return new Response("missing u", { status: 400 });
  }

  const base = normalizeBase(context.cookies.get("hg_base"));
  const store = openMediaStore();

  try {
    if (kind === "img") {
      const blobKey = `img/${sha256Hex(target)}`;
      if (store) {
        try {
          const cached = await store.getWithMetadata(blobKey, { type: "arrayBuffer" });
          if (cached !== null) {
            const meta = (cached.metadata ?? {}) as CacheMeta;
            if (meta.exp && meta.exp < Date.now()) {
              context.waitUntil(store.delete(blobKey).catch(() => {}));
            } else if (cached.data) {
              return new Response(cached.data, {
                headers: {
                  "Content-Type": meta.mime || "image/jpeg",
                  "Cache-Control": "public, max-age=86400",
                },
              });
            }
          }
        } catch {
          void 0;
        }
      }

      const resp = await fetchUpstream(target, base);
      const raw = new Uint8Array(await resp.arrayBuffer());
      let outBytes: Uint8Array = raw;
      let mime = detectImageMime(raw);
      if (!mime) {
        const decrypted = aesCbcDecrypt(raw);
        if (decrypted) {
          const decMime = detectImageMime(decrypted);
          if (decMime) {
            outBytes = decrypted;
            mime = decMime;
          }
        }
      }
      const finalMime = mime || resp.headers.get("Content-Type") || "application/octet-stream";
      const bodyCopy = new Uint8Array(outBytes.byteLength);
      bodyCopy.set(outBytes);
      const payload = bodyCopy.buffer;
      if (store && mime && payload.byteLength <= 4 * 1024 * 1024) {
        context.waitUntil(
          store
            .set(blobKey, payload, {
              metadata: { mime: finalMime, exp: Date.now() + IMG_TTL_MS },
            })
            .catch(() => {}),
        );
      }
      return new Response(payload, {
        headers: {
          "Content-Type": finalMime,
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    if (kind === "hls") {
      const blobKey = `hls/${sha256Hex(target)}`;
      if (store) {
        try {
          const cached = await store.getWithMetadata(blobKey, { type: "text" });
          if (cached !== null) {
            const meta = (cached.metadata ?? {}) as CacheMeta;
            if (meta.exp && meta.exp < Date.now()) {
              context.waitUntil(store.delete(blobKey).catch(() => {}));
            } else if (typeof cached.data === "string" && cached.data.startsWith("#EXTM3U")) {
              return new Response(cached.data, {
                headers: {
                  "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
                  "Cache-Control": "private, max-age=120",
                },
              });
            }
          }
        } catch {
          void 0;
        }
      }

      const resp = await fetchUpstream(target, base);
      const text = (await resp.text()).replace(/^\ufeff/, "");
      if (!text.startsWith("#EXTM3U")) {
        return new Response("not m3u8", { status: 502 });
      }
      const rewritten = rewritePlaylist(target, text, "/_hg");
      if (store && rewritten.length <= 1024 * 1024) {
        context.waitUntil(
          store
            .set(blobKey, rewritten, {
              metadata: { mime: "application/vnd.apple.mpegurl", exp: Date.now() + HLS_TTL_MS },
            })
            .catch(() => {}),
        );
      }
      return new Response(rewritten, {
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "private, max-age=120",
        },
      });
    }

    if (kind === "seg") {
      const rangeHeader = req.headers.get("range");
      const resp = await fetchUpstream(target, base, rangeHeader);
      const upstreamType = resp.headers.get("Content-Type");
      const lowerType = (upstreamType || "").toLowerCase();
      const cleanPath = target.split("?", 1)[0].toLowerCase();

      if (lowerType.includes("mpegurl") || cleanPath.endsWith(".m3u8")) {
        const text = (await resp.text()).replace(/^\ufeff/, "");
        const rewritten = text.startsWith("#EXTM3U") ? rewritePlaylist(target, text, "/_hg") : text;
        return new Response(rewritten, {
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "private, max-age=120",
          },
        });
      }

      if (!resp.body) {
        return new Response(null, { status: resp.status });
      }

      const reader = resp.body.getReader();
      const first = await reader.read();
      if (first.done || !first.value) {
        return new Response(new Uint8Array(0), {
          status: resp.status,
          headers: { "Content-Type": inferSegmentMime(target, upstreamType) },
        });
      }

      if (startsWithExtM3u(first.value)) {
        const chunks: Uint8Array[] = [first.value];
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          if (next.value) chunks.push(next.value);
        }
        const text = Buffer.concat(chunks).toString("utf8").replace(/^\ufeff/, "");
        const rewritten = rewritePlaylist(target, text, "/_hg");
        return new Response(rewritten, {
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "private, max-age=120",
          },
        });
      }

      const firstChunk = first.value;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(firstChunk);
        },
        async pull(controller) {
          try {
            const next = await reader.read();
            if (next.done) {
              controller.close();
            } else if (next.value) {
              controller.enqueue(next.value);
            }
          } catch (err) {
            controller.error(err);
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });

      const headers: Record<string, string> = {
        "Content-Type": inferSegmentMime(target, upstreamType),
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600",
      };
      const contentRange = resp.headers.get("Content-Range");
      if (contentRange) headers["Content-Range"] = contentRange;
      const contentLength = resp.headers.get("Content-Length");
      if (contentLength) headers["Content-Length"] = contentLength;

      return new Response(stream, {
        status: resp.status,
        headers,
      });
    }

    return new Response("not found", { status: 404 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return new Response(message, { status: 502 });
  }
};

export const config: Config = {
  path: "/_hg/:kind",
  method: "GET",
};
