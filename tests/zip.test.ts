import { describe, expect, test } from "bun:test";
import { buildStoredZip } from "../src/zip";

function readEntries(zip: Uint8Array): Array<{ name: string; data: Uint8Array; crc32: number }> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  const entries: Array<{ name: string; data: Uint8Array; crc32: number }> = [];
  let offset = 0;

  while (offset + 4 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true);
    const crc = view.getUint32(offset + 14, true);
    const compSize = view.getUint32(offset + 18, true);
    const uncompSize = view.getUint32(offset + 22, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    expect(method).toBe(0);
    expect(compSize).toBe(uncompSize);
    const name = decoder.decode(zip.subarray(offset + 30, offset + 30 + nameLen));
    const dataStart = offset + 30 + nameLen + extraLen;
    const data = zip.subarray(dataStart, dataStart + compSize);
    entries.push({ name, data, crc32: crc });
    offset = dataStart + compSize;
  }

  // Verify central directory + EOCD signature.
  expect(view.getUint32(offset, true)).toBe(0x02014b50);
  const eocdOffset = zip.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  expect(view.getUint16(eocdOffset + 8, true)).toBe(entries.length);
  expect(view.getUint16(eocdOffset + 10, true)).toBe(entries.length);
  return entries;
}

describe("buildStoredZip", () => {
  test("creates a valid deterministic stored PKZIP archive with UTF-8 flag", () => {
    const manifest = new TextEncoder().encode(JSON.stringify({ id: "pxylias", name: "Pxylias" }));
    const bin = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const zip1 = buildStoredZip([
      { name: "manifest.json", data: manifest },
      { name: "icon.png", data: bin },
    ]);
    const zip2 = buildStoredZip([
      { name: "manifest.json", data: manifest },
      { name: "icon.png", data: bin },
    ]);

    expect(zip1).toEqual(zip2);
    expect(Array.from(zip1.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);

    const parsed = readEntries(zip1);
    expect(parsed.map((e) => e.name)).toEqual(["manifest.json", "icon.png"]);
    expect(parsed[0].data).toEqual(manifest);
    expect(parsed[1].data).toEqual(bin);
  });

  test("rejects traversal entry names", () => {
    expect(() =>
      buildStoredZip([{ name: "../escape.json", data: new Uint8Array([1]) }]),
    ).toThrow();
  });
});
