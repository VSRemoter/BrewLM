/**
 * Reading pages on the open web (links added as sources, YouTube transcripts).
 * The desktop app fetches them itself, through Rust (no CORS). A browser can't
 * read most sites from another site's page, so the web app asks the sync
 * server to fetch them (sync-server/src/fetch.ts): same page, same Response.
 */
import { platform } from "../platform";
import { fetchThroughServer } from "./sync";

export interface WebFetchInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export async function fetchWebPage(url: string, init: WebFetchInit = {}): Promise<Response> {
  if (platform.kind !== "desktop") return fetchThroughServer(url, init);
  // Tauri's HTTP plugin stamps every request with the webview's Origin
  // (tauri://localhost), which no real page visit carries and which makes
  // YouTube's player API refuse with 403 — so no captions. An empty Origin
  // tells the plugin (with its unsafe-headers feature) to send none. The
  // sync server's fetch never forwards Origin, so the web app needs nothing.
  const res = await platform.fetch(url, { ...init, headers: { ...init.headers, Origin: "" }, connectTimeout: 20000 });
  return decompressed(res);
}

/**
 * The Rust HTTP client is built without decompression on purpose: turning it
 * on makes every request advertise `Accept-Encoding: gzip, br…`, and sites
 * like the New York Times and Medium then refuse with 403 while Amazon serves
 * its robot check. Some sites (Amazon) compress anyway, unasked — so a gzip
 * or deflate body is unpacked here instead of being read as garbled text.
 */
export function decompressed(res: Response): Response {
  const enc = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
  const format = enc === "gzip" || enc === "x-gzip" ? "gzip" : enc === "deflate" ? "deflate" : null;
  if (!format || !res.body) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  const out = new Response(res.body.pipeThrough(new DecompressionStream(format)), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
  // A constructed Response has no url; callers use it for redirects.
  Object.defineProperty(out, "url", { value: res.url });
  return out;
}

/** The most a link may hold, downloaded or unpacked: the same as an uploaded PDF (ingest.ts MAX_READ_BYTES). */
export const MAX_PAGE_BYTES = 200 * 1024 * 1024;
export class PageTooBig extends Error {
  constructor() {
    super("That link is a file over 200 MB, so BrewLM didn't load it.");
  }
}

/** A stream's bytes, given up as soon as they pass `max`. */
async function collect(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel().catch(() => {});
      throw new PageTooBig();
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** A page's bytes. One that's too big stops there, rather than filling the computer's memory. */
export async function readBody(res: Response, max = MAX_PAGE_BYTES): Promise<Uint8Array> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    void res.body?.cancel().catch(() => {});
    throw new PageTooBig();
  }
  return res.body ? collect(res.body, max) : new Uint8Array(await res.arrayBuffer());
}

/** Compressed bytes are unpacked this many at a time, so a "zip bomb" is caught before it grows. */
const GZIP_PIECE = 16 * 1024;

/** Bytes that are still gzip-compressed (a site that compressed without saying so) → unpacked; anything else as is. */
export async function gunzipIfCompressed(bytes: Uint8Array, max = MAX_PAGE_BYTES): Promise<Uint8Array> {
  if (bytes.length < 3 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 0x08) return bytes;
  let at = 0;
  const pieces = new ReadableStream<BufferSource>({
    pull(c) {
      if (at >= bytes.length) return c.close();
      c.enqueue(bytes.slice(at, (at += GZIP_PIECE)) as BufferSource);
    },
  });
  try {
    return await collect(pieces.pipeThrough(new DecompressionStream("gzip")), max);
  } catch (e) {
    if (e instanceof PageTooBig) throw e;
    return bytes;
  }
}
