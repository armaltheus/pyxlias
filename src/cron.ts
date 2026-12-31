import {
  DEFAULT_MONOCHROME_SERVER,
  JUKEBOX_SERVER,
  MODULE_VERSION,
  SPECTRIMA_SERVER,
  parseMonochromeServers,
} from "./config";
import {
  BackendHealthRegistry,
  DEFAULT_HIFI_UPTIME_URL,
  KV_MAINTENANCE_KEY,
  fetchLiveHifiPoolStatus,
  saveCachedHifiPool,
} from "./sources/backend-health";
import { JukeboxSessionManager } from "./sources/jukebox-auth";
import { SpotifyClient } from "./sources/spotify";
import { isMonochromeHost, probeMonochromeTurnstileStatus } from "./sources/turnstile";
import type { Env, FetchLike, MonochromeServer, ScheduledMaintenanceReport } from "./types";

async function probeConductorCatalog(
  server: MonochromeServer,
  fetchFn: FetchLike,
  health: BackendHealthRegistry,
  session?: string,
): Promise<void> {
  const started = Date.now();
  const base = server.url.replace(/\/+$/, "");
  const query = session ? `?q=test&limit=1&s=${encodeURIComponent(session)}` : "?q=test&limit=1";
  try {
    const res = await fetchFn(`${base}/catalog/search/tracks${query}`, {
      headers: { Accept: "application/json", "User-Agent": `Pxylias/${MODULE_VERSION}` },
      signal: AbortSignal.timeout(5000),
    });
    const elapsedMs = Math.max(0, Date.now() - started);
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 429) {
      const retryRaw = Number(res.headers.get("retry-after") || "");
      const retryS = Number.isFinite(retryRaw) && retryRaw > 0 ? retryRaw : 30;
      health.recordRateLimit(server, retryS);
      return;
    }
    if (res.ok) {
      health.recordSuccess(server, elapsedMs, res.status);
      return;
    }
    health.recordFailure(server, res.status, `HTTP ${res.status}`);
  } catch (err) {
    health.recordFailure(server, 0, err instanceof Error ? err.name : "network error");
  }
}

export async function runScheduledMaintenance(
  env: Env,
  deps: {
    fetchFn?: FetchLike;
    health?: BackendHealthRegistry;
    spotify?: SpotifyClient;
    jukebox?: JukeboxSessionManager;
  } = {},
): Promise<ScheduledMaintenanceReport> {
  const fetchFn: FetchLike = deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const health = deps.health ?? new BackendHealthRegistry();
  const spotify = deps.spotify ?? new SpotifyClient(fetchFn);
  const jukebox = deps.jukebox ?? new JukeboxSessionManager(fetchFn);

  await health.hydrateFromKv(env);

  // 1. Proactively refresh Spotify OAuth before expiry so testers avoid 401 stalls.
  const spotifyResult = await spotify.proactiveRefreshOAuth(env, 25 * 60_000);

  // 2. Proactively renew Jukebox session (one session per key, 30m early).
  const jukeboxConfigured = Boolean(env.JUKEBOX_API_KEY?.trim());
  let jukeboxSession: string | undefined = env.JUKEBOX_SESSION?.trim() || undefined;
  let jukeboxRenewed = false;
  if (jukeboxConfigured) {
    const resolved = await jukebox.getSession(env, JUKEBOX_SERVER.url, undefined);
    if (resolved) {
      jukeboxSession = resolved;
      jukeboxRenewed = true;
    }
  }

  // 3. Sync live HiFi uptime pool (clearing stale peers when uptime returns empty).
  const uptimeUrl = env.HIFI_UPTIME_URL?.trim() || DEFAULT_HIFI_UPTIME_URL;
  const hifiResult = await fetchLiveHifiPoolStatus(uptimeUrl, fetchFn);
  const hifiFetched = hifiResult.ok;
  const liveHifi = hifiResult.servers;
  if (hifiFetched) {
    await saveCachedHifiPool(env, liveHifi);
  }

  // 4. Probe configured backends and record health/cooldowns in AUTH_KV.
  const customEnv = [env.BACKEND_SERVERS, env.MONOCHROME_SERVERS].filter(Boolean).join(",");
  const parsedCustom = customEnv
    ? parseMonochromeServers(customEnv).filter(
        (s) =>
          !isMonochromeHost(s.url) &&
          s.url !== SPECTRIMA_SERVER.url &&
          s.url !== JUKEBOX_SERVER.url,
      )
    : [];

  const toProbe: MonochromeServer[] = [SPECTRIMA_SERVER, ...parsedCustom];
  if (jukeboxConfigured || jukeboxSession) {
    toProbe.push(JUKEBOX_SERVER);
  }

  const probeTasks: Array<Promise<void>> = toProbe.map((server) => {
    const sess = server.url === JUKEBOX_SERVER.url ? jukeboxSession : undefined;
    return probeConductorCatalog(server, fetchFn, health, sess);
  });

  const monoSession = env.MONOCHROME_SESSION?.trim();
  const monoProbed = Boolean(monoSession);
  if (monoProbed) {
    probeTasks.push(
      probeMonochromeTurnstileStatus(DEFAULT_MONOCHROME_SERVER.url, monoSession, fetchFn).then(
        (status) => {
          if (status.turnstileRequired) {
            health.recordTurnstile(DEFAULT_MONOCHROME_SERVER, status.reason ?? "turnstile_required");
          } else if (status.state === "rate_limited") {
            health.recordRateLimit(DEFAULT_MONOCHROME_SERVER, 30);
          } else if (status.state === "session_active") {
            health.recordSuccess(DEFAULT_MONOCHROME_SERVER, 0, status.httpStatus);
          } else {
            health.recordFailure(DEFAULT_MONOCHROME_SERVER, status.httpStatus, status.message);
          }
        },
      ),
    );
  }

  await Promise.allSettled(probeTasks);
  await health.persistToKv(env, true);

  const snapshotServers = monoProbed ? [...toProbe, DEFAULT_MONOCHROME_SERVER] : toProbe;
  const report: ScheduledMaintenanceReport = {
    ranAt: new Date().toISOString(),
    spotify: spotifyResult,
    jukebox: { configured: jukeboxConfigured, renewed: jukeboxRenewed },
    hifiPool: { fetched: hifiFetched, count: liveHifi.length },
    backends: health.getSnapshot(snapshotServers).map((item) => ({
      name: item.name,
      state: item.state,
      latencyMs: item.latencyMs,
      statusCode: item.lastStatusCode,
    })),
  };

  if (env.AUTH_KV) {
    await env.AUTH_KV.put(KV_MAINTENANCE_KEY, JSON.stringify(report), {
      expirationTtl: 7200,
    }).catch(() => undefined);
  }

  return report;
}
