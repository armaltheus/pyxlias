import { parseFlacInfo, parseRetryAfter, probeAudioStream } from "../flac";
import { coreTitle, foldText, rankTracks, scoreTrack } from "../matcher";
import type {
  FetchLike,
  MochyMetadataResponse,
  MochyTrack,
  MonochromeKind,
  MonochromeServer,
  QualityTier,
  StreamOpenResult,
  TrackMatchQuery,
  TurnstileDetection,
} from "../types";
import { BackendHealthRegistry } from "./backend-health";
import { isJukeboxHost } from "./jukebox-auth";
import {
  MONOCHROME_VERIFY_URL,
  detectCloudflareTurnstile,
  isMonochromeHost,
} from "./turnstile";

const USER_AGENT = "Pxylias/1.7";
const BASE_HEADERS = { Accept: "application/json", "User-Agent": USER_AGENT };
const STREAM_HEADERS = { "User-Agent": USER_AGENT };
const RELAY_HEADERS = { ...BASE_HEADERS, "X-Relay-Client": "relay/2" };

const SESSION_HOSTS = new Set([
  "conductor.monochrome.st",
  "apiv2.monochrome.st",
  "apiv2n2.monochrome.st",
  "search-api.monochrome.st",
  "tracks.monochrome.st",
  "senl.monochrome.st",
]);

const VALID_KINDS = new Set<MonochromeKind>(["conductor", "streamer", "relay", "hifi"]);
const RELAY_ARTIST_SPLIT = /(?<! )&(?! )/;
const MAX_PLAY_ATTEMPTS = 3;
const MATCH_DEADLINE_MS = 9500;
const SEARCH_DEADLINE_MS = 5500;

export interface OpenStreamOptions {
  excludeServerUrl?: string;
  initialFailedRid?: string;
  retryDelayMs?: number;
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deprioritizeServer(servers: MonochromeServer[], excludeUrl?: string): MonochromeServer[] {
  if (!excludeUrl || servers.length <= 1) return servers;
  const preferred: MonochromeServer[] = [];
  const excluded: MonochromeServer[] = [];
  for (const s of servers) {
    if (s.url === excludeUrl) {
      excluded.push(s);
    } else {
      preferred.push(s);
    }
  }
  return preferred.length > 0 ? [...preferred, ...excluded] : servers;
}

export function buildSearchFallbackQueries(query: string, explicitTitle?: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const queries: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | undefined): void => {
    if (!candidate || queries.length >= 3) return;
    const clean = candidate.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(clean);
  };

  push(trimmed);
  if (explicitTitle?.trim()) {
    push(coreTitle(explicitTitle) || explicitTitle.trim());
  }
  push(coreTitle(trimmed));
  if (/[^\x00-\x7f]/.test(trimmed)) {
    push(foldText(trimmed));
  }
  const words = trimmed.split(/\s+/);
  if (words.length >= 5) {
    push(words.slice(2).join(" "));
  } else if (words.length === 4) {
    push(words.slice(1).join(" "));
  }
  return queries.slice(0, 3);
}

interface RawConductorTrack {
  id?: string | number;
  trackId?: string | number;
  title?: string;
  artistNames?: string[];
  artists?: Array<{ name?: string; displayName?: string; artistId?: string; id?: string }>;
  artistIds?: string[];
  albumTitle?: string;
  releaseTitle?: string;
  releaseId?: string;
  duration?: number;
  isrc?: string;
  artwork?: string;
  explicit?: boolean;
  playable?: boolean;
}

interface RawConductorRelease {
  id?: string;
  releaseId?: string;
  title?: string;
  artwork?: string;
  releaseDate?: string;
  label?: string;
  description?: string;
  tracks?: RawConductorTrack[];
}

interface RawConductorArtist {
  artistId?: string;
  id?: string;
  name?: string;
  genres?: string[];
  bio?: string;
  biography?: string;
  topTracks?: RawConductorTrack[];
}

interface RawRelayTrack {
  id?: string | number;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  isrc?: string;
}

interface RawHifiTrack {
  id?: string | number;
  title?: string;
  duration?: number;
  isrc?: string;
  explicit?: boolean;
  artist?: { id?: string | number; name?: string };
  artists?: Array<{ id?: string | number; name?: string }>;
  album?: { id?: string | number; title?: string; cover?: string };
  audioQuality?: string;
}

function normalizeDurationSec(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return raw > 10_000 ? Math.round(raw / 1000) : Math.round(raw);
}

function shouldAttachSession(serverUrl: string, session?: string): boolean {
  if (!session) return false;
  try {
    const host = new URL(serverUrl).hostname.toLowerCase();
    return SESSION_HOSTS.has(host) || host.endsWith(".monochrome.st");
  } catch {
    return false;
  }
}

function withSession(url: string, serverUrl: string, session?: string): string {
  if (!shouldAttachSession(serverUrl, session) || !session) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}s=${encodeURIComponent(session)}`;
}

const UNSUPPORTED_SPATIAL_RE = /^(mhm1|mha1|ac-?4)/i;
const DOLBY_ATMOS_CODEC_RE = /^(eac3[-_]?joc|ec[-+]?3|eac3|dolby\s*atmos|atmos)$/i;

interface ConductorPlayResponse {
  url?: string;
  rid?: string;
  exp?: number;
  quality?: string;
  lossless?: boolean;
  format?: string;
  codec?: string;
  bitrate?: number;
  atmos?: boolean;
  error?: string;
}

function appendSession(url: string, session?: string): string {
  if (!session) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}s=${encodeURIComponent(session)}`;
}

function isUnsupportedSpatialCodec(codec?: string): boolean {
  return UNSUPPORTED_SPATIAL_RE.test((codec ?? "").trim());
}

function isDolbyAtmosResponse(data: ConductorPlayResponse): boolean {
  if (data.atmos !== true) return false;
  const codec = (data.codec ?? "").trim();
  if (isUnsupportedSpatialCodec(codec)) return false;
  return !codec || DOLBY_ATMOS_CODEC_RE.test(codec);
}

function streamQualityTier(
  result: Extract<StreamOpenResult, { status: "ok" }>,
  preferAtmos = false,
): number {
  if (preferAtmos && result.atmos) return 5;
  const isHiRes =
    result.codec === "FLAC" &&
    ((result.bitDepth ?? 0) > 16 ||
      (result.sampleRate ?? 0) > 48_000 ||
      result.quality === "HI_RES_LOSSLESS");
  if (isHiRes) return 4;
  if (result.codec === "FLAC") return 3;
  if (result.quality === "HIGH") return 2;
  return 1;
}

