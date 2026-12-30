import crypto from "node:crypto";

export interface EcJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface CertInfo {
  validFrom: Date;
  validTo: Date;
  daysRemaining: number;
  domains: string[];
  subject: string;
}

const DOMAIN_REGEX =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$|^localhost$/i;

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function derLength(length: number): Uint8Array {
  if (length < 128) return new Uint8Array([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes([new Uint8Array([tag]), derLength(content.byteLength), content]);
}

function derSequence(items: Uint8Array[]): Uint8Array {
  return derTag(0x30, concatBytes(items));
}

function derSet(items: Uint8Array[]): Uint8Array {
  return derTag(0x31, concatBytes(items));
}

function derInteger(value: number): Uint8Array {
  if (value === 0) return derTag(0x02, new Uint8Array([0]));
  const bytes: number[] = [];
  let n = value;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return derTag(0x02, new Uint8Array(bytes));
}

function derOctetString(content: Uint8Array): Uint8Array {
  return derTag(0x04, content);
}

function derBitString(content: Uint8Array): Uint8Array {
  return derTag(0x03, concatBytes([new Uint8Array([0x00]), content]));
}

function derUtf8String(value: string): Uint8Array {
  return derTag(0x0c, new TextEncoder().encode(value));
}

function derIa5Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function derContextTag(tagNumber: number, content: Uint8Array, constructed: boolean): Uint8Array {
  const tag = (constructed ? 0xa0 : 0x80) | tagNumber;
  return derTag(tag, content);
}

function derOid(oid: string): Uint8Array {
  const parts = oid.split(".").map((p) => Number(p));
  if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID: ${oid}`);
  }
  const bytes: number[] = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    if (val === 0) {
      bytes.push(0);
      continue;
    }
    const stack: number[] = [];
    stack.push(val & 0x7f);
    val = Math.floor(val / 128);
    while (val > 0) {
      stack.push((val & 0x7f) | 0x80);
      val = Math.floor(val / 128);
    }
    while (stack.length > 0) {
      bytes.push(stack.pop()!);
    }
  }
  return derTag(0x06, new Uint8Array(bytes));
}

export function generateEcdsaKeyPair(): {
  privateKeyPem: string;
  publicKeyDer: Uint8Array;
  jwk: EcJwk;
} {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyDer = new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
  const exported = publicKey.export({ format: "jwk" });
  if (!exported.x || !exported.y) {
    throw new Error("Failed to export P-256 public JWK");
  }
  return {
    privateKeyPem,
    publicKeyDer,
    jwk: { kty: "EC", crv: "P-256", x: exported.x, y: exported.y },
  };
}

export function exportEcPublicJwk(privateKeyPem: string): EcJwk {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const publicKey = crypto.createPublicKey(privateKey);
  const exported = publicKey.export({ format: "jwk" });
  if (exported.kty !== "EC" || exported.crv !== "P-256" || !exported.x || !exported.y) {
    throw new Error("Account key must be an ECDSA P-256 private key");
  }
  return { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
}

function normalizeDomains(domains: string[]): string[] {
  const clean: string[] = [];
  const seen = new Set<string>();
  for (const raw of domains) {
    const d = raw.trim().toLowerCase().replace(/\.+$/, "");
    if (!d || !DOMAIN_REGEX.test(d)) {
      throw new Error(`Invalid domain for CSR: "${raw}"`);
    }
    if (!seen.has(d)) {
      seen.add(d);
      clean.push(d);
    }
  }
  if (clean.length === 0) {
    throw new Error("At least one valid domain is required for CSR");
  }
  return clean;
}

export function createCsrDer(privateKeyPem: string, domains: string[]): Uint8Array {
  const normalized = normalizeDomains(domains);
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const publicKey = crypto.createPublicKey(privateKey);
  const spkiDer = new Uint8Array(publicKey.export({ type: "spki", format: "der" }));

  const commonNameAttr = derSet([derSequence([derOid("2.5.4.3"), derUtf8String(normalized[0])])]);
  const subject = derSequence([commonNameAttr]);

  const sanEntries = normalized.map((d) => derContextTag(2, derIa5Bytes(d), false));
  const sanValue = derOctetString(derSequence(sanEntries));
  const sanExt = derSequence([derOid("2.5.29.17"), sanValue]);
  const extensionsSeq = derSequence([sanExt]);

  const extReqAttr = derSequence([derOid("1.2.840.113549.1.9.14"), derSet([extensionsSeq])]);
  const attributes = derContextTag(0, extReqAttr, true);

  const certReqInfo = derSequence([derInteger(0), subject, spkiDer, attributes]);
  const signatureDer = new Uint8Array(crypto.sign("sha256", Buffer.from(certReqInfo), privateKey));

  // RFC 5758 §3.2: ECDSA AlgorithmIdentifier MUST omit parameters (no ASN.1 NULL).
  const sigAlg = derSequence([derOid("1.2.840.10045.4.3.2")]);
  return derSequence([certReqInfo, sigAlg, derBitString(signatureDer)]);
}

export function inspectCertificate(certPem: string): CertInfo {
  const x509 = new crypto.X509Certificate(certPem);
  const validFrom = new Date(x509.validFrom);
  const validTo = new Date(x509.validTo);
  const daysRemaining = (validTo.getTime() - Date.now()) / 86_400_000;

  const domains: string[] = [];
  const seen = new Set<string>();
  const addDomain = (raw: string): void => {
    const clean = raw.trim().toLowerCase().replace(/\.+$/, "");
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      domains.push(clean);
    }
  };

  if (x509.subjectAltName) {
    for (const match of x509.subjectAltName.matchAll(/DNS:([^,\s]+)/gi)) {
      addDomain(match[1]);
    }
  }

  if (domains.length === 0 && x509.subject) {
    const cnMatch = x509.subject.match(/(?:^|\n)CN=([^\n]+)/i);
    if (cnMatch) addDomain(cnMatch[1]);
  }

  return {
    validFrom,
    validTo,
    daysRemaining,
    domains,
    subject: x509.subject,
  };
}
