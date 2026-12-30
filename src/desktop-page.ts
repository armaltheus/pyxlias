import { MODULE_DESCRIPTION, MODULE_NAME } from "./config";
import type { SpotifyAuthStatus } from "./types";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatSpotifyMode(status: SpotifyAuthStatus): string {
  if (!status.configured) return "Not configured (using Monochrome)";
  if (status.mode === "oauth") {
    return status.oauthDisplayName
      ? `OAuth connected (${status.oauthDisplayName})`
      : "OAuth connected";
  }
  if (status.oauthRestricted) {
    return "Client credentials (OAuth token restricted)";
  }
  return "Client credentials";
}

export function renderDesktopPageHtml(params: {
  origin: string;
  version: string;
  authStatus: SpotifyAuthStatus;
  monochromeSessionConfigured: boolean;
  jukeboxConfigured: boolean;
}): string {
  const cleanOrigin = params.origin.replace(/\/+$/, "");
  const safeOrigin = escapeHtml(cleanOrigin);
  const safeVersion = escapeHtml(params.version);
  const spotifyLabel = escapeHtml(formatSpotifyMode(params.authStatus));
  const jukeboxLabel = params.jukeboxConfigured ? "Jukebox (configured)" : "Jukebox (optional)";
  const monoLabel = params.monochromeSessionConfigured ? "Monochrome (session set)" : "Monochrome (fallback)";
  const backendsLabel = `Spectrima, ${jukeboxLabel}, ${monoLabel}`;
  const connectAction = params.authStatus.configured
    ? `<a class="btn-secondary" href="/auth/spotify">Connect Spotify account</a>`
    : `<p class="hint">Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET on the server to enable Spotify login.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${MODULE_NAME}: Mochy Desktop &amp; Android</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  :root {
    --ground: #1B1F1E;
    --surface: #232826;
    --line: #343C39;
    --ink: #E8E5DE;
    --muted: #B7BEB9;
    --accent: #6BD197;
    --accent-hover: #7EDCA7;
    --accent-ink: #121715;
  }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--ground);
    color: var(--ink);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.5;
    overflow-x: hidden;
  }
  .shell {
    max-width: 960px;
    margin: 0 auto;
    padding: 24px 20px 48px;
  }
  header {
    position: relative;
    border: 1px solid var(--line);
    border-radius: 10px;
    overflow: hidden;
    background: var(--ground);
  }
  .banner-wrap {
    position: relative;
    width: 100%;
    aspect-ratio: 2 / 1;
    background: #141817;
  }
  .banner-wrap img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .banner-wrap::after {
    content: "";
    position: absolute;
    inset: auto 0 0 0;
    height: 46%;
    background: linear-gradient(to bottom, rgba(27, 31, 30, 0), #1B1F1E);
    pointer-events: none;
  }
  .hero-text {
    position: relative;
    padding: 0 24px 24px;
    margin-top: -42px;
    z-index: 1;
  }
  h1 {
    margin: 0;
    font-size: clamp(28px, 4vw, 36px);
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.15;
    color: var(--ink);
  }
  .lead {
    margin: 8px 0 0;
    font-size: 15px;
    color: var(--muted);
    max-width: 62ch;
  }
  main {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
    gap: 24px;
    margin-top: 24px;
    align-items: start;
  }
  section {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 24px;
    min-width: 0;
  }
  .status-panel {
    background: transparent;
  }
  h2 {
    margin: 0 0 12px;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--ink);
  }
  p {
    margin: 0 0 14px;
    font-size: 14px;
    color: var(--muted);
  }
  label {
    display: block;
    font-size: 13px;
    font-weight: 500;
    color: var(--ink);
    margin-bottom: 6px;
  }
  .copy-row {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  input[type="text"] {
    flex: 1 1 220px;
    min-width: 0;
    min-height: 44px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--ground);
    color: var(--ink);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13px;
  }
  input[type="text"]:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .btn-primary, .btn-secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0 16px;
    border-radius: 6px;
    font-size: 14px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .btn-primary {
    background: var(--accent);
    color: var(--accent-ink);
  }
  .btn-primary:hover {
    background: var(--accent-hover);
  }
  .btn-primary:active {
    opacity: 0.85;
  }
  .btn-secondary {
    background: var(--ground);
    color: var(--ink);
    border-color: var(--line);
  }
  .btn-secondary:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
  .btn-secondary:active {
    opacity: 0.8;
  }
  .btn-primary:focus-visible,
  .btn-secondary:focus-visible,
  .inline-link:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .copy-feedback {
    min-height: 20px;
    margin: 0 0 6px;
    font-size: 13px;
    color: var(--accent);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin: 4px 0 18px;
  }
  .install-notes {
    margin: 0;
    padding-top: 16px;
    border-top: 1px solid var(--line);
    font-size: 13px;
    color: var(--muted);
  }
  .install-notes p:last-child {
    margin-bottom: 0;
  }
  dl {
    margin: 0 0 18px;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 10px 16px;
    font-size: 14px;
  }
  dt {
    color: var(--muted);
    white-space: nowrap;
  }
  dd {
    margin: 0;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .hint {
    font-size: 13px;
    color: var(--muted);
  }
  .sub-links {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 18px;
    margin-top: 12px;
  }
  .inline-link {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    color: var(--accent);
    font-size: 14px;
    text-decoration: underline;
    text-underline-offset: 3px;
    cursor: pointer;
    border-radius: 4px;
  }
  .inline-link:hover {
    color: var(--accent-hover);
  }
  .inline-link:active {
    opacity: 0.75;
  }
  footer {
    margin-top: 28px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 20px;
    font-size: 13px;
    color: var(--muted);
  }
  .footer-links {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 18px;
  }
  @media (max-width: 780px) {
    .shell {
      padding: 16px 14px 36px;
    }
    .hero-text {
      padding: 0 18px 20px;
      margin-top: -28px;
    }
    main {
      grid-template-columns: 1fr;
      gap: 16px;
    }
    section {
      padding: 18px;
    }
    .copy-row .btn-primary {
      width: 100%;
    }
    .actions .btn-secondary {
      width: 100%;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    * { transition: none !important; animation: none !important; }
  }
</style>
</head>
<body>
  <div class="shell">
    <header>
      <div class="banner-wrap">
        <img src="/banner.jpg" width="1600" height="800" fetchpriority="high" alt="Pxylias vinyl sleeve banner">
      </div>
      <div class="hero-text">
        <h1>${MODULE_NAME}</h1>
        <p class="lead">${escapeHtml(MODULE_DESCRIPTION)}</p>
      </div>
    </header>

    <main>
      <section aria-labelledby="install-heading">
        <h2 id="install-heading">Install in Mochy Desktop</h2>
        <p>Open Settings, Modules, then Add modules. Paste the link below or pick the zip archive so the source lands on the Sources shelf.</p>

        <label for="module-url">Module link</label>
        <div class="copy-row">
          <input id="module-url" type="text" readonly aria-label="Module URL" value="${safeOrigin}">
          <button type="button" class="btn-primary" id="copy-url">Copy module link</button>
        </div>
        <p class="copy-feedback" id="copy-status" aria-live="polite"></p>

        <div class="actions">
          <a class="btn-secondary" href="/pxylias.zip" download="pxylias.zip">Download pxylias.zip</a>
          <a class="btn-secondary" href="/manifest.json">View manifest.json</a>
        </div>

        <div class="install-notes">
          <p>The zip package omits Android custom pages so Mochy Desktop keeps Pxylias under Sources instead of classifying it as a Look theme.</p>
          <p>Desktop playback decodes 16-bit and 24-bit FLAC streams directly and displays word-timed lyrics from Lastwave, Megalobiz, and Lyrics.ovh.</p>
        </div>
      </section>

      <section class="status-panel" aria-labelledby="status-heading">
        <h2 id="status-heading">Server status</h2>
        <dl>
          <dt>Version</dt>
          <dd>${safeVersion}</dd>
          <dt>Spotify auth</dt>
          <dd>${spotifyLabel}</dd>
          <dt>Audio backends</dt>
          <dd>${escapeHtml(backendsLabel)}</dd>
          <dt>Spatial audio</dt>
          <dd>Dolby Atmos (E-AC-3 JOC) on supported Android devices</dd>
          <dt>Lyrics</dt>
          <dd>Lastwave, Megalobiz, Lyrics.ovh</dd>
        </dl>

        ${connectAction}
        <div class="sub-links">
          <a class="inline-link" href="/auth/spotify/status">View auth JSON</a>
          <a class="inline-link" href="/health">Health check</a>
        </div>
      </section>
    </main>

    <footer>
      <span>By krokei (arma), Antigravity</span>
      <div class="footer-links">
        <a class="inline-link" href="https://jukebox.work">Powered by Jukebox</a>
        <a class="inline-link" href="https://monochrome.st">Monochrome</a>
        <a class="inline-link" href="/manifest.json">manifest.json</a>
        <a class="inline-link" href="/pxylias.zip" download="pxylias.zip">pxylias.zip</a>
      </div>
    </footer>
  </div>

  <script>
  (function () {
    var btn = document.getElementById("copy-url");
    var input = document.getElementById("module-url");
    var status = document.getElementById("copy-status");
    if (!btn || !input || !status) return;
    btn.addEventListener("click", function () {
      var val = input.value;
      function done() {
        status.textContent = "Copied module link.";
      }
      function fallback() {
        try {
          input.focus();
          input.select();
          var ok = document.execCommand && document.execCommand("copy");
          status.textContent = ok ? "Copied module link." : "Select and copy the URL above.";
        } catch (_err) {
          status.textContent = "Select and copy the URL above.";
        }
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(val).then(done, fallback);
      } else {
        fallback();
      }
    });
  })();
  </script>
</body>
</html>`;
}
