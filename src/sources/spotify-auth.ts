import type {
  FetchLike,
  KvNamespaceLike,
  SpotifyOAuthTokenRecord,
  SpotifyTokenStore,
} from "../types";

const AUTHORIZE_URL = "https://accounts.spotify.com/authorize";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const ME_URL = "https://api.spotify.com/v1/me";
const OAUTH_SCOPES = "user-read-private user-read-email";
const STATE_TTL_S = 600;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9\-_]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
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

function isValidTokenRecord(raw: unknown): raw is SpotifyOAuthTokenRecord {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.accessToken === "string" &&
    typeof r.refreshToken === "string" &&
    r.refreshToken.length > 0 &&
    typeof r.expiresAtMs === "number" &&
    Number.isFinite(r.expiresAtMs) &&
    typeof r.updatedAtMs === "number"
  );
}

export function createKvTokenStore(
  kv: KvNamespaceLike,
  key = "spotify:oauth:v1",
): SpotifyTokenStore & { kind: "kv" } {
  return {
    kind: "kv",
    async load(): Promise<SpotifyOAuthTokenRecord | null> {
      const raw = await kv.get(key);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as unknown;
        return isValidTokenRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    async save(record: SpotifyOAuthTokenRecord): Promise<void> {
      await kv.put(key, JSON.stringify(record));
    },
    async clear(): Promise<void> {
      await kv.delete(key);
    },
  };
}

export function createMemoryTokenStore(): SpotifyTokenStore & { kind: "memory" } {
  let held: SpotifyOAuthTokenRecord | null = null;
  return {
    kind: "memory",
    async load(): Promise<SpotifyOAuthTokenRecord | null> {
      return held ? { ...held } : null;
    },
    async save(record: SpotifyOAuthTokenRecord): Promise<void> {
      held = { ...record };
    },
    async clear(): Promise<void> {
      held = null;
    },
  };
}

export async function createOAuthState(origin: string, secret: string): Promise<string> {
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const payload = {
    o: origin,
    n: bytesToBase64Url(nonceBytes),
    exp: Math.floor(Date.now() / 1000) + STATE_TTL_S,
  };
  const bodyB64 = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, toArrayBuffer(textEncoder.encode(bodyB64)));
  return `${bodyB64}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

export async function verifyOAuthState(
  state: string,
  expectedOrigin: string,
  secret: string,
): Promise<boolean> {
  const dot = state.indexOf(".");
  if (dot <= 0 || dot !== state.lastIndexOf(".")) return false;
  const bodyB64 = state.slice(0, dot);
  const sigB64 = state.slice(dot + 1);
  const bodyBytes = base64UrlToBytes(bodyB64);
  const sigBytes = base64UrlToBytes(sigB64);
  if (!bodyBytes || !sigBytes) return false;

  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    toArrayBuffer(sigBytes),
    toArrayBuffer(textEncoder.encode(bodyB64)),
  );
  if (!valid) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bodyBytes));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const rec = parsed as Record<string, unknown>;
  const nowS = Math.floor(Date.now() / 1000);
  return (
    rec.o === expectedOrigin &&
    typeof rec.exp === "number" &&
    Number.isFinite(rec.exp) &&
    rec.exp > nowS
  );
}

export function buildSpotifyAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("scope", OAUTH_SCOPES);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("state", params.state);
  return url.toString();
}

interface SpotifyTokenPayload {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

export async function exchangeAuthorizationCode(params: {
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  fetchFn?: FetchLike;
}): Promise<SpotifyOAuthTokenRecord> {
  const fetchFn: FetchLike = params.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
  });

  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${params.clientId}:${params.clientSecret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  const data = (await res.json().catch(() => ({}))) as SpotifyTokenPayload;
  if (!res.ok || !data.access_token || !data.refresh_token) {
    const detail = data.error_description || data.error || `HTTP ${res.status}`;
    throw new Error(`Spotify token exchange failed: ${detail}`);
  }

  let displayName: string | undefined;
  let market: string | undefined;
  try {
    const meRes = await fetchFn(ME_URL, {
      headers: {
        Authorization: `Bearer ${data.access_token}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (meRes.ok) {
      const me = (await meRes.json().catch(() => null)) as {
        display_name?: string;
        id?: string;
        country?: string;
      } | null;
      displayName = me?.display_name?.trim() || me?.id?.trim() || undefined;
      if (me?.country && /^[A-Za-z]{2}$/.test(me.country)) {
        market = me.country.toUpperCase();
      }
    }
  } catch {
    // Profile enrichment is optional; token exchange already succeeded.
  }

  const now = Date.now();
  const expiresInMs = (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAtMs: now + expiresInMs,
    scope: data.scope,
    displayName,
    market,
    updatedAtMs: now,
  };
}

