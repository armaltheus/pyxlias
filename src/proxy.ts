import type { FetchLike } from "./types";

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

  return { u, h: headers, exp };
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

export async function handleAudioProxy(
  req: Request,
  token: string,
  secret: string,
  allowedCustomHosts: Set<string>,
  fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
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

  const baseHeaders: Record<string, string> = { ...(payload.h ?? {}) };
  const clientRange = req.headers.get("range");
  if (clientRange) {
    baseHeaders.Range = clientRange;
  }

  let currentUrl = payload.u;
  let currentHeaders = baseHeaders;
  let upstream: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetchFn(currentUrl, {
        method: req.method,
        headers: currentHeaders,
        redirect: "manual",
      });
    } catch {
      return new Response(JSON.stringify({ error: "Upstream audio host failed" }), {
        status: 502,
        headers: { "Content-Type": "application/json", ...CORS_HEADERS },
      });
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECTS) {
        return new Response(JSON.stringify({ error: "Too many upstream redirects" }), {
          status: 502,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS },
        });
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        return new Response(JSON.stringify({ error: "Invalid upstream redirect" }), {
          status: 502,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS },
        });
      }
      if (!isAllowedUpstreamUrl(nextUrl, allowedCustomHosts)) {
        return new Response(JSON.stringify({ error: "Blocked redirect destination" }), {
          status: 403,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS },
        });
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

    upstream = res;
    break;
  }

  if (!upstream) {
    return new Response(JSON.stringify({ error: "Upstream audio unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  if (
    req.method === "HEAD" &&
    (upstream.status === 400 || upstream.status === 403 || upstream.status === 405 || upstream.status === 501)
  ) {
    await upstream.body?.cancel().catch(() => undefined);
    try {
      const probeRes = await fetchFn(currentUrl, {
        method: "GET",
        headers: { ...currentHeaders, Range: "bytes=0-0" },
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
        await probeRes.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 200, headers: outHeaders });
      }
      upstream = probeRes;
    } catch {
      return new Response(JSON.stringify({ error: "Upstream audio host failed" }), {
        status: 502,
        headers: { "Content-Type": "application/json", ...CORS_HEADERS },
      });
    }
  }

  if (upstream.status === 429) {
    const retryAfter = upstream.headers.get("retry-after") || "5";
    await upstream.body?.cancel().catch(() => undefined);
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
    await upstream.body?.cancel().catch(() => undefined);
    return new Response(JSON.stringify({ error: `Upstream audio returned HTTP ${upstream.status}` }), {
      status,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const outHeaders = new Headers(CORS_HEADERS);
  for (const name of FORWARDED_AUDIO_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) outHeaders.set(name, value);
  }
  if (!outHeaders.has("accept-ranges")) {
    outHeaders.set("Accept-Ranges", "bytes");
  }
  outHeaders.set("Cache-Control", "private, max-age=300");

  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}
