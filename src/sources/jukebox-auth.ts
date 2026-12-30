import type { Env, FetchLike } from "../types";

const KV_SESSION_KEY = "jukebox:session";
const RENEW_BUFFER_SEC = 1800;
const FALLBACK_TTL_SEC = 3600;
const MAX_KV_TTL_SEC = 43200;
const MIN_KV_TTL_SEC = 60;
const SESSION_TIMEOUT_MS = 8000;

interface CachedJukeboxSession {
  session: string;
  expiresSec: number;
  keyHash: string;
}

export function isJukeboxHost(serverUrl: string): boolean {
  try {
    const host = new URL(serverUrl).hostname.toLowerCase();
    return host === "jukebox.work" || host.endsWith(".jukebox.work");
  } catch {
    return false;
  }
}

async function hashKeyPrefix(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function parseCached(raw: string | null): CachedJukeboxSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedJukeboxSession>;
    if (
      typeof parsed.session === "string" &&
      parsed.session.length > 0 &&
      typeof parsed.expiresSec === "number" &&
      Number.isFinite(parsed.expiresSec) &&
      typeof parsed.keyHash === "string" &&
      parsed.keyHash.length > 0
    ) {
      return {
        session: parsed.session,
        expiresSec: parsed.expiresSec,
        keyHash: parsed.keyHash,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export class JukeboxSessionManager {
  private readonly fetchFn: FetchLike;
  private cached: CachedJukeboxSession | null = null;
  private inflight: Promise<string | undefined> | null = null;

  constructor(fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init)) {
    this.fetchFn = (input, init) => fetchFn(input, init);
  }

  async getSession(
    env: Env,
    serverUrl: string,
    overrideSession?: string,
    opts?: { forceRenew?: boolean },
  ): Promise<string | undefined> {
    if (!isJukeboxHost(serverUrl)) return undefined;

    const cleanOverride = overrideSession?.trim() || undefined;
    if (cleanOverride && !opts?.forceRenew) {
      return cleanOverride;
    }

    const apiKey = env.JUKEBOX_API_KEY?.trim();
    if (!apiKey) {
      return !opts?.forceRenew ? cleanOverride : undefined;
    }

    const keyHash = await hashKeyPrefix(apiKey);
    const nowSec = Math.floor(Date.now() / 1000);

    if (!opts?.forceRenew) {
      if (
        this.cached &&
        this.cached.keyHash === keyHash &&
        this.cached.expiresSec - RENEW_BUFFER_SEC > nowSec
      ) {
        return this.cached.session;
      }

      if (env.AUTH_KV) {
        const stored = parseCached(await env.AUTH_KV.get(KV_SESSION_KEY).catch(() => null));
        if (stored && stored.keyHash === keyHash && stored.expiresSec - RENEW_BUFFER_SEC > nowSec) {
          this.cached = stored;
          return stored.session;
        }
      }
    }

    if (this.inflight) {
      return this.inflight;
    }

    const origin = new URL(serverUrl).origin;
    const task = this.exchangeKey(env, origin, apiKey, keyHash).finally(() => {
      this.inflight = null;
    });
    this.inflight = task;
    return task;
  }

  private async exchangeKey(
    env: Env,
    origin: string,
    apiKey: string,
    keyHash: string,
  ): Promise<string | undefined> {
    let res: Response;
    try {
      res = await this.fetchFn(`${origin}/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "Pxylias/1.4",
        },
        body: JSON.stringify({ key: apiKey }),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      });
    } catch (err) {
      console.error("[jukebox] session request failed:", err instanceof Error ? err.name : "error");
      return undefined;
    }

    if (res.status === 401 || res.status === 403) {
      this.cached = null;
      await env.AUTH_KV?.delete(KV_SESSION_KEY).catch(() => undefined);
      console.error(`[jukebox] API key rejected (HTTP ${res.status})`);
      return undefined;
    }

    if (!res.ok) {
      console.error(`[jukebox] session HTTP ${res.status}`);
      return undefined;
    }

    const body = (await res.json().catch(() => null)) as { session?: unknown; expires?: unknown } | null;
    if (!body || typeof body.session !== "string" || body.session.length === 0) {
      console.error("[jukebox] invalid session response");
      return undefined;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expiresSec =
      typeof body.expires === "number" && Number.isFinite(body.expires)
        ? body.expires
        : nowSec + FALLBACK_TTL_SEC;

    const entry: CachedJukeboxSession = {
      session: body.session,
      expiresSec,
      keyHash,
    };
    this.cached = entry;

    if (env.AUTH_KV) {
      const ttl = Math.max(
        MIN_KV_TTL_SEC,
        Math.min(MAX_KV_TTL_SEC, Math.floor(expiresSec - nowSec - 60)),
      );
      await env.AUTH_KV.put(KV_SESSION_KEY, JSON.stringify(entry), { expirationTtl: ttl }).catch(
        () => undefined,
      );
    }

    return entry.session;
  }
}
