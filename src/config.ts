import type {
  Env,
  LyricsSourceMode,
  MonochromeKind,
  MonochromeServer,
  QualityTier,
  RequestConfig,
  SourceMode,
  StreamMode,
} from "./types";

export const MODULE_ID = "pxylias";
export const MODULE_NAME = "Pxylias";
export const MODULE_DESCRIPTION = "Pretty sure all is from Monochrome and Spotify.";
export const MODULE_VERSION = "1.3.0";

export const DEFAULT_ALLOWED_DOMAINS = [
  "i.scdn.co",
  "image-cdn-ak.spotifycdn.com",
  "image-cdn-fa.spotifycdn.com",
  "conductor.monochrome.st",
  "apiv2.monochrome.st",
  "resources.tidal.com",
] as const;

export const DEFAULT_MONOCHROME_SERVER: MonochromeServer = {
  url: "https://conductor.monochrome.st",
  kind: "conductor",
  name: "conductor.monochrome.st",
};

const VALID_KINDS = new Set<MonochromeKind>(["conductor", "streamer", "relay", "hifi"]);
const VALID_QUALITIES = new Set<QualityTier>(["LOSSLESS", "HI_RES_LOSSLESS", "HIGH", "LOW"]);
const VALID_SOURCES = new Set<SourceMode>(["auto", "spotify", "monochrome"]);
const VALID_STREAM_MODES = new Set<StreamMode>(["proxy", "direct"]);
const VALID_LYRICS_SOURCES = new Set<LyricsSourceMode>(["auto", "lastwave", "megalobiz", "lyricsovh"]);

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
  if (
    !kindOverride &&
    (lowerHost === "monochrome.st" || lowerHost === "www.monochrome.st") &&
    (parsed.pathname === "" || parsed.pathname === "/")
  ) {
    return DEFAULT_MONOCHROME_SERVER;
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
): MonochromeServer[] {
  const rawList: string[] = [];
  if (requestOverride && requestOverride.trim()) {
    rawList.push(...requestOverride.split(","));
  }
  if (envServers && envServers.trim()) {
    rawList.push(...envServers.split(","));
  }

  const result: MonochromeServer[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    const parsed = parseSingleServer(item);
    if (!parsed || seen.has(parsed.url)) continue;
    seen.add(parsed.url);
    result.push(parsed);
  }

  if (!seen.has(DEFAULT_MONOCHROME_SERVER.url)) {
    result.push(DEFAULT_MONOCHROME_SERVER);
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

  const monochromeServer = url.searchParams.get("monochromeServer")?.trim() || undefined;
  const querySession = url.searchParams.get("monoSession")?.trim();
  const envSession = env.MONOCHROME_SESSION?.trim();
  const monoSession = querySession || envSession || undefined;

  return {
    quality,
    source,
    market,
    streamMode,
    lyricsSource,
    monochromeServer,
    monoSession,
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
    { type: "heading", text: "Monochrome Session", size: 18 },
    {
      type: "text",
      text: "If lossless streaming asks for a session, open monochrome.st, play any track, and paste playback-session.session below.",
    },
    { type: "button", text: "Open Monochrome", link: "https://monochrome.st" },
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
    flairs: ["lossless", "hi-res", "lyrics"],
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
        subtitle: "Connect Spotify or update Monochrome session",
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
        key: "source",
        label: "Catalog source",
        type: "select",
        default: "auto",
        options: [
          {
            value: "auto",
            label: "Spotify + Monochrome",
            description: "Search Spotify when configured (fallback Monochrome), stream lossless from Monochrome",
          },
          {
            value: "spotify",
            label: "Spotify Catalog",
            description: "Search Spotify catalog only, match & stream via Monochrome",
          },
          {
            value: "monochrome",
            label: "Monochrome Direct",
            description: "Search and stream directly from Monochrome",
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
