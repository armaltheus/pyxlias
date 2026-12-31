import { describe, expect, test } from "bun:test";
import {
  JUKEBOX_SERVER,
  SPECTRIMA_SERVER,
  parseMonochromeServers,
} from "../src/config";
import { JukeboxSessionManager, isJukeboxHost } from "../src/sources/jukebox-auth";
import { MonochromeClient } from "../src/sources/monochrome";
import {
  MONOCHROME_VERIFY_URL,
  detectCloudflareTurnstile,
  probeMonochromeTurnstileStatus,
} from "../src/sources/turnstile";
import type { Env, KvNamespaceLike } from "../src/types";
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

function makeMp4Header(): Uint8Array {
  return new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x31]);
}

describe("Spectrima & Jukebox server presets", () => {
  test("normalizes spectrima.org, api.spectrima.org, and jukebox.work presets", () => {
    expect(parseMonochromeServers("https://spectrima.org")[0]).toEqual(SPECTRIMA_SERVER);
    expect(parseMonochromeServers("https://api.spectrima.org")[0]).toEqual(SPECTRIMA_SERVER);
    expect(parseMonochromeServers("https://jukebox.work")[0]).toEqual(JUKEBOX_SERVER);

    const autoNoJukebox = parseMonochromeServers("https://monochrome.st", undefined, {
      streamProvider: "jukebox_spectrima",
      jukeboxConfigured: false,
      includeDefaultBackends: true,
    });
    expect(autoNoJukebox.map((s) => s.url)).toEqual([
      "https://api.spectrima.org/api",
    ]);

    const autoWithJukebox = parseMonochromeServers("https://monochrome.st", undefined, {
      streamProvider: "jukebox_spectrima",
      jukeboxConfigured: true,
      includeDefaultBackends: true,
    });
    expect(autoWithJukebox.map((s) => s.url)).toEqual([
      "https://api.jukebox.work",
      "https://api.spectrima.org/api",
    ]);

    const optInMono = parseMonochromeServers(undefined, undefined, {
      streamProvider: "monochrome",
      jukeboxConfigured: true,
      includeDefaultBackends: true,
    });
    expect(optInMono.map((s) => s.url)).toEqual([
      "https://conductor.monochrome.st",
    ]);

    expect(isJukeboxHost("https://api.jukebox.work")).toBe(true);
    expect(isJukeboxHost("https://api.spectrima.org/api")).toBe(false);
  });
});

