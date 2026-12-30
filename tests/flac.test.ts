import { describe, expect, test } from "bun:test";
import { detectAudioFormat, parseFlacInfo, probeAudioStream } from "../src/flac";

export function makeFlacHeader(sampleRate: number, bitsPerSample: number): Uint8Array {
  const bytes = new Uint8Array(42);
  // "fLaC"
  bytes[0] = 0x66;
  bytes[1] = 0x4c;
  bytes[2] = 0x61;
  bytes[3] = 0x43;
  // Last-metadata-block flag (0x80) + STREAMINFO type (0x00), length 34 (0x22)
  bytes[4] = 0x80;
  bytes[5] = 0x00;
  bytes[6] = 0x00;
  bytes[7] = 0x22;
  // Sample rate (20 bits) + channels-1 (3 bits) + bps-1 (5 bits)
  const bpsMinus1 = bitsPerSample - 1;
  const channelsMinus1 = 1; // stereo
  bytes[18] = (sampleRate >>> 12) & 0xff;
  bytes[19] = (sampleRate >>> 4) & 0xff;
  bytes[20] = ((sampleRate & 0x0f) << 4) | (channelsMinus1 << 1) | ((bpsMinus1 >>> 4) & 0x01);
  bytes[21] = (bpsMinus1 & 0x0f) << 4;
  return bytes;
}

describe("flac & stream probe", () => {
  test("parses 16-bit/44.1kHz, 24-bit/96kHz, and 24-bit/192kHz STREAMINFO", () => {
    expect(parseFlacInfo(makeFlacHeader(44100, 16))).toEqual({
      sampleRate: 44100,
      bitsPerSample: 16,
      hiRes: false,
    });
    expect(parseFlacInfo(makeFlacHeader(96000, 24))).toEqual({
      sampleRate: 96000,
      bitsPerSample: 24,
      hiRes: true,
    });
    expect(parseFlacInfo(makeFlacHeader(192000, 24))).toEqual({
      sampleRate: 192000,
      bitsPerSample: 24,
      hiRes: true,
    });
  });

  test("falls back to 16-bit/44.1kHz for truncated fLaC header", () => {
    const truncated = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x80]);
    expect(parseFlacInfo(truncated)).toEqual({
      sampleRate: 44100,
      bitsPerSample: 16,
      hiRes: false,
    });
  });

  test("detects MP3, AAC/M4A, Opus, and rejects HTML", () => {
    const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
    expect(detectAudioFormat(mp3, "audio/mpeg", "https://cdn.example/a").codec).toBe("MP3");

    const m4a = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]);
    expect(detectAudioFormat(m4a, "audio/mp4", "https://cdn.example/a").codec).toBe("AAC");

    const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
    expect(detectAudioFormat(ogg, "audio/ogg", "https://cdn.example/a").codec).toBe("Opus");

    const html = new TextEncoder().encode("<!DOCTYPE html><html><body>blocked</body></html>");
    expect(detectAudioFormat(html, "text/html", "https://cdn.example/a.flac").isHtml).toBe(true);
    expect(detectAudioFormat(html, "application/octet-stream", "https://cdn.example/a.flac").isHtml).toBe(true);
  });

  test("probeAudioStream handles 206 FLAC, HTML rejection, and 429 Retry-After", async () => {
    const flacBytes = makeFlacHeader(96000, 24);
    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("flac")) {
        return new Response(flacBytes as BodyInit, { status: 206, headers: { "Content-Type": "audio/flac" } });
      }
      if (url.includes("html")) {
        return new Response("<html>err</html>", { status: 200, headers: { "Content-Type": "text/html" } });
      }
      return new Response("", { status: 429, headers: { "Retry-After": "12" } });
    };

    const okProbe = await probeAudioStream("https://cdn.example/flac", {}, mockFetch);
    expect(okProbe.ok).toBe(true);
    expect(okProbe.flac?.sampleRate).toBe(96000);
    expect(okProbe.flac?.hiRes).toBe(true);

    const htmlProbe = await probeAudioStream("https://cdn.example/html", {}, mockFetch);
    expect(htmlProbe.ok).toBe(false);

    const rateProbe = await probeAudioStream("https://cdn.example/rate", {}, mockFetch);
    expect(rateProbe.ok).toBe(false);
    expect(rateProbe.status).toBe(429);
    expect(rateProbe.retryAfterS).toBe(12);
  });
});
