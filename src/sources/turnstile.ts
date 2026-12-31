import type { FetchLike, MonochromeStatusReport, TurnstileDetection } from "../types";

export const MONOCHROME_VERIFY_URL = "https://monochrome.st";

const TURNSTILE_SIGNATURES = [
  "challenges.cloudflare.com/turnstile",
  "cf-turnstile",
  "_cf_chl_opt",
  "cdn-cgi/challenge-platform",
  "just a moment",
  "verify you are human",
  "attention required! | cloudflare",
] as const;

export function isMonochromeHost(serverUrl: string): boolean {
  try {
    const host = new URL(serverUrl).hostname.toLowerCase();
    return host === "monochrome.st" || host.endsWith(".monochrome.st");
  } catch {
    return false;
  }
}

function hostFromUrl(serverUrl: string): string {
  try {
    return new URL(serverUrl).hostname.toLowerCase();
  } catch {
    return serverUrl;
  }
}

export function detectCloudflareTurnstile(
  res: Response,
  bodyText: string,
  serverUrl: string,
): TurnstileDetection {
  const server = hostFromUrl(serverUrl);
  const cfMitigated = (res.headers.get("cf-mitigated") || "").toLowerCase();
  if (cfMitigated.includes("challenge")) {
    return {
      detected: true,
      reason: "cf_mitigated_challenge",
      status: res.status,
      server,
      verifyUrl: MONOCHROME_VERIFY_URL,
      message: "Cloudflare Turnstile human verification challenge (cf-mitigated: challenge).",
    };
  }

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (res.status === 403 || res.status === 503 || contentType.includes("text/html")) {
    const lower = bodyText.toLowerCase();
    if (TURNSTILE_SIGNATURES.some((sig) => lower.includes(sig))) {
      return {
        detected: true,
        reason: "turnstile_html",
        status: res.status,
        server,
        verifyUrl: MONOCHROME_VERIFY_URL,
        message: "Cloudflare Turnstile verification page detected.",
      };
    }
  }

  if (res.status === 401 && isMonochromeHost(serverUrl)) {
    return {
      detected: true,
      reason: "monochrome_session_required",
      status: 401,
      server,
      verifyUrl: MONOCHROME_VERIFY_URL,
      message: "Monochrome requires a fresh Cloudflare Turnstile human verification session from monochrome.st.",
    };
  }

  return { detected: false };
}

export async function probeMonochromeTurnstileStatus(
  serverUrl: string,
  session: string | undefined,
  fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
): Promise<MonochromeStatusReport> {
  const server = hostFromUrl(serverUrl);
  const checkedAt = new Date().toISOString();
  const base = serverUrl.replace(/\/+$/, "");
  const query = session?.trim() ? `?q=lossless&s=${encodeURIComponent(session.trim())}` : "?q=lossless";

  let res: Response;
  try {
    res = await fetchFn(`${base}/v2/play/x%3A1${query}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Pxylias/1.5",
      },
      signal: AbortSignal.timeout(6000),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.name : "network error";
    return {
      ok: false,
      state: "unreachable",
      turnstileRequired: false,
      httpStatus: 0,
      server,
      verifyUrl: MONOCHROME_VERIFY_URL,
      message: `Could not reach ${server} (${detail}).`,
      checkedAt,
    };
  }

  const bodyText = (await res.text().catch(() => "")).slice(0, 4096);
  const detection = detectCloudflareTurnstile(res, bodyText, serverUrl);
  if (detection.detected) {
    return {
      ok: true,
      state: "turnstile_required",
      turnstileRequired: true,
      reason: detection.reason,
      httpStatus: res.status,
      server,
      verifyUrl: detection.verifyUrl ?? MONOCHROME_VERIFY_URL,
      message:
        detection.message ??
        "Monochrome requires Cloudflare Turnstile human verification on monochrome.st.",
      checkedAt,
    };
  }

  if (res.status === 429) {
    return {
      ok: true,
      state: "rate_limited",
      turnstileRequired: false,
      httpStatus: 429,
      server,
      verifyUrl: MONOCHROME_VERIFY_URL,
      message: `${server} rate limited the check (HTTP 429). Retry shortly.`,
      checkedAt,
    };
  }

  if (res.ok || res.status === 404) {
    return {
      ok: true,
      state: "session_active",
      turnstileRequired: false,
      httpStatus: res.status,
      server,
      verifyUrl: MONOCHROME_VERIFY_URL,
      message: `Monochrome accepted the current session (HTTP ${res.status}).`,
      checkedAt,
    };
  }

  return {
    ok: false,
    state: "unreachable",
    turnstileRequired: false,
    httpStatus: res.status,
    server,
    verifyUrl: MONOCHROME_VERIFY_URL,
    message: `${server} returned HTTP ${res.status}.`,
    checkedAt,
  };
}
