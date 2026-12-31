import { isAllowedUpstreamUrl } from "../proxy";
import type {
  BackendHealthEntry,
  BackendHealthState,
  Env,
  FetchLike,
  MonochromeServer,
} from "../types";

export const DEFAULT_HIFI_UPTIME_URL = "https://tidal-uptime.props-76styles.workers.dev/";
export const KV_BACKEND_HEALTH_KEY = "backend:health:v1";
export const KV_HIFI_POOL_KEY = "hifi:pool:v1";
export const KV_MAINTENANCE_KEY = "maintenance:last:v1";

const BACKOFF_MS = [20_000, 60_000, 180_000, 300_000] as const;
const TURNSTILE_COOLDOWN_MS = 5 * 60_000;
const HYDRATE_INTERVAL_MS = 30_000;
const PERSIST_INTERVAL_MS = 15_000;
const HIFI_MEMORY_CACHE_MS = 60_000;
const MAX_HIFI_PEERS = 8;

let hifiPoolCache: { loadedAtMs: number; servers: MonochromeServer[] } = {
  loadedAtMs: 0,
  servers: [],
};

export interface BackendHealthSnapshotItem {
  name: string;
  kind: MonochromeServer["kind"];
  state: BackendHealthState;
  latencyMs?: number;
  cooldownRemainingS: number;
  lastStatusCode?: number;
  lastError?: string;
  successCount?: number;
  failureCount?: number;
}

export class BackendHealthRegistry {
  private readonly entries = new Map<string, BackendHealthEntry>();
  private rotationTick = 0;
  private lastHydratedAtMs = 0;
  private lastPersistedAtMs = 0;
  private dirty = false;

  recordSuccess(server: MonochromeServer, latencyMs: number, statusCode = 200): void {
    const now = Date.now();
    const prev = this.entries.get(server.url);
    this.entries.set(server.url, {
      url: server.url,
      name: server.name,
      state: "healthy",
      consecutiveFailures: 0,
      cooldownUntilMs: 0,
      lastLatencyMs: Math.max(0, Math.round(latencyMs)),
      lastStatusCode: statusCode,
      successCount: (prev?.successCount ?? 0) + 1,
      failureCount: prev?.failureCount ?? 0,
      updatedAtMs: now,
    });
    this.dirty = true;
  }

  recordRateLimit(server: MonochromeServer, retryAfterS: number): void {
    const now = Date.now();
    const waitMs = Math.min(300_000, Math.max(30_000, Math.ceil(retryAfterS) * 1000));
    const prev = this.entries.get(server.url);
    this.entries.set(server.url, {
      url: server.url,
      name: server.name,
      state: "cooldown",
      consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
      cooldownUntilMs: now + waitMs,
      lastLatencyMs: prev?.lastLatencyMs,
      lastStatusCode: 429,
      lastError: "rate_limited",
      successCount: prev?.successCount ?? 0,
      failureCount: (prev?.failureCount ?? 0) + 1,
      updatedAtMs: now,
    });
    this.dirty = true;
  }

  recordTurnstile(server: MonochromeServer, reason = "turnstile_required"): void {
    const now = Date.now();
    const prev = this.entries.get(server.url);
    this.entries.set(server.url, {
      url: server.url,
      name: server.name,
      state: "turnstile",
      consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
      cooldownUntilMs: now + TURNSTILE_COOLDOWN_MS,
      lastLatencyMs: prev?.lastLatencyMs,
      lastStatusCode: 403,
      lastError: reason,
      successCount: prev?.successCount ?? 0,
      failureCount: (prev?.failureCount ?? 0) + 1,
      updatedAtMs: now,
    });
    this.dirty = true;
  }

  recordFailure(server: MonochromeServer, statusCode: number, reason: string): void {
    const now = Date.now();
    const prev = this.entries.get(server.url);
    const failures = (prev?.consecutiveFailures ?? 0) + 1;
    const waitMs = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
    this.entries.set(server.url, {
      url: server.url,
      name: server.name,
      state: failures >= 2 ? "cooldown" : "degraded",
      consecutiveFailures: failures,
      cooldownUntilMs: failures >= 2 ? now + waitMs : 0,
      lastLatencyMs: prev?.lastLatencyMs,
      lastStatusCode: statusCode,
      lastError: reason.slice(0, 120),
      successCount: prev?.successCount ?? 0,
      failureCount: (prev?.failureCount ?? 0) + 1,
      updatedAtMs: now,
    });
    this.dirty = true;
  }

