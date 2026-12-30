import { describe, expect, test } from "bun:test";
import { createProxyToken, handleAudioProxy, isAllowedUpstreamUrl, verifyProxyToken } from "../src/proxy";

const SECRET = "test-secret-key-for-hmac-sha256-signing";

describe("proxy", () => {
  test("signs and verifies token roundtrip", async () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const token = await createProxyToken(
      { u: "https://cdn.example.org/track.flac", h: { "User-Agent": "Mochy" }, exp },
      SECRET,
    );
    const verified = await verifyProxyToken(token, SECRET);
    expect(verified).toEqual({
      u: "https://cdn.example.org/track.flac",
      h: { "User-Agent": "Mochy" },
      exp,
    });
  });

  test("rejects tampered signature and expired tokens", async () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const token = await createProxyToken({ u: "https://cdn.example.org/track.flac", exp }, SECRET);
    const tampered = token.slice(0, -2) + (token.endsWith("aa") ? "bb" : "aa");
    expect(await verifyProxyToken(tampered, SECRET)).toBeNull();

    const expired = await createProxyToken(
      { u: "https://cdn.example.org/track.flac", exp: Math.floor(Date.now() / 1000) - 10 },
      SECRET,
    );
    expect(await verifyProxyToken(expired, SECRET)).toBeNull();
  });

  test("blocks SSRF private/loopback/metadata hosts unless explicitly whitelisted", () => {
    expect(isAllowedUpstreamUrl("https://cdn.example.org/audio.flac")).toBe(true);
    expect(isAllowedUpstreamUrl("http://cdn.example.org/audio.flac")).toBe(false);
    expect(isAllowedUpstreamUrl("http://127.0.0.1:8080/a.flac")).toBe(false);
    expect(isAllowedUpstreamUrl("https://169.254.169.254/latest/meta-data/")).toBe(false);
    expect(isAllowedUpstreamUrl("https://10.0.0.5/a.flac")).toBe(false);
    expect(isAllowedUpstreamUrl("https://192.168.1.10/a.flac")).toBe(false);
    expect(isAllowedUpstreamUrl("https://2130706433/a.flac")).toBe(false);
    expect(isAllowedUpstreamUrl("https://0x7f000001/a.flac")).toBe(false);
    expect(isAllowedUpstreamUrl("https://[::1]/a.flac")).toBe(false);
    expect(isAllowedUpstreamUrl("https://user:pass@cdn.example.org/a.flac")).toBe(false);

    const custom = new Set(["192.168.1.25"]);
    expect(isAllowedUpstreamUrl("http://192.168.1.25:3000/track.flac", custom)).toBe(true);
  });

  test("forwards GET and HEAD Range requests as 206 Partial Content", async () => {
    const data = new TextEncoder().encode("0123456789ABCDEF");
    const token = await createProxyToken(
      {
        u: "https://cdn.example.org/song.flac",
        h: { "User-Agent": "Mochy" },
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      SECRET,
    );

    let capturedRange = "";
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      capturedRange = headers.get("range") ?? "";
      const slice = data.subarray(0, 10);
      return new Response(init?.method === "HEAD" ? null : (slice as BodyInit), {
        status: 206,
        headers: {
          "Content-Type": "audio/flac",
          "Content-Range": `bytes 0-9/${data.byteLength}`,
          "Content-Length": String(slice.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    };

    const getRes = await handleAudioProxy(
      new Request(`https://worker.example/audio/${token}`, {
        method: "GET",
        headers: { Range: "bytes=0-9" },
      }),
      token,
      SECRET,
      new Set(),
      mockFetch,
    );
    expect(getRes.status).toBe(206);
    expect(capturedRange).toBe("bytes=0-9");
    expect(getRes.headers.get("accept-ranges")).toBe("bytes");
    expect(getRes.headers.get("content-range")).toBe("bytes 0-9/16");
    expect(await getRes.text()).toBe("0123456789");

    const headRes = await handleAudioProxy(
      new Request(`https://worker.example/audio/${token}`, {
        method: "HEAD",
        headers: { Range: "bytes=0-9" },
      }),
      token,
      SECRET,
      new Set(),
      mockFetch,
    );
    expect(headRes.status).toBe(206);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
  });

  test("blocks redirect to private IP and forwards upstream 429", async () => {
    const redirectToken = await createProxyToken(
      { u: "https://cdn.example.org/redir", exp: Math.floor(Date.now() / 1000) + 600 },
      SECRET,
    );
    const rateToken = await createProxyToken(
      { u: "https://cdn.example.org/rate", exp: Math.floor(Date.now() / 1000) + 600 },
      SECRET,
    );

    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("redir")) {
        return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/secret" } });
      }
      return new Response("", { status: 429, headers: { "Retry-After": "9" } });
    };

    const redirRes = await handleAudioProxy(
      new Request(`https://worker.example/audio/${redirectToken}`),
      redirectToken,
      SECRET,
      new Set(),
      mockFetch,
    );
    expect(redirRes.status).toBe(403);

    const rateRes = await handleAudioProxy(
      new Request(`https://worker.example/audio/${rateToken}`),
      rateToken,
      SECRET,
      new Set(),
      mockFetch,
    );
    expect(rateRes.status).toBe(429);
    expect(rateRes.headers.get("retry-after")).toBe("9");
  });

  test("falls back to GET Range: bytes=0-0 when upstream rejects HEAD with 405 or 403", async () => {
    const token = await createProxyToken(
      { u: "https://cdn.example.org/nohead.flac", exp: Math.floor(Date.now() / 1000) + 600 },
      SECRET,
    );
    const seenMethods: string[] = [];
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      seenMethods.push(init?.method ?? "GET");
      if (init?.method === "HEAD") {
        return new Response(null, { status: 405 });
      }
      const range = new Headers(init?.headers).get("range");
      expect(range).toBe("bytes=0-0");
      return new Response(new Uint8Array([0x66]) as BodyInit, {
        status: 206,
        headers: {
          "Content-Type": "audio/flac",
          "Content-Range": "bytes 0-0/20739999",
          "Accept-Ranges": "bytes",
        },
      });
    };

    const res = await handleAudioProxy(
      new Request(`https://worker.example/audio/${token}`, { method: "HEAD" }),
      token,
      SECRET,
      new Set(),
      mockFetch,
    );
    expect(seenMethods).toEqual(["HEAD", "GET"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/flac");
    expect(res.headers.get("content-length")).toBe("20739999");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });
});
