import { describe, expect, test } from "bun:test";
import { createRouter } from "../src/router";
import { MonochromeClient } from "../src/sources/monochrome";
import { SpotifyClient } from "../src/sources/spotify";
import { createOAuthState } from "../src/sources/spotify-auth";
import type { Env, KvNamespaceLike } from "../src/types";

function createMockKv(): KvNamespaceLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async get(key) {
      return data.get(key) ?? null;
    },
    async put(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
  };
}

describe("Spotify dual auto-auth", () => {
  test("automatically re-authenticates Client Credentials on HTTP 401 and retries", async () => {
    let tokenCount = 0;
    let searchCalls = 0;
    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        tokenCount++;
        return Response.json({ access_token: `app-tok-${tokenCount}`, expires_in: 3600 });
      }
      if (url.includes("api.spotify.com/v1/search")) {
        searchCalls++;
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer app-tok-1") {
          return Response.json({ error: { status: 401, message: "token expired" } }, { status: 401 });
        }
        return Response.json({
          tracks: {
            items: [
              {
                id: "0d2iYfpKoM0QCKvcLCkBao",
                name: "Eastside",
                type: "track",
                duration_ms: 173_799,
                artists: [{ name: "benny blanco" }],
              },
            ],
          },
        });
      }
      return new Response("", { status: 404 });
    };

    const env: Env = {
      SPOTIFY_CLIENT_ID: "cid",
      SPOTIFY_CLIENT_SECRET: "csecret",
      PROXY_SECRET: "test-secret-123",
    };
    const router = createRouter({ fetchFn: mockFetch });
    const res = await router.handle(new Request("https://pxylias.example/search?q=Eastside&source=spotify"), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tracks: Array<{ id: string }> };
    expect(body.tracks[0].id).toBe("sp:0d2iYfpKoM0QCKvcLCkBao");
    expect(tokenCount).toBe(2);
    expect(searchCalls).toBe(2);
  });

  test("handles full OAuth login, KV persistence, refresh on 401, fallback, logout, and zero secret leakage", async () => {
    const kv = createMockKv();
    let failRefresh = false;
    let refreshCalls = 0;
    const seenAuthHeaders: string[] = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        const body = String(init?.body ?? "");
        if (body.includes("grant_type=authorization_code")) {
          return Response.json({
            access_token: "oauth-access-1",
            refresh_token: "oauth-refresh-1",
            expires_in: 3600,
            scope: "user-read-private user-read-email",
          });
        }
        if (body.includes("grant_type=refresh_token")) {
          refreshCalls++;
          if (failRefresh) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          return Response.json({
            access_token: "oauth-access-2",
            expires_in: 3600,
          });
        }
        if (body.includes("grant_type=client_credentials")) {
          return Response.json({ access_token: "cc-fallback-tok", expires_in: 3600 });
        }
      }
      if (url === "https://api.spotify.com/v1/me") {
        return Response.json({ display_name: "Pxylias Listener", country: "VN" });
      }
      if (url.includes("api.spotify.com/v1/search")) {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenAuthHeaders.push(auth);
        if (auth === "Bearer oauth-access-1") {
          return new Response("", { status: 401 });
        }
        return Response.json({
          tracks: {
            items: [
              { id: "trk123", name: "Track One", type: "track", duration_ms: 180_000, artists: [{ name: "Artist" }] },
            ],
          },
        });
      }
      return new Response("", { status: 404 });
    };

    const env: Env = {
      SPOTIFY_CLIENT_ID: "cid-super",
      SPOTIFY_CLIENT_SECRET: "csecret-super",
      PROXY_SECRET: "state-signing-secret",
      AUTH_KV: kv,
    };
    const router = createRouter({ fetchFn: mockFetch });

    // 1. Start OAuth login -> 302 redirect with signed state.
    const loginRes = await router.handle(new Request("https://pxylias.example/auth/spotify"), env);
    expect(loginRes.status).toBe(302);
    const loc = new URL(loginRes.headers.get("location")!);
    expect(loc.origin).toBe("https://accounts.spotify.com");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://pxylias.example/auth/spotify/callback");
    const state = loc.searchParams.get("state")!;
    expect(state.length).toBeGreaterThan(20);

    // 2. Reject tampered or wrong-origin state.
    const badStateRes = await router.handle(
      new Request("https://pxylias.example/auth/spotify/callback?code=abc&state=tampered.sig"),
      env,
    );
    expect(badStateRes.status).toBe(400);

    const wrongOriginState = await createOAuthState("https://evil.example", env.PROXY_SECRET!);
    const wrongOriginRes = await router.handle(
      new Request(`https://pxylias.example/auth/spotify/callback?code=abc&state=${encodeURIComponent(wrongOriginState)}`),
      env,
    );
    expect(wrongOriginRes.status).toBe(400);

    // 3. Complete OAuth callback -> saves to KV and returns HTML with no token leaks.
    const cbRes = await router.handle(
      new Request(`https://pxylias.example/auth/spotify/callback?code=good-code&state=${encodeURIComponent(state)}`),
      env,
    );
    expect(cbRes.status).toBe(200);
    const cbHtml = await cbRes.text();
    expect(cbHtml).toContain("Pxylias Listener");
    expect(cbHtml).toContain("VN");
    expect(cbHtml).not.toContain("oauth-access-1");
    expect(cbHtml).not.toContain("oauth-refresh-1");
    expect(cbHtml).not.toContain("csecret-super");
    expect(kv.data.size).toBe(1);

    // 4. Status & health report OAuth connected without leaking secrets.
    const statusText = await (
      await router.handle(new Request("https://pxylias.example/auth/spotify/status"), env)
    ).text();
    expect(statusText).not.toContain("oauth-access-1");
    expect(statusText).not.toContain("oauth-refresh-1");
    const statusJson = JSON.parse(statusText) as Record<string, unknown>;
    expect(statusJson.mode).toBe("oauth");
    expect(statusJson.oauthConnected).toBe(true);
    expect(statusJson.storage).toBe("kv");

    // 5. Search uses OAuth token, hits 401 -> refreshes automatically -> succeeds & keeps old refresh_token.
    const searchRes = await router.handle(
      new Request("https://pxylias.example/search?q=Track&source=spotify"),
      env,
    );
    expect(searchRes.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(seenAuthHeaders).toEqual(["Bearer oauth-access-1", "Bearer oauth-access-2"]);
    expect(JSON.parse(kv.data.get("spotify:oauth:v1")!).refreshToken).toBe("oauth-refresh-1");

    // 6. Force refresh failure -> falls back cleanly to Client Credentials.
    failRefresh = true;
    const saved = JSON.parse(kv.data.get("spotify:oauth:v1")!);
    saved.expiresAtMs = 0;
    kv.data.set("spotify:oauth:v1", JSON.stringify(saved));
    const freshRouter = createRouter({ fetchFn: mockFetch });
    const fbRes = await freshRouter.handle(
      new Request("https://pxylias.example/search?q=Track&source=spotify"),
      env,
    );
    expect(fbRes.status).toBe(200);
    expect(seenAuthHeaders[seenAuthHeaders.length - 1]).toBe("Bearer cc-fallback-tok");

    // 7. Logout clears KV and reverts mode to client_credentials.
    const logoutRes = await freshRouter.handle(
      new Request("https://pxylias.example/auth/spotify/logout", { method: "POST" }),
      env,
    );
    expect(logoutRes.status).toBe(200);
    expect(await logoutRes.json()).toEqual({ ok: true, mode: "client_credentials" });
    expect(kv.data.size).toBe(0);
  });

  test("invokes fetch without class `this` binding (workerd safety) and caps Spotify search limit at 10", async () => {
    let seenLimit = "";
    const strictFetch = function (this: unknown, input: string | URL | Request): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        return Promise.resolve(Response.json({ access_token: "tok-safe", expires_in: 3600 }));
      }
      if (url.includes("api.spotify.com/v1/search")) {
        seenLimit = new URL(url).searchParams.get("limit") ?? "";
        return Promise.resolve(
          Response.json({
            tracks: {
              items: [{ id: "t1", name: "Song", type: "track", duration_ms: 180_000, artists: [{ name: "A" }] }],
            },
          }),
        );
      }
      if (url.includes("/catalog/search/tracks")) {
        return Promise.resolve(
          Response.json({
            tracks: [{ trackId: "x:1", title: "Song", artistNames: ["A"], duration: 180_000 }],
          }),
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    };

    const sp = new SpotifyClient(strictFetch);
    const spTracks = await sp.searchTracks("Song", "US", 15, {
      SPOTIFY_CLIENT_ID: "cid",
      SPOTIFY_CLIENT_SECRET: "csec",
    });
    expect(spTracks).toHaveLength(1);
    expect(seenLimit).toBe("10");

    const mc = new MonochromeClient({ fetchFn: strictFetch });
    const mcTracks = await mc.searchTracks("Song", [
      { url: "https://conductor.monochrome.st", kind: "conductor", name: "conductor.monochrome.st" },
    ]);
    expect(mcTracks).toHaveLength(1);
  });

  test("falls back to Client Credentials and marks oauthRestricted when OAuth token returns 403", async () => {
    const kv = createMockKv();
    await kv.put(
      "spotify:oauth:v1",
      JSON.stringify({
        accessToken: "restricted-oauth-tok",
        refreshToken: "restricted-refresh",
        expiresAtMs: Date.now() + 3_600_000,
        updatedAtMs: Date.now(),
      }),
    );

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        return Response.json({ access_token: "cc-token-ok", expires_in: 3600 });
      }
      if (url.includes("api.spotify.com/v1/search")) {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer restricted-oauth-tok") {
          return new Response(JSON.stringify({ error: { status: 403, message: "Forbidden" } }), { status: 403 });
        }
        return Response.json({
          tracks: {
            items: [
              { id: "spOk1", name: "Blinding Lights", type: "track", duration_ms: 200_000, artists: [{ name: "The Weeknd" }] },
            ],
          },
        });
      }
      return new Response("", { status: 404 });
    };

    const env: Env = {
      SPOTIFY_CLIENT_ID: "cid",
      SPOTIFY_CLIENT_SECRET: "csecret",
      PROXY_SECRET: "test-secret",
      AUTH_KV: kv,
    };
    const router = createRouter({ fetchFn: mockFetch });
    const searchRes = await router.handle(
      new Request("https://pxylias.example/search?q=Blinding+Lights&source=spotify"),
      env,
    );
    expect(searchRes.status).toBe(200);
    const body = (await searchRes.json()) as { tracks: Array<{ id: string }> };
    expect(body.tracks[0].id).toBe("sp:spOk1");

    const status = (await (
      await router.handle(new Request("https://pxylias.example/auth/spotify/status"), env)
    ).json()) as Record<string, unknown>;
    expect(status.mode).toBe("client_credentials");
    expect(status.oauthConnected).toBe(true);
    expect(status.oauthRestricted).toBe(true);
  });
});
