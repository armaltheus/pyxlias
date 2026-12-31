import { scoreTrack } from "../matcher";
import type {
  Env,
  FetchLike,
  MochyMetadataResponse,
  SpotifyAuthMode,
  SpotifyAuthStatus,
  SpotifyOAuthTokenRecord,
  SpotifyTokenStore,
  SpotifyTrackInfo,
} from "../types";
import { createKvTokenStore, createMemoryTokenStore, refreshOAuthToken } from "./spotify-auth";

const API_BASE = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const SPOTIFY_URL_REGEX =
  /(?:open\.spotify\.com\/(?:intl-[a-zA-Z-]+\/)?(?:embed\/)?(?:user\/[^/?#]+\/)?|spotify:(?:user:[^:]+:)?)(track|album|playlist)[/:]([A-Za-z0-9]{22})/i;
const NEXT_DATA_REGEX = /<script[^>]*id="?_?_NEXT_DATA__"?[^>]*>([\s\S]*?)<\/script>/i;
const INITIAL_STATE_REGEX = /<script[^>]*id="?initial-state"?[^>]*>([\s\S]*?)<\/script>/i;

const MAX_TRACK_CACHE = 512;
const textDecoder = new TextDecoder("utf-8");

interface CachedToken {
  clientId: string;
  token: string;
  expiresAtMs: number;
}

interface AuthResult {
  token: string;
  mode: SpotifyAuthMode;
  market?: string;
}

interface SpotifyImage {
  url?: string;
  width?: number;
}

interface SpotifyArtistObj {
  id?: string;
  name?: string;
}

interface SpotifyAlbumObj {
  id?: string;
  name?: string;
  release_date?: string;
  label?: string;
  images?: SpotifyImage[];
  tracks?: { items?: SpotifyTrackObj[]; next?: string | null };
}

interface SpotifyTrackObj {
  id?: string;
  name?: string;
  type?: string;
  duration_ms?: number;
  explicit?: boolean;
  artists?: SpotifyArtistObj[];
  album?: SpotifyAlbumObj;
  external_ids?: { isrc?: string };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function largestImage(images?: SpotifyImage[]): string | undefined {
  if (!Array.isArray(images) || images.length === 0) return undefined;
  let best: SpotifyImage | undefined;
  let bestWidth = -1;
  for (const img of images) {
    if (!img?.url) continue;
    const w = typeof img.width === "number" ? img.width : 0;
    if (w > bestWidth) {
      best = img;
      bestWidth = w;
    }
  }
  return best?.url;
}

function decodeBase64Utf8(raw: string): string | null {
  try {
    const bin = atob(raw.trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return textDecoder.decode(bytes);
  } catch {
    return null;
  }
}

function normalizeWebTrack(
  t: SpotifyTrackObj,
  fallbackAlbum?: string,
  fallbackAlbumId?: string,
  fallbackArtwork?: string,
): SpotifyTrackInfo | null {
  if (!t || t.type === "episode" || !t.id || !t.name) return null;
  const artists = (t.artists ?? []).map((a) => a.name?.trim()).filter((n): n is string => Boolean(n));
  return {
    id: t.id,
    title: t.name,
    artists: artists.length > 0 ? artists : ["Unknown Artist"],
    artistId: t.artists?.[0]?.id,
    album: t.album?.name ?? fallbackAlbum,
    albumId: t.album?.id ?? fallbackAlbumId,
    durationMs: typeof t.duration_ms === "number" && Number.isFinite(t.duration_ms) ? t.duration_ms : 0,
    isrc: t.external_ids?.isrc,
    artworkUrl: largestImage(t.album?.images) ?? fallbackArtwork,
    explicit: Boolean(t.explicit),
  };
}

export const KV_SPOTIFY_RL_SEARCH_KEY = "spotify:rl:search:v1";
export const KV_SPOTIFY_RL_API_KEY = "spotify:rl:api:v1";

export class SpotifyClient {
  private readonly fetchFn: FetchLike;
  private readonly fallbackStore: SpotifyTokenStore;
  private readonly fallbackStoreKind: "local" | "memory";
  private cachedAppToken: CachedToken | null = null;
  private cachedOAuth: SpotifyOAuthTokenRecord | null = null;
  private cachedOAuthLoadedAtMs = 0;
  private oauthForbiddenUntilMs = 0;
  private searchRateLimitedUntilMs = 0;
  private apiRateLimitedUntilMs = 0;
  private lastSearchRlSyncMs = 0;
  private lastApiRlSyncMs = 0;
  private readonly rlSyncIntervalMs = 15_000;
  private inflightApp: Promise<string | null> | null = null;
  private inflightOAuth: Promise<SpotifyOAuthTokenRecord | null> | null = null;
  private readonly trackCache = new Map<string, SpotifyTrackInfo>();

  constructor(fetchFn?: FetchLike, fallbackStore?: SpotifyTokenStore) {
    const fn: FetchLike = fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.fetchFn = (input, init) => fn(input, init);
    if (fallbackStore) {
      this.fallbackStore = fallbackStore;
      this.fallbackStoreKind = "local";
    } else {
      this.fallbackStore = createMemoryTokenStore();
      this.fallbackStoreKind = "memory";
    }
  }

  isConfigured(env: Env): boolean {
    return Boolean(env.SPOTIFY_CLIENT_ID?.trim() && env.SPOTIFY_CLIENT_SECRET?.trim());
  }

  private resolveStore(env: Env): { store: SpotifyTokenStore; kind: "kv" | "local" | "memory" } {
    if (env.AUTH_KV) {
      return { store: createKvTokenStore(env.AUTH_KV), kind: "kv" };
    }
    return { store: this.fallbackStore, kind: this.fallbackStoreKind };
  }

  parseSpotifyUrl(raw: string): { kind: "track" | "album" | "playlist"; id: string } | null {
    const m = raw.trim().match(SPOTIFY_URL_REGEX);
    if (!m) return null;
    const kind = m[1].toLowerCase() as "track" | "album" | "playlist";
    return { kind, id: m[2] };
  }

  private cacheTrack(info: SpotifyTrackInfo): SpotifyTrackInfo {
    setBounded(this.trackCache, info.id, info, MAX_TRACK_CACHE);
    return info;
  }

  async saveOAuthRecord(record: SpotifyOAuthTokenRecord, env: Env): Promise<void> {
    const { store } = this.resolveStore(env);
    await store.save(record);
    this.cachedOAuth = { ...record };
    this.cachedOAuthLoadedAtMs = Date.now();
    this.oauthForbiddenUntilMs = 0;
  }

  async clearOAuthRecord(env: Env): Promise<void> {
    const { store } = this.resolveStore(env);
    await store.clear();
    this.cachedOAuth = null;
    this.cachedOAuthLoadedAtMs = 0;
    this.oauthForbiddenUntilMs = 0;
  }

  private async loadOAuthRecord(env: Env, bypassMemory = false): Promise<SpotifyOAuthTokenRecord | null> {
    const staleKv = Boolean(env.AUTH_KV) && Date.now() - this.cachedOAuthLoadedAtMs > 120_000;
    if (this.cachedOAuth && !bypassMemory && !staleKv) {
      return this.cachedOAuth;
    }
    const { store } = this.resolveStore(env);
    const loaded = await store.load();
    this.cachedOAuthLoadedAtMs = Date.now();
    if (loaded) {
      this.cachedOAuth = loaded;
      return loaded;
    }
    this.cachedOAuth = null;
    return null;
  }

  private async syncRateLimitFromKv(isSearch: boolean, env: Env, force = false): Promise<void> {
    if (!env.AUTH_KV) return;
    const now = Date.now();
    const localUntil = isSearch ? this.searchRateLimitedUntilMs : this.apiRateLimitedUntilMs;
    const lastSync = isSearch ? this.lastSearchRlSyncMs : this.lastApiRlSyncMs;
    if (!force && (localUntil > now || now - lastSync < this.rlSyncIntervalMs)) {
      return;
    }
    if (isSearch) {
      this.lastSearchRlSyncMs = now;
    } else {
      this.lastApiRlSyncMs = now;
    }

    const key = isSearch ? KV_SPOTIFY_RL_SEARCH_KEY : KV_SPOTIFY_RL_API_KEY;
    const raw = await env.AUTH_KV.get(key).catch(() => null);
    if (!raw) return;

    let untilMs = 0;
    try {
      const parsed = JSON.parse(raw) as { untilMs?: unknown } | number;
      if (typeof parsed === "number") {
        untilMs = parsed;
      } else if (parsed && typeof parsed === "object" && typeof parsed.untilMs === "number") {
        untilMs = parsed.untilMs;
      }
    } catch {
      untilMs = Number(raw);
    }
    if (Number.isFinite(untilMs) && untilMs > now) {
      if (isSearch) {
        this.searchRateLimitedUntilMs = Math.max(this.searchRateLimitedUntilMs, untilMs);
      } else {
        this.apiRateLimitedUntilMs = Math.max(this.apiRateLimitedUntilMs, untilMs);
      }
    }
  }

  private async persistRateLimitToKv(
    isSearch: boolean,
    untilMs: number,
    waitS: number,
    env: Env,
  ): Promise<void> {
    if (!env.AUTH_KV) return;
    const key = isSearch ? KV_SPOTIFY_RL_SEARCH_KEY : KV_SPOTIFY_RL_API_KEY;
    await env.AUTH_KV.put(key, JSON.stringify({ untilMs }), {
      expirationTtl: Math.max(60, Math.ceil(waitS)),
    }).catch(() => undefined);
  }

  async hydrateRateLimitState(env: Env): Promise<{ searchCoolingS: number; apiCoolingS: number }> {
    await Promise.all([
      this.syncRateLimitFromKv(true, env, true),
      this.syncRateLimitFromKv(false, env, true),
    ]);
    return this.getRateLimitState();
  }

  getRateLimitState(): { searchCoolingS: number; apiCoolingS: number } {
    const now = Date.now();
    return {
      searchCoolingS: Math.max(0, Math.ceil((this.searchRateLimitedUntilMs - now) / 1000)),
      apiCoolingS: Math.max(0, Math.ceil((this.apiRateLimitedUntilMs - now) / 1000)),
    };
  }

  async proactiveRefreshOAuth(
    env: Env,
    renewWindowMs = 25 * 60_000,
  ): Promise<{ refreshed: boolean; mode: SpotifyAuthStatus["mode"]; expiresAt?: string }> {
    if (!this.isConfigured(env)) {
      return { refreshed: false, mode: "none" };
    }
    const stored = await this.loadOAuthRecord(env, true);
    const refreshToken = stored?.refreshToken || env.SPOTIFY_REFRESH_TOKEN?.trim();
    if (!refreshToken) {
      return { refreshed: false, mode: "client_credentials" };
    }
    if (stored && Date.now() < stored.expiresAtMs - renewWindowMs) {
      return {
        refreshed: false,
        mode: "oauth",
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
      };
    }
    const clientId = env.SPOTIFY_CLIENT_ID?.trim();
    const clientSecret = env.SPOTIFY_CLIENT_SECRET?.trim();
    if (!clientId || !clientSecret) {
      return { refreshed: false, mode: "none" };
    }
    const refreshed = await refreshOAuthToken({
      refreshToken,
      clientId,
      clientSecret,
      previous: stored,
      fetchFn: this.fetchFn,
    });
    if (!refreshed) {
      return {
        refreshed: false,
        mode: "client_credentials",
        expiresAt: stored ? new Date(stored.expiresAtMs).toISOString() : undefined,
      };
    }
    await this.saveOAuthRecord(refreshed, env);
    return {
      refreshed: true,
      mode: "oauth",
      expiresAt: new Date(refreshed.expiresAtMs).toISOString(),
    };
  }

  async getAuthStatus(env: Env): Promise<SpotifyAuthStatus> {
    const configured = this.isConfigured(env);
    const { kind } = this.resolveStore(env);
    const stored = await this.loadOAuthRecord(env);
    const hasEnvRefresh = Boolean(env.SPOTIFY_REFRESH_TOKEN?.trim());

    if (!configured) {
      return {
        configured: false,
        mode: "none",
        oauthConnected: false,
        storage: "none",
      };
    }

    if (stored) {
      const oauthRestricted = Date.now() < this.oauthForbiddenUntilMs;
      return {
        configured: true,
        mode: oauthRestricted ? "client_credentials" : "oauth",
        oauthConnected: true,
        oauthRestricted: oauthRestricted || undefined,
        oauthExpiresAt: new Date(stored.expiresAtMs).toISOString(),
        oauthDisplayName: stored.displayName,
        oauthMarket: stored.market,
        storage: kind,
      };
    }

    if (hasEnvRefresh) {
      const oauthRestricted = Date.now() < this.oauthForbiddenUntilMs;
      return {
        configured: true,
        mode: oauthRestricted ? "client_credentials" : "oauth",
        oauthConnected: true,
        oauthRestricted: oauthRestricted || undefined,
        storage: "env",
      };
    }

    return {
      configured: true,
      mode: "client_credentials",
      oauthConnected: false,
      storage: kind,
    };
  }

  private async fetchClientCredentialsToken(env: Env, forceRefresh: boolean): Promise<string | null> {
    const clientId = env.SPOTIFY_CLIENT_ID?.trim();
    const clientSecret = env.SPOTIFY_CLIENT_SECRET?.trim();
    if (!clientId || !clientSecret) return null;

    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedAppToken &&
      this.cachedAppToken.clientId === clientId &&
      now < this.cachedAppToken.expiresAtMs - 60_000
    ) {
      return this.cachedAppToken.token;
    }

    if (!forceRefresh && this.inflightApp) {
      return this.inflightApp;
    }

    const work = (async (): Promise<string | null> => {
      let res: Response;
      try {
        res = await this.fetchFn(TOKEN_URL, {
          method: "POST",
          headers: {
            Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: "grant_type=client_credentials",
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        console.error("[spotify] token fetch failed:", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
        return null;
      }

      if (!res.ok) {
        console.error("[spotify] token HTTP", res.status);
        return null;
      }
      const data = (await res.json().catch(() => null)) as {
        access_token?: string;
        expires_in?: number;
      } | null;
      if (!data?.access_token) return null;

      const expiresInMs = (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000;
      this.cachedAppToken = {
        clientId,
        token: data.access_token,
        expiresAtMs: Date.now() + expiresInMs,
      };
      return data.access_token;
    })();

    this.inflightApp = work;
    try {
      return await work;
    } finally {
      if (this.inflightApp === work) this.inflightApp = null;
    }
  }

  private async resolveOAuthToken(env: Env, forceRefresh: boolean): Promise<SpotifyOAuthTokenRecord | null> {
    const clientId = env.SPOTIFY_CLIENT_ID?.trim();
    const clientSecret = env.SPOTIFY_CLIENT_SECRET?.trim();
    if (!clientId || !clientSecret) return null;

    const stored = await this.loadOAuthRecord(env);
    const refreshToken = stored?.refreshToken || env.SPOTIFY_REFRESH_TOKEN?.trim();
    if (!refreshToken) return null;

    const now = Date.now();
    if (!forceRefresh && stored && stored.accessToken && now < stored.expiresAtMs - 60_000) {
      return stored;
    }

    if (!forceRefresh && env.AUTH_KV) {
      const fresh = await this.loadOAuthRecord(env, true);
      if (fresh && fresh.accessToken && Date.now() < fresh.expiresAtMs - 60_000) {
        return fresh;
      }
    }

    if (!forceRefresh && this.inflightOAuth) {
      return this.inflightOAuth;
    }

    const work = (async (): Promise<SpotifyOAuthTokenRecord | null> => {
      const refreshed = await refreshOAuthToken({
        refreshToken,
        clientId,
        clientSecret,
        previous: stored,
        fetchFn: this.fetchFn,
      });
      if (!refreshed) return null;
      await this.saveOAuthRecord(refreshed, env);
      return refreshed;
    })();

    this.inflightOAuth = work;
    try {
      return await work;
    } finally {
      if (this.inflightOAuth === work) this.inflightOAuth = null;
    }
  }

  async getAuthToken(env: Env, opts: { forceRefresh?: boolean } = {}): Promise<AuthResult | null> {
    if (!this.isConfigured(env)) return null;
    const forceRefresh = Boolean(opts.forceRefresh);

    if (Date.now() >= this.oauthForbiddenUntilMs) {
      const oauth = await this.resolveOAuthToken(env, forceRefresh);
      if (oauth) {
        return { token: oauth.accessToken, mode: "oauth", market: oauth.market };
      }
    }

    const appToken = await this.fetchClientCredentialsToken(env, forceRefresh);
    if (appToken) {
      return { token: appToken, mode: "client_credentials" };
    }

    return null;
  }

  async getAccessToken(env: Env): Promise<string | null> {
    const auth = await this.getAuthToken(env);
    return auth?.token ?? null;
  }

  private async apiGet<T>(pathOrUrl: string, env: Env): Promise<T | null> {
    const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${API_BASE}${pathOrUrl}`;
    if (!url.startsWith(API_BASE)) return null;

    const isSearch = url.startsWith(`${API_BASE}/search`);
    await this.syncRateLimitFromKv(isSearch, env);
    const now = Date.now();
    if (isSearch && now < this.searchRateLimitedUntilMs) return null;
    if (!isSearch && now < this.apiRateLimitedUntilMs) return null;

    let auth = await this.getAuthToken(env);
    if (!auth) return null;

    const send = async (token: string): Promise<Response | null> => {
      try {
        return await this.fetchFn(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        console.error("[spotify] apiGet failed:", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
        return null;
      }
    };

    let res = await send(auth.token);
    if (res?.status === 401) {
      if (auth.mode === "client_credentials") {
        this.cachedAppToken = null;
      } else if (auth.mode === "oauth" && this.cachedOAuth) {
        this.cachedOAuth = { ...this.cachedOAuth, expiresAtMs: 0 };
      }
      const nextAuth = await this.getAuthToken(env, { forceRefresh: true });
      if (!nextAuth) return null;
      auth = nextAuth;
      res = await send(auth.token);
      if (auth.mode === "oauth" && (res?.status === 401 || res?.status === 403)) {
        const appToken = await this.fetchClientCredentialsToken(env, false);
        if (appToken) {
          const fallbackRes = await send(appToken);
          if (fallbackRes?.ok) {
            this.oauthForbiddenUntilMs = Date.now() + 5 * 60_000;
            return (await fallbackRes.json().catch(() => null)) as T | null;
          }
          res = fallbackRes;
        }
      }
    } else if (res?.status === 403 && auth.mode === "oauth") {
      const appToken = await this.fetchClientCredentialsToken(env, false);
      if (appToken) {
        const fallbackRes = await send(appToken);
        if (fallbackRes?.ok) {
          this.oauthForbiddenUntilMs = Date.now() + 5 * 60_000;
          return (await fallbackRes.json().catch(() => null)) as T | null;
        }
        res = fallbackRes;
      }
    }

    if (!res || !res.ok) {
      if (res?.status === 429) {
        const retryHeader = Number(res.headers.get("retry-after") || "");
        const waitS = Number.isFinite(retryHeader) && retryHeader > 0
          ? Math.min(300, Math.max(15, Math.ceil(retryHeader)))
          : 60;
        const until = Date.now() + waitS * 1000;
        if (isSearch) {
          this.searchRateLimitedUntilMs = until;
        } else {
          this.apiRateLimitedUntilMs = until;
        }
        await this.persistRateLimitToKv(isSearch, until, waitS, env);
        console.error("[spotify] apiGet 429 cooldown", waitS + "s", new URL(url).pathname);
      } else if (res) {
        console.error("[spotify] apiGet HTTP", res.status, new URL(url).pathname);
      }
      return null;
    }
    return (await res.json().catch(() => null)) as T | null;
  }

  async resolveEmbed(kind: "track" | "album" | "playlist", id: string): Promise<SpotifyTrackInfo[]> {
    let res: Response;
    try {
      res = await this.fetchFn(`https://open.spotify.com/embed/${kind}/${encodeURIComponent(id)}`, {
        headers: {
          "User-Agent": DESKTOP_UA,
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return [];
    }
    if (!res.ok) return [];
    const html = await res.text();
    return this.parseEmbedHtml(html, kind, id);
  }

  parseEmbedHtml(html: string, kind: "track" | "album" | "playlist", id: string): SpotifyTrackInfo[] {
    const entity = this.extractNextDataEntity(html) ?? this.extractInitialStateEntity(html);
    if (!entity) return [];

    const name = typeof entity.name === "string" ? entity.name : typeof entity.title === "string" ? entity.title : "";
    const coverSources =
      (entity.coverArt as { sources?: SpotifyImage[] } | undefined)?.sources ??
      (entity.visualIdentity as { image?: SpotifyImage[] } | undefined)?.image;
    const cover = largestImage(coverSources);
    const subtitle = typeof entity.subtitle === "string" ? entity.subtitle.replace(/\u00A0/g, " ").trim() : "";

    if (kind === "track") {
      if (!name) return [];
      const artists = Array.isArray(entity.artists)
        ? entity.artists
            .map((a) =>
              a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string"
                ? (a as { name: string }).name.trim()
                : "",
            )
            .filter(Boolean)
        : [];
      const finalArtists =
        artists.length > 0
          ? artists
          : subtitle
            ? subtitle.split(",").map((s) => s.trim()).filter(Boolean)
            : ["Unknown Artist"];
      const durationMs = typeof entity.duration === "number" && Number.isFinite(entity.duration) ? entity.duration : 0;
      const track = this.cacheTrack({
        id,
        title: name,
        artists: finalArtists,
        album: undefined,
        durationMs,
        artworkUrl: cover,
        explicit: Boolean(entity.isExplicit),
      });
      return [track];
    }

    const trackList = Array.isArray(entity.trackList) ? entity.trackList : [];
    const out: SpotifyTrackInfo[] = [];
    for (const rawItem of trackList.slice(0, 80)) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const title = typeof item.title === "string" ? item.title : "";
      if (!title) continue;
      const uri = typeof item.uri === "string" ? item.uri : "";
      const trackId = uri.startsWith("spotify:track:") ? uri.slice("spotify:track:".length) : "";
      if (!trackId) continue;
      const itemSubtitle = typeof item.subtitle === "string" ? item.subtitle.replace(/\u00A0/g, " ") : "";
      const artists = itemSubtitle
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const durationMs = typeof item.duration === "number" && Number.isFinite(item.duration) ? item.duration : 0;
      out.push(
        this.cacheTrack({
          id: trackId,
          title,
          artists: artists.length > 0 ? artists : ["Unknown Artist"],
          album: kind === "album" ? name || undefined : undefined,
          albumId: kind === "album" ? id : undefined,
          durationMs,
          artworkUrl: kind === "album" ? cover : undefined,
          explicit: Boolean(item.isExplicit),
        }),
      );
    }
    return out;
  }

  private extractNextDataEntity(html: string): Record<string, unknown> | null {
    const match = html.match(NEXT_DATA_REGEX);
    if (!match) return null;
    try {
      const parsed = JSON.parse(match[1]) as {
        props?: { pageProps?: { state?: { data?: { entity?: Record<string, unknown> } } } };
      };
      return parsed.props?.pageProps?.state?.data?.entity ?? null;
    } catch {
      return null;
    }
  }

  private extractInitialStateEntity(html: string): Record<string, unknown> | null {
    const match = html.match(INITIAL_STATE_REGEX);
    if (!match) return null;
    const decoded = decodeBase64Utf8(match[1]);
    if (!decoded) return null;
    try {
      const parsed = JSON.parse(decoded) as {
        data?: { entity?: Record<string, unknown> };
        entity?: Record<string, unknown>;
      };
      return parsed.data?.entity ?? parsed.entity ?? null;
    } catch {
      return null;
    }
  }

  async searchTracks(query: string, market: string, limit: number, env: Env): Promise<SpotifyTrackInfo[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const spotifyRef = this.parseSpotifyUrl(trimmed);
    if (spotifyRef) {
      if (spotifyRef.kind === "track") {
        const track = await this.getTrack(spotifyRef.id, market, env);
        return track ? [track] : [];
      }
      if (spotifyRef.kind === "album") {
        return this.getAlbumTracks(spotifyRef.id, market, env);
      }
      return this.getPlaylistTracks(spotifyRef.id, market, env);
    }

    if (!this.isConfigured(env)) return [];

    const cappedLimit = Math.min(10, Math.max(1, limit));
    const data = await this.apiGet<{ tracks?: { items?: SpotifyTrackObj[] } }>(
      `/search?q=${encodeURIComponent(trimmed)}&type=track&limit=${cappedLimit}&market=${encodeURIComponent(market)}`,
      env,
    );
    const items = data?.tracks?.items ?? [];
    const results: SpotifyTrackInfo[] = [];
    for (const item of items) {
      const normalized = normalizeWebTrack(item);
      if (normalized) results.push(this.cacheTrack(normalized));
    }
    return results;
  }

  async getTrack(id: string, market: string, env: Env): Promise<SpotifyTrackInfo | null> {
    const cached = this.trackCache.get(id);
    if (cached) return cached;

    if (this.isConfigured(env)) {
      const data = await this.apiGet<SpotifyTrackObj>(
        `/tracks/${encodeURIComponent(id)}?market=${encodeURIComponent(market)}`,
        env,
      );
      if (data) {
        const normalized = normalizeWebTrack(data);
        if (normalized) return this.cacheTrack(normalized);
      }
    }

    const embedded = await this.resolveEmbed("track", id);
    return embedded[0] ?? null;
  }

  async getAlbumTracks(albumId: string, market: string, env: Env): Promise<SpotifyTrackInfo[]> {
    if (this.isConfigured(env)) {
      const album = await this.apiGet<SpotifyAlbumObj>(
        `/albums/${encodeURIComponent(albumId)}?market=${encodeURIComponent(market)}`,
        env,
      );
      if (album) {
        const cover = largestImage(album.images);
        const out: SpotifyTrackInfo[] = [];
        for (const item of album.tracks?.items ?? []) {
          const normalized = normalizeWebTrack(item, album.name, album.id ?? albumId, cover);
          if (normalized) out.push(this.cacheTrack(normalized));
        }

        let next = album.tracks?.next ?? null;
        let pages = 0;
        while (next && pages++ < 3 && out.length < 80) {
          const page = await this.apiGet<{ items?: SpotifyTrackObj[]; next?: string | null }>(next, env);
          if (!page) break;
          for (const item of page.items ?? []) {
            if (out.length >= 80) break;
            const normalized = normalizeWebTrack(item, album.name, album.id ?? albumId, cover);
            if (normalized) out.push(this.cacheTrack(normalized));
          }
          next = page.next ?? null;
        }

        if (out.length > 0) return out.slice(0, 80);
      }
    }

    return (await this.resolveEmbed("album", albumId)).slice(0, 80);
  }

  async getPlaylistTracks(playlistId: string, market: string, env: Env): Promise<SpotifyTrackInfo[]> {
    if (this.isConfigured(env)) {
      const data = await this.apiGet<{ items?: Array<{ track?: SpotifyTrackObj }>; next?: string | null }>(
        `/playlists/${encodeURIComponent(playlistId)}/tracks?limit=50&market=${encodeURIComponent(market)}`,
        env,
      );
      if (data?.items) {
        const out: SpotifyTrackInfo[] = [];
        for (const entry of data.items) {
          if (out.length >= 80) break;
          if (!entry?.track) continue;
          const normalized = normalizeWebTrack(entry.track);
          if (normalized) out.push(this.cacheTrack(normalized));
        }
        if (out.length > 0) return out;
      }
    }

    return (await this.resolveEmbed("playlist", playlistId)).slice(0, 80);
  }

  async getArtistTopTracks(artistId: string, market: string, env: Env): Promise<SpotifyTrackInfo[]> {
    if (!this.isConfigured(env)) return [];
    const data = await this.apiGet<{ tracks?: SpotifyTrackObj[] }>(
      `/artists/${encodeURIComponent(artistId)}/top-tracks?market=${encodeURIComponent(market)}`,
      env,
    );
    const direct: SpotifyTrackInfo[] = [];
    for (const item of (data?.tracks ?? []).slice(0, 80)) {
      const normalized = normalizeWebTrack(item);
      if (normalized) direct.push(this.cacheTrack(normalized));
    }
    if (direct.length > 0) return direct;

    // Fallback when /artists/{id}/top-tracks returns 403 in Spotify dev mode.
    const artist = await this.apiGet<{ name?: string }>(`/artists/${encodeURIComponent(artistId)}`, env);
    const artistName = artist?.name?.trim();
    if (!artistName) return [];

    const searchByArtist = async (query: string): Promise<SpotifyTrackObj[]> => {
      const found = await this.apiGet<{ tracks?: { items?: SpotifyTrackObj[] } }>(
        `/search?q=${encodeURIComponent(query)}&type=track&limit=10&market=${encodeURIComponent(market)}`,
        env,
      );
      return found?.tracks?.items ?? [];
    };

    let items = await searchByArtist(`artist:"${artistName}"`);
    if (items.length === 0) {
      items = await searchByArtist(artistName);
    }

    const matchingId = items.filter((item) => item.artists?.some((a) => a.id === artistId));
    const chosen = matchingId.length > 0 ? matchingId : items;
    const out: SpotifyTrackInfo[] = [];
    for (const item of chosen.slice(0, 80)) {
      const normalized = normalizeWebTrack(item);
      if (normalized) out.push(this.cacheTrack(normalized));
    }
    return out;
  }

  async getMetadata(
    query: { title: string; artist: string; album?: string; durationSec?: number; isrc?: string },
    market: string,
    env: Env,
  ): Promise<MochyMetadataResponse> {
    if (!this.isConfigured(env)) return {};

    const candidates: SpotifyTrackInfo[] = [];
    const cleanIsrc = query.isrc?.trim();
    if (cleanIsrc && cleanIsrc.length >= 10) {
      const byIsrc = await this.apiGet<{ tracks?: { items?: SpotifyTrackObj[] } }>(
        `/search?q=${encodeURIComponent(`isrc:${cleanIsrc}`)}&type=track&limit=5&market=${encodeURIComponent(market)}`,
        env,
      );
      for (const item of byIsrc?.tracks?.items ?? []) {
        const normalized = normalizeWebTrack(item);
        if (normalized) candidates.push(normalized);
      }
    }

    if (candidates.length === 0) {
      const q = `${query.title} ${query.artist}`.trim();
      if (!q) return {};
      const byText = await this.apiGet<{ tracks?: { items?: SpotifyTrackObj[] } }>(
        `/search?q=${encodeURIComponent(q)}&type=track&limit=8&market=${encodeURIComponent(market)}`,
        env,
      );
      for (const item of byText?.tracks?.items ?? []) {
        const normalized = normalizeWebTrack(item);
        if (normalized) candidates.push(normalized);
      }
    }

    if (candidates.length === 0) return {};

    const matchQuery = {
      title: query.title,
      artists: query.artist ? [query.artist] : [],
      album: query.album,
      durationMs: query.durationSec ? query.durationSec * 1000 : undefined,
      isrc: query.isrc,
    };

    let best: SpotifyTrackInfo | null = null;
    let bestScore = 0;
    for (const c of candidates) {
      const score = scoreTrack(matchQuery, {
        title: c.title,
        artist: c.artists.join(", "),
        album: c.album,
        durationMs: c.durationMs,
        isrc: c.isrc,
      });
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    const minScore = cleanIsrc ? 0.65 : 0.72;
    if (!best || bestScore < minScore) return {};

    const [albumDetail, artistDetail] = await Promise.all([
      best.albumId
        ? this.apiGet<SpotifyAlbumObj>(`/albums/${encodeURIComponent(best.albumId)}`, env)
        : Promise.resolve(null),
      best.artistId
        ? this.apiGet<{ genres?: string[] }>(`/artists/${encodeURIComponent(best.artistId)}`, env)
        : Promise.resolve(null),
    ]);

    return {
      album: albumDetail?.name ?? best.album,
      releaseDate: albumDetail?.release_date,
      genres: artistDetail?.genres?.length ? artistDetail.genres : undefined,
      label: albumDetail?.label,
      coverUrl: largestImage(albumDetail?.images) ?? best.artworkUrl,
      isrc: best.isrc,
    };
  }
}
