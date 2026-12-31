export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;
  SPOTIFY_REFRESH_TOKEN?: string;
  MONOCHROME_SERVERS?: string;
  BACKEND_SERVERS?: string;
  HIFI_UPTIME_URL?: string;
  MONOCHROME_SESSION?: string;
  JUKEBOX_API_KEY?: string;
  JUKEBOX_SESSION?: string;
  PROXY_SECRET?: string;
  DEFAULT_MARKET?: string;
  AUTH_KV?: KvNamespaceLike;
}

export type SpotifyAuthMode = "oauth" | "client_credentials" | "none";

export interface SpotifyOAuthTokenRecord {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  scope?: string;
  displayName?: string;
  market?: string;
  updatedAtMs: number;
}

export interface SpotifyTokenStore {
  load(): Promise<SpotifyOAuthTokenRecord | null>;
  save(record: SpotifyOAuthTokenRecord): Promise<void>;
  clear(): Promise<void>;
}

export interface SpotifyAuthStatus {
  configured: boolean;
  mode: SpotifyAuthMode;
  oauthConnected: boolean;
  oauthRestricted?: boolean;
  oauthExpiresAt?: string;
  oauthDisplayName?: string;
  oauthMarket?: string;
  storage: "kv" | "local" | "memory" | "env" | "none";
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type QualityTier = "LOSSLESS" | "HI_RES_LOSSLESS" | "HIGH" | "LOW";
export type SourceMode = "auto" | "spotify" | "conductor" | "monochrome";
export type StreamProviderMode = "jukebox_spectrima" | "rotate_all" | "spectrima" | "jukebox" | "monochrome";
export type StreamMode = "proxy" | "direct";
export type LyricsSourceMode = "auto" | "lastwave" | "megalobiz" | "lyricsovh";
export type MonochromeKind = "conductor" | "streamer" | "relay" | "hifi";

export interface MonochromeServer {
  url: string;
  kind: MonochromeKind;
  name: string;
}

export interface MochyTrack {
  id: string;
  title: string;
  artist: string;
  artistId?: string;
  album?: string;
  albumId?: string;
  duration: number;
  isrc?: string;
  artworkURL?: string;
  explicit?: boolean;
  codec?: string;
  quality?: string;
  sampleRate?: number;
  bitDepth?: number;
}

export interface MochyStreamResponse {
  url: string;
  format: string;
  codec: string;
  quality: string;
  sampleRate?: number;
  bitDepth?: number;
  atmos?: boolean;
  bitrate?: number;
}

export interface MochyMetadataResponse {
  album?: string;
  releaseDate?: string;
  genres?: string[];
  label?: string;
  about?: string;
  coverUrl?: string;
  isrc?: string;
}

export interface MochyLyricsResponse {
  syncedLyrics?: string;
  plainLyrics?: string;
  source?: string;
  syncType?: "word" | "line" | "plain";
}

export interface SpotifyTrackInfo {
  id: string;
  title: string;
  artists: string[];
  artistId?: string;
  album?: string;
  albumId?: string;
  durationMs: number;
  isrc?: string;
  artworkUrl?: string;
  explicit?: boolean;
}

export interface FlacInfo {
  bitsPerSample: number;
  sampleRate: number;
  hiRes: boolean;
}

export interface StreamProbeResult {
  ok: boolean;
  status: number;
  retryAfterS?: number;
  flac?: FlacInfo | null;
  codec?: string;
  format?: string;
  contentType?: string;
}

export type TurnstileReason =
  | "cf_mitigated_challenge"
  | "turnstile_html"
  | "monochrome_session_required";

export interface TurnstileDetection {
  detected: boolean;
  reason?: TurnstileReason;
  status?: number;
  server?: string;
  verifyUrl?: string;
  message?: string;
}

export interface MonochromeStatusReport {
  ok: boolean;
  state: "session_active" | "turnstile_required" | "rate_limited" | "unreachable";
  turnstileRequired: boolean;
  reason?: TurnstileReason;
  httpStatus: number;
  server: string;
  verifyUrl: string;
  message: string;
  checkedAt: string;
}

export interface ProxyReopenMeta {
  id: string;
  q: QualityTier;
  a?: boolean;
  p?: StreamProviderMode;
  ms?: string;
  srv?: string;
  rid?: string;
  m?: string;
}

export type StreamOpenResult =
  | {
      status: "ok";
      streamUrl: string;
      upstreamHeaders?: Record<string, string>;
      codec: string;
      format: string;
      quality: string;
      sampleRate?: number;
      bitDepth?: number;
      atmos?: boolean;
      bitrate?: number;
      serverUrl?: string;
      rid?: string;
    }
  | { status: "turnstile_required"; server: string; reason: TurnstileReason; verifyUrl: string }
  | { status: "session_required"; server: string }
  | { status: "rate_limited"; retryAfterS: number }
  | { status: "not_found" }
  | { status: "failed"; reason: string };

export interface RequestConfig {
  quality: QualityTier;
  source: SourceMode;
  market: string;
  streamMode: StreamMode;
  lyricsSource: LyricsSourceMode;
  atmos: boolean;
  streamProvider: StreamProviderMode;
  monochromeServer?: string;
  monoSession?: string;
  jukeboxSession?: string;
}

export interface TrackMatchQuery {
  title: string;
  artists: string[];
  album?: string;
  durationMs?: number;
  isrc?: string;
}

export interface TrackMatchCandidate {
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  isrc?: string;
}

export type BackendHealthState = "healthy" | "degraded" | "cooldown" | "turnstile";

export interface BackendHealthEntry {
  url: string;
  name: string;
  state: BackendHealthState;
  consecutiveFailures: number;
  cooldownUntilMs: number;
  lastLatencyMs?: number;
  lastStatusCode?: number;
  lastError?: string;
  successCount?: number;
  failureCount?: number;
  updatedAtMs: number;
}

export interface ScheduledMaintenanceReport {
  ranAt: string;
  spotify: { refreshed: boolean; mode: SpotifyAuthMode; expiresAt?: string };
  jukebox: { configured: boolean; renewed: boolean };
  hifiPool: { fetched: boolean; count: number };
  backends: Array<{
    name: string;
    state: BackendHealthState;
    latencyMs?: number;
    statusCode?: number;
  }>;
}

export interface TlsHealthInfo {
  mode: "acme" | "manual" | "none";
  domains?: string[];
  expiresAt?: string;
  daysRemaining?: number;
  staging?: boolean;
}
