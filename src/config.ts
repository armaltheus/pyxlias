import { isMonochromeHost } from "./sources/turnstile";
import type {
  Env,
  LyricsSourceMode,
  MonochromeKind,
  MonochromeServer,
  QualityTier,
  RequestConfig,
  SourceMode,
  StreamMode,
  StreamProviderMode,
} from "./types";

export const MODULE_ID = "pxylias";
export const MODULE_NAME = "Pxylias";
export const MODULE_DESCRIPTION = "Spotify catalog with Hi-Res FLAC and Dolby Atmos via Spectrima and Jukebox.";
export const MODULE_VERSION = "1.6.0";

export const DEFAULT_ALLOWED_DOMAINS = [
  "i.scdn.co",
  "image-cdn-ak.spotifycdn.com",
  "image-cdn-fa.spotifycdn.com",
  "conductor.monochrome.st",
  "apiv2.monochrome.st",
  "api.spectrima.org",
  "spectrima.org",
  "api.jukebox.work",
  "jukebox.work",
  "resources.tidal.com",
] as const;

export const SPECTRIMA_SERVER: MonochromeServer = {
  url: "https://api.spectrima.org/api",
  kind: "conductor",
  name: "api.spectrima.org",
};

export const JUKEBOX_SERVER: MonochromeServer = {
  url: "https://api.jukebox.work",
  kind: "conductor",
  name: "api.jukebox.work",
};

export const DEFAULT_MONOCHROME_SERVER: MonochromeServer = {
  url: "https://conductor.monochrome.st",
  kind: "conductor",
  name: "conductor.monochrome.st",
};

const VALID_KINDS = new Set<MonochromeKind>(["conductor", "streamer", "relay", "hifi"]);
const VALID_QUALITIES = new Set<QualityTier>(["LOSSLESS", "HI_RES_LOSSLESS", "HIGH", "LOW"]);
const VALID_SOURCES = new Set<SourceMode>(["auto", "spotify", "conductor", "monochrome"]);
const VALID_STREAM_PROVIDERS = new Set<StreamProviderMode>([
  "jukebox_spectrima",
  "rotate_all",
  "spectrima",
  "jukebox",
  "monochrome",
]);
const VALID_STREAM_MODES = new Set<StreamMode>(["proxy", "direct"]);
const VALID_LYRICS_SOURCES = new Set<LyricsSourceMode>(["auto", "lastwave", "megalobiz", "lyricsovh"]);
const ATMOS_ON_WORDS = /^(auto|on|1|true|yes|always)$/i;

function inferMonochromeKind(hostname: string): MonochromeKind {
  const lower = hostname.toLowerCase();
  if (lower.includes("relay")) return "relay";
  if (lower.startsWith("tracks.")) return "streamer";
  if (lower.includes("hifi")) return "hifi";
  return "conductor";
}

