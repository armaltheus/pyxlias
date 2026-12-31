import type { FetchLike, ProxyReopenMeta, QualityTier, StreamProviderMode } from "./types";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let ephemeralSecret: string | null = null;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9\-_]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function resolveProxySecret(configured?: string): string {
  const trimmed = configured?.trim();
  if (trimmed) return trimmed;
  if (!ephemeralSecret) {
    const random = new Uint8Array(32);
    crypto.getRandomValues(random);
    ephemeralSecret = bytesToBase64Url(random);
  }
  return ephemeralSecret;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    toArrayBuffer(textEncoder.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export interface ProxyTokenPayload {
  u: string;
  h?: Record<string, string>;
  exp: number;
  r?: ProxyReopenMeta;
}

export interface ReopenStreamTarget {
  url: string;
  headers?: Record<string, string>;
}

export interface AudioProxyOptions {
  reopen?: (meta: ProxyReopenMeta, failedStatus: number) => Promise<ReopenStreamTarget | null>;
  getCachedHealed?: (sigKey: string) => Promise<ReopenStreamTarget | null>;
  putCachedHealed?: (sigKey: string, target: ReopenStreamTarget) => void;
  retryDelayMs?: number;
}

const VALID_REOPEN_QUALITIES = new Set<QualityTier>(["LOSSLESS", "HI_RES_LOSSLESS", "HIGH", "LOW"]);
const VALID_REOPEN_PROVIDERS = new Set<StreamProviderMode>([
  "jukebox_spectrima",
  "rotate_all",
  "spectrima",
  "jukebox",
  "monochrome",
]);
const MAX_HEALED_CACHE = 256;
const HEALED_TTL_MS = 300_000;
const reopenedUrlCache = new Map<string, { target: ReopenStreamTarget; expiresAtMs: number }>();

export function resetReopenedUrlCache(): void {
  reopenedUrlCache.clear();
}

function getMemoryHealed(sigKey: string): ReopenStreamTarget | null {
  const entry = reopenedUrlCache.get(sigKey);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    reopenedUrlCache.delete(sigKey);
    return null;
  }
  return entry.target;
}

function setMemoryHealed(sigKey: string, target: ReopenStreamTarget): void {
  if (reopenedUrlCache.has(sigKey)) {
    reopenedUrlCache.delete(sigKey);
  } else if (reopenedUrlCache.size >= MAX_HEALED_CACHE) {
    const oldest = reopenedUrlCache.keys().next().value;
    if (oldest !== undefined) reopenedUrlCache.delete(oldest);
  }
  reopenedUrlCache.set(sigKey, { target, expiresAtMs: Date.now() + HEALED_TTL_MS });
}

function parseReopenMeta(raw: unknown): ProxyReopenMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id : "";
  const q = typeof r.q === "string" ? (r.q as QualityTier) : null;
  if (!id || id.length > 256 || !q || !VALID_REOPEN_QUALITIES.has(q)) return null;

  const meta: ProxyReopenMeta = { id, q };
  if (r.a !== undefined) {
    if (typeof r.a !== "boolean") return null;
    meta.a = r.a;
  }
  if (r.p !== undefined) {
    if (typeof r.p !== "string" || !VALID_REOPEN_PROVIDERS.has(r.p as StreamProviderMode)) return null;
    meta.p = r.p as StreamProviderMode;
  }
  if (r.ms !== undefined) {
    if (typeof r.ms !== "string" || r.ms.length > 512) return null;
    meta.ms = r.ms;
  }
  if (r.srv !== undefined) {
    if (typeof r.srv !== "string" || r.srv.length > 256) return null;
    meta.srv = r.srv;
  }
  if (r.rid !== undefined) {
    if (typeof r.rid !== "string" || r.rid.length > 128) return null;
    meta.rid = r.rid;
  }
  if (r.m !== undefined) {
    if (typeof r.m !== "string" || !/^[A-Z]{2}$/.test(r.m)) return null;
    meta.m = r.m;
  }
  return meta;
}

function parseIpv4Literal(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function looksLikeSneakyIpv4(host: string): boolean {
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^\d+$/.test(host)) return true;
  const parts = host.split(".");
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    // Reject non-canonical decimal/octal/hex IPv4 representations.
    if (parts.length !== 4 || parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith("0")))) {
      return true;
    }
  }
  return false;
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === "::" || lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return true;
  }
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("ff")) return true;
  if (lower.startsWith("::ffff:")) {
    const v4 = parseIpv4Literal(lower.slice(7));
    return v4 ? isBlockedIpv4(v4) : true;
  }
  return false;
}

