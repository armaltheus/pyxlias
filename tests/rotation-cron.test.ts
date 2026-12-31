import { describe, expect, test } from "bun:test";
import { runScheduledMaintenance } from "../src/cron";
import {
  BackendHealthRegistry,
  KV_BACKEND_HEALTH_KEY,
  KV_HIFI_POOL_KEY,
  KV_MAINTENANCE_KEY,
  fetchLiveHifiPool,
  resetHifiPoolMemoryCache,
  saveCachedHifiPool,
} from "../src/sources/backend-health";
import { MonochromeClient } from "../src/sources/monochrome";
import { KV_SPOTIFY_RL_SEARCH_KEY, SpotifyClient } from "../src/sources/spotify";
import type { Env, KvNamespaceLike, MonochromeServer } from "../src/types";
import { makeFlacHeader } from "./flac.test";

function makeMemoryKv(): KvNamespaceLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

const SRV_A: MonochromeServer = { url: "https://a.example", kind: "conductor", name: "a.example" };
const SRV_B: MonochromeServer = { url: "https://b.example", kind: "conductor", name: "b.example" };
const SRV_C: MonochromeServer = { url: "https://c.example", kind: "conductor", name: "c.example" };

describe("BackendHealthRegistry", () => {
  test("rotates healthy peers round-robin, skips 429 cooldown and turnstile, and recovers on success", async () => {
    const registry = new BackendHealthRegistry();
    registry.recordSuccess(SRV_A, 120, 200);
    registry.recordSuccess(SRV_B, 140, 200);

    const firstOrder = registry.rankServers([SRV_A, SRV_B]);
    const secondOrder = registry.rankServers([SRV_A, SRV_B]);
    expect(firstOrder.map((s) => s.name)).toEqual(["a.example", "b.example"]);
    expect(secondOrder.map((s) => s.name)).toEqual(["b.example", "a.example"]);

    // 429 cooldown strictly skips SRV_A
    registry.recordRateLimit(SRV_A, 45);
    expect(registry.rankServers([SRV_A, SRV_B]).map((s) => s.name)).toEqual(["b.example"]);

    // Turnstile skips SRV_C when healthy peer SRV_B exists
    registry.recordTurnstile(SRV_C, "cf_mitigated_challenge");
    expect(registry.rankServers([SRV_A, SRV_B, SRV_C], { skipTurnstile: true }).map((s) => s.name)).toEqual([
      "b.example",
    ]);

    // Exponential backoff cooldown on consecutive 5xx failures
    registry.recordFailure(SRV_B, 502, "bad gateway");
    expect(registry.getSnapshot([SRV_B])[0].state).toBe("degraded");
    registry.recordFailure(SRV_B, 502, "bad gateway");
    expect(registry.getSnapshot([SRV_B])[0].state).toBe("cooldown");

    // Persist and hydrate across isolates
    const kv = makeMemoryKv();
    await registry.persistToKv({ AUTH_KV: kv }, true);
    expect(kv.store.has(KV_BACKEND_HEALTH_KEY)).toBe(true);

    const registry2 = new BackendHealthRegistry();
    await registry2.hydrateFromKv({ AUTH_KV: kv });
    const snap = registry2.getSnapshot([SRV_A, SRV_B, SRV_C]);
    expect(snap.find((x) => x.name === "a.example")?.lastStatusCode).toBe(429);
    expect(snap.find((x) => x.name === "c.example")?.state).toBe("turnstile");

    // Recovery resets failures and cooldown
    registry2.recordSuccess(SRV_A, 90, 200);
    expect(registry2.getSnapshot([SRV_A])[0].state).toBe("healthy");
    expect(registry2.getSnapshot([SRV_A])[0].cooldownRemainingS).toBe(0);
  });
});

