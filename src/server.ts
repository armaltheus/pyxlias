import fs from "node:fs";
import path from "node:path";
import { createRouter } from "./router";
import { createChallengeHttpHandler, parseTlsConfig, TlsManager } from "./tls/manager";
import type { Env, SpotifyOAuthTokenRecord, SpotifyTokenStore } from "./types";

function createLocalTokenStore(filePath: string): SpotifyTokenStore {
  return {
    async load(): Promise<SpotifyOAuthTokenRecord | null> {
      if (!fs.existsSync(filePath)) return null;
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SpotifyOAuthTokenRecord;
        if (!parsed?.refreshToken || typeof parsed.expiresAtMs !== "number") return null;
        return parsed;
      } catch {
        return null;
      }
    },
    async save(record: SpotifyOAuthTokenRecord): Promise<void> {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // chmod may be a no-op on Windows.
      }
      fs.renameSync(tmp, filePath);
    },
    async clear(): Promise<void> {
      if (fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
      }
    },
  };
}

function loadEnv(): Env {
  return {
    SPOTIFY_CLIENT_ID: process.env.SPOTIFY_CLIENT_ID,
    SPOTIFY_CLIENT_SECRET: process.env.SPOTIFY_CLIENT_SECRET,
    SPOTIFY_REFRESH_TOKEN: process.env.SPOTIFY_REFRESH_TOKEN,
    MONOCHROME_SERVERS: process.env.MONOCHROME_SERVERS,
    MONOCHROME_SESSION: process.env.MONOCHROME_SESSION,
    PROXY_SECRET: process.env.PROXY_SECRET,
    DEFAULT_MARKET: process.env.DEFAULT_MARKET,
  };
}

const hostname = process.env.HOST || "0.0.0.0";
const displayHost = hostname === "0.0.0.0" ? "127.0.0.1" : hostname;
const tlsConfig = parseTlsConfig(process.env);
const tokenStore = createLocalTokenStore(path.resolve(".spotify-auth.json"));

const tlsManager = tlsConfig.mode === "none" ? null : new TlsManager(tlsConfig);
const router = createRouter({
  getTlsStatus: tlsManager ? () => tlsManager.getStatus() : undefined,
  spotifyTokenStore: tokenStore,
});

const fetchHandler = (req: Request): Promise<Response> => router.handle(req, loadEnv());

function registerShutdown(cleanup: () => void): void {
  let done = false;
  const shutdown = (): void => {
    if (done) return;
    done = true;
    cleanup();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (!tlsManager) {
  const port = Number(process.env.PORT || 8787);
  const server = Bun.serve({ hostname, port, fetch: fetchHandler });
  console.log(`Pxylias listening on http://${displayHost}:${server.port}`);
  console.log(`  Manifest: http://${displayHost}:${server.port}/manifest.json`);
  console.log(`  Health:   http://${displayHost}:${server.port}/health`);
  console.log(`  Auth:     http://${displayHost}:${server.port}/auth/spotify`);
  registerShutdown(() => server.stop(true));
} else {
  let httpServer: ReturnType<typeof Bun.serve> | null = null;
  const shouldRunHttpServer = tlsConfig.mode === "acme" || tlsConfig.explicitHttpServer;

  if (shouldRunHttpServer) {
    // Bind HTTP-01 listener before requesting certificates from Let's Encrypt.
    httpServer = Bun.serve({
      hostname,
      port: tlsConfig.httpPort,
      fetch: createChallengeHttpHandler({
        getChallenge: (token) => tlsManager.getChallenge(token),
        webroot: tlsConfig.webroot,
        httpsPort: tlsConfig.httpsPort,
        canonicalHost: tlsConfig.domains[0],
      }),
    });
    console.log(
      `[TLS] HTTP-01 / HTTPS redirect listener active on http://${displayHost}:${httpServer.port}`,
    );
  }

  let initial;
  try {
    if (tlsConfig.mode === "acme") {
      console.log(
        `[TLS] Ensuring Let's Encrypt certificate (${tlsConfig.staging ? "staging" : "production"}) for: ${tlsConfig.domains.join(", ")}`,
      );
    }
    initial = await tlsManager.ensureCertificate();
  } catch (err) {
    httpServer?.stop(true);
    tlsManager.stop();
    throw err;
  }

  const httpsServer = Bun.serve({
    hostname,
    port: tlsConfig.httpsPort,
    tls: { cert: initial.certPem, key: initial.keyPem },
    fetch: fetchHandler,
  });

  const onReload = ({ certPem, keyPem, info }: { certPem: string; keyPem: string; info: { validTo: Date } }): void => {
    httpsServer.reload({ tls: { cert: certPem, key: keyPem }, fetch: fetchHandler });
    console.log(`[TLS] Hot-reloaded certificate (expires ${info.validTo.toISOString()})`);
  };

  tlsManager.startRenewalLoop(onReload);
  if (tlsConfig.mode === "manual" && process.platform !== "win32") {
    process.on("SIGHUP", () => {
      tlsManager.reloadNow(onReload).catch((err) => {
        console.error("[TLS] SIGHUP reload failed:", err instanceof Error ? err.message : String(err));
      });
    });
  }

  const publicHost = tlsConfig.domains[0] ?? initial.info.domains[0] ?? displayHost;
  const portSuffix = httpsServer.port === 443 ? "" : `:${httpsServer.port}`;
  console.log(`Pxylias listening on https://${publicHost}${portSuffix}`);
  console.log(`  Manifest: https://${publicHost}${portSuffix}/manifest.json`);
  console.log(`  Health:   https://${publicHost}${portSuffix}/health`);
  console.log(`  Auth:     https://${publicHost}${portSuffix}/auth/spotify`);
  console.log(
    `  TLS cert: mode=${tlsConfig.mode}${tlsConfig.staging ? " (STAGING - untrusted)" : ""}, expires=${initial.info.validTo.toISOString()}`,
  );

  registerShutdown(() => {
    tlsManager.stop();
    httpsServer.stop(true);
    httpServer?.stop(true);
  });
}