function parseSingleServer(entry: string): MonochromeServer | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;

  let kindOverride: MonochromeKind | null = null;
  let rawUrl = trimmed;

  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx > 0) {
    const prefix = trimmed.slice(0, pipeIdx).trim().toLowerCase() as MonochromeKind;
    if (VALID_KINDS.has(prefix)) {
      kindOverride = prefix;
      rawUrl = trimmed.slice(pipeIdx + 1).trim();
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;

  const lowerHost = parsed.hostname.toLowerCase();
  const isRootPath = parsed.pathname === "" || parsed.pathname === "/";
  if (!kindOverride && isRootPath) {
    if (lowerHost === "monochrome.st" || lowerHost === "www.monochrome.st") {
      return DEFAULT_MONOCHROME_SERVER;
    }
    if (
      lowerHost === "spectrima.org" ||
      lowerHost === "www.spectrima.org" ||
      lowerHost === "api.spectrima.org"
    ) {
      return SPECTRIMA_SERVER;
    }
    if (lowerHost === "jukebox.work" || lowerHost === "www.jukebox.work") {
      return JUKEBOX_SERVER;
    }
  }

  const cleanUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  const kind = kindOverride ?? inferMonochromeKind(parsed.hostname);
  return {
    url: cleanUrl,
    kind,
    name: parsed.host.toLowerCase(),
  };
}

export function parseMonochromeServers(
  envServers?: string,
  requestOverride?: string,
  opts?: {
    streamProvider?: StreamProviderMode;
    jukeboxConfigured?: boolean;
    monochromeSessionConfigured?: boolean;
    includeDefaultBackends?: boolean;
    extraBackends?: MonochromeServer[];
  },
): MonochromeServer[] {
  const overrideServers: MonochromeServer[] = [];
  if (requestOverride && requestOverride.trim()) {
    for (const item of requestOverride.split(",")) {
      const parsed = parseSingleServer(item);
      if (parsed) overrideServers.push(parsed);
    }
  }

  const envParsedServers: MonochromeServer[] = [];
  if (envServers && envServers.trim()) {
    for (const item of envServers.split(",")) {
      const parsed = parseSingleServer(item);
      if (parsed) envParsedServers.push(parsed);
    }
  }

  const extraBackends = opts?.extraBackends ?? [];
  const candidates: MonochromeServer[] = [];
  if (opts?.includeDefaultBackends) {
    const provider = opts.streamProvider ?? "jukebox_spectrima";
    const envCustomNonMonochrome = envParsedServers.filter((s) => !isMonochromeHost(s.url));
    if (provider === "spectrima") {
      candidates.push(...overrideServers, SPECTRIMA_SERVER);
    } else if (provider === "jukebox") {
      candidates.push(...overrideServers, JUKEBOX_SERVER);
    } else if (provider === "monochrome") {
      candidates.push(...overrideServers, ...envParsedServers, DEFAULT_MONOCHROME_SERVER);
    } else if (provider === "rotate_all") {
      candidates.push(
        ...overrideServers,
        ...envParsedServers,
        ...(opts.jukeboxConfigured ? [JUKEBOX_SERVER] : []),
        SPECTRIMA_SERVER,
        ...extraBackends,
        ...(opts.monochromeSessionConfigured ? [DEFAULT_MONOCHROME_SERVER] : []),
      );
    } else {
      // Default to Jukebox (when configured), Spectrima, and live HiFi peers, excluding Monochrome hosts.
      candidates.push(
        ...overrideServers,
        ...envCustomNonMonochrome,
        ...(opts.jukeboxConfigured ? [JUKEBOX_SERVER] : []),
        SPECTRIMA_SERVER,
        ...extraBackends,
      );
    }
  } else {
    candidates.push(...overrideServers, ...envParsedServers, DEFAULT_MONOCHROME_SERVER);
  }

  const result: MonochromeServer[] = [];
  const seen = new Set<string>();
  for (const parsed of candidates) {
    if (seen.has(parsed.url)) continue;
    seen.add(parsed.url);
    result.push(parsed);
  }

  return result;
}

export function extractCustomHosts(env: Env): Set<string> {
  const hosts = new Set<string>();
  if (!env.MONOCHROME_SERVERS) return hosts;
  for (const entry of env.MONOCHROME_SERVERS.split(",")) {
    const parsed = parseSingleServer(entry);
    if (!parsed) continue;
    try {
      const host = new URL(parsed.url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (host) hosts.add(host);
    } catch {
      // Ignore malformed entries already skipped above.
    }
  }
  return hosts;
}

export function extractAllowedDomains(env: Env): string[] {
  const domains: string[] = [];
  const seen = new Set<string>();

  const add = (host: string): void => {
    const clean = host.trim().toLowerCase().replace(/\.+$/, "");
    if (!clean || clean.includes("*") || clean.includes("/") || clean.includes(":")) return;
    if (seen.has(clean) || domains.length >= 64) return;
    seen.add(clean);
    domains.push(clean);
  };

  for (const d of DEFAULT_ALLOWED_DOMAINS) add(d);

  if (env.MONOCHROME_SERVERS) {
    for (const entry of env.MONOCHROME_SERVERS.split(",")) {
      const parsed = parseSingleServer(entry);
      if (!parsed) continue;
      try {
        const u = new URL(parsed.url);
        if (u.protocol === "https:" && !u.port) {
          add(u.hostname);
        }
      } catch {
        // Ignore invalid entries.
      }
    }
  }

  return domains;
}

export function isPermittedArtworkUrl(
  rawUrl: string | undefined | null,
  allowedDomains: Set<string>,
): string | undefined {
  if (!rawUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!allowedDomains.has(host)) return undefined;
  return parsed.toString();
}

export function resolveOrigin(req: Request): string {
  const fallback = new URL(req.url);
  const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();

  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : fallback.protocol.replace(/:$/, "");
  const host = forwardedHost && /^[\w.:-]+$/.test(forwardedHost) ? forwardedHost : fallback.host;
  return `${proto}://${host}`;
}

export function parseRequestConfig(url: URL, env: Env): RequestConfig {
  const rawQuality = (url.searchParams.get("quality") || "HI_RES_LOSSLESS").trim().toUpperCase();
  const quality: QualityTier = VALID_QUALITIES.has(rawQuality as QualityTier)
    ? (rawQuality as QualityTier)
    : "HI_RES_LOSSLESS";

  const rawSource = (url.searchParams.get("source") || "auto").trim().toLowerCase();
  const source: SourceMode = VALID_SOURCES.has(rawSource as SourceMode)
    ? (rawSource as SourceMode)
    : "auto";

  const rawMarket = (url.searchParams.get("market") || "AUTO").trim().toUpperCase();
  const market = rawMarket === "AUTO" || /^[A-Z]{2}$/.test(rawMarket) ? rawMarket : "AUTO";

  const rawStreamMode = (url.searchParams.get("streamMode") || "proxy").trim().toLowerCase();
  const streamMode: StreamMode = VALID_STREAM_MODES.has(rawStreamMode as StreamMode)
    ? (rawStreamMode as StreamMode)
    : "proxy";

  const rawLyricsSource = (url.searchParams.get("lyricsSource") || "auto").trim().toLowerCase();
  const lyricsSource: LyricsSourceMode = VALID_LYRICS_SOURCES.has(rawLyricsSource as LyricsSourceMode)
    ? (rawLyricsSource as LyricsSourceMode)
    : "auto";

  const atmos = ATMOS_ON_WORDS.test((url.searchParams.get("atmos") || "").trim());

  const rawStreamProvider = (url.searchParams.get("streamProvider") || "jukebox_spectrima")
    .trim()
    .toLowerCase();
  const normalizedProvider =
    rawStreamProvider === "" || rawStreamProvider === "auto"
      ? "jukebox_spectrima"
      : rawStreamProvider;
  const streamProvider: StreamProviderMode = VALID_STREAM_PROVIDERS.has(
    normalizedProvider as StreamProviderMode,
  )
    ? (normalizedProvider as StreamProviderMode)
    : "jukebox_spectrima";

  const monochromeServer = url.searchParams.get("monochromeServer")?.trim() || undefined;
  const querySession = url.searchParams.get("monoSession")?.trim();
  const envSession = env.MONOCHROME_SESSION?.trim();
  const monoSession = querySession || envSession || undefined;

  const queryJukeboxSession = url.searchParams.get("jukeboxSession")?.trim();
  const envJukeboxSession = env.JUKEBOX_SESSION?.trim();
  const jukeboxSession = queryJukeboxSession || envJukeboxSession || undefined;

  return {
    quality,
    source,
    market,
    streamMode,
    lyricsSource,
    atmos,
    streamProvider,
    monochromeServer,
    monoSession,
    jukeboxSession,
  };
}

function isPublicHttpsOrigin(origin?: string): origin is string {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1";
  } catch {
    return false;
  }
}

function normalizeHttpOrigin(origin?: string): string | undefined {
  if (!origin) return undefined;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function buildManifest(env: Env, origin?: string): Record<string, unknown> {
  const httpOrigin = normalizeHttpOrigin(origin);
  const spotifyAuthBlocks: Array<Record<string, unknown>> = [
    { type: "heading", text: "Spotify Auth", size: 20 },
    {
      type: "text",
      text: "Pxylias already authenticates automatically with Spotify App Credentials (no sign-in required). Tap below if you want to link your personal Spotify account.",
    },
  ];
  if (isPublicHttpsOrigin(origin)) {
    const cleanOrigin = origin.replace(/\/+$/, "");
    spotifyAuthBlocks.push(
      {
        type: "actionButton",
        text: "Connect Spotify Account",
        link: `${cleanOrigin}/auth/spotify`,
        filled: true,
        color: "#1DB954",
        corner: 24,
      },
      {
        type: "button",
        text: "Check Auth Status",
        link: `${cleanOrigin}/auth/spotify/status`,
      },
    );
  }
  spotifyAuthBlocks.push(
    { type: "divider" },
    { type: "heading", text: "Sessions", size: 18 },
    {
      type: "text",
      text: "Spectrima and Jukebox are the default backends. Spectrima needs no session for Hi-Res FLAC and Dolby Atmos. Monochrome is opt-in and requires manual Cloudflare Turnstile verification on monochrome.st.",
    },
    { type: "button", text: "Open Monochrome", link: "https://monochrome.st" },
    { type: "setting", key: "jukeboxSession" },
    { type: "setting", key: "monoSession" },
  );

  const manifest: Record<string, unknown> = {
    id: MODULE_ID,
    name: MODULE_NAME,
    version: MODULE_VERSION,
    description: MODULE_DESCRIPTION,
    author: "krokei (arma), Antigravity",
    category: "sources",
    subcategory: "stream",
    flairs: ["lossless", "hi-res", "dolby-atmos", "lyrics"],
    icon: "icon.png",
    banner: "banner.jpg",
    resources: ["search", "stream", "album", "artist", "lyrics", "metadata"],
    domains: extractAllowedDomains(env),
    allowDownloads: true,
    checkValidLossless: false,
    pages: [
      {
        id: "spotify-auth",
        title: "Spotify Auth & Session",
        subtitle: "Connect Spotify or update backend sessions",
        blocks: spotifyAuthBlocks,
      },
    ],
    settings: [
      {
        key: "quality",
        label: "Audio quality",
        type: "select",
        default: "HI_RES_LOSSLESS",
        options: ["HI_RES_LOSSLESS", "LOSSLESS", "HIGH", "LOW"],
      },
      {
        key: "atmos",
        label: "Spatial audio",
        type: "select",
        default: "off",
        options: [
          {
            value: "off",
            label: "Stereo (FLAC)",
            description: "Standard lossless or Hi-Res FLAC stereo",
          },
          {
            value: "auto",
            label: "Dolby Atmos",
            description: "Request Dolby Atmos (E-AC-3 JOC) when supported, fallback to FLAC",
          },
        ],
      },
      {
        key: "streamProvider",
        label: "Audio backend",
        type: "select",
        default: "jukebox_spectrima",
        options: [
          {
            value: "jukebox_spectrima",
            label: "Jukebox + Spectrima (Default)",
            description: "Force Jukebox (when keyed) and Spectrima for Hi-Res FLAC and Dolby Atmos, no Monochrome",
          },
          {
            value: "rotate_all",
            label: "Rotate all healthy backends",
            description: "Round-robin healthy peers across Jukebox, Spectrima, HiFi pool, and Monochrome when keyed",
          },
          {
            value: "spectrima",
            label: "Spectrima only",
            description: "Force Hi-Res FLAC and Dolby Atmos via api.spectrima.org",
          },
          {
            value: "jukebox",
            label: "Jukebox only",
            description: "Force api.jukebox.work (requires JUKEBOX_API_KEY or session)",
          },
          {
            value: "monochrome",
            label: "Monochrome (Opt-in)",
            description: "Use conductor.monochrome.st (requires Cloudflare Turnstile session)",
          },
        ],
      },
      {
        key: "source",
        label: "Catalog source",
        type: "select",
        default: "auto",
        options: [
          {
            value: "auto",
            label: "Spotify + Spectrima/Jukebox",
            description: "Search Spotify when configured (fallback Spectrima/Jukebox), stream from selected audio backend",
          },
          {
            value: "spotify",
            label: "Spotify Catalog",
            description: "Search Spotify catalog only, match and stream via selected audio backend",
          },
          {
            value: "conductor",
            label: "Audio Backend Direct",
            description: "Search and stream directly from Jukebox or Spectrima",
          },
        ],
      },
      {
        key: "market",
        label: "Spotify market",
        type: "select",
        default: "AUTO",
        options: [
          { value: "AUTO", label: "Auto (Account / Default)" },
          "US",
          "VN",
          "GB",
          "JP",
          "KR",
          "DE",
        ],
      },
      {
        key: "streamMode",
        label: "Stream delivery",
        type: "select",
        default: "proxy",
        options: [
          {
            value: "proxy",
            label: "Proxy (Recommended)",
            description: "Stream via this server to avoid 403 domain blocks and keep headers/Range support",
          },
          {
            value: "direct",
            label: "Direct when allowed",
            description: "Return upstream URL directly if its host is in manifest domains",
          },
        ],
      },
      {
        key: "lyricsSource",
        label: "Lyrics source",
        type: "select",
        default: "auto",
        options: [
          {
            value: "auto",
            label: "Auto (Best sync)",
            description: "Try Lastwave word sync, then Megalobiz LRC, then Lyrics.ovh plain text",
          },
          {
            value: "lastwave",
            label: "Lastwave Lyrics",
            description: "ISRC and word-timed lyrics from clashgram.org",
          },
          {
            value: "megalobiz",
            label: "Megalobiz LRC",
            description: "Community line-synced LRC from api.megalobiz.com",
          },
          {
            value: "lyricsovh",
            label: "Lyrics.ovh",
            description: "Plain text lyrics from api.lyrics.ovh",
          },
        ],
      },
      {
        key: "monochromeServer",
        label: "Custom Monochrome server",
        type: "text",
        hint: "https://your-monochrome-server.example",
      },
      {
        key: "monoSession",
        label: "Monochrome session (optional)",
        type: "text",
        hint: "Session value from monochrome.st (?s=...)",
      },
      {
        key: "jukeboxSession",
        label: "Jukebox session (optional)",
        type: "text",
        hint: "Temporary session token (?s=...) for api.jukebox.work",
      },
    ],
  };

  if (httpOrigin) {
    manifest.url = httpOrigin;
  }

  return manifest;
}

// Omit Android `pages` inside the .zip manifest so Mochy Desktop keeps it on the Sources shelf
// instead of classifying it as a Look theme.
export function buildDesktopZipManifest(env: Env, origin?: string): Record<string, unknown> {
  const manifest = buildManifest(env, origin);
  delete manifest.pages;
  return manifest;
}
