const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

let cachedIcon: Uint8Array | null = null;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function writeU32BE(out: Uint8Array, offset: number, val: number): void {
  out[offset] = (val >>> 24) & 0xff;
  out[offset + 1] = (val >>> 16) & 0xff;
  out[offset + 2] = (val >>> 8) & 0xff;
  out[offset + 3] = val & 0xff;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32BE(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crcInput = chunk.subarray(4, 8 + data.length);
  writeU32BE(chunk, 8 + data.length, crc32(crcInput));
  return chunk;
}

// Stored (uncompressed) zlib stream so icon generation works synchronously in both Bun and Workers.
function zlibStore(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const blockCount = Math.ceil(raw.length / MAX_BLOCK) || 1;
  const out = new Uint8Array(2 + blockCount * 5 + raw.length + 4);
  let pos = 0;
  out[pos++] = 0x78;
  out[pos++] = 0x01;

  let offset = 0;
  for (let i = 0; i < blockCount; i++) {
    const len = Math.min(MAX_BLOCK, raw.length - offset);
    const isFinal = i === blockCount - 1 ? 1 : 0;
    out[pos++] = isFinal;
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(offset, offset + len), pos);
    pos += len;
    offset += len;
  }

  writeU32BE(out, pos, adler32(raw));
  return out;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function blendPixel(
  buf: Uint8Array,
  idx: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  const a = clamp01(alpha);
  const inv = 1 - a;
  buf[idx] = Math.round(buf[idx] * inv + r * a);
  buf[idx + 1] = Math.round(buf[idx + 1] * inv + g * a);
  buf[idx + 2] = Math.round(buf[idx + 2] * inv + b * a);
  buf[idx + 3] = 255;
}

function renderIconPixels(size: number): Uint8Array {
  const stride = 1 + size * 4;
  const raw = new Uint8Array(size * stride);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type None

    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      // Dark graphite base (#111214) with subtle radial vignette
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const norm = dist / (size * 0.5);

      const bgBoost = Math.round(14 * clamp01(1 - norm));
      raw[idx] = 17 + bgBoost;
      raw[idx + 1] = 18 + bgBoost;
      raw[idx + 2] = 20 + bgBoost;
      raw[idx + 3] = 255;

      // Subtle vinyl grooves
      const outer = size * 0.42;
      const inner = size * 0.14;
      if (dist <= outer && dist >= inner) {
        const groove = 0.5 + 0.5 * Math.sin(dist * 0.9);
        blendPixel(raw, idx, 42, 44, 48, groove * 0.25);
      }

      // Split concentric rings: Spotify green on left, Monochrome white on right
      const isLeft = dx < -0.5;
      const isRight = dx > 0.5;
      for (const ringR of [size * 0.36, size * 0.27, size * 0.18]) {
        const halfWidth = size * 0.026;
        const edge = 1 - clamp01((Math.abs(dist - ringR) - halfWidth) / 1.4);
        if (edge <= 0) continue;
        if (isLeft) {
          blendPixel(raw, idx, 29, 185, 84, edge * 0.95);
        } else if (isRight) {
          blendPixel(raw, idx, 242, 242, 242, edge * 0.92);
        }
      }

      // Center seam hairline accent
      if (Math.abs(dx) <= 1.2 && dist <= size * 0.39) {
        blendPixel(raw, idx, 17, 18, 20, 0.9);
      }

      // Center disc dot split softly between green and white
      const dotEdge = 1 - clamp01((dist - size * 0.07) / 1.2);
      if (dotEdge > 0) {
        if (dx <= 0) {
          blendPixel(raw, idx, 29, 185, 84, dotEdge);
        } else {
          blendPixel(raw, idx, 242, 242, 242, dotEdge);
        }
      }
    }
  }

  return raw;
}

export function getIconPng(): Uint8Array {
  if (cachedIcon) return cachedIcon;

  const size = 128;
  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, size);
  writeU32BE(ihdr, 4, size);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idatData = zlibStore(renderIconPixels(size));
  const chunks = [
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idatData),
    pngChunk("IEND", new Uint8Array(0)),
  ];

  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }

  cachedIcon = out;
  return out;
}
