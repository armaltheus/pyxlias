import fs from "node:fs";
import path from "node:path";
import type { FetchLike, TlsHealthInfo } from "../types";
import { LETS_ENCRYPT_PRODUCTION, LETS_ENCRYPT_STAGING, obtainCertificate } from "./acme";
import { inspectCertificate, type CertInfo } from "./csr";

const CHALLENGE_PREFIX = "/.well-known/acme-challenge/";
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,128}$/;

export interface TlsConfig {
  mode: "acme" | "manual" | "none";
  domains: string[];
  email?: string;
  staging: boolean;
  directoryUrl: string;
  certDir: string;
  renewDays: number;
  httpPort: number;
  httpsPort: number;
  certPath?: string;
  keyPath?: string;
  webroot?: string;
  explicitHttpServer: boolean;
}

export interface CertBundle {
  certPem: string;
  keyPem: string;
  info: CertInfo;
}

export interface ChallengeHandlerOptions {
  getChallenge: (token: string) => string | undefined;
  webroot?: string;
  httpsPort: number;
  canonicalHost?: string;
}

function parsePort(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function parseDomains(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const d = part.trim().toLowerCase().replace(/\.+$/, "");
    if (d && !seen.has(d)) {
      seen.add(d);
      out.push(d);
    }
  }
  return out;
}

export function parseTlsConfig(env: Record<string, string | undefined>): TlsConfig {
  const domains = parseDomains(env.ACME_DOMAINS || env.TLS_DOMAIN);
  const certPath = env.TLS_CERT_PATH?.trim() || undefined;
  const keyPath = env.TLS_KEY_PATH?.trim() || undefined;
  const webroot = env.ACME_WEBROOT?.trim() || undefined;
  const staging = env.ACME_STAGING === "true" || env.ACME_STAGING === "1";

  const mode: TlsConfig["mode"] =
    domains.length > 0 ? "acme" : certPath && keyPath ? "manual" : "none";

  const rawRenew = Number(env.ACME_RENEW_DAYS);
  const renewDays = Number.isFinite(rawRenew) && rawRenew >= 1 ? Math.min(60, Math.floor(rawRenew)) : 30;

  return {
    mode,
    domains,
    email: env.ACME_EMAIL?.trim() || undefined,
    staging,
    directoryUrl:
      env.ACME_DIRECTORY_URL?.trim() || (staging ? LETS_ENCRYPT_STAGING : LETS_ENCRYPT_PRODUCTION),
    certDir: env.ACME_CERT_DIR?.trim() || "./certs",
    renewDays,
    httpPort: parsePort(env.ACME_HTTP_PORT, 80),
    httpsPort: parsePort(env.HTTPS_PORT, 443),
    certPath,
    keyPath,
    webroot,
    explicitHttpServer: Boolean(env.ACME_HTTP_PORT?.trim() || webroot),
  };
}

export function certNeedsRenewal(certPem: string, requiredDomains: string[], renewDays: number): boolean {
  let info: CertInfo;
  try {
    info = inspectCertificate(certPem);
  } catch {
    return true;
  }
  if (info.daysRemaining <= renewDays) return true;
  const certDomains = new Set(info.domains.map((d) => d.toLowerCase()));
  for (const required of requiredDomains) {
    if (!certDomains.has(required.toLowerCase())) return true;
  }
  return false;
}

function stripHostPort(rawHost: string): string | null {
  const trimmed = rawHost.trim();
  if (!trimmed || /[\r\n/@\\]/.test(trimmed)) return null;
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close <= 1) return null;
    return trimmed.slice(0, close + 1);
  }
  const colon = trimmed.indexOf(":");
  const hostname = colon > 0 ? trimmed.slice(0, colon) : trimmed;
  return /^[A-Za-z0-9.\-]+$/.test(hostname) ? hostname : null;
}