  rankServers(
    servers: MonochromeServer[],
    opts: { skipTurnstile?: boolean } = {},
  ): MonochromeServer[] {
    if (servers.length <= 1) return servers;
    const now = Date.now();
    const tick = this.rotationTick++;

    const ready: Array<{ server: MonochromeServer; tier: number; latencyBucket: number; idx: number }> = [];
    const coolingFallback: MonochromeServer[] = [];

    for (let idx = 0; idx < servers.length; idx++) {
      const server = servers[idx];
      const entry = this.entries.get(server.url);
      if (!entry) {
        ready.push({ server, tier: 0, latencyBucket: 2, idx });
        continue;
      }

      const inCooldown = entry.cooldownUntilMs > now;
      if (entry.state === "turnstile" && inCooldown) {
        if (!opts.skipTurnstile) {
          coolingFallback.push(server);
        }
        continue;
      }

      if (entry.lastStatusCode === 429 && inCooldown) {
        // Strictly honor Retry-After / 429 cooldown without hitting the peer again early.
        continue;
      }

      if (entry.state === "cooldown" && inCooldown) {
        coolingFallback.push(server);
        continue;
      }

      const tier = entry.state === "degraded" ? 1 : 0;
      const latencyBucket = Math.floor((entry.lastLatencyMs ?? 700) / 250);
      ready.push({ server, tier, latencyBucket, idx });
    }

    ready.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.latencyBucket !== b.latencyBucket) return a.latencyBucket - b.latencyBucket;
      return a.idx - b.idx;
    });

    // Apply round-robin rotation within each matching (tier, latencyBucket) group.
    const rotated: MonochromeServer[] = [];
    let i = 0;
    while (i < ready.length) {
      let j = i + 1;
      while (
        j < ready.length &&
        ready[j].tier === ready[i].tier &&
        ready[j].latencyBucket === ready[i].latencyBucket
      ) {
        j++;
      }
      const group = ready.slice(i, j);
      const offset = group.length > 1 ? tick % group.length : 0;
      for (let k = 0; k < group.length; k++) {
        rotated.push(group[(k + offset) % group.length].server);
      }
      i = j;
    }

    if (rotated.length > 0) {
      return rotated;
    }
    return coolingFallback.length > 0 ? coolingFallback : servers;
  }

  async hydrateFromKv(env: Env): Promise<void> {
    if (!env.AUTH_KV) return;
    const now = Date.now();
    if (now - this.lastHydratedAtMs < HYDRATE_INTERVAL_MS) return;
    this.lastHydratedAtMs = now;

    const raw = await env.AUTH_KV.get(KV_BACKEND_HEALTH_KEY).catch(() => null);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, BackendHealthEntry>;
      if (!parsed || typeof parsed !== "object") return;
      for (const [url, incoming] of Object.entries(parsed)) {
        if (!incoming || typeof incoming.updatedAtMs !== "number") continue;
        const current = this.entries.get(url);
        if (!current || incoming.updatedAtMs > current.updatedAtMs) {
          this.entries.set(url, incoming);
        }
      }
    } catch {
      // Ignore malformed KV cache payloads.
    }
  }

  async persistToKv(env: Env, force = false): Promise<void> {
    if (!env.AUTH_KV) return;
    if (!force && !this.dirty) return;
    const now = Date.now();
    if (!force && now - this.lastPersistedAtMs < PERSIST_INTERVAL_MS) return;

    this.lastPersistedAtMs = now;
    this.dirty = false;
    const snapshot: Record<string, BackendHealthEntry> = {};
    for (const [url, entry] of this.entries.entries()) {
      snapshot[url] = entry;
    }
    await env.AUTH_KV.put(KV_BACKEND_HEALTH_KEY, JSON.stringify(snapshot), {
      expirationTtl: 600,
    }).catch(() => undefined);
  }

  getSnapshot(servers: MonochromeServer[]): BackendHealthSnapshotItem[] {
    const now = Date.now();
    return servers.map((server) => {
      const entry = this.entries.get(server.url);
      if (!entry) {
        return {
          name: server.name,
          kind: server.kind,
          state: "healthy",
          cooldownRemainingS: 0,
        };
      }
      const cooldownRemainingS = Math.max(0, Math.ceil((entry.cooldownUntilMs - now) / 1000));
      const effectiveState: BackendHealthState =
        (entry.state === "cooldown" || entry.state === "turnstile") && cooldownRemainingS === 0
          ? "degraded"
          : entry.state;
      const item: BackendHealthSnapshotItem = {
        name: server.name,
        kind: server.kind,
        state: effectiveState,
        cooldownRemainingS,
      };
      if (entry.lastLatencyMs !== undefined) item.latencyMs = entry.lastLatencyMs;
      if (entry.lastStatusCode !== undefined) item.lastStatusCode = entry.lastStatusCode;
      if (entry.lastError) item.lastError = entry.lastError;
      if (entry.successCount !== undefined) item.successCount = entry.successCount;
      if (entry.failureCount !== undefined) item.failureCount = entry.failureCount;
      return item;
    });
  }
}

