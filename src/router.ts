import {
  DEFAULT_MONOCHROME_SERVER,
  MODULE_DESCRIPTION,
  MODULE_ID,
  MODULE_NAME,
  MODULE_VERSION,
  buildDesktopZipManifest,
  buildManifest,
  extractAllowedDomains,
  extractCustomHosts,
  isPermittedArtworkUrl,
  parseMonochromeServers,
  parseRequestConfig,
  resolveOrigin,
} from "./config";
import { getBannerJpeg } from "./banner";
import { renderDesktopPageHtml } from "./desktop-page";
import { getIconPng } from "./icon";
import {
  createProxyToken,
  handleAudioProxy,
  resolveProxySecret,
  type ReopenStreamTarget,
} from "./proxy";
import {
  BackendHealthRegistry,
  KV_MAINTENANCE_KEY,
  loadCachedHifiPool,
} from "./sources/backend-health";
import { JukeboxSessionManager, isJukeboxHost } from "./sources/jukebox-auth";
import { LyricsClient } from "./sources/lyrics";
import { MonochromeClient, parseMonochromeTrackId } from "./sources/monochrome";
import { SpotifyClient } from "./sources/spotify";
import { probeMonochromeTurnstileStatus } from "./sources/turnstile";
import { buildStoredZip } from "./zip";
import {
  buildSpotifyAuthorizeUrl,
  createOAuthState,
  exchangeAuthorizationCode,
  renderOAuthResultHtml,
  verifyOAuthState,
} from "./sources/spotify-auth";
import type {
  Env,
  ExecutionContextLike,
  FetchLike,
  MochyMetadataResponse,
  MochyStreamResponse,
  MochyTrack,
  ProxyReopenMeta,
  QualityTier,
  SpotifyTokenStore,
  SpotifyTrackInfo,
  TlsHealthInfo,
} from "./types";

const KV_REOPEN_PREFIX = "audio:healed:v1:";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
};

const zipEncoder = new TextEncoder();