export function createChallengeHttpHandler(
  options: ChallengeHandlerOptions,
): (req: Request) => Response {
  const resolvedWebroot = options.webroot ? path.resolve(options.webroot) : null;
  const portSuffix = options.httpsPort === 443 ? "" : `:${options.httpsPort}`;

  return (req: Request): Response => {
    const url = new URL(req.url);
    const isHead = req.method === "HEAD";

    if ((req.method === "GET" || isHead) && url.pathname.startsWith(CHALLENGE_PREFIX)) {
      const token = url.pathname.slice(CHALLENGE_PREFIX.length);
      if (!TOKEN_REGEX.test(token)) {
        return new Response("Not found", { status: 404 });
      }

      const memValue = options.getChallenge(token);
      if (memValue !== undefined) {
        return new Response(isHead ? null : memValue, {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      if (resolvedWebroot) {
        const candidate = path.resolve(resolvedWebroot, ".well-known", "acme-challenge", token);
        const prefix = resolvedWebroot.endsWith(path.sep) ? resolvedWebroot : `${resolvedWebroot}${path.sep}`;
        if (candidate.startsWith(prefix) && fs.existsSync(candidate)) {
          try {
            if (fs.statSync(candidate).isFile()) {
              const content = fs.readFileSync(candidate, "utf8");
              return new Response(isHead ? null : content, {
                status: 200,
                headers: {
                  "Content-Type": "text/plain; charset=utf-8",
                  "Cache-Control": "no-store",
                },
              });
            }
          } catch {
            // Fall through to 404.
          }
        }
      }

      return new Response("Not found", { status: 404 });
    }

    const hostHeader = req.headers.get("host");
    const host =
      options.canonicalHost || (hostHeader ? stripHostPort(hostHeader) : null) || url.hostname;
    const location = `https://${host}${portSuffix}${url.pathname}${url.search}`;
    return new Response(null, {
      status: 301,
      headers: { Location: location },
    });
  };
}

function writeFileAtomic(filePath: string, content: string, isSecret: boolean): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: isSecret ? 0o600 : 0o644 });
  if (isSecret) {
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // chmod may be a no-op on Windows.
    }
  }
  fs.renameSync(tmpPath, filePath);
}

export class TlsManager {
  private readonly config: TlsConfig;
  private readonly fetchFn: FetchLike;
  private readonly pollIntervalMs?: number;
  private readonly maxPollAttempts?: number;
  private readonly challenges = new Map<string, string>();
  private current: CertBundle | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private renewing = false;
  private lastMtimeKey = "";

  constructor(
    config: TlsConfig,
    deps: { fetchFn?: FetchLike; pollIntervalMs?: number; maxPollAttempts?: number } = {},
  ) {
    this.config = config;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.pollIntervalMs = deps.pollIntervalMs;
    this.maxPollAttempts = deps.maxPollAttempts;
  }

  getChallenge(token: string): string | undefined {
    return this.challenges.get(token);
  }

  private domainDir(): string {
    const primary = this.config.domains[0] || "default";
    return path.join(this.config.certDir, primary.replace(/[^a-z0-9._-]/gi, "_"));
  }

  private readMtimeKey(): string {
    if (!this.config.certPath || !this.config.keyPath) return "";
    const c = fs.statSync(this.config.certPath).mtimeMs;
    const k = fs.statSync(this.config.keyPath).mtimeMs;
    return `${c}:${k}`;
  }

  private loadManualBundle(): CertBundle {
    if (!this.config.certPath || !this.config.keyPath) {
      throw new Error("TLS_CERT_PATH and TLS_KEY_PATH are required in manual TLS mode");
    }
    const certPem = fs.readFileSync(this.config.certPath, "utf8");
    const keyPem = fs.readFileSync(this.config.keyPath, "utf8");
    const info = inspectCertificate(certPem);
    this.lastMtimeKey = this.readMtimeKey();
    const bundle: CertBundle = { certPem, keyPem, info };
    this.current = bundle;
    return bundle;
  }