describe("Dolby Atmos & spatial codec handling", () => {
  test("returns DOLBY ATMOS for eac3-joc and reports lossless=false", async () => {
    const reports: Array<Record<string, unknown>> = [];
    const pending: Promise<unknown>[] = [];
    const client = new MonochromeClient({
      waitUntil: (p) => pending.push(p),
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.includes("/v2/play/x%3A1") && url.includes("atmos=true")) {
          return Response.json({
            url: "/api/media/audio/atmos1",
            rid: "rid-a1",
            quality: "lossless",
            lossless: false,
            format: "m4a",
            bitrate: 770,
            atmos: true,
            codec: "eac3-joc",
          });
        }
        if (url.includes("/v2/report/rid-a1")) {
          reports.push(JSON.parse(String(init?.body || "{}")));
          return new Response("", { status: 204 });
        }
        if (url === "https://api.spectrima.org/api/media/audio/atmos1") {
          return new Response(makeMp4Header() as BodyInit, {
            status: 206,
            headers: { "Content-Type": "audio/mp4" },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const result = await client.openStream("x:1", "conductor", "HI_RES_LOSSLESS", [SPECTRIMA_SERVER], undefined, true);
    await Promise.all(pending);

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.codec).toBe("DOLBY ATMOS");
      expect(result.quality).toBe("DOLBY_ATMOS");
      expect(result.format).toBe("m4a");
      expect(result.atmos).toBe(true);
      expect(result.bitrate).toBe(770);
    }
    expect(reports).toHaveLength(1);
    expect(reports[0].ok).toBe(true);
    expect(reports[0].lossless).toBe(false);
  });

  test("falls back from MPEG-H 3D (mhm1.0x0e) to stereo FLAC without reporting failure", async () => {
    const reports: Array<Record<string, unknown>> = [];
    const pending: Promise<unknown>[] = [];
    const client = new MonochromeClient({
      waitUntil: (p) => pending.push(p),
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.includes("/v2/play/x%3A2") && url.includes("atmos=true")) {
          return Response.json({
            url: "/api/media/audio/mpegh",
            rid: "rid-mpegh",
            quality: "lossless",
            lossless: false,
            format: "m4a",
            bitrate: 1610,
            atmos: true,
            codec: "mhm1.0x0e",
          });
        }
        if (url.includes("/v2/play/x%3A2")) {
          return Response.json({
            url: "/api/media/audio/stereo",
            rid: "rid-stereo",
            quality: "lossless",
          });
        }
        if (url.includes("/v2/report/")) {
          reports.push(JSON.parse(String(init?.body || "{}")));
          return new Response("", { status: 204 });
        }
        if (url === "https://api.spectrima.org/api/media/audio/stereo") {
          return new Response(makeFlacHeader(96000, 24) as BodyInit, {
            status: 206,
            headers: { "Content-Type": "audio/flac" },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const result = await client.openStream("x:2", "conductor", "HI_RES_LOSSLESS", [SPECTRIMA_SERVER], undefined, true);
    await Promise.all(pending);

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.codec).toBe("FLAC");
      expect(result.quality).toBe("HI_RES_LOSSLESS");
      expect(result.sampleRate).toBe(96000);
      expect(result.bitDepth).toBe(24);
      expect(result.atmos).toBeUndefined();
    }
    expect(reports).toHaveLength(1);
    expect(reports[0].ok).toBe(true);
    expect(reports[0].lossless).toBe(true);
  });

  test("probes stereo FLAC cleanly when Atmos track request returns atmos=false", async () => {
    const client = new MonochromeClient({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/v2/play/x%3A3")) {
          return Response.json({
            url: "/api/media/audio/vn",
            rid: "rid-vn",
            quality: "lossless",
            lossless: true,
            atmos: false,
            codec: "flac",
            format: "flac",
          });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://api.spectrima.org/api/media/audio/vn") {
          return new Response(makeFlacHeader(44100, 16) as BodyInit, {
            status: 206,
            headers: { "Content-Type": "audio/flac" },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const result = await client.openStream("x:3", "conductor", "HI_RES_LOSSLESS", [SPECTRIMA_SERVER], undefined, true);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.codec).toBe("FLAC");
      expect(result.quality).toBe("LOSSLESS");
      expect(result.atmos).toBeUndefined();
    }
  });
});

describe("JukeboxSessionManager", () => {
  test("exchanges key, caches in memory and KV without storing raw key, renews near expiry, and clears on 403", async () => {
    const kv = makeMemoryKv();
    let sessionCalls = 0;
    let rejectNext = false;
    let nextExpirySec = Math.floor(Date.now() / 1000) + 43_200;

    const mgr = new JukeboxSessionManager(async (input) => {
      if (String(input) !== "https://api.jukebox.work/session") {
        return new Response("", { status: 404 });
      }
      sessionCalls++;
      if (rejectNext) {
        return Response.json({ error: "CHALLENGE_FAILED" }, { status: 403 });
      }
      return Response.json({ session: `jb-sess-${sessionCalls}`, expires: nextExpirySec });
    });

    const rawKey = "mk.1800000000.test.secret-do-not-store";
    const env: Env = { JUKEBOX_API_KEY: rawKey, AUTH_KV: kv };

    // Never talks to non-Jukebox hosts.
    expect(await mgr.getSession(env, SPECTRIMA_SERVER.url)).toBeUndefined();
    expect(sessionCalls).toBe(0);

    // Concurrent calls share one POST /session.
    const [s1, s2] = await Promise.all([
      mgr.getSession(env, JUKEBOX_SERVER.url),
      mgr.getSession(env, JUKEBOX_SERVER.url),
    ]);
    expect(s1).toBe("jb-sess-1");
    expect(s2).toBe("jb-sess-1");
    expect(sessionCalls).toBe(1);

    // Raw API key is never written into KV.
    const storedRaw = kv.store.get("jukebox:session") ?? "";
    expect(storedRaw).toContain("jb-sess-1");
    expect(storedRaw).not.toContain(rawKey);

    // Cached session is reused without calling /session again.
    expect(await mgr.getSession(env, JUKEBOX_SERVER.url)).toBe("jb-sess-1");
    expect(sessionCalls).toBe(1);

    // Fresh manager reads from KV and renews when < 30 min remain.
    kv.store.set(
      "jukebox:session",
      JSON.stringify({
        session: "expiring-sess",
        expiresSec: Math.floor(Date.now() / 1000) + 600,
        keyHash: JSON.parse(storedRaw).keyHash,
      }),
    );
    const mgr2 = new JukeboxSessionManager(async () => {
      sessionCalls++;
      return Response.json({
        session: `jb-sess-${sessionCalls}`,
        expires: Math.floor(Date.now() / 1000) + 43_200,
      });
    });
    expect(await mgr2.getSession(env, JUKEBOX_SERVER.url)).toBe("jb-sess-2");
    expect(sessionCalls).toBe(2);

    // 403 clears cache and KV.
    rejectNext = true;
    expect(await mgr.getSession(env, JUKEBOX_SERVER.url, undefined, { forceRenew: true })).toBeUndefined();
    expect(kv.store.has("jukebox:session")).toBe(false);
  });

  test("retries once on Jukebox 401 and never leaks monochrome.st session", async () => {
    const seenUrls: string[] = [];
    let renewedCount = 0;

    const client = new MonochromeClient({
      sessionResolver: async (server, opts) => {
        if (!isJukeboxHost(server.url)) return undefined;
        if (opts?.forceRenew) {
          renewedCount++;
          return "jb-fresh";
        }
        return "jb-stale";
      },
      fetchFn: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes("s=jb-stale")) {
          return Response.json({ error: "SESSION_REQUIRED" }, { status: 401 });
        }
        if (url.includes("/v2/play/") && url.includes("s=jb-fresh")) {
          return Response.json({ url: "https://api.jukebox.work/a/ok", rid: "r-jb" });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://api.jukebox.work/a/ok") {
          return new Response(makeFlacHeader(44100, 16) as BodyInit, {
            status: 206,
            headers: { "Content-Type": "audio/flac" },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const result = await client.openStream("x:jb1", "conductor", "LOSSLESS", [JUKEBOX_SERVER], "mono-secret");
    expect(result.status).toBe("ok");
    expect(renewedCount).toBe(1);
    expect(seenUrls.some((u) => u.includes("mono-secret"))).toBe(false);
  });
});

describe("Cloudflare Turnstile detection", () => {
  test("detects cf-mitigated header, Turnstile HTML, and Monochrome 401", () => {
    const resHeader = new Response("challenged", {
      status: 403,
      headers: { "cf-mitigated": "challenge" },
    });
    expect(detectCloudflareTurnstile(resHeader, "", "https://conductor.monochrome.st/v2/play/x:1")).toMatchObject({
      detected: true,
      reason: "cf_mitigated_challenge",
      verifyUrl: MONOCHROME_VERIFY_URL,
    });

    const resHtml = new Response("<html><title>Just a moment...</title><script src='https://challenges.cloudflare.com/turnstile/v0/api.js'></script></html>", {
      status: 403,
      headers: { "Content-Type": "text/html" },
    });
    expect(
      detectCloudflareTurnstile(
        resHtml,
        "<html><title>Just a moment...</title><script src='https://challenges.cloudflare.com/turnstile/v0/api.js'></script></html>",
        "https://conductor.monochrome.st/v2/play/x:1",
      ),
    ).toMatchObject({
      detected: true,
      reason: "turnstile_html",
      verifyUrl: MONOCHROME_VERIFY_URL,
    });

    const res401Mono = new Response(JSON.stringify({ error: "SESSION_REQUIRED" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
    expect(
      detectCloudflareTurnstile(res401Mono, '{"error":"SESSION_REQUIRED"}', "https://conductor.monochrome.st/v2/play/x:1"),
    ).toMatchObject({
      detected: true,
      reason: "monochrome_session_required",
    });

    expect(
      detectCloudflareTurnstile(res401Mono, '{"error":"SESSION_REQUIRED"}', "https://api.jukebox.work/v2/play/x:1").detected,
    ).toBe(false);
  });

  test("probeMonochromeTurnstileStatus covers turnstile_required, session_active, rate_limited, and unreachable", async () => {
    const turnstileReport = await probeMonochromeTurnstileStatus(
      "https://conductor.monochrome.st",
      undefined,
      async () => new Response('{"error":"SESSION_REQUIRED"}', { status: 401 }),
    );
    expect(turnstileReport.state).toBe("turnstile_required");
    expect(turnstileReport.turnstileRequired).toBe(true);
    expect(turnstileReport.verifyUrl).toBe(MONOCHROME_VERIFY_URL);

    const activeReport = await probeMonochromeTurnstileStatus(
      "https://conductor.monochrome.st",
      "good-session",
      async () => new Response("", { status: 404 }),
    );
    expect(activeReport.state).toBe("session_active");
    expect(activeReport.turnstileRequired).toBe(false);

    const rateReport = await probeMonochromeTurnstileStatus(
      "https://conductor.monochrome.st",
      "good-session",
      async () => new Response("", { status: 429 }),
    );
    expect(rateReport.state).toBe("rate_limited");

    const downReport = await probeMonochromeTurnstileStatus(
      "https://conductor.monochrome.st",
      undefined,
      async () => {
        throw new Error("timeout");
      },
    );
    expect(downReport.state).toBe("unreachable");
    expect(downReport.ok).toBe(false);
  });
});