function streamQualityScore(
  result: Extract<StreamOpenResult, { status: "ok" }>,
  preferAtmos = false,
): number {
  const tier = streamQualityTier(result, preferAtmos);
  const depth = result.bitDepth ?? (result.codec === "FLAC" ? 16 : 0);
  const rate = result.sampleRate ?? (result.codec === "FLAC" ? 44_100 : 0);
  const bitrate = result.bitrate ?? 0;
  return tier * 1_000_000_000 + depth * 1_000_000 + rate + bitrate;
}

function conductorQuality(quality: QualityTier): "low" | "high" | "lossless" {
  if (quality === "LOW") return "low";
  if (quality === "HIGH") return "high";
  return "lossless";
}

function hifiCoverUrl(cover?: string): string | undefined {
  if (!cover) return undefined;
  if (cover.startsWith("https://")) return cover;
  return `https://resources.tidal.com/images/${cover.replace(/-/g, "/")}/1280x1280.jpg`;
}

function normalizeConductorTrack(
  t: RawConductorTrack,
  kind: MonochromeKind,
  fallbackAlbum?: string,
  fallbackAlbumId?: string,
  fallbackArtwork?: string,
): MochyTrack | null {
  if (!t || t.playable === false) return null;
  const rawId = t.trackId ?? t.id;
  if (rawId === undefined || rawId === null || String(rawId).trim() === "") return null;
  if (!t.title) return null;

  const names =
    Array.isArray(t.artistNames) && t.artistNames.length > 0
      ? t.artistNames.filter(Boolean)
      : (t.artists ?? []).map((a) => a.displayName || a.name || "").filter(Boolean);
  const rawArtistId = t.artistIds?.[0] ?? t.artists?.[0]?.artistId ?? t.artists?.[0]?.id;
  const rawAlbumId = t.releaseId ?? fallbackAlbumId;

  return {
    id: `mc:${kind}:${String(rawId)}`,
    title: t.title,
    artist: names.join(", ") || "Unknown Artist",
    artistId: rawArtistId ? `mc:${kind}:${String(rawArtistId)}` : undefined,
    album: t.albumTitle ?? t.releaseTitle ?? fallbackAlbum,
    albumId: rawAlbumId ? `mc:${kind}:${String(rawAlbumId)}` : undefined,
    duration: normalizeDurationSec(t.duration),
    isrc: t.isrc || undefined,
    artworkURL: t.artwork ?? fallbackArtwork,
    explicit: Boolean(t.explicit),
    codec: "FLAC",
    quality: "LOSSLESS",
  };
}

function normalizeRelayTrack(t: RawRelayTrack): MochyTrack | null {
  if (!t || t.id === undefined || t.id === null || !t.title) return null;
  const artist = (t.artist ?? "")
    .split(RELAY_ARTIST_SPLIT)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(", ");
  return {
    id: `mc:relay:${String(t.id)}`,
    title: t.title,
    artist: artist || "Unknown Artist",
    album: t.album || undefined,
    duration: normalizeDurationSec(t.duration),
    isrc: t.isrc || undefined,
    codec: "FLAC",
    quality: "LOSSLESS",
  };
}

function normalizeHifiTrack(raw: unknown): MochyTrack | null {
  if (!raw || typeof raw !== "object") return null;
  const wrapper = raw as { item?: RawHifiTrack } & RawHifiTrack;
  const t = wrapper.item ?? wrapper;
  if (t.id === undefined || t.id === null || !t.title) return null;

  const artists =
    Array.isArray(t.artists) && t.artists.length > 0
      ? t.artists.map((a) => a.name || "").filter(Boolean)
      : t.artist?.name
        ? [t.artist.name]
        : [];
  const rawArtistId = t.artist?.id ?? t.artists?.[0]?.id;
  const rawAlbumId = t.album?.id;

  return {
    id: `mc:hifi:${String(t.id)}`,
    title: t.title,
    artist: artists.join(", ") || "Unknown Artist",
    artistId: rawArtistId !== undefined ? `mc:hifi:${String(rawArtistId)}` : undefined,
    album: t.album?.title || undefined,
    albumId: rawAlbumId !== undefined ? `mc:hifi:${String(rawAlbumId)}` : undefined,
    duration: normalizeDurationSec(t.duration),
    isrc: t.isrc || undefined,
    artworkURL: hifiCoverUrl(t.album?.cover),
    explicit: Boolean(t.explicit),
    codec: "FLAC",
    quality: t.audioQuality || "LOSSLESS",
  };
}

function extractHifiItems(json: unknown): unknown[] {
  if (!json || typeof json !== "object") return [];
  const root = json as { data?: { items?: unknown[]; tracks?: { items?: unknown[] } } | unknown[]; items?: unknown[] };
  if (Array.isArray(root.items)) return root.items;
  if (Array.isArray(root.data)) return root.data;
  if (root.data && typeof root.data === "object") {
    if (Array.isArray(root.data.items)) return root.data.items;
    if (Array.isArray(root.data.tracks?.items)) return root.data.tracks.items;
  }
  return [];
}

function orderServers(servers: MonochromeServer[], preferredKind?: MonochromeKind): MonochromeServer[] {
  if (!preferredKind) return servers;
  const matching = servers.filter((s) => s.kind === preferredKind);
  const rest = servers.filter((s) => s.kind !== preferredKind);
  return [...matching, ...rest];
}

function decodeHifiManifestUrl(data: Record<string, unknown>): string | null {
  const nested = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : data;
  const directUrl =
    typeof nested.OriginalTrackUrl === "string"
      ? nested.OriginalTrackUrl
      : typeof data.OriginalTrackUrl === "string"
        ? data.OriginalTrackUrl
        : null;
  if (directUrl && directUrl.startsWith("http")) return directUrl;

  const manifestMime = String(nested.manifestMimeType ?? data.manifestMimeType ?? "").toLowerCase();
  const manifestB64 =
    typeof nested.manifest === "string"
      ? nested.manifest
      : typeof data.manifest === "string"
        ? data.manifest
        : null;

  if (manifestB64 && (manifestMime.includes("vnd.tidal.bts") || !manifestMime)) {
    try {
      const decoded = JSON.parse(atob(manifestB64)) as { urls?: string[] };
      const first = decoded.urls?.find((u) => typeof u === "string" && u.startsWith("http"));
      if (first) return first;
    } catch {
      return null;
    }
  }

  return null;
}

function resolveRelativeUrl(base: string, target: string): string | null {
  try {
    return new URL(target, `${base}/`).toString();
  } catch {
    return null;
  }
}

export function parseMonochromeTrackId(id: string): { kind?: MonochromeKind; rawId: string } {
  if (id.startsWith("mc:")) {
    const rest = id.slice(3);
    const colon = rest.indexOf(":");
    if (colon > 0) {
      const prefix = rest.slice(0, colon) as MonochromeKind;
      if (VALID_KINDS.has(prefix)) {
        return { kind: prefix, rawId: rest.slice(colon + 1) };
      }
    }
    return { rawId: rest };
  }
  return { rawId: id };
}