function prefersHtml(req: Request): boolean {
  const accept = (req.headers.get("accept") || "").toLowerCase();
  const htmlIdx = accept.indexOf("text/html");
  if (htmlIdx < 0) return false;
  const jsonIdx = accept.indexOf("application/json");
  return jsonIdx < 0 || htmlIdx < jsonIdx;
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
  isHead = false,
): Response {
  return new Response(isHead ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function mapSpotifyTrack(
  t: SpotifyTrackInfo,
  quality: QualityTier,
  allowedDomains: Set<string>,
): MochyTrack {
  const artworkURL = isPermittedArtworkUrl(t.artworkUrl, allowedDomains);
  const track: MochyTrack = {
    id: `sp:${t.id}`,
    title: t.title,
    artist: t.artists.join(", "),
    duration: t.durationMs > 0 ? Math.round(t.durationMs / 1000) : 0,
    explicit: t.explicit,
    codec: "FLAC",
    quality,
  };
  if (t.artistId) track.artistId = `sp:${t.artistId}`;
  if (t.album) track.album = t.album;
  if (t.albumId) track.albumId = `sp:${t.albumId}`;
  if (t.isrc) track.isrc = t.isrc;
  if (artworkURL) track.artworkURL = artworkURL;
  return track;
}

function sanitizeTrackArtwork(track: MochyTrack, allowedDomains: Set<string>): MochyTrack {
  const safeArt = isPermittedArtworkUrl(track.artworkURL, allowedDomains);
  if (safeArt) return { ...track, artworkURL: safeArt };
  if (track.artworkURL === undefined) return track;
  const { artworkURL: _dropped, ...rest } = track;
  return rest;
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function mergeMetadata(
  primary: MochyMetadataResponse,
  secondary: MochyMetadataResponse,
  allowedDomains: Set<string>,
): MochyMetadataResponse {
  const genres =
    primary.genres && primary.genres.length > 0
      ? primary.genres
      : secondary.genres && secondary.genres.length > 0
        ? secondary.genres
        : undefined;
  const coverUrl =
    isPermittedArtworkUrl(primary.coverUrl, allowedDomains) ??
    isPermittedArtworkUrl(secondary.coverUrl, allowedDomains);

  const merged: MochyMetadataResponse = {};
  const album = primary.album || secondary.album;
  const releaseDate = primary.releaseDate || secondary.releaseDate;
  const label = primary.label || secondary.label;
  const about = primary.about || secondary.about;
  const isrc = primary.isrc || secondary.isrc;

  if (album) merged.album = album;
  if (releaseDate) merged.releaseDate = releaseDate;
  if (genres) merged.genres = genres;
  if (label) merged.label = label;
  if (about) merged.about = about;
  if (coverUrl) merged.coverUrl = coverUrl;
  if (isrc) merged.isrc = isrc;
  return merged;
}

async function resolveEffectiveMarket(
  reqMarket: string,
  env: Env,
  spotify: SpotifyClient,
): Promise<string> {
  if (reqMarket !== "AUTO" && /^[A-Z]{2}$/.test(reqMarket)) return reqMarket;
  const authStatus = await spotify.getAuthStatus(env);
  if (authStatus.oauthMarket && /^[A-Z]{2}$/.test(authStatus.oauthMarket)) {
    return authStatus.oauthMarket;
  }
  const envMarket = env.DEFAULT_MARKET?.trim().toUpperCase();
  if (envMarket && /^[A-Z]{2}$/.test(envMarket)) return envMarket;
  return "US";
}

function canServeDirect(
  streamUrl: string,
  allowedDomains: Set<string>,
  upstreamHeaders?: Record<string, string>,
): boolean {
  if (upstreamHeaders) {
    for (const key of Object.keys(upstreamHeaders)) {
      if (key.toLowerCase() !== "user-agent") return false;
    }
  }
  try {
    const parsed = new URL(streamUrl);
    if (parsed.protocol !== "https:" || parsed.port) return false;
    return allowedDomains.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface Router {
  handle(req: Request, env: Env, ctx?: ExecutionContextLike): Promise<Response>;
}

export function createRouter(
  deps: {
    fetchFn?: FetchLike;
    getTlsStatus?: () => TlsHealthInfo | undefined;
    spotifyTokenStore?: SpotifyTokenStore;
    health?: BackendHealthRegistry;
  } = {},
): Router {
  const fetchFn: FetchLike =
    deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const getTlsStatus = deps.getTlsStatus;
  const spotify = new SpotifyClient(fetchFn, deps.spotifyTokenStore);
  const jukeboxAuth = new JukeboxSessionManager(fetchFn);
  const lyrics = new LyricsClient(fetchFn);
  const health = deps.health ?? new BackendHealthRegistry();

  return {
    async handle(req: Request, env: Env, ctx?: ExecutionContextLike): Promise<Response> {
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      const url = new URL(req.url);
      const pathname = url.pathname;
      const isHead = req.method === "HEAD";
      const isRead = req.method === "GET" || isHead;

      if (pathname.startsWith("/audio/")) {
        const rawToken = pathname.slice("/audio/".length);
        const token = safeDecodeSegment(rawToken);
        if (!token) {
          return jsonResponse({ error: "Malformed stream token" }, 400, {}, isHead);
        }
        const secret = resolveProxySecret(env.PROXY_SECRET);
        const customHosts = extractCustomHosts(env);
        const kvKey = (sigKey: string): string => `${KV_REOPEN_PREFIX}${sigKey.slice(0, 24)}`;

        return handleAudioProxy(req, token, secret, customHosts, fetchFn, {
          getCachedHealed: async (sigKey) => {
            if (!env.AUTH_KV) return null;
            const raw = await env.AUTH_KV.get(kvKey(sigKey)).catch(() => null);
            if (!raw) return null;
            try {
              const parsed = JSON.parse(raw) as ReopenStreamTarget;
              return parsed && typeof parsed.url === "string" ? parsed : null;
            } catch {
              return null;
            }
          },
          putCachedHealed: (sigKey, target) => {
            if (!env.AUTH_KV) return;
            const task = env.AUTH_KV.put(kvKey(sigKey), JSON.stringify(target), {
              expirationTtl: 300,
            }).catch(() => undefined);
            if (ctx) {
              ctx.waitUntil(task);
            }
          },
          reopen: async (meta, failedStatus) => {
            await health.hydrateFromKv(env);
            const liveHifiPool = await loadCachedHifiPool(env);
            const combinedEnvServers = [env.BACKEND_SERVERS, env.MONOCHROME_SERVERS]
              .filter((s): s is string => Boolean(s && s.trim()))
              .join(",");
            const jukeboxSession = env.JUKEBOX_SESSION?.trim() || undefined;
            const monoSession = env.MONOCHROME_SESSION?.trim() || undefined;
            const jukeboxConfigured = Boolean(env.JUKEBOX_API_KEY?.trim() || jukeboxSession);
            const servers = parseMonochromeServers(combinedEnvServers || undefined, meta.ms, {
              streamProvider: meta.p ?? "jukebox_spectrima",
              jukeboxConfigured,
              monochromeSessionConfigured: Boolean(monoSession),
              includeDefaultBackends: true,
              extraBackends: liveHifiPool,
            });
            if (meta.srv) {
              const failedServer = servers.find((s) => s.url === meta.srv);
              if (failedServer) {
                health.recordFailure(
                  failedServer,
                  failedStatus || 502,
                  `audio proxy HTTP ${failedStatus || "error"}`,
                );
              }
            }

            const monochrome = new MonochromeClient({
              fetchFn,
              waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined,
              health,
              sessionResolver: (server, opts) =>
                jukeboxAuth.getSession(env, server.url, jukeboxSession, opts),
            });

            const reopenOpts = {
              excludeServerUrl: meta.srv,
              initialFailedRid: meta.rid,
            };
            let outcome;
            if (meta.id.startsWith("sp:")) {
              const market = await resolveEffectiveMarket(meta.m || "AUTO", env, spotify);
              const spTrack = await spotify.getTrack(meta.id.slice(3), market, env);
              if (!spTrack) return null;
              outcome = await monochrome.matchAndOpenStream(
                {
                  title: spTrack.title,
                  artists: spTrack.artists,
                  album: spTrack.album,
                  durationMs: spTrack.durationMs > 0 ? spTrack.durationMs : undefined,
                  isrc: spTrack.isrc,
                },
                meta.q,
                servers,
                monoSession,
                Boolean(meta.a),
                reopenOpts,
              );
            } else {
              const { kind, rawId } = parseMonochromeTrackId(meta.id);
              outcome = await monochrome.openStream(
                rawId,
                kind,
                meta.q,
                servers,
                monoSession,
                Boolean(meta.a),
                reopenOpts,
              );
            }
            ctx?.waitUntil(health.persistToKv(env));
            if (outcome.status !== "ok") return null;
            return { url: outcome.streamUrl, headers: outcome.upstreamHeaders };
          },
        });
      }

      if (pathname === "/auth/spotify/logout" && req.method === "POST") {
        await spotify.clearOAuthRecord(env);
        const status = await spotify.getAuthStatus(env);
        return jsonResponse(
          { ok: true, mode: status.mode },
          200,
          { "Cache-Control": "no-store" },
        );
      }

      if (!isRead) {
        return jsonResponse({ error: "Method not allowed" }, 405, {}, isHead);
      }

      const origin = resolveOrigin(req);
      const allowedDomains = new Set(extractAllowedDomains(env));
      const reqConfig = parseRequestConfig(url, env);
      const jukeboxConfigured = Boolean(env.JUKEBOX_API_KEY?.trim() || reqConfig.jukeboxSession);
      const needsBackends =
        pathname === "/" ||
        pathname === "/desktop" ||
        pathname === "/health" ||
        pathname === "/search" ||
        pathname === "/album" ||
        pathname === "/artist" ||
        pathname === "/metadata" ||
        pathname.startsWith("/stream/");
      if (needsBackends) {
        await health.hydrateFromKv(env);
      }
      const liveHifiPool = needsBackends ? await loadCachedHifiPool(env) : [];
      const combinedEnvServers = [env.BACKEND_SERVERS, env.MONOCHROME_SERVERS]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join(",");
      const servers = parseMonochromeServers(
        combinedEnvServers || undefined,
        reqConfig.monochromeServer,
        {
          streamProvider: reqConfig.streamProvider,
          jukeboxConfigured,
          monochromeSessionConfigured: Boolean(reqConfig.monoSession),
          includeDefaultBackends: true,
          extraBackends: liveHifiPool,
        },
      );
      const monochrome = new MonochromeClient({
        fetchFn,
        waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined,
        health,
        sessionResolver: (server, opts) =>
          jukeboxAuth.getSession(env, server.url, reqConfig.jukeboxSession, opts),
      });

      const serveDesktopPage = async (): Promise<Response> => {
        const authStatus = await spotify.getAuthStatus(env);
        const html = renderDesktopPageHtml({
          origin,
          version: MODULE_VERSION,
          authStatus,
          monochromeSessionConfigured: Boolean(env.MONOCHROME_SESSION?.trim()),
          jukeboxConfigured: Boolean(env.JUKEBOX_API_KEY?.trim() || env.JUKEBOX_SESSION?.trim()),
        });
        return new Response(isHead ? null : html, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            ...CORS_HEADERS,
          },
        });
      };

      if (pathname === "/desktop") {
        return serveDesktopPage();
      }

      if (pathname === "/") {
        if (prefersHtml(req)) {
          return serveDesktopPage();
        }
        return jsonResponse(
          {
            name: MODULE_NAME,
            id: MODULE_ID,
            description: MODULE_DESCRIPTION,
            version: MODULE_VERSION,
            manifest: `${origin}/manifest.json`,
            desktop: `${origin}/desktop`,
            zip: `${origin}/pxylias.zip`,
            banner: `${origin}/banner.jpg`,
            lyrics: `${origin}/lyrics`,
            health: `${origin}/health`,
            monochromeStatus: `${origin}/status/monochrome`,
            spotifyAuth: `${origin}/auth/spotify`,
            spotifyAuthStatus: `${origin}/auth/spotify/status`,
          },
          200,
          {},
          isHead,
        );
      }

      if (pathname === "/status/monochrome") {
        const report = await probeMonochromeTurnstileStatus(
          DEFAULT_MONOCHROME_SERVER.url,
          reqConfig.monoSession,
          fetchFn,
        );
        return jsonResponse(report, 200, { "Cache-Control": "no-store" }, isHead);
      }

      if (pathname === "/pxylias.zip") {
        const manifestBytes = zipEncoder.encode(
          JSON.stringify(buildDesktopZipManifest(env, origin), null, 2),
        );
        const archive = buildStoredZip([
          { name: "manifest.json", data: manifestBytes },
          { name: "icon.png", data: getIconPng() },
          { name: "banner.jpg", data: getBannerJpeg() },
        ]);
        return new Response(isHead ? null : (archive as BodyInit), {
          status: 200,
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": 'attachment; filename="pxylias.zip"',
            "Content-Length": String(archive.byteLength),
            "Cache-Control": "public, max-age=300",
            ...CORS_HEADERS,
          },
        });
      }

      if (pathname === "/auth/spotify") {
        const clientId = env.SPOTIFY_CLIENT_ID?.trim();
        if (!spotify.isConfigured(env) || !clientId) {
          return jsonResponse(
            { error: "SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET must be configured first" },
            503,
            { "Cache-Control": "no-store" },
            isHead,
          );
        }
        const secret = resolveProxySecret(env.PROXY_SECRET);
        const state = await createOAuthState(origin, secret);
        const redirectUri = `${origin}/auth/spotify/callback`;
        const authUrl = buildSpotifyAuthorizeUrl({ clientId, redirectUri, state });
        return new Response(null, {
          status: 302,
          headers: {
            Location: authUrl,
            "Cache-Control": "no-store",
            ...CORS_HEADERS,
          },
        });
      }

      if (pathname === "/auth/spotify/callback") {
        const htmlHeaders = {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...CORS_HEADERS,
        };
        const errParam = url.searchParams.get("error");
        if (errParam) {
          const html = renderOAuthResultHtml({
            ok: false,
            title: "Spotify authorization canceled",
            message: `Spotify returned: ${errParam}.`,
          });
          return new Response(isHead ? null : html, { status: 400, headers: htmlHeaders });
        }

        const code = url.searchParams.get("code")?.trim();
        const state = url.searchParams.get("state")?.trim();
        const secret = resolveProxySecret(env.PROXY_SECRET);
        if (!code || !state || !(await verifyOAuthState(state, origin, secret))) {
          const html = renderOAuthResultHtml({
            ok: false,
            title: "Invalid authorization state",
            message: "The login session expired or did not match this origin. Please try again from /auth/spotify.",
          });
          return new Response(isHead ? null : html, { status: 400, headers: htmlHeaders });
        }

        const clientId = env.SPOTIFY_CLIENT_ID?.trim();
        const clientSecret = env.SPOTIFY_CLIENT_SECRET?.trim();
        if (!clientId || !clientSecret) {
          const html = renderOAuthResultHtml({
            ok: false,
            title: "Spotify credentials missing",
            message: "Configure SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET before completing login.",
          });
          return new Response(isHead ? null : html, { status: 503, headers: htmlHeaders });
        }

        try {
          const redirectUri = `${origin}/auth/spotify/callback`;
          const record = await exchangeAuthorizationCode({
            code,
            redirectUri,
            clientId,
            clientSecret,
            fetchFn,
          });
          await spotify.saveOAuthRecord(record, env);
          const who = record.displayName ? `Connected as ${record.displayName}.` : "Connected Spotify account.";
          const extra = record.market ? `Account market: ${record.market}.` : undefined;
          const html = renderOAuthResultHtml({
            ok: true,
            title: "Spotify connected",
            message: `${who} Pxylias will refresh your token automatically.`,
            details: extra,
          });
          return new Response(isHead ? null : html, { status: 200, headers: htmlHeaders });
        } catch (err) {
          const html = renderOAuthResultHtml({
            ok: false,
            title: "Spotify connection failed",
            message: err instanceof Error ? err.message : "Failed to exchange authorization code.",
          });
          return new Response(isHead ? null : html, { status: 502, headers: htmlHeaders });
        }
      }

      if (pathname === "/auth/spotify/status") {
        const status = await spotify.getAuthStatus(env);
        return jsonResponse(
          {
            ...status,
            loginUrl: `${origin}/auth/spotify`,
            callbackUrl: `${origin}/auth/spotify/callback`,
          },
          200,
          { "Cache-Control": "no-store" },
          isHead,
        );
      }

      if (pathname === "/manifest.json") {
        return jsonResponse(buildManifest(env, origin), 200, { "Cache-Control": "public, max-age=300" }, isHead);
      }

      if (pathname === "/icon.png") {
        const png = getIconPng();
        return new Response(isHead ? null : (png as BodyInit), {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(png.byteLength),
            "Cache-Control": "public, max-age=86400",
            ...CORS_HEADERS,
          },
        });
      }

      if (pathname === "/banner.jpg") {
        const jpg = getBannerJpeg();
        return new Response(isHead ? null : (jpg as BodyInit), {
          status: 200,
          headers: {
            "Content-Type": "image/jpeg",
            "Content-Length": String(jpg.byteLength),
            "Cache-Control": "public, max-age=86400",
            ...CORS_HEADERS,
          },
        });
      }

      if (pathname === "/health") {
        const authStatus = await spotify.getAuthStatus(env);
        const lastMaintRaw = env.AUTH_KV
          ? await env.AUTH_KV.get(KV_MAINTENANCE_KEY).catch(() => null)
          : null;
        let lastMaintenance: unknown;
        if (lastMaintRaw) {
          try {
            lastMaintenance = JSON.parse(lastMaintRaw);
          } catch {
            lastMaintenance = undefined;
          }
        }
        const edgeColo = (req as Request & { cf?: { colo?: string } }).cf?.colo;
        const body: Record<string, unknown> = {
          ok: true,
          id: MODULE_ID,
          version: MODULE_VERSION,
          spotifyConfigured: authStatus.configured,
          spotifyAuthMode: authStatus.mode,
          spotifyOAuthConnected: authStatus.oauthConnected,
          spotifyAuthUrl: `${origin}/auth/spotify`,
          spotifyRateLimit: await spotify.hydrateRateLimitState(env),
          selfHealingProxy: true,
          defaultStreamProvider: "jukebox_spectrima",
          activeBackends: servers.map((s) => ({ name: s.name, kind: s.kind })),
          backendHealth: health.getSnapshot(servers),
          hifiPoolCount: liveHifiPool.length,
          monochromeServers: servers.map((s) => ({ name: s.name, kind: s.kind })),
          monochromeOptInOnly: true,
          monochromeStatusUrl: `${origin}/status/monochrome`,
          monochromeSessionConfigured: Boolean(env.MONOCHROME_SESSION?.trim()),
          spectrimaEnabled: true,
          dolbyAtmosSupported: true,
          jukeboxKeyConfigured: Boolean(env.JUKEBOX_API_KEY?.trim()),
          jukeboxSessionConfigured: Boolean(env.JUKEBOX_SESSION?.trim()),
        };
        if (typeof edgeColo === "string" && edgeColo) body.edgeColo = edgeColo;
        if (lastMaintenance !== undefined) body.lastMaintenance = lastMaintenance;
        const tls = getTlsStatus?.();
        if (tls) body.tls = tls;
        return jsonResponse(body, 200, {}, isHead);
      }

      if (pathname === "/search") {
        const query =
          url.searchParams.get("q")?.trim() ||
          [url.searchParams.get("artist")?.trim(), url.searchParams.get("title")?.trim()]
            .filter(Boolean)
            .join(" ");
        if (!query) {
          return jsonResponse({ tracks: [] }, 200, {}, isHead);
        }

        const useSpotify =
          reqConfig.source === "spotify" ||
          (reqConfig.source === "auto" &&
            (spotify.isConfigured(env) || spotify.parseSpotifyUrl(query) !== null));

        let tracks: MochyTrack[] = [];
        if (useSpotify) {
          const market = await resolveEffectiveMarket(reqConfig.market, env, spotify);
          const spTracks = await spotify.searchTracks(query, market, 10, env);
          tracks = spTracks.map((t) => mapSpotifyTrack(t, reqConfig.quality, allowedDomains));
        }

        if (tracks.length === 0 && reqConfig.source !== "spotify") {
          const rawTitle = url.searchParams.get("title")?.trim() || undefined;
          const searchServers =
            reqConfig.source === "monochrome" &&
            !servers.some((s) => s.url === DEFAULT_MONOCHROME_SERVER.url)
              ? [DEFAULT_MONOCHROME_SERVER]
              : servers;
          const mcTracks = await monochrome.searchTracks(
            query,
            searchServers,
            15,
            reqConfig.monoSession,
            { fallbackTitle: rawTitle },
          );
          tracks = mcTracks.map((t) => sanitizeTrackArtwork(t, allowedDomains));
        }
        ctx?.waitUntil(health.persistToKv(env));

        return jsonResponse({ tracks: tracks.slice(0, 15) }, 200, {}, isHead);
      }

      if (pathname === "/album") {
        const id = url.searchParams.get("id")?.trim();
        if (!id) {
          return jsonResponse({ error: "Missing album id" }, 400, {}, isHead);
        }

        let tracks: MochyTrack[];
        if (id.startsWith("sp:")) {
          const market = await resolveEffectiveMarket(reqConfig.market, env, spotify);
          const spTracks = await spotify.getAlbumTracks(id.slice(3), market, env);
          tracks = spTracks.map((t) => mapSpotifyTrack(t, reqConfig.quality, allowedDomains));
        } else {
          const { kind, rawId } = parseMonochromeTrackId(id);
          const mcTracks = await monochrome.getAlbumTracks(rawId, kind, servers, reqConfig.monoSession);
          tracks = mcTracks.map((t) => sanitizeTrackArtwork(t, allowedDomains));
        }

        return jsonResponse({ tracks: tracks.slice(0, 80) }, 200, {}, isHead);
      }

      if (pathname === "/artist") {
        const id = url.searchParams.get("id")?.trim();
        if (!id) {
          return jsonResponse({ error: "Missing artist id" }, 400, {}, isHead);
        }

        let tracks: MochyTrack[];
        if (id.startsWith("sp:")) {
          const market = await resolveEffectiveMarket(reqConfig.market, env, spotify);
          const spTracks = await spotify.getArtistTopTracks(id.slice(3), market, env);
          tracks = spTracks.map((t) => mapSpotifyTrack(t, reqConfig.quality, allowedDomains));
        } else {
          const { kind, rawId } = parseMonochromeTrackId(id);
          const mcTracks = await monochrome.getArtistTracks(rawId, kind, servers, reqConfig.monoSession);
          tracks = mcTracks.map((t) => sanitizeTrackArtwork(t, allowedDomains));
        }

        return jsonResponse({ tracks: tracks.slice(0, 80) }, 200, {}, isHead);
      }

      const streamMatch = pathname.match(/^\/stream\/(.+)$/);
      if (streamMatch) {
        const trackId = safeDecodeSegment(streamMatch[1]);
        if (!trackId) {
          return jsonResponse({ error: "Malformed track id" }, 400, {}, isHead);
        }

        let outcome;
        if (trackId.startsWith("sp:")) {
          const market = await resolveEffectiveMarket(reqConfig.market, env, spotify);
          const spTrack = await spotify.getTrack(trackId.slice(3), market, env);
          if (!spTrack) {
            return jsonResponse({ error: "Spotify track not found" }, 404, {}, isHead);
          }
          outcome = await monochrome.matchAndOpenStream(
            {
              title: spTrack.title,
              artists: spTrack.artists,
              album: spTrack.album,
              durationMs: spTrack.durationMs > 0 ? spTrack.durationMs : undefined,
              isrc: spTrack.isrc,
            },
            reqConfig.quality,
            servers,
            reqConfig.monoSession,
            reqConfig.atmos,
          );
        } else {
          const { kind, rawId } = parseMonochromeTrackId(trackId);
          outcome = await monochrome.openStream(
            rawId,
            kind,
            reqConfig.quality,
            servers,
            reqConfig.monoSession,
            reqConfig.atmos,
          );
        }
        ctx?.waitUntil(health.persistToKv(env));

        if (outcome.status === "turnstile_required") {
          const status = outcome.reason === "monochrome_session_required" ? 401 : 403;
          return jsonResponse(
            {
              error:
                "Monochrome requires Cloudflare Turnstile human verification at https://monochrome.st. Switch Audio backend to Spectrima or Jukebox, or open monochrome.st in your browser to verify.",
              turnstileRequired: true,
              reason: outcome.reason,
              server: outcome.server,
              verifyUrl: outcome.verifyUrl,
              fallbackProviders: ["jukebox_spectrima", "spectrima", "jukebox"],
            },
            status,
            {},
            isHead,
          );
        }

        if (outcome.status === "session_required") {
          const error = isJukeboxHost(`https://${outcome.server}`)
            ? "Jukebox requires JUKEBOX_API_KEY on the server or a Jukebox session (?s=...)"
            : "Monochrome requires a session token (?s=...) from monochrome.st, or switch Audio backend to Spectrima";
          return jsonResponse({ error }, 401, {}, isHead);
        }

        if (outcome.status === "rate_limited") {
          return jsonResponse(
            { error: "Audio backend rate limited, retry shortly" },
            429,
            { "Retry-After": String(outcome.retryAfterS) },
            isHead,
          );
        }

        if (outcome.status === "not_found") {
          return jsonResponse({ error: "Track not available on configured audio backends" }, 404, {}, isHead);
        }

        if (outcome.status === "failed") {
          return jsonResponse({ error: outcome.reason }, 502, {}, isHead);
        }

        let playableUrl: string;
        if (
          reqConfig.streamMode === "direct" &&
          canServeDirect(outcome.streamUrl, allowedDomains, outcome.upstreamHeaders)
        ) {
          playableUrl = outcome.streamUrl;
        } else {
          const secret = resolveProxySecret(env.PROXY_SECRET);
          const reopenMeta: ProxyReopenMeta = {
            id: trackId,
            q: reqConfig.quality,
            ...(reqConfig.atmos ? { a: true } : {}),
            p: reqConfig.streamProvider,
            ...(reqConfig.monochromeServer ? { ms: reqConfig.monochromeServer } : {}),
            ...(outcome.serverUrl ? { srv: outcome.serverUrl } : {}),
            ...(outcome.rid ? { rid: outcome.rid } : {}),
            ...(reqConfig.market && /^[A-Z]{2}$/.test(reqConfig.market) ? { m: reqConfig.market } : {}),
          };
          const token = await createProxyToken(
            {
              u: outcome.streamUrl,
              h: outcome.upstreamHeaders,
              exp: Math.floor(Date.now() / 1000) + 21600,
              r: reopenMeta,
            },
            secret,
          );
          playableUrl = `${origin}/audio/${token}`;
        }

        const payload: MochyStreamResponse = {
          url: playableUrl,
          format: outcome.format,
          codec: outcome.codec,
          quality: outcome.quality,
        };
        if (outcome.sampleRate) payload.sampleRate = outcome.sampleRate;
        if (outcome.bitDepth) payload.bitDepth = outcome.bitDepth;
        if (outcome.atmos) payload.atmos = true;
        if (outcome.bitrate) payload.bitrate = outcome.bitrate;

        return jsonResponse(payload, 200, {}, isHead);
      }

      if (pathname === "/lyrics") {
        const title = url.searchParams.get("title")?.trim() ?? "";
        const artist = url.searchParams.get("artist")?.trim() ?? "";
        const album = url.searchParams.get("album")?.trim() || undefined;
        const isrc = url.searchParams.get("isrc")?.trim() || undefined;
        const rawDuration = Number(url.searchParams.get("duration") || "");
        const durationSec =
          Number.isFinite(rawDuration) && rawDuration > 0
            ? rawDuration > 10_000
              ? Math.round(rawDuration / 1000)
              : Math.round(rawDuration)
            : undefined;

        if (!title && !isrc) {
          return jsonResponse({}, 404, {}, isHead);
        }

        const result = await lyrics.getLyrics(
          { title, artist, album, durationSec, isrc },
          reqConfig.lyricsSource,
        );
        if (!result) {
          return jsonResponse({}, 404, {}, isHead);
        }
        return jsonResponse(
          result,
          200,
          { "Cache-Control": "public, max-age=3600" },
          isHead,
        );
      }

      if (pathname === "/metadata") {
        const title = url.searchParams.get("title")?.trim() ?? "";
        const artist = url.searchParams.get("artist")?.trim() ?? "";
        const album = url.searchParams.get("album")?.trim() || undefined;
        const isrc = url.searchParams.get("isrc")?.trim() || undefined;
        const rawDuration = Number(url.searchParams.get("duration") || "");
        const durationSec =
          Number.isFinite(rawDuration) && rawDuration > 0
            ? rawDuration > 10_000
              ? Math.round(rawDuration / 1000)
              : Math.round(rawDuration)
            : undefined;

        if (!title && !artist && !isrc) {
          return jsonResponse({}, 404, {}, isHead);
        }

        const query = { title, artist, album, durationSec, isrc };
        const market = await resolveEffectiveMarket(reqConfig.market, env, spotify);
        const [spSettled, mcSettled] = await Promise.allSettled([
          spotify.isConfigured(env) ? spotify.getMetadata(query, market, env) : Promise.resolve({}),
          monochrome.getMetadata(query, servers, reqConfig.monoSession),
        ]);

        const spMeta = spSettled.status === "fulfilled" ? spSettled.value : {};
        const mcMeta = mcSettled.status === "fulfilled" ? mcSettled.value : {};
        const merged = mergeMetadata(spMeta, mcMeta, allowedDomains);

        if (Object.keys(merged).length === 0) {
          return jsonResponse({}, 404, {}, isHead);
        }

        return jsonResponse(merged, 200, {}, isHead);
      }

      return jsonResponse({ error: "Not found" }, 404, {}, isHead);
    },
  };
}