export function isAllowedUpstreamUrl(rawUrl: string, allowedCustomHosts: Set<string> = new Set()): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return false;

  if (allowedCustomHosts.has(host)) {
    return true;
  }

  if (parsed.protocol !== "https:") return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan")
  ) {
    return false;
  }

  if (host.includes(":")) {
    return !isBlockedIpv6(host);
  }

  if (looksLikeSneakyIpv4(host)) return false;
  const v4 = parseIpv4Literal(host);
  if (v4 && isBlockedIpv4(v4)) return false;

  return true;
}

export async function createProxyToken(payload: ProxyTokenPayload, secret: string): Promise<string> {
  const bodyBytes = textEncoder.encode(JSON.stringify(payload));
  const encodedBody = bytesToBase64Url(bodyBytes);
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, toArrayBuffer(textEncoder.encode(encodedBody)));
  return `${encodedBody}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

export async function verifyProxyToken(
  token: string,
  secret: string,
  allowedCustomHosts: Set<string> = new Set(),
): Promise<ProxyTokenPayload | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;

  const encodedBody = token.slice(0, dot);
  const encodedSig = token.slice(dot + 1);
  const sigBytes = base64UrlToBytes(encodedSig);
  const bodyBytes = base64UrlToBytes(encodedBody);
  if (!sigBytes || !bodyBytes) return null;

  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    toArrayBuffer(sigBytes),
    toArrayBuffer(textEncoder.encode(encodedBody)),
  );
  if (!valid) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bodyBytes));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const record = parsed as Record<string, unknown>;
  const u = typeof record.u === "string" ? record.u : "";
  const exp = typeof record.exp === "number" ? record.exp : 0;
  if (!u || !Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) {
    return null;
  }
  if (!isAllowedUpstreamUrl(u, allowedCustomHosts)) {
    return null;
  }

  let headers: Record<string, string> | undefined;
  if (record.h && typeof record.h === "object" && !Array.isArray(record.h)) {
    headers = {};
    for (const [k, v] of Object.entries(record.h as Record<string, unknown>)) {
      if (typeof v === "string" && /^[\w-]+$/.test(k)) {
        headers[k] = v;
      }
    }
  }

  let reopen: ProxyReopenMeta | undefined;
  if (record.r !== undefined) {
    const parsedReopen = parseReopenMeta(record.r);
    if (!parsedReopen) return null;
    reopen = parsedReopen;
  }

  return reopen ? { u, h: headers, exp, r: reopen } : { u, h: headers, exp };
}

const FORWARDED_AUDIO_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
] as const;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
};

const MAX_REDIRECTS = 3;
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const HEALABLE_STATUSES = new Set([401, 403, 404, 410, 500, 502, 503, 504]);
const HEAD_FALLBACK_STATUSES = new Set([400, 403, 405, 501]);

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function synthesizeContentLength(status: number, headers: Headers): number | undefined {
  if (status !== 206 || headers.has("content-length")) return undefined;
  const contentRange = headers.get("content-range");
  if (!contentRange) return undefined;
  const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(?:\d+|\*)$/i);
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start) {
    const len = end - start + 1;
    if (Number.isSafeInteger(len)) {
      headers.set("Content-Length", String(len));
      return len;
    }
  }
  return undefined;
}

type UpstreamFetchResult =
  | { ok: true; response: Response; finalUrl: string; finalHeaders: Record<string, string> }
  | { ok: false; status: number; error: string; blockedRedirect?: boolean };

async function fetchUpstreamWithRedirects(
  startUrl: string,
  method: string,
  baseHeaders: Record<string, string>,
  allowedCustomHosts: Set<string>,
  fetchFn: FetchLike,
): Promise<UpstreamFetchResult> {
  let currentUrl = startUrl;
  let currentHeaders = baseHeaders;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetchFn(currentUrl, {
        method,
        headers: currentHeaders,
        redirect: "manual",
      });
    } catch {
      return { ok: false, status: 502, error: "Upstream audio host failed" };
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECTS) {
        return { ok: false, status: 502, error: "Too many upstream redirects" };
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        return { ok: false, status: 502, error: "Invalid upstream redirect" };
      }
      if (!isAllowedUpstreamUrl(nextUrl, allowedCustomHosts)) {
        return {
          ok: false,
          status: 403,
          error: "Blocked redirect destination",
          blockedRedirect: true,
        };
      }
      if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        const stripped: Record<string, string> = {};
        if (currentHeaders.Range) stripped.Range = currentHeaders.Range;
        if (currentHeaders["User-Agent"]) stripped["User-Agent"] = currentHeaders["User-Agent"];
        currentHeaders = stripped;
      }
      currentUrl = nextUrl;
      continue;
    }

    return { ok: true, response: res, finalUrl: currentUrl, finalHeaders: currentHeaders };
  }

  return { ok: false, status: 502, error: "Upstream audio unavailable" };
}

async function tryHeadRangeFallback(
  finalUrl: string,
  finalHeaders: Record<string, string>,
  fetchFn: FetchLike,
  usedHealed: boolean,
): Promise<{ synthesized?: Response; fallbackResponse?: Response; networkFailed?: boolean }> {
  try {
    const probeRes = await fetchFn(finalUrl, {
      method: "GET",
      headers: { ...finalHeaders, Range: "bytes=0-0" },
      redirect: "manual",
    });
    if (probeRes.ok) {
      const outHeaders = new Headers(CORS_HEADERS);
      for (const name of ["content-type", "etag", "last-modified", "accept-ranges"] as const) {
        const val = probeRes.headers.get(name);
        if (val) outHeaders.set(name, val);
      }
      const contentRange = probeRes.headers.get("content-range");
      const totalMatch = contentRange?.match(/\/(\d+)$/);
      if (totalMatch) {
        outHeaders.set("Content-Length", totalMatch[1]);
      }
      if (!outHeaders.has("accept-ranges")) {
        outHeaders.set("Accept-Ranges", "bytes");
      }
      outHeaders.set("Cache-Control", "private, max-age=300");
      if (usedHealed) outHeaders.set("X-Pxylias-Healed", "1");
      await probeRes.body?.cancel().catch(() => undefined);
      return { synthesized: new Response(null, { status: 200, headers: outHeaders }) };
    }
    return { fallbackResponse: probeRes };
  } catch {
    return { networkFailed: true };
  }
}

export async function handleAudioProxy(
  req: Request,
  token: string,
  secret: string,
  allowedCustomHosts: Set<string>,
  fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
  opts?: AudioProxyOptions,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const payload = await verifyProxyToken(token, secret, allowedCustomHosts);
  if (!payload) {
    return new Response(JSON.stringify({ error: "Invalid or expired stream token" }), {
      status: 403,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const sigKey = token.slice(token.lastIndexOf(".") + 1);
  let cachedHealed = getMemoryHealed(sigKey);
  if (cachedHealed && !isAllowedUpstreamUrl(cachedHealed.url, allowedCustomHosts)) {
    reopenedUrlCache.delete(sigKey);
    cachedHealed = null;
  }
  if (!cachedHealed && opts?.getCachedHealed) {
    const remote = await opts.getCachedHealed(sigKey).catch(() => null);
    if (remote?.url && isAllowedUpstreamUrl(remote.url, allowedCustomHosts)) {
      cachedHealed = remote;
      setMemoryHealed(sigKey, remote);
    }
  }

  const clientRange = req.headers.get("range");
  const buildHeaders = (raw?: Record<string, string>): Record<string, string> => {
    const headers: Record<string, string> = { ...(raw ?? {}) };
    if (clientRange) headers.Range = clientRange;
    return headers;
  };

  let activeTarget: ReopenStreamTarget = cachedHealed ?? { url: payload.u, headers: payload.h };
  let usedHealed = Boolean(cachedHealed);
  const retryWaitMs = opts?.retryDelayMs ?? 200;

  let result = await fetchUpstreamWithRedirects(
    activeTarget.url,
    req.method,
    buildHeaders(activeTarget.headers),
    allowedCustomHosts,
    fetchFn,
  );

  // Single transient retry on network drops or 5xx responses.
  const shouldRetryTransient =
    (!result.ok && !result.blockedRedirect) ||
    (result.ok && TRANSIENT_STATUSES.has(result.response.status));
  if (shouldRetryTransient) {
    if (result.ok) {
      await result.response.body?.cancel().catch(() => undefined);
    }
    await delayMs(retryWaitMs);
    result = await fetchUpstreamWithRedirects(
      activeTarget.url,
      req.method,
      buildHeaders(activeTarget.headers),
      allowedCustomHosts,
      fetchFn,
    );
  }

  if (result.ok && req.method === "HEAD" && HEAD_FALLBACK_STATUSES.has(result.response.status)) {
    await result.response.body?.cancel().catch(() => undefined);
    const fallback = await tryHeadRangeFallback(result.finalUrl, result.finalHeaders, fetchFn, usedHealed);
    if (fallback.synthesized) return fallback.synthesized;
    if (fallback.fallbackResponse) {
      result = { ...result, response: fallback.fallbackResponse };
    } else {
      result = { ok: false, status: 502, error: "Upstream audio host failed" };
    }
  }

  let bodyCancelled = false;
  let lastStatus = result.ok ? result.response.status : result.status;
  let lastError = result.ok ? `Upstream audio returned HTTP ${result.response.status}` : result.error;

  const canSelfHeal =
    Boolean(payload.r && opts?.reopen) &&
    ((!result.ok && !result.blockedRedirect) ||
      (result.ok && HEALABLE_STATUSES.has(result.response.status)));

  if (canSelfHeal && payload.r && opts?.reopen) {
    const failedHttpStatus = result.ok ? result.response.status : 0;
    if (result.ok) {
      await result.response.body?.cancel().catch(() => undefined);
      bodyCancelled = true;
    }
    reopenedUrlCache.delete(sigKey);

    const fresh = await opts.reopen(payload.r, failedHttpStatus).catch(() => null);
    if (fresh?.url && isAllowedUpstreamUrl(fresh.url, allowedCustomHosts)) {
      setMemoryHealed(sigKey, fresh);
      opts.putCachedHealed?.(sigKey, fresh);
      activeTarget = fresh;
      usedHealed = true;
      bodyCancelled = false;

      let freshResult = await fetchUpstreamWithRedirects(
        fresh.url,
        req.method,
        buildHeaders(fresh.headers),
        allowedCustomHosts,
        fetchFn,
      );
      if (
        freshResult.ok &&
        req.method === "HEAD" &&
        HEAD_FALLBACK_STATUSES.has(freshResult.response.status)
      ) {
        await freshResult.response.body?.cancel().catch(() => undefined);
        const fallback = await tryHeadRangeFallback(
          freshResult.finalUrl,
          freshResult.finalHeaders,
          fetchFn,
          true,
        );
        if (fallback.synthesized) return fallback.synthesized;
        if (fallback.fallbackResponse) {
          freshResult = { ...freshResult, response: fallback.fallbackResponse };
        } else {
          freshResult = { ok: false, status: 502, error: "Upstream audio host failed" };
        }
      }
      result = freshResult;
      lastStatus = result.ok ? result.response.status : result.status;
      lastError = result.ok ? `Upstream audio returned HTTP ${result.response.status}` : result.error;
    }
  }

  if (!result.ok) {
    return new Response(JSON.stringify({ error: lastError }), {
      status: lastStatus === 403 ? 403 : 502,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const upstream = result.response;

  if (upstream.status === 429) {
    const retryAfter = upstream.headers.get("retry-after") || "5";
    if (!bodyCancelled) await upstream.body?.cancel().catch(() => undefined);
    return new Response(JSON.stringify({ error: "Upstream rate limited" }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": retryAfter,
        ...CORS_HEADERS,
      },
    });
  }

  if (!upstream.ok) {
    const status = upstream.status === 404 ? 404 : 502;
    if (!bodyCancelled) await upstream.body?.cancel().catch(() => undefined);
    return new Response(JSON.stringify({ error: lastError }), {
      status,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const outHeaders = new Headers(CORS_HEADERS);
  for (const name of FORWARDED_AUDIO_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) outHeaders.set(name, value);
  }
  const synthesizedLen = synthesizeContentLength(upstream.status, outHeaders);
  if (!outHeaders.has("accept-ranges")) {
    outHeaders.set("Accept-Ranges", "bytes");
  }
  outHeaders.set("Cache-Control", "private, max-age=300");
  if (usedHealed) {
    outHeaders.set("X-Pxylias-Healed", "1");
  }

  let responseBody: BodyInit | null = req.method === "HEAD" ? null : upstream.body;
  if (
    req.method !== "HEAD" &&
    upstream.body &&
    synthesizedLen !== undefined &&
    !upstream.headers.has("content-encoding")
  ) {
    // Cloudflare Workers strips manual Content-Length on unknown-length ReadableStreams
    // unless piped through FixedLengthStream.
    const FixedLength = (
      globalThis as {
        FixedLengthStream?: new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array>;
      }
    ).FixedLengthStream;
    if (typeof FixedLength === "function") {
      responseBody = upstream.body.pipeThrough(new FixedLength(synthesizedLen));
    }
  }

  return new Response(responseBody, {
    status: upstream.status,
    headers: outHeaders,
  });
}