describe("MonochromeClient multi-backend rotation", () => {
  test("rotates around 429/502 backend and keeps next request on healthy peer", async () => {
    const health = new BackendHealthRegistry();
    const hits: string[] = [];
    const client = new MonochromeClient({
      health,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("a.example/v2/play/")) {
          hits.push("a");
          return new Response("", { status: 429, headers: { "Retry-After": "30" } });
        }
        if (url.includes("b.example/v2/play/")) {
          hits.push("b");
          return Response.json({ url: "https://b.example/stream.flac", rid: "rb" });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://b.example/stream.flac") {
          return new Response(makeFlacHeader(44100, 16) as BodyInit, {
            status: 206,
            headers: { "Content-Type": "audio/flac" },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const r1 = await client.openStream("x:1", "conductor", "LOSSLESS", [SRV_A, SRV_B]);
    expect(r1.status).toBe("ok");
    expect(hits).toEqual(["a", "b"]);

    hits.length = 0;
    const r2 = await client.openStream("x:1", "conductor", "LOSSLESS", [SRV_A, SRV_B]);
    expect(r2.status).toBe("ok");
    expect(hits).toEqual(["b"]);
  });

  test("does not penalize 404 not_found while rotating to next peer", async () => {
    const health = new BackendHealthRegistry();
    const client = new MonochromeClient({
      health,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("a.example/")) return new Response("", { status: 404 });
        if (url.includes("b.example/v2/play/")) {
          return Response.json({ url: "https://b.example/ok.flac", rid: "rb" });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://b.example/ok.flac") {
          return new Response(makeFlacHeader(44100, 16) as BodyInit, {
            status: 206,
            headers: { "Content-Type": "audio/flac" },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const res = await client.openStream("x:missing", "conductor", "LOSSLESS", [SRV_A, SRV_B]);
    expect(res.status).toBe("ok");
    expect(health.getSnapshot([SRV_A])[0].state).toBe("healthy");
  });
});

describe("SpotifyClient 429 search circuit-breaker & multi-isolate KV sync", () => {
  test("cools down /search on 429 in 0ms while /tracks/{id} keeps succeeding", async () => {
    let searchCalls = 0;
    let trackCalls = 0;
    const client = new SpotifyClient(async (input) => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        return Response.json({ access_token: "app-tok", expires_in: 3600 });
      }
      if (url.includes("/v1/search")) {
        searchCalls++;
        return new Response('{"error":{"status":429,"message":"Too many requests"}}', {
          status: 429,
          headers: { "Retry-After": "90" },
        });
      }
      if (url.includes("/v1/tracks/t1")) {
        trackCalls++;
        return Response.json({
          id: "t1",
          name: "Track One",
          duration_ms: 180_000,
          artists: [{ name: "Artist" }],
        });
      }
      return new Response("", { status: 404 });
    });
    const env: Env = { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csec" };

    expect(await client.searchTracks("hello", "US", 5, env)).toEqual([]);
    expect(searchCalls).toBe(1);
    expect(client.getRateLimitState().searchCoolingS).toBeGreaterThan(0);
    expect(client.getRateLimitState().apiCoolingS).toBe(0);

    // Second search short-circuits without hitting Spotify API.
    expect(await client.searchTracks("world", "US", 5, env)).toEqual([]);
    expect(searchCalls).toBe(1);

    // Track lookup still succeeds.
    const track = await client.getTrack("t1", "US", env);
    expect(track?.title).toBe("Track One");
    expect(trackCalls).toBe(1);
  });

  test("proactiveRefreshOAuth renews expiring token and second isolate adopts fresh KV record", async () => {
    const kv = makeMemoryKv();
    const env: Env = { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csec", AUTH_KV: kv };
    let refreshCalls = 0;

    const expiredRecord = {
      accessToken: "old-tok",
      refreshToken: "ref-1",
      expiresAtMs: Date.now() + 5 * 60_000,
      updatedAtMs: Date.now() - 3_000_000,
    };
    const mockFetch = async (input: string | URL | Request) => {
      if (String(input) === "https://accounts.spotify.com/api/token") {
        refreshCalls++;
        return Response.json({ access_token: "fresh-tok", refresh_token: "ref-2", expires_in: 3600 });
      }
      return new Response("", { status: 404 });
    };

    const sp1 = new SpotifyClient(mockFetch);
    await sp1.saveOAuthRecord(expiredRecord, env);

    const sp2 = new SpotifyClient(mockFetch);
    const maint = await sp2.proactiveRefreshOAuth(env, 25 * 60_000);
    expect(maint.refreshed).toBe(true);
    expect(refreshCalls).toBe(1);

    // Simulate isolate sp1 having a stale in-memory token while KV already holds fresh-tok from Cron.
    const spFreshOnly = new SpotifyClient(mockFetch);
    await spFreshOnly.saveOAuthRecord(
      {
        accessToken: "fresh-kv-tok",
        refreshToken: "ref-kv",
        expiresAtMs: Date.now() + 3_000_000,
        updatedAtMs: Date.now(),
      },
      env,
    );
    const beforeCalls = refreshCalls;
    const spStale = new SpotifyClient(mockFetch);
    // Prime spStale's memory via store wrapper returning expired record first? Better: inspect proactiveRefreshOAuth + resolveOAuthToken adoption via KV directly.
    const adopted = await spStale.getAuthToken(env);
    expect(adopted?.token).toBe("fresh-kv-tok");
    expect(refreshCalls).toBe(beforeCalls);
  });
});

describe("Live HiFi pool & scheduled maintenance", () => {
  test("fetchLiveHifiPool filters private/http hosts and runScheduledMaintenance persists KV reports", async () => {
    resetHifiPoolMemoryCache();
    const peers = await fetchLiveHifiPool("https://uptime.example/list.json", async () =>
      Response.json({
        api: [
          "https://hifi1.public.example",
          "http://insecure.example",
          "https://127.0.0.1",
          "https://hifi1.public.example/",
        ],
        streaming: [{ url: "https://hifi2.public.example" }],
      }),
    );
    expect(peers.map((p) => p.url)).toEqual([
      "https://hifi1.public.example",
      "https://hifi2.public.example",
    ]);

    const kv = makeMemoryKv();
    const health = new BackendHealthRegistry();
    const env: Env = {
      SPOTIFY_CLIENT_ID: "cid",
      SPOTIFY_CLIENT_SECRET: "csec",
      JUKEBOX_API_KEY: "mk.1800000000.test.fakekey12345",
      MONOCHROME_SESSION: "mono-sess-expired",
      HIFI_UPTIME_URL: "https://uptime.example/list.json",
      AUTH_KV: kv,
    };

    const report = await runScheduledMaintenance(env, {
      health,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === "https://api.jukebox.work/session") {
          return Response.json({
            session: "jb-cron-sess",
            expires: Math.floor(Date.now() / 1000) + 43_200,
          });
        }
        if (url === "https://uptime.example/list.json") {
          return Response.json({ api: ["https://hifi1.public.example"], streaming: [] });
        }
        if (url.includes("api.spectrima.org/api/catalog/search/tracks")) {
          return Response.json({ tracks: [] });
        }
        if (url.includes("api.jukebox.work/catalog/search/tracks")) {
          return Response.json({ tracks: [] });
        }
        if (url.includes("conductor.monochrome.st/v2/play/")) {
          return Response.json({ error: "SESSION_REQUIRED" }, { status: 401 });
        }
        return new Response("", { status: 404 });
      },
    });

    expect(report.jukebox).toEqual({ configured: true, renewed: true });
    expect(report.hifiPool).toEqual({ fetched: true, count: 1 });
    expect(report.backends.find((b) => b.name === "api.spectrima.org")?.state).toBe("healthy");
    expect(report.backends.find((b) => b.name === "api.jukebox.work")?.state).toBe("healthy");
    expect(report.backends.find((b) => b.name === "conductor.monochrome.st")?.state).toBe("turnstile");

    expect(kv.store.has(KV_HIFI_POOL_KEY)).toBe(true);
    expect(kv.store.has(KV_BACKEND_HEALTH_KEY)).toBe(true);
    const savedMaint = kv.store.get(KV_MAINTENANCE_KEY) ?? "";
    expect(savedMaint).not.toContain("fakekey12345");
    expect(savedMaint).not.toContain("mono-sess-expired");
    expect(savedMaint).not.toContain("jb-cron-sess");
    resetHifiPoolMemoryCache();
  });

  test("shares Spotify 429 search cooldown via AUTH_KV (TTL >= 60) across isolates", async () => {
    const kv = makeMemoryKv();
    const ttls: Array<number | undefined> = [];
    const origPut = kv.put.bind(kv);
    kv.put = async (key, value, options) => {
      if (key === KV_SPOTIFY_RL_SEARCH_KEY) ttls.push(options?.expirationTtl);
      return origPut(key, value, options);
    };
    const env: Env = { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csec", AUTH_KV: kv };
    let searchHits = 0;
    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        return Response.json({ access_token: "sp-tok", expires_in: 3600 });
      }
      if (url.includes("/v1/search")) {
        searchHits++;
        return new Response("", { status: 429, headers: { "Retry-After": "20" } });
      }
      return new Response("", { status: 404 });
    };

    const iso1 = new SpotifyClient(mockFetch);
    expect(await iso1.searchTracks("test", "US", 5, env)).toEqual([]);
    expect(searchHits).toBe(1);
    expect(ttls[0]).toBeGreaterThanOrEqual(60);
    expect(kv.store.has(KV_SPOTIFY_RL_SEARCH_KEY)).toBe(true);

    // Fresh isolate reads KV cooldown and skips calling Spotify API.
    const iso2 = new SpotifyClient(mockFetch);
    expect(await iso2.searchTracks("another", "US", 5, env)).toEqual([]);
    expect(searchHits).toBe(1);
    const rl = await iso2.hydrateRateLimitState(env);
    expect(rl.searchCoolingS).toBeGreaterThan(0);
  });

  test("runScheduledMaintenance clears stale cached HiFi pool on empty HTTP 200 uptime response", async () => {
    resetHifiPoolMemoryCache();
    const kv = makeMemoryKv();
    const env: Env = { HIFI_UPTIME_URL: "https://uptime.example/empty.json", AUTH_KV: kv };
    await saveCachedHifiPool(env, [{ url: "https://stale.example", kind: "hifi", name: "stale.example" }]);

    const report = await runScheduledMaintenance(env, {
      fetchFn: async (input) => {
        const url = String(input);
        if (url === "https://uptime.example/empty.json") {
          return Response.json({ api: [], streaming: [] });
        }
        return Response.json({ tracks: [] });
      },
    });
    expect(report.hifiPool).toEqual({ fetched: true, count: 0 });
    expect(JSON.parse(kv.store.get(KV_HIFI_POOL_KEY) ?? "null")).toEqual([]);
    resetHifiPoolMemoryCache();
  });
});