export async function fetchLiveHifiPoolStatus(
  uptimeUrl: string,
  fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
): Promise<{ ok: boolean; servers: MonochromeServer[] }> {
  let cleanUptimeUrl: string;
  try {
    const parsed = new URL(uptimeUrl);
    if (parsed.protocol !== "https:" || !isAllowedUpstreamUrl(parsed.toString())) {
      return { ok: false, servers: [] };
    }
    cleanUptimeUrl = parsed.toString();
  } catch {
    return { ok: false, servers: [] };
  }

  let res: Response;
  try {
    res = await fetchFn(cleanUptimeUrl, {
      headers: { Accept: "application/json", "User-Agent": "Pxylias/1.7" },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return { ok: false, servers: [] };
  }
  if (!res.ok) return { ok: false, servers: [] };

  const body = (await res.json().catch(() => null)) as {
    api?: unknown;
    streaming?: unknown;
  } | null;
  if (!body || typeof body !== "object") return { ok: false, servers: [] };

  const rawUrls: string[] = [];
  for (const list of [body.api, body.streaming]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") {
        rawUrls.push(item);
      } else if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
        rawUrls.push((item as { url: string }).url);
      }
    }
  }

  const seen = new Set<string>();
  const peers: MonochromeServer[] = [];
  for (const raw of rawUrls) {
    if (peers.length >= MAX_HIFI_PEERS) break;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) continue;
      const cleanUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
      if (!isAllowedUpstreamUrl(cleanUrl) || seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      peers.push({
        url: cleanUrl,
        kind: "hifi",
        name: parsed.host.toLowerCase(),
      });
    } catch {
      // Skip malformed URLs from external directory.
    }
  }
  return { ok: true, servers: peers };
}

export async function fetchLiveHifiPool(
  uptimeUrl: string,
  fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
): Promise<MonochromeServer[]> {
  const result = await fetchLiveHifiPoolStatus(uptimeUrl, fetchFn);
  return result.servers;
}

export async function loadCachedHifiPool(env: Env): Promise<MonochromeServer[]> {
  if (!env.AUTH_KV) return [];
  const now = Date.now();
  if (now - hifiPoolCache.loadedAtMs < HIFI_MEMORY_CACHE_MS) {
    return hifiPoolCache.servers;
  }
  const raw = await env.AUTH_KV.get(KV_HIFI_POOL_KEY).catch(() => null);
  let servers: MonochromeServer[] = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        servers = parsed.filter(
          (item): item is MonochromeServer =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as MonochromeServer).url === "string" &&
            (item as MonochromeServer).url.startsWith("https://") &&
            typeof (item as MonochromeServer).name === "string" &&
            (item as MonochromeServer).kind === "hifi",
        );
      }
    } catch {
      servers = [];
    }
  }
  hifiPoolCache = { loadedAtMs: now, servers };
  return servers;
}

export async function saveCachedHifiPool(env: Env, servers: MonochromeServer[]): Promise<void> {
  hifiPoolCache = { loadedAtMs: Date.now(), servers };
  if (!env.AUTH_KV) return;
  await env.AUTH_KV.put(KV_HIFI_POOL_KEY, JSON.stringify(servers), {
    expirationTtl: 3600,
  }).catch(() => undefined);
}

export function resetHifiPoolMemoryCache(): void {
  hifiPoolCache = { loadedAtMs: 0, servers: [] };
}