export class MonochromeClient {
  private readonly fetchFn: FetchLike;
  private readonly waitUntil?: (promise: Promise<unknown>) => void;
  private readonly health?: BackendHealthRegistry;
  private readonly sessionResolver?: (
    server: MonochromeServer,
    opts?: { forceRenew?: boolean },
  ) => Promise<string | undefined>;

  constructor(
    deps: {
      fetchFn?: FetchLike;
      waitUntil?: (promise: Promise<unknown>) => void;
      health?: BackendHealthRegistry;
      sessionResolver?: (
        server: MonochromeServer,
        opts?: { forceRenew?: boolean },
      ) => Promise<string | undefined>;
    } = {},
  ) {
    const fn: FetchLike = deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.fetchFn = (input, init) => fn(input, init);
    this.waitUntil = deps.waitUntil;
    this.health = deps.health;
    this.sessionResolver = deps.sessionResolver;
  }

  private async resolveSession(
    server: MonochromeServer,
    fallbackMonoSession?: string,
    forceRenew = false,
  ): Promise<string | undefined> {
    if (isJukeboxHost(server.url)) {
      return this.sessionResolver?.(server, { forceRenew });
    }
    if (shouldAttachSession(server.url, fallbackMonoSession)) {
      return fallbackMonoSession;
    }
    return undefined;
  }

  private async getServerJson<T>(
    server: MonochromeServer,
    path: string,
    fallbackMonoSession?: string,
    headers: Record<string, string> = BASE_HEADERS,
    timeoutMs = 10_000,
  ): Promise<{ status: number; data: T | null; retryAfterS?: number; turnstile?: TurnstileDetection }> {
    const initialSession = await this.resolveSession(server, fallbackMonoSession, false);
    const res = await this.getJson<T>(
      appendSession(`${server.url}${path}`, initialSession),
      headers,
      timeoutMs,
    );
    if (res.status === 401 && isJukeboxHost(server.url) && this.sessionResolver) {
      const renewed = await this.resolveSession(server, fallbackMonoSession, true);
      if (renewed) {
        return this.getJson<T>(appendSession(`${server.url}${path}`, renewed), headers, timeoutMs);
      }
    }
    return res;
  }

