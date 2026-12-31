import { describe, expect, test } from "bun:test";
import { parseMonochromeServers } from "../src/config";
import { MonochromeClient } from "../src/sources/monochrome";
import type { MonochromeServer } from "../src/types";
import { makeFlacHeader } from "./flac.test";

describe("MonochromeClient", () => {
  test("conductor v2 play fails over on non-FLAC first rid and posts /v2/report", async () => {
    const reports: Array<{ url: string; body: Record<string, unknown> }> = [];
    const flacBytes = makeFlacHeader(96000, 24);
    const server: MonochromeServer = {
      url: "https://conductor.monochrome.st",
      kind: "conductor",
      name: "conductor.monochrome.st",
    };

    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v2/play/")) {
        if (url.includes("failed=rid-1")) {
          return Response.json({ url: "https://audio.example/good.flac", rid: "rid-2" });
        }
        return Response.json({ url: "https://audio.example/bad.html", rid: "rid-1" });
      }
      if (url.includes("/v2/report/")) {
        reports.push({ url, body: JSON.parse(String(init?.body || "{}")) });
        return new Response("", { status: 204 });
      }
      if (url === "https://audio.example/bad.html") {
        return new Response("<html>nope</html>", { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === "https://audio.example/good.flac") {
        return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
      }
      return new Response("", { status: 404 });
    };

    const pending: Promise<unknown>[] = [];
    const client = new MonochromeClient({ fetchFn: mockFetch, waitUntil: (p) => pending.push(p) });
    const result = await client.openStream("x:123", "conductor", "HI_RES_LOSSLESS", [server], "sess-abc");
    await Promise.all(pending);

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.codec).toBe("FLAC");
      expect(result.quality).toBe("HI_RES_LOSSLESS");
      expect(result.sampleRate).toBe(96000);
      expect(result.bitDepth).toBe(24);
    }
    expect(reports).toHaveLength(2);
    expect(reports[0].url).toContain("rid-1");
    expect(reports[0].body.ok).toBe(false);
    expect(reports[1].url).toContain("rid-2");
    expect(reports[1].body.ok).toBe(true);
    expect(reports[1].body.lossless).toBe(true);
  });

  test("returns session_required on 401 and rate_limited on 429", async () => {
    const server: MonochromeServer = {
      url: "https://conductor.monochrome.st",
      kind: "conductor",
      name: "conductor.monochrome.st",
    };

    const client401 = new MonochromeClient({
      fetchFn: async () => Response.json({ error: "SESSION_REQUIRED" }, { status: 401 }),
    });
    expect(await client401.openStream("x:1", "conductor", "LOSSLESS", [server])).toEqual({
      status: "turnstile_required",
      server: "conductor.monochrome.st",
      reason: "monochrome_session_required",
      verifyUrl: "https://monochrome.st",
    });

    const client429 = new MonochromeClient({
      fetchFn: async () => new Response("", { status: 429, headers: { "Retry-After": "15" } }),
    });
    expect(await client429.openStream("x:1", "conductor", "LOSSLESS", [server])).toEqual({
      status: "rate_limited",
      retryAfterS: 15,
    });
  });

  test("does not leak monochrome.st session token to unrelated custom servers", async () => {
    let seenUrl = "";
    const custom: MonochromeServer = { url: "https://my-mono.example", kind: "conductor", name: "my-mono.example" };
    const client = new MonochromeClient({
      fetchFn: async (input) => {
        seenUrl = String(input);
        return Response.json({ tracks: [] });
      },
    });
    await client.searchTracks("test", [custom], 5, "secret-mono-session");
    expect(seenUrl).not.toContain("s=secret-mono-session");
  });

  test("supports legacy streamer, relay, and hifi servers", async () => {
    const flacBytes = makeFlacHeader(44100, 16);

    const streamer: MonochromeServer = { url: "https://tracks.example", kind: "streamer", name: "tracks.example" };
    const streamerClient = new MonochromeClient({
      fetchFn: async (input) => {
        if (String(input).includes("/search/tracks")) {
          return Response.json({ tracks: [{ trackId: "st1", title: "Demo", artistNames: ["Artist"], duration: 180000 }] });
        }
        return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
      },
    });
    const stTracks = await streamerClient.searchTracks("Demo", [streamer]);
    expect(stTracks[0].id).toBe("mc:streamer:st1");
    expect(stTracks[0].duration).toBe(180);
    const stStream = await streamerClient.openStream("st1", "streamer", "LOSSLESS", [streamer]);
    expect(stStream.status).toBe("ok");

    const relay: MonochromeServer = { url: "https://relay.example", kind: "relay", name: "relay.example" };
    let sawRelayHeader = "";
    const relayClient = new MonochromeClient({
      fetchFn: async (input, init) => {
        sawRelayHeader = new Headers(init?.headers).get("x-relay-client") ?? "";
        if (String(input).includes("/search?")) {
          return Response.json({
            data: [{ id: "rl1", title: "Sound", artist: "Simon & Garfunkel&Guest", duration: 200 }],
          });
        }
        if (String(input).includes("/s/cross")) {
          return new Response(flacBytes as BodyInit, {
            status: 200,
            headers: { "X-Relay-Stream": "https://evil.example/a.flac" },
          });
        }
        return new Response(flacBytes as BodyInit, {
          status: 200,
          headers: { "X-Relay-Stream": "https://relay.example/file/rl1.flac" },
        });
      },
    });
    const rlTracks = await relayClient.searchTracks("Sound", [relay]);
    expect(sawRelayHeader).toBe("relay/2");
    expect(rlTracks[0].artist).toBe("Simon & Garfunkel, Guest");
    const rlOk = await relayClient.openStream("rl1", "relay", "LOSSLESS", [relay]);
    expect(rlOk.status).toBe("ok");
    const rlBad = await relayClient.openStream("cross", "relay", "LOSSLESS", [relay]);
    expect(rlBad.status).toBe("failed");

    const hifi: MonochromeServer = { url: "https://hifi.example", kind: "hifi", name: "hifi.example" };
    const manifestB64 = btoa(JSON.stringify({ urls: ["https://audio.tidal.example/hifi.flac"] }));
    const hifiClient = new MonochromeClient({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/search/?s=")) {
          return Response.json({
            data: {
              items: [
                {
                  id: 42,
                  title: "HiFi Song",
                  duration: 215,
                  artist: { id: 7, name: "HiFi Artist" },
                  album: { id: 9, title: "HiFi Album", cover: "abcd-1234-efgh" },
                },
              ],
            },
          });
        }
        if (url.includes("/track/?id=42")) {
          return Response.json({
            data: { manifestMimeType: "application/vnd.tidal.bts", manifest: manifestB64 },
          });
        }
        return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
      },
    });
    const hfTracks = await hifiClient.searchTracks("HiFi Song", [hifi]);
    expect(hfTracks[0].id).toBe("mc:hifi:42");
    expect(hfTracks[0].artworkURL).toBe("https://resources.tidal.com/images/abcd/1234/efgh/1280x1280.jpg");
    const hfStream = await hifiClient.openStream("42", "hifi", "LOSSLESS", [hifi]);
    expect(hfStream.status).toBe("ok");
  });

  test("fetches release and artist catalog tracks and metadata", async () => {
    const server: MonochromeServer = {
      url: "https://conductor.monochrome.st",
      kind: "conductor",
      name: "conductor.monochrome.st",
    };
    const client = new MonochromeClient({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/catalog/search/tracks")) {
          return Response.json({
            tracks: [
              {
                trackId: "x:t1",
                title: "Eastside",
                artistNames: ["benny blanco"],
                artistIds: ["x:a1"],
                releaseId: "x:r1",
                albumTitle: "FRIENDS KEEP SECRETS",
                duration: 170770,
                isrc: "USUM71809132",
                artwork: "https://conductor.monochrome.st/cover.jpg",
              },
            ],
          });
        }
        if (url.includes("/catalog/releases/x%3Ar1")) {
          return Response.json({
            releaseId: "x:r1",
            title: "FRIENDS KEEP SECRETS",
            releaseDate: "2018-07-13T00:00:00.000Z",
            label: "Interscope",
            description: "Debut album",
            artwork: "https://conductor.monochrome.st/cover.jpg",
            tracks: [
              { trackId: "x:t1", title: "Eastside", artistNames: ["benny blanco"], duration: 170770 },
            ],
          });
        }
        if (url.includes("/catalog/artists/x%3Aa1")) {
          return Response.json({
            artistId: "x:a1",
            genres: ["Pop"],
            topTracks: [
              { trackId: "x:t1", title: "Eastside", artistNames: ["benny blanco"], duration: 170770 },
            ],
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const album = await client.getAlbumTracks("x:r1", "conductor", [server]);
    expect(album).toHaveLength(1);
    const artist = await client.getArtistTracks("x:a1", "conductor", [server]);
    expect(artist).toHaveLength(1);
    const meta = await client.getMetadata({ title: "Eastside", artist: "benny blanco", isrc: "USUM71809132" }, [server]);
    expect(meta.releaseDate).toBe("2018-07-13");
    expect(meta.label).toBe("Interscope");
    expect(meta.genres).toEqual(["Pop"]);
  });

  test("normalizes monochrome.st frontend URL to conductor.monochrome.st without duplicates", () => {
    const servers = parseMonochromeServers("https://monochrome.st");
    expect(servers).toEqual([
      { url: "https://conductor.monochrome.st", kind: "conductor", name: "conductor.monochrome.st" },
    ]);
  });

  test("matchAndOpenStream prefers 24-bit/96kHz Hi-Res candidate over 16-bit/44.1kHz candidate", async () => {
    const cdFlac = makeFlacHeader(44100, 16);
    const hiResFlac = makeFlacHeader(96000, 24);
    const server: MonochromeServer = {
      url: "https://conductor.monochrome.st",
      kind: "conductor",
      name: "conductor.monochrome.st",
    };

    const client = new MonochromeClient({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/catalog/search/tracks")) {
          return Response.json({
            tracks: [
              { trackId: "x:cd", title: "Eastside", artistNames: ["benny blanco"], duration: 173_000, isrc: "USUM71809132" },
              { trackId: "x:hr", title: "Eastside", artistNames: ["benny blanco"], duration: 173_000, isrc: "USUM71809132" },
            ],
          });
        }
        if (url.includes("/v2/play/x%3Acd")) {
          return Response.json({ url: "https://audio.example/cd.flac", rid: "r-cd" });
        }
        if (url.includes("/v2/play/x%3Ahr")) {
          return Response.json({ url: "https://audio.example/hr.flac", rid: "r-hr" });
        }
        if (url.includes("/v2/report/")) {
          return new Response("", { status: 204 });
        }
        if (url === "https://audio.example/cd.flac") {
          return new Response(cdFlac as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
        }
        if (url === "https://audio.example/hr.flac") {
          return new Response(hiResFlac as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
        }
        return new Response("", { status: 404 });
      },
    });

    const result = await client.matchAndOpenStream(
      { title: "Eastside", artists: ["benny blanco"], durationMs: 173_000, isrc: "USUM71809132" },
      "HI_RES_LOSSLESS",
      [server],
    );
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.quality).toBe("HI_RES_LOSSLESS");
      expect(result.sampleRate).toBe(96000);
      expect(result.bitDepth).toBe(24);
    }
  });

  test("openConductor falls back from lossless to q=high when lossless returns non-FLAC", async () => {
    const aacBytes = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]);
    const server: MonochromeServer = {
      url: "https://conductor.monochrome.st",
      kind: "conductor",
      name: "conductor.monochrome.st",
    };

    const client = new MonochromeClient({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/v2/play/") && url.includes("q=lossless")) {
          return Response.json({ url: "https://audio.example/bad.html", rid: "r-bad" });
        }
        if (url.includes("/v2/play/") && url.includes("q=high")) {
          return Response.json({ url: "https://audio.example/high.m4a", rid: "r-high" });
        }
        if (url.includes("/v2/report/")) {
          return new Response("", { status: 204 });
        }
        if (url === "https://audio.example/bad.html") {
          return new Response("<html>no flac</html>", { status: 200, headers: { "Content-Type": "text/html" } });
        }
        if (url === "https://audio.example/high.m4a") {
          return new Response(aacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/mp4" } });
        }
        return new Response("", { status: 404 });
      },
    });

    const result = await client.openStream("x:1", "conductor", "HI_RES_LOSSLESS", [server]);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.codec).toBe("AAC");
      expect(result.quality).toBe("HIGH");
    }
  });

  test("matchAndOpenStream falls back to title-only query when artist+title returns empty", async () => {
    const flacBytes = makeFlacHeader(44100, 16);
    const seenQueries: string[] = [];
    const server: MonochromeServer = {
      url: "https://conductor.monochrome.st",
      kind: "conductor",
      name: "conductor.monochrome.st",
    };

    const client = new MonochromeClient({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/catalog/search/tracks")) {
          const q = new URL(url).searchParams.get("q") ?? "";
          seenQueries.push(q);
          if (q === "dung lam trai tim anh dau") {
            return Response.json({
              tracks: [
                {
                  trackId: "x:vn1",
                  title: "Đừng Làm Trái Tim Anh Đau",
                  artistNames: ["Sơn Tùng M-TP"],
                  duration: 279_000,
                },
              ],
            });
          }
          return Response.json({ tracks: [] });
        }
        if (url.includes("/v2/play/x%3Avn1")) {
          return Response.json({ url: "https://audio.example/vn1.flac", rid: "r-vn" });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://audio.example/vn1.flac") {
          return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
        }
        return new Response("", { status: 404 });
      },
    });

    const result = await client.matchAndOpenStream(
      { title: "Đừng Làm Trái Tim Anh Đau", artists: ["Sơn Tùng M-TP"], durationMs: 279_000 },
      "HI_RES_LOSSLESS",
      [server],
    );
    expect(result.status).toBe("ok");
    expect(seenQueries.length).toBeGreaterThanOrEqual(2);
    expect(seenQueries).toContain("dung lam trai tim anh dau");
  });

  test("openConductor retries transient /v2/play 502 and sends initialFailedRid on attempt 0", async () => {
    const flacBytes = makeFlacHeader(44100, 16);
    const seenUrls: string[] = [];
    const server: MonochromeServer = {
      url: "https://api.spectrima.org/api",
      kind: "conductor",
      name: "api.spectrima.org",
    };
    let playAttempts = 0;
    const client = new MonochromeClient({
      fetchFn: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes("/v2/play/")) {
          playAttempts++;
          if (playAttempts === 1) return new Response("bad gateway", { status: 502 });
          return Response.json({ url: "https://cdn.example/retry.flac", rid: "rid-new" });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://cdn.example/retry.flac") {
          return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
        }
        return new Response("", { status: 404 });
      },
    });
    const result = await client.openStream("x:r1", "conductor", "LOSSLESS", [server], undefined, false, {
      excludeServerUrl: server.url,
      initialFailedRid: "rid-old",
      retryDelayMs: 0,
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.serverUrl).toBe(server.url);
      expect(result.rid).toBe("rid-new");
    }
    expect(playAttempts).toBe(2);
    expect(seenUrls[0]).toContain("failed=rid-old");
  });

  test("openHifi returns failed (not not_found) on 504 so health registry marks peer degraded", async () => {
    const { BackendHealthRegistry } = await import("../src/sources/backend-health");
    const health = new BackendHealthRegistry();
    const hifi: MonochromeServer = { url: "https://hifi-dead.example", kind: "hifi", name: "hifi-dead.example" };
    let calls = 0;
    const client = new MonochromeClient({
      health,
      fetchFn: async () => {
        calls++;
        return new Response("timeout", { status: 504 });
      },
    });
    const res = await client.openStream("99", "hifi", "HI_RES_LOSSLESS", [hifi]);
    expect(res.status).toBe("failed");
    expect(calls).toBe(1);
    expect(health.getSnapshot([hifi])[0].state).toBe("degraded");
  });

  test("searchTracks multi-pass fallback recovers shortened query and fallbackTitle", async () => {
    const seen: string[] = [];
    const server: MonochromeServer = {
      url: "https://api.spectrima.org/api",
      kind: "conductor",
      name: "api.spectrima.org",
    };
    const client = new MonochromeClient({
      fetchFn: async (input) => {
        const q = new URL(String(input)).searchParams.get("q") ?? "";
        seen.push(q);
        if (q === "Mang Tien Ve Cho Me") {
          return Response.json({
            tracks: [{ trackId: "x:mv1", title: "Mang Tiền Về Cho Mẹ", artistNames: ["Đen"], duration: 400_000 }],
          });
        }
        return Response.json({ tracks: [] });
      },
    });
    const tracks = await client.searchTracks("Den Vau Mang Tien Ve Cho Me", [server], 10);
    expect(tracks).toHaveLength(1);
    expect(seen).toEqual(["Den Vau Mang Tien Ve Cho Me", "Mang Tien Ve Cho Me"]);

    seen.length = 0;
    const client2 = new MonochromeClient({
      fetchFn: async (input) => {
        const q = new URL(String(input)).searchParams.get("q") ?? "";
        seen.push(q);
        if (q === "custom song title") {
          return Response.json({
            tracks: [{ trackId: "x:t2", title: "Custom Song Title", artistNames: ["Singer"], duration: 200_000 }],
          });
        }
        return Response.json({ tracks: [] });
      },
    });
    const tracks2 = await client2.searchTracks("Artist Custom Song Title", [server], 10, undefined, {
      fallbackTitle: "Custom Song Title (Official Video)",
    });
    expect(tracks2).toHaveLength(1);
    expect(seen).toContain("custom song title");
  });
});
