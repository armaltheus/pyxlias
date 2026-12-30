import crypto from "node:crypto";
import type { FetchLike } from "../types";
import { createCsrDer, exportEcPublicJwk, generateEcdsaKeyPair, type EcJwk } from "./csr";

export const LETS_ENCRYPT_PRODUCTION = "https://acme-v02.api.letsencrypt.org/directory";
export const LETS_ENCRYPT_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

const USER_AGENT = "Pxylias/1.1";
const BAD_NONCE_TYPE = "urn:ietf:params:acme:error:badNonce";
const MAX_NONCE_RETRIES = 3;

export interface AcmeOptions {
  domains: string[];
  email?: string;
  directoryUrl?: string;
  accountKeyPem?: string;
  domainKeyPem?: string;
  setChallenge: (token: string, keyAuthorization: string) => void | Promise<void>;
  removeChallenge: (token: string) => void | Promise<void>;
  fetchFn?: FetchLike;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

export interface AcmeResult {
  certPem: string;
  keyPem: string;
  accountKeyPem: string;
  accountUrl: string;
}

interface AcmeDirectory {
  newNonce: string;
  newAccount: string;
  newOrder: string;
}

interface AcmeProblem {
  type?: string;
  detail?: string;
  status?: number;
}

interface AcmeChallenge {
  type: string;
  url: string;
  token: string;
  status: string;
  error?: AcmeProblem;
}

interface AcmeAuthz {
  status: string;
  identifier?: { type: string; value: string };
  challenges: AcmeChallenge[];
  error?: AcmeProblem;
}

interface AcmeOrder {
  status: string;
  authorizations: string[];
  finalize: string;
  certificate?: string;
  error?: AcmeProblem;
}

function base64UrlEncode(input: string | Uint8Array): string {
  return Buffer.from(input).toString("base64url");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(header: string | null, defaultMs: number): number {
  if (!header) return defaultMs;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(30_000, Math.ceil(seconds * 1000));
  }
  return defaultMs;
}

export function jwkThumbprint(jwk: EcJwk): string {
  // RFC 7638 canonical member order for EC keys: crv, kty, x, y.
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  return crypto.createHash("sha256").update(canonical).digest("base64url");
}

function formatProblem(status: number, bodyText: string): string {
  try {
    const p = JSON.parse(bodyText) as AcmeProblem;
    if (p.detail || p.type) {
      return `HTTP ${status}: ${p.detail ?? p.type}${p.type && p.detail ? ` (${p.type})` : ""}`;
    }
  } catch {
    // Fall back to raw text snippet.
  }
  return `HTTP ${status}: ${bodyText.slice(0, 240)}`;
}

export async function obtainCertificate(options: AcmeOptions): Promise<AcmeResult> {
  const domains = Array.from(
    new Set(options.domains.map((d) => d.trim().toLowerCase().replace(/\.+$/, "")).filter(Boolean)),
  );
  if (domains.length === 0) {
    throw new Error("ACME requires at least one domain");
  }

  const fetchFn = options.fetchFn ?? fetch;
  const directoryUrl = options.directoryUrl ?? LETS_ENCRYPT_PRODUCTION;
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const maxPollAttempts = options.maxPollAttempts ?? 30;

  const accountKeyPem = options.accountKeyPem ?? generateEcdsaKeyPair().privateKeyPem;
  const accountPrivKey = crypto.createPrivateKey(accountKeyPem);
  const accountJwk = exportEcPublicJwk(accountKeyPem);
  const thumbprint = jwkThumbprint(accountJwk);

  const domainKeyPem = options.domainKeyPem ?? generateEcdsaKeyPair().privateKeyPem;

  const dirRes = await fetchFn(directoryUrl, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!dirRes.ok) {
    throw new Error(`ACME directory fetch failed: HTTP ${dirRes.status}`);
  }
  const dir = (await dirRes.json()) as AcmeDirectory;
  if (!dir.newNonce || !dir.newAccount || !dir.newOrder) {
    throw new Error("ACME directory response is missing required endpoints");
  }

  let currentNonce: string | null = dirRes.headers.get("replay-nonce");

  async function fetchNonce(): Promise<string> {
    const res = await fetchFn(dir.newNonce, {
      method: "HEAD",
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    const nonce = res.headers.get("replay-nonce");
    if (!nonce) {
      throw new Error(`ACME newNonce did not return Replay-Nonce (HTTP ${res.status})`);
    }
    return nonce;
  }

  async function signedPost(
    url: string,
    payload: Record<string, unknown> | null,
    opts: { useJwk?: boolean; kid?: string; accept?: string },
  ): Promise<{ res: Response; text: string }> {
    for (let attempt = 0; attempt <= MAX_NONCE_RETRIES; attempt++) {
      const nonce = currentNonce ?? (await fetchNonce());
      currentNonce = null;

      const protectedHeader: Record<string, unknown> = {
        alg: "ES256",
        nonce,
        url,
      };
      if (opts.useJwk) {
        protectedHeader.jwk = accountJwk;
      } else if (opts.kid) {
        protectedHeader.kid = opts.kid;
      } else {
        throw new Error("ACME request requires either jwk or kid");
      }

      const protectedB64 = base64UrlEncode(JSON.stringify(protectedHeader));
      // RFC 8555 §6.3: POST-as-GET uses an empty string payload.
      const payloadB64 = payload === null ? "" : base64UrlEncode(JSON.stringify(payload));
      const signingInput = `${protectedB64}.${payloadB64}`;
      const signature = crypto.sign("sha256", Buffer.from(signingInput), {
        key: accountPrivKey,
        dsaEncoding: "ieee-p1363",
      });

      const headers: Record<string, string> = {
        "User-Agent": USER_AGENT,
        "Content-Type": "application/jose+json",
      };
      if (opts.accept) headers.Accept = opts.accept;

      const res = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          protected: protectedB64,
          payload: payloadB64,
          signature: base64UrlEncode(signature),
        }),
        signal: AbortSignal.timeout(20_000),
      });

      const nextNonce = res.headers.get("replay-nonce");
      if (nextNonce) currentNonce = nextNonce;

      const text = await res.text();
      if (res.status === 400 && attempt < MAX_NONCE_RETRIES) {
        try {
          const problem = JSON.parse(text) as AcmeProblem;
          if (problem.type === BAD_NONCE_TYPE) continue;
        } catch {
          // Not JSON problem response.
        }
      }
      return { res, text };
    }
    throw new Error(`ACME request failed after ${MAX_NONCE_RETRIES} badNonce retries`);
  }

  // Step A: Create or look up account.
  const accountPayload: Record<string, unknown> = { termsOfServiceAgreed: true };
  if (options.email?.trim()) {
    accountPayload.contact = [`mailto:${options.email.trim()}`];
  }
  const acct = await signedPost(dir.newAccount, accountPayload, { useJwk: true });
  if (!acct.res.ok) {
    throw new Error(`ACME newAccount failed: ${formatProblem(acct.res.status, acct.text)}`);
  }
  const accountUrl = acct.res.headers.get("location");
  if (!accountUrl) {
    throw new Error("ACME newAccount response is missing Location header");
  }

  // Step B: Create order.
  const orderResp = await signedPost(
    dir.newOrder,
    { identifiers: domains.map((d) => ({ type: "dns", value: d })) },
    { kid: accountUrl },
  );
  if (!orderResp.res.ok) {
    throw new Error(`ACME newOrder failed: ${formatProblem(orderResp.res.status, orderResp.text)}`);
  }
  const orderUrl = orderResp.res.headers.get("location");
  if (!orderUrl) {
    throw new Error("ACME newOrder response is missing Location header");
  }
  let order = JSON.parse(orderResp.text) as AcmeOrder;

  // Step C: Complete HTTP-01 authorizations.
  for (const authzUrl of order.authorizations) {
    const authzInit = await signedPost(authzUrl, null, { kid: accountUrl });
    if (!authzInit.res.ok) {
      throw new Error(`ACME authorization fetch failed: ${formatProblem(authzInit.res.status, authzInit.text)}`);
    }
    let authz = JSON.parse(authzInit.text) as AcmeAuthz;
    if (authz.status === "valid") continue;

    const challenge = authz.challenges.find((c) => c.type === "http-01");
    if (!challenge) {
      const target = authz.identifier?.value ?? authzUrl;
      throw new Error(`No http-01 challenge offered for ${target}`);
    }

    const keyAuth = `${challenge.token}.${thumbprint}`;
    await options.setChallenge(challenge.token, keyAuth);
    try {
      const trigger = await signedPost(challenge.url, {}, { kid: accountUrl });
      if (!trigger.res.ok) {
        throw new Error(`ACME challenge trigger failed: ${formatProblem(trigger.res.status, trigger.text)}`);
      }

      let resolved = false;
      let waitMs = parseRetryAfterMs(trigger.res.headers.get("retry-after"), pollIntervalMs);
      for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
        await sleep(waitMs);
        const poll = await signedPost(authzUrl, null, { kid: accountUrl });
        if (!poll.res.ok) {
          throw new Error(`ACME authorization poll failed: ${formatProblem(poll.res.status, poll.text)}`);
        }
        authz = JSON.parse(poll.text) as AcmeAuthz;
        if (authz.status === "valid") {
          resolved = true;
          break;
        }
        if (authz.status === "invalid" || authz.status === "revoked" || authz.status === "expired") {
          const failedChal = authz.challenges.find((c) => c.type === "http-01");
          const detail = failedChal?.error?.detail ?? authz.error?.detail ?? `status=${authz.status}`;
          throw new Error(`ACME HTTP-01 validation failed for ${authz.identifier?.value ?? authzUrl}: ${detail}`);
        }
        waitMs = parseRetryAfterMs(poll.res.headers.get("retry-after"), pollIntervalMs);
      }
      if (!resolved) {
        throw new Error(`ACME HTTP-01 validation timed out for ${authz.identifier?.value ?? authzUrl}`);
      }
    } finally {
      await options.removeChallenge(challenge.token);
    }
  }

  // Step D: Finalize order with DER CSR.
  const csrDer = createCsrDer(domainKeyPem, domains);
  const finalizeResp = await signedPost(
    order.finalize,
    { csr: base64UrlEncode(csrDer) },
    { kid: accountUrl },
  );
  if (!finalizeResp.res.ok) {
    throw new Error(`ACME finalize failed: ${formatProblem(finalizeResp.res.status, finalizeResp.text)}`);
  }
  order = JSON.parse(finalizeResp.text) as AcmeOrder;

  let waitMs = parseRetryAfterMs(finalizeResp.res.headers.get("retry-after"), pollIntervalMs);
  for (let attempt = 0; attempt < maxPollAttempts && !(order.status === "valid" && order.certificate); attempt++) {
    if (order.status === "invalid") {
      throw new Error(`ACME order failed: ${order.error?.detail ?? "status=invalid"}`);
    }
    await sleep(waitMs);
    const poll = await signedPost(orderUrl, null, { kid: accountUrl });
    if (!poll.res.ok) {
      throw new Error(`ACME order poll failed: ${formatProblem(poll.res.status, poll.text)}`);
    }
    order = JSON.parse(poll.text) as AcmeOrder;
    waitMs = parseRetryAfterMs(poll.res.headers.get("retry-after"), pollIntervalMs);
  }

  if (order.status !== "valid" || !order.certificate) {
    throw new Error(`ACME order did not reach valid state (status=${order.status})`);
  }

  // Step E: Download full certificate chain PEM.
  const certResp = await signedPost(order.certificate, null, {
    kid: accountUrl,
    accept: "application/pem-certificate-chain",
  });
  if (!certResp.res.ok) {
    throw new Error(`ACME certificate download failed: ${formatProblem(certResp.res.status, certResp.text)}`);
  }
  if (!certResp.text.includes("BEGIN CERTIFICATE")) {
    throw new Error("ACME certificate response did not contain a PEM certificate");
  }

  return {
    certPem: certResp.text,
    keyPem: domainKeyPem,
    accountKeyPem,
    accountUrl,
  };
}