  private async issueAcmeBundle(): Promise<CertBundle> {
    const dir = this.domainDir();
    const accountKeyPath = path.join(dir, "account.key");
    const keyPath = path.join(dir, "privkey.pem");
    const certPath = path.join(dir, "fullchain.pem");

    const existingAccountKey = fs.existsSync(accountKeyPath)
      ? fs.readFileSync(accountKeyPath, "utf8")
      : undefined;

    const result = await obtainCertificate({
      domains: this.config.domains,
      email: this.config.email,
      directoryUrl: this.config.directoryUrl,
      accountKeyPem: existingAccountKey,
      setChallenge: (token, keyAuth) => {
        this.challenges.set(token, keyAuth);
      },
      removeChallenge: (token) => {
        this.challenges.delete(token);
      },
      fetchFn: this.fetchFn,
      pollIntervalMs: this.pollIntervalMs,
      maxPollAttempts: this.maxPollAttempts,
    });

    if (!existingAccountKey) {
      writeFileAtomic(accountKeyPath, result.accountKeyPem, true);
    }
    writeFileAtomic(keyPath, result.keyPem, true);
    writeFileAtomic(certPath, result.certPem, false);

    const info = inspectCertificate(result.certPem);
    const bundle: CertBundle = { certPem: result.certPem, keyPem: result.keyPem, info };
    this.current = bundle;
    return bundle;
  }

  async ensureCertificate(): Promise<CertBundle> {
    if (this.config.mode === "manual") {
      return this.loadManualBundle();
    }
    if (this.config.mode !== "acme") {
      throw new Error("TLS is disabled (mode=none)");
    }

    const dir = this.domainDir();
    const keyPath = path.join(dir, "privkey.pem");
    const certPath = path.join(dir, "fullchain.pem");

    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      const certPem = fs.readFileSync(certPath, "utf8");
      const keyPem = fs.readFileSync(keyPath, "utf8");
      if (!certNeedsRenewal(certPem, this.config.domains, this.config.renewDays)) {
        const info = inspectCertificate(certPem);
        const bundle: CertBundle = { certPem, keyPem, info };
        this.current = bundle;
        return bundle;
      }
    }

    return this.issueAcmeBundle();
  }

  getStatus(): TlsHealthInfo {
    if (this.config.mode === "none") {
      return { mode: "none" };
    }
    const status: TlsHealthInfo = {
      mode: this.config.mode,
    };
    if (this.config.mode === "acme") {
      status.staging = this.config.staging;
    }
    if (this.current) {
      status.domains = this.current.info.domains;
      status.expiresAt = this.current.info.validTo.toISOString();
      status.daysRemaining = Math.round(this.current.info.daysRemaining * 10) / 10;
    }
    return status;
  }

  async reloadNow(onReload: (bundle: CertBundle) => void): Promise<boolean> {
    if (this.renewing) return false;
    this.renewing = true;
    try {
      if (this.config.mode === "manual") {
        const mtimeKey = this.readMtimeKey();
        if (this.current && mtimeKey === this.lastMtimeKey) return false;
        const bundle = this.loadManualBundle();
        onReload(bundle);
        return true;
      }
      if (this.config.mode === "acme") {
        if (
          this.current &&
          !certNeedsRenewal(this.current.certPem, this.config.domains, this.config.renewDays)
        ) {
          return false;
        }
        const bundle = await this.issueAcmeBundle();
        onReload(bundle);
        return true;
      }
      return false;
    } finally {
      this.renewing = false;
    }
  }

  startRenewalLoop(onReload: (bundle: CertBundle) => void, checkIntervalMs?: number): void {
    if (this.timer) return;
    if (this.config.mode === "none") return;

    const interval =
      checkIntervalMs ?? (this.config.mode === "acme" ? 12 * 3600 * 1000 : 3600 * 1000);

    this.timer = setInterval(() => {
      this.reloadNow(onReload).catch((err) => {
        console.error("[TLS] Certificate check/reload failed:", err instanceof Error ? err.message : String(err));
      });
    }, interval);

    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.challenges.clear();
  }
}