  private async getJson<T>(
    url: string,
    headers: Record<string, string> = BASE_HEADERS,
    timeoutMs = 10_000,
  ): Promise<{ status: number; data: T | null; retryAfterS?: number; turnstile?: TurnstileDetection }> {
    let res: Response;
    const label = (() => {
      try {
        const u = new URL(url);
        return `${u.host}${u.pathname}`;
      } catch {
        return "invalid-url";
      }
    })();
    try {
      res = await this.fetchFn(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      console.error("[monochrome] fetch failed:", label, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      return { status: 0, data: null };
    }

    if (res.status === 429) {
      console.error("[monochrome] 429:", label);
      return { status: 429, data: null, retryAfterS: parseRetryAfter(res.headers.get("retry-after")) };
    }

    const rawText = await res.text().catch(() => "");
    const turnstile = detectCloudflareTurnstile(res, rawText, url);

    if (!res.ok) {
      console.error("[monochrome] HTTP", res.status, label);
      return { status: res.status, data: null, turnstile: turnstile.detected ? turnstile : undefined };
    }

    if (turnstile.detected) {
      return { status: res.status, data: null, turnstile };
    }

    let data: T | null = null;
    try {
      data = JSON.parse(rawText) as T;
    } catch {
      console.error("[monochrome] invalid JSON:", label);
    }
    return { status: res.status, data };
  }

  private recordSearchHealth(
    server: MonochromeServer,
    res: { status: number; retryAfterS?: number; turnstile?: TurnstileDetection },
    elapsedMs: number,
  ): void {
    if (!this.health) return;
    if (res.turnstile?.detected) {
      this.health.recordTurnstile(server, res.turnstile.reason ?? "turnstile_required");
    } else if (res.status === 429) {
      this.health.recordRateLimit(server, res.retryAfterS ?? 30);
    } else if (res.status === 0 || res.status >= 500) {
      this.health.recordFailure(server, res.status, `HTTP ${res.status || "offline"}`);
    } else if (res.status >= 200 && res.status < 300) {
      this.health.recordSuccess(server, elapsedMs, res.status);
    }
  }

  private recordStreamOutcome(
    server: MonochromeServer,
    result: StreamOpenResult,
    elapsedMs: number,
  ): void {
    if (!this.health) return;
    if (result.status === "ok") {
      this.health.recordSuccess(server, elapsedMs, 200);
    } else if (result.status === "rate_limited") {
      this.health.recordRateLimit(server, result.retryAfterS);
    } else if (result.status === "turnstile_required") {
      this.health.recordTurnstile(server, result.reason);
    } else if (result.status === "failed") {
      this.health.recordFailure(server, 502, result.reason);
    }
    // Intentionally leave 404 / not_found unpenalized since missing tracks are catalog gaps.
  }

  async searchTracks(
    query: string,
    servers: MonochromeServer[],
    limit = 15,
    session?: string,
    opts: { fallbackTitle?: string } = {},
  ): Promise<MochyTrack[]> {
    const queries = buildSearchFallbackQueries(query, opts.fallbackTitle);
    if (queries.length === 0) return [];
    const capped = Math.min(25, Math.max(1, limit));
    const ranked = this.health
      ? this.health.rankServers(servers, { skipTurnstile: servers.length > 1 })
      : servers;
    const startedAt = Date.now();

    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      if (i > 0 && Date.now() - startedAt >= SEARCH_DEADLINE_MS) break;
      const remainingMs = Math.max(2000, SEARCH_DEADLINE_MS - (Date.now() - startedAt));
      const timeoutMs =
        ranked.length > 1
          ? Math.min(3500, remainingMs)
          : i === 0
            ? 8000
            : Math.min(5000, remainingMs);

      for (const server of ranked) {
        const tracks = await this.searchOnServer(server, q, capped, session, timeoutMs);
        if (tracks.length > 0) return tracks;
      }
    }
    return [];
  }

  private async searchOnServer(
    server: MonochromeServer,
    query: string,
    limit: number,
    session?: string,
    timeoutMs = 10_000,
  ): Promise<MochyTrack[]> {
    const started = Date.now();
    if (server.kind === "conductor") {
      const res = await this.getServerJson<{ tracks?: RawConductorTrack[] }>(
        server,
        `/catalog/search/tracks?q=${encodeURIComponent(query)}&limit=${limit}`,
        session,
        BASE_HEADERS,
        timeoutMs,
      );
      this.recordSearchHealth(server, res, Date.now() - started);
      if (!res.data?.tracks) return [];
      return res.data.tracks
        .map((t) => normalizeConductorTrack(t, "conductor"))
        .filter((t): t is MochyTrack => t !== null)
        .slice(0, limit);
    }

    if (server.kind === "streamer") {
      const res = await this.getServerJson<{ tracks?: RawConductorTrack[] }>(
        server,
        `/search/tracks?q=${encodeURIComponent(query)}&limit=${limit}`,
        session,
        BASE_HEADERS,
        timeoutMs,
      );
      this.recordSearchHealth(server, res, Date.now() - started);
      if (!res.data?.tracks) return [];
      return res.data.tracks
        .map((t) => normalizeConductorTrack(t, "streamer"))
        .filter((t): t is MochyTrack => t !== null)
        .slice(0, limit);
    }

    if (server.kind === "relay") {
      const url = `${server.url}/search?q=${encodeURIComponent(query)}&n=${limit}`;
      const res = await this.getJson<{ data?: RawRelayTrack[] }>(url, RELAY_HEADERS, timeoutMs);
      this.recordSearchHealth(server, res, Date.now() - started);
      if (!res.data?.data) return [];
      return res.data.data
        .map(normalizeRelayTrack)
        .filter((t): t is MochyTrack => t !== null)
        .slice(0, limit);
    }

    // hifi (Tidal-compatible public instances)
    const url = `${server.url}/search/?s=${encodeURIComponent(query)}`;
    const res = await this.getJson<unknown>(url, BASE_HEADERS, timeoutMs);
    this.recordSearchHealth(server, res, Date.now() - started);
    if (!res.data) return [];
    return extractHifiItems(res.data)
      .map(normalizeHifiTrack)
      .filter((t): t is MochyTrack => t !== null)
      .slice(0, limit);
  }

  async getAlbumTracks(
    rawReleaseId: string,
    preferredKind: MonochromeKind | undefined,
    servers: MonochromeServer[],
    session?: string,
  ): Promise<MochyTrack[]> {
    for (const server of orderServers(servers, preferredKind)) {
      if (server.kind === "conductor") {
        const res = await this.getServerJson<RawConductorRelease>(
          server,
          `/catalog/releases/${encodeURIComponent(rawReleaseId)}`,
          session,
        );
        if (!res.data?.tracks?.length) continue;
        const albumTitle = res.data.title;
        const albumId = res.data.releaseId ?? res.data.id ?? rawReleaseId;
        const artwork = res.data.artwork;
        return res.data.tracks
          .slice(0, 80)
          .map((t) => normalizeConductorTrack(t, "conductor", albumTitle, albumId, artwork))
          .filter((t): t is MochyTrack => t !== null);
      }

      if (server.kind === "hifi") {
        const res = await this.getJson<unknown>(`${server.url}/album/?id=${encodeURIComponent(rawReleaseId)}`);
        if (!res.data) continue;
        const items = extractHifiItems(res.data)
          .slice(0, 80)
          .map(normalizeHifiTrack)
          .filter((t): t is MochyTrack => t !== null);
        if (items.length > 0) return items;
      }
    }
    return [];
  }

  async getArtistTracks(
    rawArtistId: string,
    preferredKind: MonochromeKind | undefined,
    servers: MonochromeServer[],
    session?: string,
  ): Promise<MochyTrack[]> {
    for (const server of orderServers(servers, preferredKind)) {
      if (server.kind === "conductor") {
        const res = await this.getServerJson<RawConductorArtist>(
          server,
          `/catalog/artists/${encodeURIComponent(rawArtistId)}`,
          session,
        );
        if (!res.data?.topTracks?.length) continue;
        return res.data.topTracks
          .slice(0, 80)
          .map((t) => normalizeConductorTrack(t, "conductor"))
          .filter((t): t is MochyTrack => t !== null);
      }

      if (server.kind === "hifi") {
        const res = await this.getJson<unknown>(`${server.url}/artist/?id=${encodeURIComponent(rawArtistId)}`);
        if (!res.data) continue;
        const items = extractHifiItems(res.data)
          .slice(0, 80)
          .map(normalizeHifiTrack)
          .filter((t): t is MochyTrack => t !== null);
        if (items.length > 0) return items;
      }
    }
    return [];
  }

  async getMetadata(
    query: { title: string; artist: string; album?: string; durationSec?: number; isrc?: string },
    servers: MonochromeServer[],
    session?: string,
  ): Promise<MochyMetadataResponse> {
    const conductorServers = servers.filter((s) => s.kind === "conductor");
    const searchText = `${query.artist} ${coreTitle(query.title) || query.title}`.trim();
    if (!searchText) return {};

    for (const server of conductorServers) {
      const res = await this.getServerJson<{ tracks?: RawConductorTrack[] }>(
        server,
        `/catalog/search/tracks?q=${encodeURIComponent(searchText)}&limit=8`,
        session,
      );
      const tracks = res.data?.tracks ?? [];
      if (tracks.length === 0) continue;

      const matchQuery: TrackMatchQuery = {
        title: query.title,
        artists: query.artist ? [query.artist] : [],
        album: query.album,
        durationMs: query.durationSec ? query.durationSec * 1000 : undefined,
        isrc: query.isrc,
      };

      let best: RawConductorTrack | null = null;
      let bestScore = 0;
      for (const t of tracks) {
        const artists = t.artistNames?.join(", ") || (t.artists ?? []).map((a) => a.displayName || a.name || "").join(", ");
        const score = scoreTrack(matchQuery, {
          title: t.title ?? "",
          artist: artists,
          album: t.albumTitle ?? t.releaseTitle,
          durationMs: normalizeDurationSec(t.duration) * 1000 || undefined,
          isrc: t.isrc,
        });
        if (score > bestScore) {
          bestScore = score;
          best = t;
        }
      }

      const minScore = query.isrc ? 0.65 : 0.72;
      if (!best || bestScore < minScore) continue;

      const releaseId = best.releaseId;
      const artistId = best.artistIds?.[0] ?? best.artists?.[0]?.artistId ?? best.artists?.[0]?.id;

      const [releaseRes, artistRes] = await Promise.all([
        releaseId
          ? this.getServerJson<RawConductorRelease>(
              server,
              `/catalog/releases/${encodeURIComponent(releaseId)}`,
              session,
            )
          : Promise.resolve({ status: 0, data: null }),
        artistId
          ? this.getServerJson<RawConductorArtist>(
              server,
              `/catalog/artists/${encodeURIComponent(artistId)}`,
              session,
            )
          : Promise.resolve({ status: 0, data: null }),
      ]);

      const rawDate = releaseRes.data?.releaseDate;
      const releaseDate = rawDate ? rawDate.slice(0, 10) : undefined;
      const genres = artistRes.data?.genres?.filter(Boolean);
      const about = releaseRes.data?.description || artistRes.data?.bio || artistRes.data?.biography || undefined;

      return {
        album: releaseRes.data?.title ?? best.albumTitle ?? best.releaseTitle,
        releaseDate,
        genres: genres?.length ? genres : undefined,
        label: releaseRes.data?.label || undefined,
        about,
        coverUrl: releaseRes.data?.artwork ?? best.artwork,
        isrc: best.isrc || undefined,
      };
    }

    return {};
  }

  async openStream(
    rawTrackId: string,
    preferredKind: MonochromeKind | undefined,
    quality: QualityTier,
    servers: MonochromeServer[],
    session?: string,
    atmos = false,
    opts: OpenStreamOptions = {},
  ): Promise<StreamOpenResult> {
    const ordered = orderServers(servers, preferredKind);
    const ranked = deprioritizeServer(
      this.health
        ? this.health.rankServers(ordered, { skipTurnstile: ordered.length > 1 })
        : ordered,
      opts.excludeServerUrl,
    );
    const deadlineMs = Date.now() + MATCH_DEADLINE_MS;
    let bestOk: Extract<StreamOpenResult, { status: "ok" }> | null = null;
    let bestFailure: StreamOpenResult = { status: "not_found" };

    for (const server of ranked) {
      const remainingMs = Math.max(2000, deadlineMs - Date.now());
      const playTimeoutMs = ranked.length > 1 ? Math.max(2500, Math.min(4500, remainingMs)) : 10_000;
      const probeTimeoutMs = ranked.length > 1 ? Math.max(2000, Math.min(3500, remainingMs)) : 8000;
      const opStartedAt = Date.now();
      const result = await this.openOnServer(server, rawTrackId, quality, session, atmos, {
        playTimeoutMs,
        probeTimeoutMs,
        initialFailedRid: server.url === opts.excludeServerUrl ? opts.initialFailedRid : undefined,
        retryDelayMs: opts.retryDelayMs,
      });
      this.recordStreamOutcome(server, result, Date.now() - opStartedAt);

      if (result.status === "ok") {
        if (!atmos) return result;
        if (!bestOk || streamQualityScore(result, true) > streamQualityScore(bestOk, true)) {
          bestOk = result;
        }
        if (bestOk.atmos) return bestOk;
        continue;
      }

      // Preserve the most actionable failure so callers see Turnstile/session/rate-limit requirements.
      if (result.status === "turnstile_required") {
        bestFailure = result;
      } else if (result.status === "session_required" && bestFailure.status !== "turnstile_required") {
        bestFailure = result;
      } else if (
        result.status === "rate_limited" &&
        bestFailure.status !== "turnstile_required" &&
        bestFailure.status !== "session_required"
      ) {
        bestFailure = result;
      } else if (result.status === "failed" && bestFailure.status === "not_found") {
        bestFailure = result;
      }
    }

    return bestOk ?? bestFailure;
  }

  async matchAndOpenStream(
    target: TrackMatchQuery,
    quality: QualityTier,
    servers: MonochromeServer[],
    session?: string,
    atmos = false,
    opts: OpenStreamOptions = {},
  ): Promise<StreamOpenResult> {
    const leadArtist = target.artists[0] ?? "";
    const titleCore = coreTitle(target.title) || target.title;
    const queries: string[] = [];
    const addQuery = (q: string): void => {
      const clean = q.trim();
      if (clean && !queries.includes(clean)) queries.push(clean);
    };
    addQuery(`${leadArtist} ${titleCore}`);
    if (/[^\x00-\x7f]/.test(`${leadArtist} ${target.title}`)) {
      addQuery(`${foldText(leadArtist)} ${titleCore || foldText(target.title)}`);
    }
    addQuery(titleCore);
    if (queries.length === 0) return { status: "not_found" };

    const preferHiRes = quality === "HI_RES_LOSSLESS";
    const preferParallel = preferHiRes || atmos;
    const targetTier = atmos ? 5 : preferHiRes ? 4 : 3;
    const startedAt = Date.now();
    const deadlineMs = startedAt + MATCH_DEADLINE_MS;
    const rankedServers = deprioritizeServer(
      this.health
        ? this.health.rankServers(servers, { skipTurnstile: servers.length > 1 })
        : servers,
      opts.excludeServerUrl,
    );
    let bestOk: Extract<StreamOpenResult, { status: "ok" }> | null = null;
    let bestFailure: StreamOpenResult = { status: "not_found" };

    for (const server of rankedServers) {
      if (Date.now() - startedAt >= MATCH_DEADLINE_MS) break;
      const remainingSearchMs = Math.max(2000, deadlineMs - Date.now());
      const searchTimeoutMs =
        rankedServers.length > 1 ? Math.max(2500, Math.min(4500, remainingSearchMs)) : 8000;
      let stoppedForServer = false;
      let serverOk = false;
      for (const query of queries) {
        if (Date.now() - startedAt >= MATCH_DEADLINE_MS) break;
        const tracks = await this.searchOnServer(server, query, 10, session, searchTimeoutMs);
        if (tracks.length === 0) continue;

        const ranked = rankTracks(target, tracks, (t) => ({
          title: t.title,
          artist: t.artist,
          album: t.album,
          durationMs: t.duration > 0 ? t.duration * 1000 : undefined,
          isrc: t.isrc,
        }));

        const targetIsrc = target.isrc?.trim().toUpperCase();
        const candidates = ranked
          .filter(({ item }) => {
            if (targetIsrc && item.isrc?.trim().toUpperCase() === targetIsrc) return true;
            if (!target.durationMs || item.duration <= 0) return true;
            return Math.abs(item.duration * 1000 - target.durationMs) <= 5000;
          })
          .slice(0, 2);

        const remainingMs = Math.max(2000, deadlineMs - Date.now());
        const timeouts = {
          playTimeoutMs: rankedServers.length > 1 ? Math.max(2500, Math.min(4500, remainingMs)) : 10_000,
          probeTimeoutMs: rankedServers.length > 1 ? Math.max(2000, Math.min(3500, remainingMs)) : 8000,
          initialFailedRid: server.url === opts.excludeServerUrl ? opts.initialFailedRid : undefined,
          retryDelayMs: opts.retryDelayMs,
        };

        if (preferParallel && candidates.length > 1) {
          // Open both top candidates in parallel to stay within Mochy Desktop's 10s stream timeout.
          const outcomes = await Promise.all(
            candidates.map(async ({ item }) => {
              const { rawId } = parseMonochromeTrackId(item.id);
              const t0 = Date.now();
              const res = await this.openOnServer(server, rawId, quality, session, atmos, timeouts);
              this.recordStreamOutcome(server, res, Date.now() - t0);
              return res;
            }),
          );
          for (const result of outcomes) {
            if (result.status === "ok") {
              serverOk = true;
              if (!bestOk || streamQualityScore(result, atmos) > streamQualityScore(bestOk, atmos)) {
                bestOk = result;
              }
              if (streamQualityTier(bestOk, atmos) >= targetTier) return bestOk;
              continue;
            }
            if (result.status === "turnstile_required") {
              bestFailure = result;
              stoppedForServer = true;
            } else if (result.status === "session_required") {
              if (bestFailure.status !== "turnstile_required") bestFailure = result;
              stoppedForServer = true;
            } else if (result.status === "rate_limited") {
              if (bestFailure.status !== "turnstile_required" && bestFailure.status !== "session_required") {
                bestFailure = result;
              }
              stoppedForServer = true;
            } else if (result.status === "failed" && bestFailure.status === "not_found") {
              bestFailure = result;
            }
          }
        } else {
          for (const { item } of candidates) {
            if (Date.now() - startedAt >= MATCH_DEADLINE_MS && bestOk) return bestOk;
            const { rawId } = parseMonochromeTrackId(item.id);
            const t0 = Date.now();
            const result = await this.openOnServer(server, rawId, quality, session, atmos, timeouts);
            this.recordStreamOutcome(server, result, Date.now() - t0);
            if (result.status === "ok") {
              serverOk = true;
              if (!preferParallel) return result;
              if (!bestOk || streamQualityScore(result, atmos) > streamQualityScore(bestOk, atmos)) {
                bestOk = result;
              }
              if (streamQualityTier(bestOk, atmos) >= targetTier) return bestOk;
              continue;
            }

            if (result.status === "turnstile_required") {
              bestFailure = result;
              stoppedForServer = true;
              break;
            }
            if (result.status === "session_required") {
              if (bestFailure.status !== "turnstile_required") bestFailure = result;
              stoppedForServer = true;
              break;
            }
            if (result.status === "rate_limited") {
              if (bestFailure.status !== "turnstile_required" && bestFailure.status !== "session_required") {
                bestFailure = result;
              }
              stoppedForServer = true;
              break;
            }
            if (result.status === "failed" && bestFailure.status === "not_found") {
              bestFailure = result;
            }
          }
        }

        if (stoppedForServer || serverOk) break;
      }

      if (bestOk && streamQualityTier(bestOk, atmos) >= targetTier) {
        return bestOk;
      }
    }

    return bestOk ?? bestFailure;
  }

  private async openOnServer(
    server: MonochromeServer,
    rawTrackId: string,
    quality: QualityTier,
    session?: string,
    atmos = false,
    timeouts: {
      playTimeoutMs?: number;
      probeTimeoutMs?: number;
      initialFailedRid?: string;
      retryDelayMs?: number;
    } = {},
  ): Promise<StreamOpenResult> {
    if (server.kind === "conductor") {
      return this.openConductor(server, rawTrackId, quality, session, atmos, timeouts);
    }
    if (server.kind === "streamer") {
      return this.openStreamer(server, rawTrackId, quality, session, timeouts.probeTimeoutMs);
    }
    if (server.kind === "relay") {
      return this.openRelay(server, rawTrackId, timeouts.playTimeoutMs);
    }
    return this.openHifi(server, rawTrackId, quality, timeouts);
  }

  private reportPlay(server: MonochromeServer, rid: string, ok: boolean, ms: number, lossless: boolean): void {
    const task = this.fetchFn(`${server.url}/v2/report/${encodeURIComponent(rid)}`, {
      method: "POST",
      headers: { "User-Agent": USER_AGENT, "Content-Type": "text/plain" },
      body: JSON.stringify({ ok, ms, lossless }),
      signal: AbortSignal.timeout(5000),
    })
      .then((res) => res.body?.cancel().catch(() => undefined))
      .catch(() => undefined);

    if (this.waitUntil) {
      this.waitUntil(task);
    }
  }

  private async openConductor(
    server: MonochromeServer,
    rawTrackId: string,
    quality: QualityTier,
    session?: string,
    atmos = false,
    timeouts: {
      playTimeoutMs?: number;
      probeTimeoutMs?: number;
      initialFailedRid?: string;
      retryDelayMs?: number;
    } = {},
  ): Promise<StreamOpenResult> {
    const playTimeoutMs = timeouts.playTimeoutMs ?? 10_000;
    const probeTimeoutMs = timeouts.probeTimeoutMs ?? 8000;
    const q = conductorQuality(quality);
    let atmosActive = Boolean(atmos && q === "lossless");
    let activeSession = await this.resolveSession(server, session, false);
    let retriedAuth = false;
    let failedRid: string | undefined = timeouts.initialFailedRid;

    for (let attempt = 0; attempt < MAX_PLAY_ATTEMPTS; attempt++) {
      const qsParts = [`q=${q}`];
      if (atmosActive) qsParts.push("atmos=true");
      if (failedRid) qsParts.push(`failed=${encodeURIComponent(failedRid)}`);
      const playUrl = appendSession(
        `${server.url}/v2/play/${encodeURIComponent(rawTrackId)}?${qsParts.join("&")}`,
        activeSession,
      );
      const res = await this.getJson<ConductorPlayResponse>(playUrl, BASE_HEADERS, playTimeoutMs);

      if (res.status === 401) {
        if (!retriedAuth && isJukeboxHost(server.url) && this.sessionResolver) {
          const renewed = await this.resolveSession(server, session, true);
          if (renewed) {
            activeSession = renewed;
            retriedAuth = true;
            attempt--;
            continue;
          }
        }
        if (res.turnstile?.detected) {
          return {
            status: "turnstile_required",
            server: server.name,
            reason: res.turnstile.reason ?? "monochrome_session_required",
            verifyUrl: res.turnstile.verifyUrl ?? MONOCHROME_VERIFY_URL,
          };
        }
        return { status: "session_required", server: server.name };
      }
      if (res.turnstile?.detected) {
        return {
          status: "turnstile_required",
          server: server.name,
          reason: res.turnstile.reason ?? "turnstile_html",
          verifyUrl: res.turnstile.verifyUrl ?? MONOCHROME_VERIFY_URL,
        };
      }
      if (res.status === 429) {
        return { status: "rate_limited", retryAfterS: res.retryAfterS ?? 5 };
      }
      if (res.status === 404 && attempt === 0) {
        return this.tryConductorListen(server, rawTrackId, q, q === "lossless", activeSession, probeTimeoutMs);
      }
      if (res.status === 404) {
        return { status: "not_found" };
      }
      if (!res.data?.url) {
        if ((res.status === 0 || res.status >= 500) && attempt + 1 < MAX_PLAY_ATTEMPTS) {
          await delayMs(timeouts.retryDelayMs ?? 200);
          continue;
        }
        return { status: "failed", reason: `${server.name} returned HTTP ${res.status || "offline"}` };
      }

      // Skip MPEG-H 3D / Sony 360RA / AC-4 since Mochy's Atmos path expects E-AC-3 JOC.
      if (atmosActive && res.data.atmos === true && isUnsupportedSpatialCodec(res.data.codec)) {
        atmosActive = false;
        failedRid = undefined;
        continue;
      }

      const audioUrl = resolveRelativeUrl(server.url, res.data.url);
      if (!audioUrl) {
        return { status: "failed", reason: `${server.name} returned an invalid stream URL` };
      }
      const rid = res.data.rid;
      const gotDolbyAtmos = isDolbyAtmosResponse(res.data);
      const requireFlac = q === "lossless" && !gotDolbyAtmos;

      const started = Date.now();
      const probe = await probeAudioStream(audioUrl, STREAM_HEADERS, this.fetchFn, probeTimeoutMs);
      const elapsedMs = Math.max(0, Date.now() - started);

      if (probe.status === 429) {
        if (rid) this.reportPlay(server, rid, false, elapsedMs, false);
        return { status: "rate_limited", retryAfterS: probe.retryAfterS ?? 5 };
      }

      if (probe.ok && (!requireFlac || probe.flac != null)) {
        if (rid) this.reportPlay(server, rid, true, elapsedMs, Boolean(probe.flac));
        if (gotDolbyAtmos) {
          return {
            status: "ok",
            streamUrl: audioUrl,
            upstreamHeaders: STREAM_HEADERS,
            codec: "DOLBY ATMOS",
            format: res.data.format || probe.format || "m4a",
            quality: "DOLBY_ATMOS",
            atmos: true,
            bitrate: typeof res.data.bitrate === "number" ? res.data.bitrate : undefined,
            serverUrl: server.url,
            ...(rid ? { rid } : {}),
          };
        }
        const codec = probe.flac ? "FLAC" : probe.codec ?? (q === "lossless" ? "FLAC" : "AAC");
        const format = probe.flac ? "flac" : probe.format ?? (q === "lossless" ? "flac" : "m4a");
        const label = probe.flac?.hiRes
          ? "HI_RES_LOSSLESS"
          : probe.flac
            ? "LOSSLESS"
            : quality;
        return {
          status: "ok",
          streamUrl: audioUrl,
          upstreamHeaders: STREAM_HEADERS,
          codec,
          format,
          quality: label,
          sampleRate: probe.flac?.sampleRate,
          bitDepth: probe.flac?.bitsPerSample,
          serverUrl: server.url,
          ...(rid ? { rid } : {}),
        };
      }

      if (rid) this.reportPlay(server, rid, false, elapsedMs, false);
      if (!rid) break;
      failedRid = rid;
    }

    if (q === "lossless") {
      const highFallback = await this.tryConductorHighFallback(
        server,
        rawTrackId,
        activeSession,
        timeouts,
      );
      if (highFallback) return highFallback;
    }

    return { status: "failed", reason: `${server.name} did not return a playable stream` };
  }

  private async tryConductorHighFallback(
    server: MonochromeServer,
    rawTrackId: string,
    session?: string,
    timeouts: { playTimeoutMs?: number; probeTimeoutMs?: number } = {},
  ): Promise<StreamOpenResult | null> {
    const playUrl = appendSession(
      `${server.url}/v2/play/${encodeURIComponent(rawTrackId)}?q=high`,
      session,
    );
    const res = await this.getJson<ConductorPlayResponse>(
      playUrl,
      BASE_HEADERS,
      timeouts.playTimeoutMs ?? 10_000,
    );
    if (res.turnstile?.detected) {
      return {
        status: "turnstile_required",
        server: server.name,
        reason: res.turnstile.reason ?? "turnstile_html",
        verifyUrl: res.turnstile.verifyUrl ?? MONOCHROME_VERIFY_URL,
      };
    }
    if (res.status === 401) return { status: "session_required", server: server.name };
    if (res.status === 429) return { status: "rate_limited", retryAfterS: res.retryAfterS ?? 5 };
    if (!res.data?.url) return null;

    const audioUrl = resolveRelativeUrl(server.url, res.data.url);
    if (!audioUrl) return null;
    const rid = res.data.rid;

    const started = Date.now();
    const probe = await probeAudioStream(
      audioUrl,
      STREAM_HEADERS,
      this.fetchFn,
      timeouts.probeTimeoutMs ?? 8000,
    );
    const elapsedMs = Math.max(0, Date.now() - started);

    if (probe.status === 429) {
      if (rid) this.reportPlay(server, rid, false, elapsedMs, false);
      return { status: "rate_limited", retryAfterS: probe.retryAfterS ?? 5 };
    }
    if (!probe.ok) {
      if (rid) this.reportPlay(server, rid, false, elapsedMs, false);
      return null;
    }
    if (rid) this.reportPlay(server, rid, true, elapsedMs, Boolean(probe.flac));
    return {
      status: "ok",
      streamUrl: audioUrl,
      upstreamHeaders: STREAM_HEADERS,
      codec: probe.flac ? "FLAC" : probe.codec ?? "AAC",
      format: probe.flac ? "flac" : probe.format ?? "m4a",
      quality: probe.flac?.hiRes ? "HI_RES_LOSSLESS" : probe.flac ? "LOSSLESS" : "HIGH",
      sampleRate: probe.flac?.sampleRate,
      bitDepth: probe.flac?.bitsPerSample,
      serverUrl: server.url,
      ...(rid ? { rid } : {}),
    };
  }

  private async tryConductorListen(
    server: MonochromeServer,
    rawTrackId: string,
    q: "low" | "high" | "lossless",
    wantFlac: boolean,
    session?: string,
    probeTimeoutMs = 8000,
  ): Promise<StreamOpenResult> {
    const listenUrl = appendSession(
      `${server.url}/listen/${encodeURIComponent(rawTrackId)}?q=${q}`,
      session,
    );
    const probe = await probeAudioStream(listenUrl, STREAM_HEADERS, this.fetchFn, probeTimeoutMs);
    if (probe.status === 401 && isMonochromeHost(server.url)) {
      return {
        status: "turnstile_required",
        server: server.name,
        reason: "monochrome_session_required",
        verifyUrl: MONOCHROME_VERIFY_URL,
      };
    }
    if (probe.status === 401) return { status: "session_required", server: server.name };
    if (probe.status === 429) return { status: "rate_limited", retryAfterS: probe.retryAfterS ?? 5 };
    if (probe.status === 404) return { status: "not_found" };
    if (!probe.ok || (wantFlac && !probe.flac)) {
      return { status: "not_found" };
    }
    return {
      status: "ok",
      streamUrl: listenUrl,
      upstreamHeaders: STREAM_HEADERS,
      codec: probe.flac ? "FLAC" : probe.codec ?? "AAC",
      format: probe.flac ? "flac" : probe.format ?? "m4a",
      quality: probe.flac?.hiRes ? "HI_RES_LOSSLESS" : probe.flac ? "LOSSLESS" : q.toUpperCase(),
      sampleRate: probe.flac?.sampleRate,
      bitDepth: probe.flac?.bitsPerSample,
      serverUrl: server.url,
    };
  }

  private async openStreamer(
    server: MonochromeServer,
    rawTrackId: string,
    quality: QualityTier,
    session?: string,
    probeTimeoutMs = 8000,
  ): Promise<StreamOpenResult> {
    const streamUrl = withSession(`${server.url}/track/${encodeURIComponent(rawTrackId)}`, server.url, session);
    const probe = await probeAudioStream(streamUrl, STREAM_HEADERS, this.fetchFn, probeTimeoutMs);
    if (probe.status === 401 && isMonochromeHost(server.url)) {
      return {
        status: "turnstile_required",
        server: server.name,
        reason: "monochrome_session_required",
        verifyUrl: MONOCHROME_VERIFY_URL,
      };
    }
    if (probe.status === 401) return { status: "session_required", server: server.name };
    if (probe.status === 429) return { status: "rate_limited", retryAfterS: probe.retryAfterS ?? 5 };
    if (probe.status === 404) return { status: "not_found" };
    if (!probe.ok) return { status: "failed", reason: `${server.name} gave no playable stream` };
    return {
      status: "ok",
      streamUrl,
      upstreamHeaders: STREAM_HEADERS,
      codec: probe.flac ? "FLAC" : probe.codec ?? "FLAC",
      format: probe.flac ? "flac" : probe.format ?? "flac",
      quality: probe.flac?.hiRes ? "HI_RES_LOSSLESS" : probe.flac ? "LOSSLESS" : quality,
      sampleRate: probe.flac?.sampleRate,
      bitDepth: probe.flac?.bitsPerSample,
      serverUrl: server.url,
    };
  }

  private async openRelay(
    server: MonochromeServer,
    rawTrackId: string,
    timeoutMs = 10_000,
  ): Promise<StreamOpenResult> {
    const url = `${server.url}/s/${encodeURIComponent(rawTrackId)}?q=flac`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        headers: { ...RELAY_HEADERS, Range: "bytes=0-41" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { status: "failed", reason: `${server.name} did not answer` };
    }

    if (res.status === 429) {
      await res.body?.cancel().catch(() => undefined);
      return { status: "rate_limited", retryAfterS: parseRetryAfter(res.headers.get("retry-after")) };
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return { status: "not_found" };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { status: "failed", reason: `${server.name} returned HTTP ${res.status}` };
    }

    const relayLink = res.headers.get("x-relay-stream");
    const head = new Uint8Array(await res.arrayBuffer().catch(() => new ArrayBuffer(0))).subarray(0, 42);
    if (!relayLink) {
      return { status: "failed", reason: `${server.name} missing X-Relay-Stream header` };
    }

    let expectedOrigin: string;
    let resolvedLink: string;
    try {
      expectedOrigin = new URL(server.url).origin;
      const parsedLink = new URL(relayLink, `${server.url}/`);
      if (parsedLink.origin !== expectedOrigin) {
        return { status: "failed", reason: `${server.name} returned cross-origin relay URL` };
      }
      resolvedLink = parsedLink.toString();
    } catch {
      return { status: "failed", reason: `${server.name} returned invalid relay URL` };
    }

    const flac = parseFlacInfo(head);
    return {
      status: "ok",
      streamUrl: resolvedLink,
      upstreamHeaders: STREAM_HEADERS,
      codec: "FLAC",
      format: "flac",
      quality: flac?.hiRes ? "HI_RES_LOSSLESS" : "LOSSLESS",
      sampleRate: flac?.sampleRate,
      bitDepth: flac?.bitsPerSample,
      serverUrl: server.url,
    };
  }

  private async openHifi(
    server: MonochromeServer,
    rawTrackId: string,
    quality: QualityTier,
    timeouts: { playTimeoutMs?: number; probeTimeoutMs?: number } = {},
  ): Promise<StreamOpenResult> {
    const qualities: QualityTier[] =
      quality === "HI_RES_LOSSLESS"
        ? ["HI_RES_LOSSLESS", "LOSSLESS", "HIGH"]
        : quality === "LOSSLESS"
          ? ["LOSSLESS", "HIGH"]
          : quality === "HIGH"
            ? ["HIGH", "LOW"]
            : ["LOW"];

    let sawServerFailure = false;
    let lastFailStatus = 0;

    for (const q of qualities) {
      const res = await this.getJson<Record<string, unknown>>(
        `${server.url}/track/?id=${encodeURIComponent(rawTrackId)}&quality=${encodeURIComponent(q)}`,
        BASE_HEADERS,
        timeouts.playTimeoutMs ?? 10_000,
      );
      if (res.status === 429) return { status: "rate_limited", retryAfterS: res.retryAfterS ?? 5 };
      if (res.status === 404) return { status: "not_found" };
      if (res.status === 0 || res.status >= 500) {
        sawServerFailure = true;
        lastFailStatus = res.status;
        break;
      }
      if (!res.data) continue;

      const streamUrl = decodeHifiManifestUrl(res.data);
      if (!streamUrl) continue;

      const probe = await probeAudioStream(
        streamUrl,
        STREAM_HEADERS,
        this.fetchFn,
        timeouts.probeTimeoutMs ?? 8000,
      );
      if (probe.status === 429) return { status: "rate_limited", retryAfterS: probe.retryAfterS ?? 5 };
      if (!probe.ok) {
        if (probe.status === 0 || probe.status >= 500) {
          sawServerFailure = true;
          lastFailStatus = probe.status;
        }
        continue;
      }

      const codec = probe.flac ? "FLAC" : probe.codec ?? (q === "HIGH" || q === "LOW" ? "AAC" : "FLAC");
      const format = probe.flac ? "flac" : probe.format ?? (q === "HIGH" || q === "LOW" ? "m4a" : "flac");
      return {
        status: "ok",
        streamUrl,
        upstreamHeaders: STREAM_HEADERS,
        codec,
        format,
        quality: probe.flac?.hiRes ? "HI_RES_LOSSLESS" : probe.flac ? "LOSSLESS" : q,
        sampleRate: probe.flac?.sampleRate,
        bitDepth: probe.flac?.bitsPerSample,
        serverUrl: server.url,
      };
    }

    if (sawServerFailure) {
      return { status: "failed", reason: `${server.name} returned HTTP ${lastFailStatus || "offline"}` };
    }
    return { status: "not_found" };
  }
}
