import { describe, expect, test } from "bun:test";
import { verifyProxyToken } from "../src/proxy";
import { createRouter } from "../src/router";
import { renderOAuthResultHtml } from "../src/sources/spotify-auth";
import type { Env } from "../src/types";
import { makeFlacHeader } from "./flac.test";

const BASE_ENV: Env = {
  SPOTIFY_CLIENT_ID: "cid",
  SPOTIFY_CLIENT_SECRET: "csecret",
  MONOCHROME_SERVERS: "https://custom.mono.example",
  PROXY_SECRET: "router-test-proxy-secret",
};

describe("router end-to-end", () => {
  test("serves manifest without PWA keys, valid PNG icon, and secret-free health", async () => {
    const router = createRouter({ fetchFn: async () => new Response("", { status: 404 }) });

    const manifestRes = await router.handle(new Request("https://mod.example/manifest.json"), BASE_ENV);
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as Record<string, unknown>;
    expect(manifest.id).toBe("pxylias");
    expect(manifest.name).toBe("Pxylias");
    expect(manifest.description).toBe(
      "Spotify catalog with Hi-Res FLAC and Dolby Atmos via Spectrima and Jukebox.",
    );
    expect(manifest.author).toBe("krokei (arma), Antigravity");
    expect(manifest.version).toBe("1.7.0");
    expect(manifest.url).toBe("https://mod.example");
    expect(manifest.banner).toBe("banner.jpg");
    expect(manifest.flairs).toEqual(["lossless", "hi-res", "dolby-atmos", "lyrics"]);
    const settings = manifest.settings as Array<{ key: string; default?: string; options?: Array<{ value: string } | string> }>;
    expect(settings.find((s) => s.key === "quality")?.default).toBe("HI_RES_LOSSLESS");
    expect(settings.find((s) => s.key === "atmos")?.default).toBe("off");
    const spSetting = settings.find((s) => s.key === "streamProvider");
    expect(spSetting?.default).toBe("jukebox_spectrima");
    expect(spSetting?.options?.map((o) => (typeof o === "string" ? o : o.value))).toContain("rotate_all");
    expect(settings.find((s) => s.key === "jukeboxSession")).toBeDefined();
    expect(settings.find((s) => s.key === "market")?.default).toBe("AUTO");
    expect(settings.find((s) => s.key === "lyricsSource")?.default).toBe("auto");
    const pages = manifest.pages as Array<{ id: string; title: string; blocks: Array<Record<string, unknown>> }>;
    expect(pages).toHaveLength(1);
    expect(pages[0].id).toBe("spotify-auth");
    expect(pages[0].blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "actionButton",
          text: "Connect Spotify Account",
          link: "https://mod.example/auth/spotify",
        }),
        expect.objectContaining({
          type: "button",
          text: "Check Auth Status",
          link: "https://mod.example/auth/spotify/status",
        }),
      ]),
    );
    expect(manifest.resources).toEqual(["search", "stream", "album", "artist", "lyrics", "metadata"]);
    expect(manifest.domains).toContain("i.scdn.co");
    expect(manifest.domains).toContain("image-cdn-ak.spotifycdn.com");
    expect(manifest.domains).toContain("api.spectrima.org");
    expect(manifest.domains).toContain("api.jukebox.work");
    expect(manifest.domains).toContain("custom.mono.example");
    // Ensure no PWA keys exist so Mochy never rejects it as a website manifest.
    for (const pwaKey of ["start_url", "display", "short_name", "icons"]) {
      expect(manifest[pwaKey]).toBeUndefined();
    }

    const iconRes = await router.handle(new Request("https://mod.example/icon.png"), BASE_ENV);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toBe("image/png");
    const png = new Uint8Array(await iconRes.arrayBuffer());
    expect(Array.from(png.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const bannerHead = await router.handle(
      new Request("https://mod.example/banner.jpg", { method: "HEAD" }),
      BASE_ENV,
    );
    expect(bannerHead.status).toBe(200);
    expect(bannerHead.headers.get("content-type")).toBe("image/jpeg");
    expect(Number(bannerHead.headers.get("content-length"))).toBeGreaterThan(10_000);

    const bannerRes = await router.handle(new Request("https://mod.example/banner.jpg"), BASE_ENV);
    expect(bannerRes.status).toBe(200);
    expect(bannerRes.headers.get("content-type")).toBe("image/jpeg");
    const jpg = new Uint8Array(await bannerRes.arrayBuffer());
    expect(Array.from(jpg.subarray(0, 2))).toEqual([0xff, 0xd8]);

    const healthRes = await router.handle(new Request("https://mod.example/health"), {
      ...BASE_ENV,
      MONOCHROME_SERVERS: "https://monochrome.st",
      MONOCHROME_SESSION: "super-secret-value",
      JUKEBOX_API_KEY: "mk.1800000000.test.supersecretkey",
    });
    const healthText = await healthRes.text();
    expect(healthText).not.toContain("super-secret-value");
    expect(healthText).not.toContain("supersecretkey");
    expect(healthText).not.toContain("csecret");
    const healthJson = JSON.parse(healthText) as Record<string, unknown>;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.id).toBe("pxylias");
    expect(healthJson.version).toBe("1.7.0");
    expect(healthJson.selfHealingProxy).toBe(true);
    expect(healthJson.defaultStreamProvider).toBe("jukebox_spectrima");
    expect(Array.isArray(healthJson.backendHealth)).toBe(true);
    expect(healthJson.spotifyRateLimit).toEqual({ searchCoolingS: 0, apiCoolingS: 0 });
    expect(healthJson.hifiPoolCount).toBe(0);
    expect(healthJson.monochromeOptInOnly).toBe(true);
    expect(healthJson.monochromeStatusUrl).toBe("https://mod.example/status/monochrome");
    const activeBackends = healthJson.activeBackends as Array<{ name: string }>;
    expect(activeBackends.map((b) => b.name)).not.toContain("conductor.monochrome.st");
    expect(activeBackends.map((b) => b.name)).toContain("api.spectrima.org");
    expect(healthJson.spotifyAuthMode).toBe("client_credentials");
    expect(healthJson.spotifyOAuthConnected).toBe(false);
    expect(healthJson.spotifyAuthUrl).toBe("https://mod.example/auth/spotify");
    expect(healthJson.monochromeSessionConfigured).toBe(true);
    expect(healthJson.spectrimaEnabled).toBe(true);
    expect(healthJson.dolbyAtmosSupported).toBe(true);
    expect(healthJson.jukeboxKeyConfigured).toBe(true);
    expect(healthJson.jukeboxSessionConfigured).toBe(false);
  });

  test("handles search, cross-source sp: -> monochrome stream + Range proxy, direct mode, album, artist, and metadata merge", async () => {
    const flacBytes = makeFlacHeader(44100, 16);
    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        return Response.json({ access_token: "sp-tok", expires_in: 3600 });
      }
      if (url.includes("api.spotify.com/v1/search") && url.includes("emptyquery")) {
        return Response.json({ tracks: { items: [] } });
      }
      if (url.includes("api.spotify.com/v1/search")) {
        return Response.json({
          tracks: {
            items: [
              {
                id: "0d2iYfpKoM0QCKvcLCkBao",
                name: "Eastside",
                type: "track",
                duration_ms: 173_799,
                artists: [{ id: "spArt1", name: "benny blanco" }],
                album: {
                  id: "spAlb1",
                  name: "FRIENDS KEEP SECRETS",
                  images: [{ url: "https://i.scdn.co/image/ok", width: 640 }],
                },
                external_ids: { isrc: "USUM71809132" },
              },
            ],
          },
        });
      }
      if (url.includes("api.spotify.com/v1/albums/spAlb1")) {
        return Response.json({
          id: "spAlb1",
          name: "FRIENDS KEEP SECRETS",
          release_date: "2018-12-07",
          label: "Interscope",
          images: [{ url: "https://evil-unlisted.example/cover.jpg", width: 640 }],
          tracks: { items: [{ id: "spT1", name: "Eastside", duration_ms: 173_799, artists: [{ name: "benny blanco" }] }] },
        });
      }
      if (url.includes("api.spotify.com/v1/artists/spArt1/top-tracks")) {
        return Response.json({
          tracks: [{ id: "spT2", name: "Roses", duration_ms: 210_000, artists: [{ name: "benny blanco" }] }],
        });
      }
      if (url.includes("api.spotify.com/v1/artists/spArt1")) {
        return Response.json({ genres: ["pop"] });
      }
      if (url.includes("custom.mono.example/catalog/search/tracks")) {
        return Response.json({
          tracks: [
            {
              trackId: "x:mc1",
              title: "Eastside",
              artistNames: ["benny blanco"],
              artistIds: ["x:a1"],
              releaseId: "x:r1",
              albumTitle: "FRIENDS KEEP SECRETS",
              duration: 173_000,
              isrc: "USUM71809132",
              artwork: "https://conductor.monochrome.st/art.jpg",
            },
          ],
        });
      }
      if (url.includes("custom.mono.example/catalog/releases/x%3Ar1")) {
        return Response.json({
          releaseId: "x:r1",
          title: "FRIENDS KEEP SECRETS",
          description: "Album notes from Monochrome",
          artwork: "https://conductor.monochrome.st/art.jpg",
          tracks: [{ trackId: "x:mc1", title: "Eastside", artistNames: ["benny blanco"], duration: 173_000 }],
        });
      }
      if (url.includes("custom.mono.example/catalog/artists/x%3Aa1")) {
        return Response.json({
          artistId: "x:a1",
          topTracks: [{ trackId: "x:mc1", title: "Eastside", artistNames: ["benny blanco"], duration: 173_000 }],
        });
      }
      if (url.includes("custom.mono.example/v2/play/x%3Amc1")) {
        return Response.json({ url: "https://conductor.monochrome.st/stream/mc1.flac", rid: "r1" });
      }
      if (url.includes("/v2/report/")) {
        return new Response("", { status: 204 });
      }
      if (url === "https://conductor.monochrome.st/stream/mc1.flac") {
        const range = new Headers(init?.headers).get("range");
        if (range === "bytes=0-41") {
          return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
        }
        return new Response(flacBytes.subarray(0, 10) as BodyInit, {
          status: 206,
          headers: {
            "Content-Type": "audio/flac",
            "Content-Range": "bytes 0-9/42",
            "Accept-Ranges": "bytes",
          },
        });
      }
      return new Response("", { status: 404 });
    };

    const router = createRouter({ fetchFn: mockFetch });

    // auto -> Spotify hits
    const searchSp = await (
      await router.handle(new Request("https://mod.example/search?q=Eastside&source=auto"), BASE_ENV)
    ).json() as { tracks: Array<Record<string, unknown>> };
    expect(searchSp.tracks[0].id).toBe("sp:0d2iYfpKoM0QCKvcLCkBao");
    expect(searchSp.tracks[0].duration).toBe(174);
    expect(searchSp.tracks[0].artworkURL).toBe("https://i.scdn.co/image/ok");

    // auto -> Spotify empty -> Monochrome fallback
    const searchFallback = await (
      await router.handle(new Request("https://mod.example/search?q=emptyquery&source=auto"), BASE_ENV)
    ).json() as { tracks: Array<Record<string, unknown>> };
    expect(searchFallback.tracks[0].id).toBe("mc:conductor:x:mc1");

    // album & artist (sp: and mc:)
    const spAlbum = await (await router.handle(new Request("https://mod.example/album?id=sp:spAlb1"), BASE_ENV)).json() as {
      tracks: Array<Record<string, unknown>>;
    };
    expect(spAlbum.tracks).toHaveLength(1);
    expect(spAlbum.tracks[0].artworkURL).toBeUndefined(); // unlisted domain stripped

    const mcAlbum = await (
      await router.handle(new Request("https://mod.example/album?id=mc%3Aconductor%3Ax%3Ar1"), BASE_ENV)
    ).json() as { tracks: Array<Record<string, unknown>> };
    expect(mcAlbum.tracks).toHaveLength(1);

    const spArtist = await (
      await router.handle(new Request("https://mod.example/artist?id=sp:spArt1"), BASE_ENV)
    ).json() as { tracks: Array<Record<string, unknown>> };
    expect(spArtist.tracks).toHaveLength(1);

    const mcArtist = await (
      await router.handle(new Request("https://mod.example/artist?id=mc%3Aconductor%3Ax%3Aa1"), BASE_ENV)
    ).json() as { tracks: Array<Record<string, unknown>> };
    expect(mcArtist.tracks).toHaveLength(1);

    // cross-source stream sp: -> proxy URL -> /audio/:token Range playback
    const streamRes = await router.handle(
      new Request("https://mod.example/stream/sp%3A0d2iYfpKoM0QCKvcLCkBao?quality=LOSSLESS"),
      BASE_ENV,
    );
    expect(streamRes.status).toBe(200);
    const streamBody = (await streamRes.json()) as Record<string, unknown>;
    expect(String(streamBody.url)).toStartWith("https://mod.example/audio/");
    expect(streamBody.encrypted).toBeUndefined();
    expect(streamBody.codec).toBe("FLAC");

    const token = String(streamBody.url).split("/audio/")[1];
    const decodedToken = await verifyProxyToken(token, BASE_ENV.PROXY_SECRET!, new Set(["custom.mono.example"]));
    expect(decodedToken).not.toBeNull();
    const ttlSeconds = decodedToken!.exp - Math.floor(Date.now() / 1000);
    expect(ttlSeconds).toBeGreaterThan(20_000);
    expect(ttlSeconds).toBeLessThanOrEqual(21_605);

    const audioRes = await router.handle(
      new Request(String(streamBody.url), { headers: { Range: "bytes=0-9" } }),
      BASE_ENV,
    );
    expect(audioRes.status).toBe(206);
    expect(audioRes.headers.get("content-range")).toBe("bytes 0-9/42");
    expect(audioRes.headers.get("access-control-expose-headers")).toContain("Content-Range");

    // direct mode on allowed domain
    const directRes = (await (
      await router.handle(
        new Request("https://mod.example/stream/mc%3Aconductor%3Ax%3Amc1?streamMode=direct"),
        BASE_ENV,
      )
    ).json()) as Record<string, unknown>;
    expect(directRes.url).toBe("https://conductor.monochrome.st/stream/mc1.flac");

    // metadata merge + unlisted cover stripped -> falls back to Monochrome permitted cover
    const metaRes = await router.handle(
      new Request("https://mod.example/metadata?title=Eastside&artist=benny%20blanco&isrc=USUM71809132"),
      BASE_ENV,
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as Record<string, unknown>;
    expect(meta.label).toBe("Interscope");
    expect(meta.genres).toEqual(["pop"]);
    expect(meta.about).toBe("Album notes from Monochrome");
    expect(meta.coverUrl).toBe("https://conductor.monochrome.st/art.jpg");

    const emptyMeta = await router.handle(new Request("https://mod.example/metadata"), BASE_ENV);
    expect(emptyMeta.status).toBe(404);
  });

  test("returns Turnstile detection JSON on /status/monochrome and opt-in /stream 401/403, plus 429", async () => {
    const router401 = createRouter({
      fetchFn: async () => Response.json({ error: "SESSION_REQUIRED" }, { status: 401 }),
    });
    const statusRes = await router401.handle(new Request("https://mod.example/status/monochrome"), {});
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    expect(statusJson.state).toBe("turnstile_required");
    expect(statusJson.turnstileRequired).toBe(true);
    expect(statusJson.verifyUrl).toBe("https://monochrome.st");

    const res401 = await router401.handle(
      new Request("https://mod.example/stream/mc%3Aconductor%3Ax%3Aabc?streamProvider=monochrome"),
      {},
    );
    expect(res401.status).toBe(401);
    const body401 = (await res401.json()) as Record<string, unknown>;
    expect(body401.turnstileRequired).toBe(true);
    expect(body401.verifyUrl).toBe("https://monochrome.st");
    expect(String(body401.error)).toContain("Turnstile");

    const router403 = createRouter({
      fetchFn: async () =>
        new Response("<html>Just a moment... challenges.cloudflare.com/turnstile</html>", {
          status: 403,
          headers: { "Content-Type": "text/html", "cf-mitigated": "challenge" },
        }),
    });
    const res403 = await router403.handle(
      new Request("https://mod.example/stream/mc%3Aconductor%3Ax%3Aabc?streamProvider=monochrome"),
      {},
    );
    expect(res403.status).toBe(403);
    const body403 = (await res403.json()) as Record<string, unknown>;
    expect(body403.turnstileRequired).toBe(true);
    expect(body403.reason).toBe("cf_mitigated_challenge");

    const router429 = createRouter({
      fetchFn: async () => new Response("", { status: 429, headers: { "Retry-After": "11" } }),
    });
    const res429 = await router429.handle(
      new Request("https://mod.example/stream/mc%3Aconductor%3Ax%3Aabc?streamProvider=monochrome"),
      {},
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("11");
  });

  test("serves Dolby Atmos stream from /stream/sp:...?atmos=auto&streamProvider=spectrima", async () => {
    const mp4Head = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x31]);
    const router = createRouter({
      fetchFn: async (input) => {
        const url = String(input);
        if (url === "https://accounts.spotify.com/api/token") {
          return Response.json({ access_token: "sp-tok", expires_in: 3600 });
        }
        if (url.includes("api.spotify.com/v1/tracks/spAtmos1")) {
          return Response.json({
            id: "spAtmos1",
            name: "Blinding Lights",
            duration_ms: 201_570,
            artists: [{ name: "The Weeknd" }],
            external_ids: { isrc: "USUG11904206" },
          });
        }
        if (url.includes("api.spectrima.org/api/catalog/search/tracks")) {
          return Response.json({
            tracks: [
              {
                trackId: "x:bl1",
                title: "Blinding Lights",
                artistNames: ["The Weeknd"],
                duration: 201_570,
                isrc: "USUG11904206",
              },
            ],
          });
        }
        if (url.includes("api.spectrima.org/api/v2/play/x%3Abl1") && url.includes("atmos=true")) {
          return Response.json({
            url: "/api/media/audio/atmos-tok",
            rid: "rid-atmos",
            quality: "lossless",
            lossless: false,
            format: "m4a",
            bitrate: 770,
            atmos: true,
            codec: "eac3-joc",
          });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://api.spectrima.org/api/media/audio/atmos-tok") {
          return new Response(mp4Head as BodyInit, { status: 206, headers: { "Content-Type": "audio/mp4" } });
        }
        return new Response("", { status: 404 });
      },
    });

    const res = await router.handle(
      new Request("https://mod.example/stream/sp%3AspAtmos1?quality=HI_RES_LOSSLESS&atmos=auto&streamProvider=spectrima"),
      BASE_ENV,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.codec).toBe("DOLBY ATMOS");
    expect(body.quality).toBe("DOLBY_ATMOS");
    expect(body.format).toBe("m4a");
    expect(body.atmos).toBe(true);
    expect(body.bitrate).toBe(770);
    expect(String(body.url)).toStartWith("https://mod.example/audio/");
  });

  test("serves /lyrics from Lastwave word-synced output and returns 404 when query missing", async () => {
    const router = createRouter({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("clashgram.org/v1/lyrics")) {
          return Response.json({
            title: "Blinding Lights",
            artist: "The Weeknd",
            durationMs: 200000,
            lines: [
              {
                start: 13120,
                text: "Yeah",
                words: [{ start: 13159, text: "Yeah" }],
              },
            ],
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const missing = await router.handle(new Request("https://mod.example/lyrics"), BASE_ENV);
    expect(missing.status).toBe(404);

    const res = await router.handle(
      new Request("https://mod.example/lyrics?title=Blinding%20Lights&artist=The%20Weeknd&duration=200"),
      BASE_ENV,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.source).toBe("lastwave");
    expect(body.syncType).toBe("word");
    expect(String(body.syncedLyrics)).toContain("<00:13.16>Yeah");
  });

  test("renders accessible OAuth callback HTML without em dashes", () => {
    const html = renderOAuthResultHtml({
      ok: true,
      title: "Spotify connected",
      message: "Connected as listener. Pxylias will refresh your token automatically.",
    });
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("<main class=\"card\">");
    expect(html).toContain(":focus-visible");
    expect(html).toContain("min-height: 44px");
    expect(html).not.toContain("\u2014");
    expect(html).not.toContain("border-top: 3px");
  });

  test("serves Mochy Desktop /pxylias.zip without pages, /desktop HTML, and negotiated /", async () => {
    const router = createRouter({ fetchFn: async () => new Response("", { status: 404 }) });

    const zipHead = await router.handle(
      new Request("https://mod.example/pxylias.zip", { method: "HEAD" }),
      BASE_ENV,
    );
    expect(zipHead.status).toBe(200);
    expect(zipHead.headers.get("content-type")).toBe("application/zip");
    expect(zipHead.headers.get("content-disposition")).toContain("pxylias.zip");

    const zipRes = await router.handle(new Request("https://mod.example/pxylias.zip"), BASE_ENV);
    expect(zipRes.status).toBe(200);
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    expect(Array.from(zipBytes.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);

    // Extract first local file entry (manifest.json) and verify desktop Sources shelf rules.
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    const nameLen = view.getUint16(26, true);
    const extraLen = view.getUint16(28, true);
    const dataLen = view.getUint32(18, true);
    const entryName = new TextDecoder().decode(zipBytes.subarray(30, 30 + nameLen));
    expect(entryName).toBe("manifest.json");
    const manifestJson = JSON.parse(
      new TextDecoder().decode(zipBytes.subarray(30 + nameLen + extraLen, 30 + nameLen + extraLen + dataLen)),
    ) as Record<string, unknown>;
    expect(manifestJson.url).toBe("https://mod.example");
    expect(manifestJson.pages).toBeUndefined();
    expect(manifestJson.banner).toBe("banner.jpg");

    const desktopRes = await router.handle(new Request("https://mod.example/desktop"), BASE_ENV);
    expect(desktopRes.status).toBe(200);
    expect(desktopRes.headers.get("content-type")).toContain("text/html");
    const html = await desktopRes.text();
    expect(html).toContain("<header>");
    expect(html).toContain("<nav");
    expect(html).toContain("<main>");
    expect(html).toContain("<footer>");
    expect(html).toContain('fetchpriority="high"');
    expect(html).toContain('width="1600" height="800"');
    expect(html).toContain("Copy module link");
    expect(html).toContain("/pxylias.zip");
    expect(html).toContain("/auth/spotify");
    expect(html).toContain("Powered by Jukebox");
    expect(html).toContain("https://jukebox.work");
    expect(html).toContain("Spectrima");
    expect(html).toContain("Cloudflare Turnstile");
    expect(html).toContain("Open verification box here");
    expect(html).toContain("#0E1914");
    expect(html).not.toContain("\u2014");

    const rootJsonRes = await router.handle(new Request("https://mod.example/"), BASE_ENV);
    expect(rootJsonRes.headers.get("content-type")).toContain("application/json");
    const rootJson = (await rootJsonRes.json()) as Record<string, unknown>;
    expect(rootJson.desktop).toBe("https://mod.example/desktop");
    expect(rootJson.zip).toBe("https://mod.example/pxylias.zip");
    expect(rootJson.monochromeStatus).toBe("https://mod.example/status/monochrome");

    const rootHtmlRes = await router.handle(
      new Request("https://mod.example/", {
        headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      }),
      BASE_ENV,
    );
    expect(rootHtmlRes.headers.get("content-type")).toContain("text/html");
    expect(await rootHtmlRes.text()).toContain("Monochrome Cloudflare Turnstile check");
  });

  test("self-heals /audio/:token end-to-end on upstream 410 by reopening with failed={rid}", async () => {
    const flacBytes = makeFlacHeader(44100, 16);
    const seenPlayUrls: string[] = [];
    let staleNodeAudioCalls = 0;

    const router = createRouter({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("api.spectrima.org/api/v2/play/")) {
          seenPlayUrls.push(url);
          if (url.includes("failed=rid-stale")) {
            return Response.json({ url: "https://node2.example/healed.flac", rid: "rid-fresh" });
          }
          return Response.json({ url: "https://node1.example/stale.flac", rid: "rid-stale" });
        }
        if (url.includes("/v2/report/")) return new Response("", { status: 204 });
        if (url === "https://node1.example/stale.flac") {
          staleNodeAudioCalls++;
          // Succeed during initial probe, then return 410 when client streams through /audio/:token.
          if (staleNodeAudioCalls === 1) {
            return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
          }
          return new Response("expired", { status: 410 });
        }
        if (url === "https://node2.example/healed.flac") {
          return new Response(flacBytes.subarray(0, 10) as BodyInit, {
            status: 206,
            headers: {
              "Content-Type": "audio/flac",
              "Content-Range": "bytes 0-9/42",
            },
          });
        }
        return new Response("", { status: 404 });
      },
    });

    const streamRes = await router.handle(
      new Request("https://mod.example/stream/mc%3Aconductor%3Ax%3Aheal1?streamProvider=spectrima"),
      BASE_ENV,
    );
    expect(streamRes.status).toBe(200);
    const streamBody = (await streamRes.json()) as { url: string };

    const audioRes = await router.handle(
      new Request(streamBody.url, { headers: { Range: "bytes=0-9" } }),
      BASE_ENV,
    );
    expect(audioRes.status).toBe(206);
    expect(audioRes.headers.get("content-length")).toBe("10");
    expect(audioRes.headers.get("x-pxylias-healed")).toBe("1");
    expect(seenPlayUrls.some((u) => u.includes("failed=rid-stale"))).toBe(true);
  });
});
