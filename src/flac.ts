import type { FetchLike, FlacInfo, StreamProbeResult } from "./types";

const HEAD_RANGE = "bytes=0-41";
const PROBE_TIMEOUT_MS = 8000;

export function parseFlacInfo(bytes: Uint8Array): FlacInfo | null {
  if (bytes.length < 4) return null;
  // "fLaC" magic header
  if (bytes[0] !== 0x66 || bytes[1] !== 0x4c || bytes[2] !== 0x61 || bytes[3] !== 0x43) {
    return null;
  }
  // STREAMINFO block starts at byte 8 (after 4-byte magic + 4-byte metadata block header)
  if (bytes.length < 26) {
    return { bitsPerSample: 16, sampleRate: 44100, hiRes: false };
  }

  const b10 = bytes[18];
  const b11 = bytes[19];
  const b12 = bytes[20];
  const b13 = bytes[21];

  const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
  const bitsPerSample = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;

  if (sampleRate < 8000 || sampleRate > 768000 || bitsPerSample < 8 || bitsPerSample > 32) {
    return { bitsPerSample: 16, sampleRate: 44100, hiRes: false };
  }

  return {
    bitsPerSample,
    sampleRate,
    hiRes: bitsPerSample > 16 || sampleRate > 48000,
  };
}

function startsWithAscii(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function looksLikeHtml(bytes: Uint8Array, contentType: string): boolean {
  if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
    return true;
  }
  let start = 0;
  while (
    start < bytes.length &&
    (bytes[start] === 0x20 || bytes[start] === 0x09 || bytes[start] === 0x0d || bytes[start] === 0x0a)
  ) {
    start++;
  }
  if (start >= bytes.length) return false;
  const head = new TextDecoder("ascii", { fatal: false })
    .decode(bytes.subarray(start, Math.min(bytes.length, start + 32)))
    .toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head");
}

export function detectAudioFormat(
  bytes: Uint8Array,
  contentTypeRaw: string | null,
  url: string,
): { isHtml: boolean; codec?: string; format?: string; flac: FlacInfo | null } {
  const ct = (contentTypeRaw || "").toLowerCase();
  if (looksLikeHtml(bytes, ct)) {
    return { isHtml: true, flac: null };
  }

  const flac = parseFlacInfo(bytes);
  if (flac) {
    return { isHtml: false, codec: "FLAC", format: "flac", flac };
  }

  if (startsWithAscii(bytes, "ID3") || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    const isAdtsAac = bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
    if (isAdtsAac && (ct.includes("aac") || url.toLowerCase().includes(".aac"))) {
      return { isHtml: false, codec: "AAC", format: "aac", flac: null };
    }
    return { isHtml: false, codec: "MP3", format: "mp3", flac: null };
  }

  if (bytes.length >= 8 && startsWithAscii(bytes.subarray(4), "ftyp")) {
    return { isHtml: false, codec: "AAC", format: "m4a", flac: null };
  }

  if (startsWithAscii(bytes, "OggS")) {
    return { isHtml: false, codec: "Opus", format: "ogg", flac: null };
  }

  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { isHtml: false, codec: "Opus", format: "webm", flac: null };
  }

  if (ct.includes("flac")) return { isHtml: false, codec: "FLAC", format: "flac", flac: null };
  if (ct.includes("mp4") || ct.includes("m4a") || ct.includes("aac")) {
    return { isHtml: false, codec: "AAC", format: "m4a", flac: null };
  }
  if (ct.includes("mpeg") || ct.includes("mp3")) {
    return { isHtml: false, codec: "MP3", format: "mp3", flac: null };
  }
  if (ct.includes("opus") || ct.includes("ogg")) {
    return { isHtml: false, codec: "Opus", format: "ogg", flac: null };
  }
  if (ct.includes("webm")) {
    return { isHtml: false, codec: "Opus", format: "webm", flac: null };
  }

  const cleanPath = url.split("?")[0].toLowerCase();
  if (cleanPath.endsWith(".flac")) return { isHtml: false, codec: "FLAC", format: "flac", flac: null };
  if (cleanPath.endsWith(".m4a") || cleanPath.endsWith(".mp4") || cleanPath.endsWith(".aac")) {
    return { isHtml: false, codec: "AAC", format: "m4a", flac: null };
  }
  if (cleanPath.endsWith(".mp3")) return { isHtml: false, codec: "MP3", format: "mp3", flac: null };
  if (cleanPath.endsWith(".opus") || cleanPath.endsWith(".ogg")) {
    return { isHtml: false, codec: "Opus", format: "ogg", flac: null };
  }
  if (cleanPath.endsWith(".webm")) return { isHtml: false, codec: "Opus", format: "webm", flac: null };

  return { isHtml: false, flac: null };
}

export function parseRetryAfter(headerValue: string | null, fallbackS = 5): number {
  if (!headerValue) return fallbackS;
  const trimmed = headerValue.trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum > 0) {
    return Math.min(300, Math.max(1, Math.ceil(asNum)));
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    const deltaS = Math.ceil((asDate - Date.now()) / 1000);
    return Math.min(300, Math.max(1, deltaS));
  }
  return fallbackS;
}

async function readUpTo(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const needed = maxBytes - total;
      if (value.byteLength > needed) {
        chunks.push(value.subarray(0, needed));
        total += needed;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export async function probeAudioStream(
  url: string,
  headers: Record<string, string>,
  fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<StreamProbeResult> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { ...headers, Range: HEAD_RANGE },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, status: 0 };
  }

  if (res.status === 429) {
    await res.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      status: 429,
      retryAfterS: parseRetryAfter(res.headers.get("retry-after")),
    };
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: res.status };
  }

  const contentType = res.headers.get("content-type");
  const head = await readUpTo(res.body, 42);
  const detected = detectAudioFormat(head, contentType, url);
  if (detected.isHtml) {
    return { ok: false, status: res.status, contentType: contentType ?? undefined };
  }

  return {
    ok: true,
    status: res.status,
    flac: detected.flac,
    codec: detected.codec,
    format: detected.format,
    contentType: contentType ?? undefined,
  };
}
