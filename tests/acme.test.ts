import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { jwkThumbprint, obtainCertificate } from "../src/tls/acme";
import { findOpenSsl, generateSelfSignedCert } from "./csr.test";

describe("ACME v2 client", () => {
  test("executes full RFC 8555 HTTP-01 flow with ES256 JWS, badNonce retry, POST-as-GET, and cleanup", async () => {
    const openssl = findOpenSsl();
    const fakeCertPem = openssl
      ? generateSelfSignedCert(["music.example.com"], 90).certPem
      : "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n";

    const challengeEvents: string[] = [];
    const activeChallenges = new Map<string, string>();
    const postAsGetPayloads: string[] = [];
    let accountPubKey: crypto.KeyObject | null = null;
    let accountJwkThumbprint = "";
    let nonceCounter = 0;
    let injectedBadNonce = false;
    let authzState = "pending";
    let orderState = "pending";
    const expectedToken = "tok_1234567890abcdef";
    const nextNonce = (): string => `nonce-${++nonceCounter}`;

    const verifyJws = (bodyText: string): { header: Record<string, unknown>; payload: string } => {
      const parsed = JSON.parse(bodyText) as { protected: string; payload: string; signature: string };
      const header = JSON.parse(Buffer.from(parsed.protected, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >;
      expect(header.alg).toBe("ES256");

      if (header.jwk) {
        const jwk = header.jwk as { kty: "EC"; crv: "P-256"; x: string; y: string };
        accountPubKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
        accountJwkThumbprint = jwkThumbprint(jwk);
      }
      expect(accountPubKey).not.toBeNull();
      const valid = crypto.verify(
        "sha256",
        Buffer.from(`${parsed.protected}.${parsed.payload}`),
        { key: accountPubKey!, dsaEncoding: "ieee-p1363" },
        Buffer.from(parsed.signature, "base64url"),
      );
      expect(valid).toBe(true);
      return { header, payload: parsed.payload };
    };

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === "https://acme.test/directory") {
        return Response.json({
          newNonce: "https://acme.test/new-nonce",
          newAccount: "https://acme.test/new-acct",
          newOrder: "https://acme.test/new-order",
        });
      }
      if (url === "https://acme.test/new-nonce") {
        return new Response(null, { status: 204, headers: { "Replay-Nonce": nextNonce() } });
      }

      const { header, payload } = verifyJws(String(init?.body ?? ""));
      expect(header.url).toBe(url);

      if (url === "https://acme.test/new-acct") {
        if (!injectedBadNonce) {
          injectedBadNonce = true;
          return Response.json(
            { type: "urn:ietf:params:acme:error:badNonce", detail: "stale nonce" },
            { status: 400, headers: { "Replay-Nonce": nextNonce() } },
          );
        }
        return Response.json(
          { status: "valid" },
          {
            status: 201,
            headers: {
              Location: "https://acme.test/acct/1",
              "Replay-Nonce": nextNonce(),
            },
          },
        );
      }

      if (url === "https://acme.test/new-order") {
        return Response.json(
          {
            status: "pending",
            authorizations: ["https://acme.test/authz/1"],
            finalize: "https://acme.test/order/1/finalize",
          },
          {
            status: 201,
            headers: {
              Location: "https://acme.test/order/1",
              "Replay-Nonce": nextNonce(),
            },
          },
        );
      }

      if (url === "https://acme.test/authz/1") {
        postAsGetPayloads.push(payload);
        return Response.json(
          {
            status: authzState,
            identifier: { type: "dns", value: "music.example.com" },
            challenges: [
              {
                type: "http-01",
                url: "https://acme.test/chal/1",
                token: expectedToken,
                status: authzState,
              },
            ],
          },
          { headers: { "Replay-Nonce": nextNonce() } },
        );
      }

      if (url === "https://acme.test/chal/1") {
        // Challenge must already be published before ACME triggers validation.
        const published = activeChallenges.get(expectedToken);
        expect(published).toBe(`${expectedToken}.${accountJwkThumbprint}`);
        challengeEvents.push("trigger");
        authzState = "valid";
        return Response.json({ status: "processing" }, { headers: { "Replay-Nonce": nextNonce() } });
      }

      if (url === "https://acme.test/order/1/finalize") {
        const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { csr: string };
        expect(body.csr.length).toBeGreaterThan(100);
        orderState = "valid";
        return Response.json(
          {
            status: orderState,
            authorizations: ["https://acme.test/authz/1"],
            finalize: "https://acme.test/order/1/finalize",
            certificate: "https://acme.test/cert/1",
          },
          { headers: { "Replay-Nonce": nextNonce() } },
        );
      }

      if (url === "https://acme.test/cert/1") {
        postAsGetPayloads.push(payload);
        return new Response(fakeCertPem, {
          status: 200,
          headers: {
            "Content-Type": "application/pem-certificate-chain",
            "Replay-Nonce": nextNonce(),
          },
        });
      }

      return new Response("not found", { status: 404 });
    };

    const result = await obtainCertificate({
      domains: ["music.example.com"],
      email: "admin@example.com",
      directoryUrl: "https://acme.test/directory",
      fetchFn: mockFetch,
      pollIntervalMs: 1,
      setChallenge: (token, keyAuth) => {
        activeChallenges.set(token, keyAuth);
        challengeEvents.push(`set:${token}`);
      },
      removeChallenge: (token) => {
        activeChallenges.delete(token);
        challengeEvents.push(`remove:${token}`);
      },
    });

    expect(injectedBadNonce).toBe(true);
    expect(result.certPem).toContain("BEGIN CERTIFICATE");
    expect(result.accountUrl).toBe("https://acme.test/acct/1");
    expect(challengeEvents).toEqual([`set:${expectedToken}`, "trigger", `remove:${expectedToken}`]);
    expect(activeChallenges.size).toBe(0);
    // Every POST-as-GET payload must be the empty string "".
    expect(postAsGetPayloads.length).toBeGreaterThanOrEqual(3);
    expect(postAsGetPayloads.every((p) => p === "")).toBe(true);
  });

  test("cleans up HTTP-01 challenge and surfaces detail when validation fails", async () => {
    let removed = false;
    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url === "https://acme.test/directory") {
        return Response.json({
          newNonce: "https://acme.test/new-nonce",
          newAccount: "https://acme.test/new-acct",
          newOrder: "https://acme.test/new-order",
        });
      }
      if (url === "https://acme.test/new-nonce") {
        return new Response(null, { status: 204, headers: { "Replay-Nonce": "n1" } });
      }
      if (url === "https://acme.test/new-acct") {
        return Response.json({ status: "valid" }, { status: 201, headers: { Location: "https://acme.test/acct/1", "Replay-Nonce": "n2" } });
      }
      if (url === "https://acme.test/new-order") {
        return Response.json(
          { status: "pending", authorizations: ["https://acme.test/authz/1"], finalize: "https://acme.test/finalize" },
          { status: 201, headers: { Location: "https://acme.test/order/1", "Replay-Nonce": "n3" } },
        );
      }
      if (url === "https://acme.test/authz/1") {
        return Response.json(
          {
            status: removed ? "invalid" : "pending",
            identifier: { type: "dns", value: "music.example.com" },
            challenges: [
              {
                type: "http-01",
                url: "https://acme.test/chal/1",
                token: "tok_failure_12345678",
                status: "invalid",
                error: { detail: "Connection refused on port 80" },
              },
            ],
          },
          { headers: { "Replay-Nonce": "n4" } },
        );
      }
      if (url === "https://acme.test/chal/1") {
        return Response.json({ status: "invalid" }, { headers: { "Replay-Nonce": "n5" } });
      }
      return new Response("not found", { status: 404 });
    };

    let errorMessage = "";
    try {
      await obtainCertificate({
        domains: ["music.example.com"],
        directoryUrl: "https://acme.test/directory",
        fetchFn: mockFetch,
        pollIntervalMs: 1,
        setChallenge: () => undefined,
        removeChallenge: () => {
          removed = true;
        },
      });
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    expect(removed).toBe(true);
    expect(errorMessage).toContain("HTTP-01");
  });
});
