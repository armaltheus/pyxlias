import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createChallengeHttpHandler, parseTlsConfig, TlsManager } from "../src/tls/manager";
import { findOpenSsl, generateSelfSignedCert } from "./csr.test";

describe("TLS manager & HTTP-01 challenge handler", () => {
  test("serves memory/webroot challenges, blocks traversal, and redirects HTTP to HTTPS", async () => {
    const webroot = fs.mkdtempSync(path.join(os.tmpdir(), "mochy-webroot-"));
    try {
      const chalDir = path.join(webroot, ".well-known", "acme-challenge");
      fs.mkdirSync(chalDir, { recursive: true });
      fs.writeFileSync(path.join(chalDir, "webroot_token_123456"), "webroot-key-auth");

      const handler443 = createChallengeHttpHandler({
        getChallenge: (tok) => (tok === "memory_token_1234567" ? "mem-key-auth" : undefined),
        webroot,
        httpsPort: 443,
      });

      const memRes = handler443(
        new Request("http://music.example.com/.well-known/acme-challenge/memory_token_1234567"),
      );
      expect(memRes.status).toBe(200);
      expect(await memRes.text()).toBe("mem-key-auth");

      const wrRes = handler443(
        new Request("http://music.example.com/.well-known/acme-challenge/webroot_token_123456"),
      );
      expect(wrRes.status).toBe(200);
      expect(await wrRes.text()).toBe("webroot-key-auth");

      const traversalRes = handler443(
        new Request("http://music.example.com/.well-known/acme-challenge/..%2Fsecret"),
      );
      expect(traversalRes.status).toBe(404);

      const unknownRes = handler443(
        new Request("http://music.example.com/.well-known/acme-challenge/unknown_token_123456"),
      );
      expect(unknownRes.status).toBe(404);

      const redir443 = handler443(new Request("http://music.example.com/manifest.json?foo=1"));
      expect(redir443.status).toBe(301);
      expect(redir443.headers.get("location")).toBe("https://music.example.com/manifest.json?foo=1");

      const handlerCustomPort = createChallengeHttpHandler({
        getChallenge: () => undefined,
        httpsPort: 8443,
      });
      const redirCustom = handlerCustomPort(new Request("http://127.0.0.1:8080/health"));
      expect(redirCustom.status).toBe(301);
      expect(redirCustom.headers.get("location")).toBe("https://127.0.0.1:8443/health");
    } finally {
      fs.rmSync(webroot, { recursive: true, force: true });
    }
  });

  test("persists ACME cert, reuses it on second run, and re-issues when domains change", async () => {
    if (!findOpenSsl()) return;

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "mochy-acme-store-"));
    try {
      let acmeCalls = 0;
      let issuedDomains = ["music.example.com"];

      const mockFetch = async (input: string | URL | Request): Promise<Response> => {
        const url = String(input);
        if (url === "https://acme.test/directory") {
          acmeCalls++;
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
              status: "valid",
              identifier: { type: "dns", value: issuedDomains[0] },
              challenges: [],
            },
            { headers: { "Replay-Nonce": "n4" } },
          );
        }
        if (url === "https://acme.test/finalize") {
          return Response.json(
            { status: "valid", authorizations: [], finalize: "https://acme.test/finalize", certificate: "https://acme.test/cert" },
            { headers: { "Replay-Nonce": "n5" } },
          );
        }
        if (url === "https://acme.test/cert") {
          const { certPem } = generateSelfSignedCert(issuedDomains, 90);
          return new Response(certPem, { status: 200, headers: { "Replay-Nonce": "n6" } });
        }
        return new Response("not found", { status: 404 });
      };

      const cfg1 = parseTlsConfig({
        ACME_DOMAINS: "music.example.com",
        ACME_DIRECTORY_URL: "https://acme.test/directory",
        ACME_CERT_DIR: certDir,
      });
      const mgr1 = new TlsManager(cfg1, { fetchFn: mockFetch, pollIntervalMs: 1 });
      const first = await mgr1.ensureCertificate();
      expect(acmeCalls).toBe(1);
      expect(first.info.domains).toEqual(["music.example.com"]);
      expect(fs.existsSync(path.join(certDir, "music.example.com", "account.key"))).toBe(true);
      expect(fs.existsSync(path.join(certDir, "music.example.com", "privkey.pem"))).toBe(true);
      expect(fs.existsSync(path.join(certDir, "music.example.com", "fullchain.pem"))).toBe(true);

      // Second run reuses persisted certificate without contacting ACME again.
      const mgr2 = new TlsManager(cfg1, { fetchFn: mockFetch, pollIntervalMs: 1 });
      await mgr2.ensureCertificate();
      expect(acmeCalls).toBe(1);

      // Expanding required domains triggers re-issuance.
      issuedDomains = ["music.example.com", "api.music.example.com"];
      const cfg3 = parseTlsConfig({
        ACME_DOMAINS: "music.example.com,api.music.example.com",
        ACME_DIRECTORY_URL: "https://acme.test/directory",
        ACME_CERT_DIR: certDir,
      });
      const mgr3 = new TlsManager(cfg3, { fetchFn: mockFetch, pollIntervalMs: 1 });
      const third = await mgr3.ensureCertificate();
      expect(acmeCalls).toBe(2);
      expect(third.info.domains).toEqual(["music.example.com", "api.music.example.com"]);
    } finally {
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  test("hot-reloads manual TLS cert inside Bun.serve when files rotate", async () => {
    if (!findOpenSsl()) return;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mochy-manual-tls-"));
    try {
      const certPath = path.join(dir, "fullchain.pem");
      const keyPath = path.join(dir, "privkey.pem");

      const cert1 = generateSelfSignedCert(["localhost"], 30);
      fs.writeFileSync(certPath, cert1.certPem);
      fs.writeFileSync(keyPath, cert1.keyPem);

      const mgr = new TlsManager(
        parseTlsConfig({ TLS_CERT_PATH: certPath, TLS_KEY_PATH: keyPath, HTTPS_PORT: "8443" }),
      );
      const initial = await mgr.ensureCertificate();

      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert: initial.certPem, key: initial.keyPem },
        fetch: () => new Response("secure-ok"),
      });

      try {
        let reloaded = false;
        // Wait slightly so filesystem mtime visibly changes.
        await new Promise((r) => setTimeout(r, 30));
        const cert2 = generateSelfSignedCert(["localhost"], 60);
        fs.writeFileSync(certPath, cert2.certPem);
        fs.writeFileSync(keyPath, cert2.keyPem);

        const changed = await mgr.reloadNow(({ certPem, keyPem }) => {
          server.reload({
            tls: { cert: certPem, key: keyPem },
            fetch: () => new Response("secure-reloaded"),
          });
          reloaded = true;
        });

        expect(changed).toBe(true);
        expect(reloaded).toBe(true);
        expect(mgr.getStatus().daysRemaining).toBeGreaterThan(55);
      } finally {
        mgr.stop();
        server.stop(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
