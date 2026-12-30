import { describe, expect, test } from "bun:test";
import { spawnSync } from "bun";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCsrDer, generateEcdsaKeyPair, inspectCertificate } from "../src/tls/csr";

export function findOpenSsl(): string | null {
  const candidates = [
    Bun.which("openssl"),
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe",
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

export function generateSelfSignedCert(domains: string[], days = 30): { certPem: string; keyPem: string } {
  const openssl = findOpenSsl();
  if (!openssl) {
    throw new Error("OpenSSL is required to generate test certificates");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mochy-cert-test-"));
  try {
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    const san = domains.map((d) => `DNS:${d}`).join(",");
    const res = spawnSync([
      openssl,
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      String(days),
      "-subj",
      `/CN=${domains[0]}`,
      "-addext",
      `subjectAltName=${san}`,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`openssl failed: ${res.stderr.toString()}`);
    }
    return {
      certPem: fs.readFileSync(certPath, "utf8"),
      keyPem: fs.readFileSync(keyPath, "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("CSR builder & X.509 inspector", () => {
  test("creates valid PKCS#10 ECDSA P-256 CSR with SANs verified by OpenSSL", () => {
    const { privateKeyPem } = generateEcdsaKeyPair();
    const csrDer = createCsrDer(privateKeyPem, ["music.example.com", "api.music.example.com"]);
    expect(csrDer.byteLength).toBeGreaterThan(100);

    const openssl = findOpenSsl();
    if (openssl) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mochy-csr-test-"));
      try {
        const csrPath = path.join(dir, "req.der");
        fs.writeFileSync(csrPath, csrDer);
        const proc = spawnSync([openssl, "req", "-inform", "DER", "-in", csrPath, "-text", "-verify", "-noout"]);
        expect(proc.exitCode).toBe(0);
        const out = `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
        expect(out).toMatch(/verify OK/i);
        expect(out).toContain("ecdsa-with-SHA256");
        expect(out).toContain("DNS:music.example.com");
        expect(out).toContain("DNS:api.music.example.com");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("rejects invalid domain names for CSR", () => {
    const { privateKeyPem } = generateEcdsaKeyPair();
    expect(() => createCsrDer(privateKeyPem, [])).toThrow();
    expect(() => createCsrDer(privateKeyPem, ["https://music.example.com"])).toThrow();
  });

  test("inspectCertificate extracts SAN domains and remaining lifetime", () => {
    const openssl = findOpenSsl();
    if (!openssl) return;

    const { certPem } = generateSelfSignedCert(["music.example.com", "alt.example.com"], 60);
    const info = inspectCertificate(certPem);
    expect(info.domains).toEqual(["music.example.com", "alt.example.com"]);
    expect(info.daysRemaining).toBeGreaterThan(58);
    expect(info.daysRemaining).toBeLessThan(61);
  });
});