export async function refreshOAuthToken(params: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  previous?: SpotifyOAuthTokenRecord | null;
  fetchFn?: FetchLike;
}): Promise<SpotifyOAuthTokenRecord | null> {
  const fetchFn: FetchLike = params.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
  });

  let res: Response;
  try {
    res = await fetchFn(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${params.clientId}:${params.clientSecret}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }

  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as SpotifyTokenPayload | null;
  if (!data?.access_token) return null;

  const now = Date.now();
  const expiresInMs = (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000;
  return {
    accessToken: data.access_token,
    // Spotify may omit refresh_token during refresh; keep the previous one when omitted.
    refreshToken: data.refresh_token || params.refreshToken,
    expiresAtMs: now + expiresInMs,
    scope: data.scope ?? params.previous?.scope,
    displayName: params.previous?.displayName,
    market: params.previous?.market,
    updatedAtMs: now,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderOAuthResultHtml(params: {
  ok: boolean;
  title: string;
  message: string;
  details?: string;
}): string {
  const accent = params.ok ? "#6BD197" : "#F08A84";
  const statusLabel = params.ok ? "Connected" : "Action needed";
  const detailsBlock = params.details
    ? `<p class="detail">${escapeHtml(params.details)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(params.title)}: Pxylias</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: #1B1F1E;
    color: #E8E5DE;
    display: grid;
    place-items: center;
    min-height: 100vh;
    padding: 24px;
  }
  .card {
    max-width: 440px;
    width: 100%;
    background: #232826;
    border: 1px solid #343C39;
    border-radius: 10px;
    padding: 28px 24px 20px;
  }
  .status {
    margin: 0 0 8px;
    font-size: 13px;
    font-weight: 600;
    color: ${accent};
  }
  h1 {
    margin: 0 0 10px;
    font-size: 20px;
    line-height: 1.3;
    font-weight: 600;
    color: #E8E5DE;
  }
  p {
    margin: 0 0 12px;
    color: #B7BEB9;
    line-height: 1.55;
    font-size: 14px;
  }
  .detail {
    font-size: 13px;
    color: #B7BEB9;
  }
  .action {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    padding: 0 2px;
    margin-top: 4px;
    color: ${accent};
    font-size: 14px;
    font-weight: 500;
    text-decoration: underline;
    text-underline-offset: 3px;
    cursor: pointer;
    border-radius: 4px;
  }
  .action:hover {
    opacity: 0.85;
  }
  .action:active {
    opacity: 0.7;
  }
  .action:focus-visible {
    outline: 2px solid ${accent};
    outline-offset: 3px;
  }
  @media (prefers-reduced-motion: reduce) {
    * { transition: none !important; animation: none !important; }
  }
</style>
</head>
<body>
  <main class="card">
    <p class="status">${statusLabel}</p>
    <h1>${escapeHtml(params.title)}</h1>
    <p>${escapeHtml(params.message)}</p>
    ${detailsBlock}
    <a class="action" href="/auth/spotify/status">View auth status</a>
  </main>
</body>
</html>`;
}
