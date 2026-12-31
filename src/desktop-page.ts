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
  if (!status.configured) return "Not configured (using Spectrima/Jukebox search)";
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
  const defaultBackends = params.jukeboxConfigured
    ? "Jukebox (key configured) + Spectrima"
    : "Spectrima (open) + Jukebox (optional key)";
  const monoNote = params.monochromeSessionConfigured
    ? "Opt-in only (server session stored)"
    : "Opt-in only (no server session)";
  const connectAction = params.authStatus.configured
    ? `<a class="btn-secondary" href="/auth/spotify">Connect Spotify account</a>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${MODULE_NAME}: Spotify, Hi-Res FLAC &amp; Dolby Atmos</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  :root {
    --ground: #0E1914;
    --panel: #15241D;
    --well: #0A130F;
    --line: #284236;
    --border-ui: #4E7A65;
    --ink: #EEF3EF;
    --muted: #B3C9BC;
    --accent: #34D37B;
    --accent-hover: #4BE08E;
    --accent-ink: #08170F;
    --link: #5CE59A;
    --link-hover: #83EBB1;
    --warn-bg: #241D14;
    --warn-border: #A17740;
    --warn-ink: #F5B971;
  }
  html {
    scroll-behavior: smooth;
  }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--ground);
    color: var(--ink);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 16px;
    line-height: 1.5;
    overflow-x: hidden;
  }
  a[href],
  button:not(:disabled),
  summary,
  select,
  label[for] {
    cursor: pointer;
  }
  button:disabled,
  [aria-disabled="true"] {
    cursor: not-allowed;
    opacity: 0.6;
  }
  a:focus-visible,
  button:focus-visible,
  input:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: 2px;
  }
  .shell {
    max-width: 1120px;
    margin: 0 auto;
    padding: 0 28px 48px;
  }
  header {
    border-bottom: 1px solid var(--line);
    padding: 12px 0;
    margin-bottom: 32px;
  }
  nav {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px 24px;
    flex-wrap: wrap;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    color: var(--ink);
    text-decoration: none;
    font-weight: 600;
    font-size: 16px;
    letter-spacing: -0.01em;
  }
  .brand-version {
    color: var(--muted);
    font-weight: 400;
    font-size: 14px;
  }
  .nav-links {
    display: flex;
    align-items: center;
    gap: 4px 18px;
    flex-wrap: wrap;
  }
  .nav-link {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    padding: 0 4px;
    color: var(--muted);
    text-decoration: none;
    font-size: 14px;
    font-weight: 500;
  }
  .nav-link:hover {
    color: var(--link);
  }
  .nav-link:active {
    color: var(--ink);
  }
  .hero {
    display: grid;
    grid-template-columns: minmax(0, 1.32fr) minmax(0, 1fr);
    gap: 32px;
    align-items: center;
    margin-bottom: 44px;
  }
  .hero-copy {
    min-width: 0;
  }
  h1 {
    margin: 0;
    font-size: clamp(32px, 4.5vw, 44px);
    font-weight: 700;
    line-height: 1.1;
    letter-spacing: -0.025em;
    color: var(--ink);
  }
  .lead {
    margin: 12px 0 24px;
    font-size: 16px;
    color: var(--muted);
    max-width: 52ch;
  }
  label {
    display: block;
    font-size: 14px;
    font-weight: 600;
    color: var(--ink);
    margin-bottom: 8px;
  }
  .copy-row {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
  }
  input[type="url"] {
    flex: 1 1 230px;
    min-width: 0;
    min-height: 44px;
    padding: 0 12px;
    border: 1px solid var(--border-ui);
    border-radius: 6px;
    background: var(--well);
    color: var(--ink);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 16px;
  }
  .btn-primary,
  .btn-secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    min-height: 44px;
    padding: 0 16px;
    border-radius: 6px;
    font-family: inherit;
    font-size: 15px;
    font-weight: 600;
    text-decoration: none;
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
    background: #28B868;
  }
  .btn-secondary {
    background: var(--panel);
    color: var(--ink);
    border-color: var(--border-ui);
    padding: 0 14px;
    font-size: 14px;
  }
  .btn-secondary:hover {
    border-color: var(--link);
    color: var(--link);
  }
  .btn-secondary:active {
    background: #1C3027;
  }
  .verify-panel[data-state="turnstile_required"] .btn-warn {
    background: var(--warn-ink);
    color: var(--warn-bg);
    border-color: transparent;
  }
  .verify-panel[data-state="turnstile_required"] .btn-warn:hover {
    background: #F8C98F;
    color: var(--warn-bg);
  }
  .verify-panel[data-state="turnstile_required"] .btn-warn:active {
    background: #E2A257;
    color: var(--warn-bg);
  }
  .copy-feedback {
    min-height: 22px;
    margin: 8px 0 12px;
    font-size: 14px;
    color: var(--link);
  }
  .action-row {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .hero-art {
    margin: 0;
    border-radius: 10px;
    overflow: hidden;
    border: 1px solid var(--line);
    background: var(--well);
    aspect-ratio: 2 / 1;
  }
  .hero-art img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  h2 {
    margin: 0 0 12px;
    font-size: clamp(20px, 2.4vw, 24px);
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--ink);
  }
  h3 {
    margin: 0 0 8px;
    font-size: 17px;
    font-weight: 600;
    color: var(--ink);
  }
  p {
    margin: 0 0 12px;
    font-size: 15px;
    color: var(--muted);
  }
  .spec-strip {
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    padding: 28px 0;
    margin-bottom: 40px;
  }
  .spec-list {
    margin: 16px 0 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px 36px;
  }
  .spec-item {
    min-width: 0;
    padding-top: 12px;
    border-top: 1px solid var(--line);
  }
  .spec-item dt {
    font-size: 13px;
    font-weight: 600;
    color: var(--link);
    margin-bottom: 4px;
  }
  .spec-item dd {
    margin: 0;
    font-size: 15px;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .inline-link {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    color: var(--link);
    font-size: 14px;
    font-weight: 500;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .inline-link:hover {
    color: var(--link-hover);
  }
  .inline-link:active {
    color: var(--ink);
  }
  .verify-panel {
    background: var(--panel);
    border: 1px solid var(--border-ui);
    border-radius: 10px;
    padding: 24px;
    margin-bottom: 44px;
  }
  .verify-panel[data-state="turnstile_required"] {
    background: var(--warn-bg);
    border-color: var(--warn-border);
  }
  .verify-panel[data-state="unreachable"] {
    border-color: var(--warn-border);
  }
  .verify-state-label {
    margin: 0 0 6px;
    font-size: 14px;
    font-weight: 600;
    color: var(--muted);
  }
  .verify-panel[data-state="turnstile_required"] .verify-state-label {
    color: var(--warn-ink);
  }
  .verify-panel[data-state="session_active"] .verify-state-label {
    color: var(--link);
  }
  .verify-panel[data-state="unreachable"] .verify-state-label {
    color: var(--warn-ink);
  }
  .verify-detail {
    margin: 0 0 18px;
    font-size: 15px;
    color: var(--ink);
  }
  .verify-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .verify-frame-wrap {
    margin-top: 20px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
  }
  .verify-panel[data-state="turnstile_required"] .verify-frame-wrap {
    border-top-color: var(--warn-border);
  }
  .verify-frame-wrap[hidden] {
    display: none;
  }
  .verify-frame-note {
    margin: 0 0 12px;
    font-size: 14px;
    color: var(--muted);
  }
  .verify-frame {
    display: block;
    width: 100%;
    height: 520px;
    border: 1px solid var(--border-ui);
    border-radius: 6px;
    background: var(--well);
  }
  .install-split {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 28px 40px;
    padding-bottom: 36px;
  }
  .install-col {
    min-width: 0;
  }
  .install-col p:last-child {
    margin-bottom: 0;
  }
  footer {
    border-top: 1px solid var(--line);
    padding-top: 18px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 20px;
    font-size: 14px;
    color: var(--muted);
  }
  .footer-links {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 18px;
  }
  @media (max-width: 959px) {
    .shell {
      padding: 0 22px 40px;
    }
    .hero {
      grid-template-columns: 1fr;
      gap: 24px;
      margin-bottom: 36px;
    }
    .hero-art {
      max-width: 680px;
    }
    .spec-list {
      gap: 18px 24px;
    }
  }
  @media (max-width: 639px) {
    .shell {
      padding: 0 16px 32px;
    }
    header {
      margin-bottom: 24px;
    }
    .spec-strip {
      padding: 22px 0;
      margin-bottom: 32px;
    }
    .spec-list,
    .install-split {
      grid-template-columns: 1fr;
      gap: 18px;
    }
    .verify-panel {
      padding: 18px;
      margin-bottom: 32px;
    }
    .copy-row .btn-primary,
    .action-row .btn-primary,
    .action-row .btn-secondary,
    .verify-actions .btn-primary,
    .verify-actions .btn-secondary {
      width: 100%;
    }
    .verify-frame {
      height: 440px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    html { scroll-behavior: auto; }
    * { transition: none !important; animation: none !important; }
  }
</style>
</head>
<body>
  <div class="shell">
    <header>
      <nav aria-label="Primary">
        <a class="brand" href="#install">
          <span>${MODULE_NAME}</span>
          <span class="brand-version">v${safeVersion}</span>
        </a>
        <div class="nav-links">
          <a class="nav-link" href="#install">Install</a>
          <a class="nav-link" href="#backends">Backends</a>
          <a class="nav-link" href="#turnstile-check">Turnstile Check</a>
          <a class="nav-link" href="https://github.com/armaltheus/pyxlias">GitHub</a>
        </div>
      </nav>
    </header>

    <main>
      <section class="hero" id="install" aria-labelledby="hero-heading">
        <div class="hero-copy">
          <h1 id="hero-heading">${MODULE_NAME}</h1>
          <p class="lead">${escapeHtml(MODULE_DESCRIPTION)}</p>

          <label for="module-url">Module link</label>
          <div class="copy-row">
            <input id="module-url" type="url" readonly autocomplete="off" aria-label="Module URL" value="${safeOrigin}">
            <button type="button" class="btn-primary" id="copy-url">Copy module link</button>
          </div>
          <p class="copy-feedback" id="copy-status" aria-live="polite"></p>

          <div class="action-row">
            <a class="btn-secondary" href="/pxylias.zip" download="pxylias.zip">Download pxylias.zip</a>
            ${connectAction}
            <a class="btn-secondary" href="/manifest.json">View manifest.json</a>
          </div>
        </div>

        <figure class="hero-art">
          <img src="/banner.jpg" width="1600" height="800" fetchpriority="high" alt="Pxylias vinyl sleeve banner">
        </figure>
      </section>

      <section class="spec-strip" id="backends" aria-labelledby="backends-heading">
        <h2 id="backends-heading">Live routing</h2>
        <p>Default playback routes to Jukebox and Spectrima without calling Monochrome. Monochrome stays opt-in inside module settings.</p>
        <dl class="spec-list">
          <div class="spec-item">
            <dt>Audio default</dt>
            <dd>${escapeHtml(defaultBackends)}</dd>
          </div>
          <div class="spec-item">
            <dt>Spatial audio</dt>
            <dd>Dolby Atmos (E-AC-3 JOC) on supported Android devices, fallback to FLAC</dd>
          </div>
          <div class="spec-item">
            <dt>Spotify catalog</dt>
            <dd>${spotifyLabel}<br><a class="inline-link" href="/auth/spotify/status">View auth JSON</a></dd>
          </div>
          <div class="spec-item">
            <dt>Lyrics</dt>
            <dd>Lastwave (word-synced), Megalobiz (LRC), Lyrics.ovh (plain text)</dd>
          </div>
          <div class="spec-item">
            <dt>Rotation &amp; Cron</dt>
            <dd>Health-aware failover with 20m Workers Cron refresh for Spotify and Jukebox<br><a class="inline-link" href="/health">Health JSON</a></dd>
          </div>
        </dl>
      </section>

      <section class="verify-panel" id="turnstile-check" data-state="loading" aria-labelledby="turnstile-heading">
        <h2 id="turnstile-heading">Monochrome Cloudflare Turnstile check</h2>
        <p>Monochrome is decoupled from default playback because official Monochrome streams require Cloudflare Turnstile human verification. Status: ${escapeHtml(monoNote)}.</p>
        <div aria-live="polite">
          <p class="verify-state-label" id="turnstile-label">Checking Monochrome</p>
          <p class="verify-detail" id="turnstile-detail">Checking conductor.monochrome.st for Cloudflare Turnstile...</p>
        </div>
        <div class="verify-actions">
          <a class="btn-secondary btn-warn" href="https://monochrome.st" target="_blank" rel="noopener noreferrer">Verify on monochrome.st</a>
          <button type="button" class="btn-secondary" id="toggle-verify-frame" aria-expanded="false" aria-controls="verify-frame-wrap">Open verification box here</button>
          <button type="button" class="btn-secondary" id="recheck-monochrome">Re-check status</button>
        </div>
        <div class="verify-frame-wrap" id="verify-frame-wrap" hidden>
          <p class="verify-frame-note">Complete Cloudflare verification below if your browser allows third-party cookies. If Cloudflare holds or blocks the check inside a frame, open Verify on monochrome.st in a full browser tab.</p>
          <iframe id="monochrome-frame" class="verify-frame" title="Monochrome human verification" width="100%" height="520" loading="lazy" referrerpolicy="no-referrer"></iframe>
        </div>
      </section>

      <section class="install-split" aria-labelledby="platforms-heading">
        <h2 id="platforms-heading" style="grid-column: 1 / -1; margin-bottom: -10px;">Platform setup</h2>
        <div class="install-col">
          <h3>Mochy Music (Android)</h3>
          <p>Open Settings, Module Manager, Add, then Web link, and paste the module URL above.</p>
          <p>Keep Audio backend on Jukebox + Spectrima (or pick Spectrima only). Enable Dolby Atmos under Spatial audio if your device decodes E-AC-3 JOC.</p>
        </div>
        <div class="install-col">
          <h3>Mochy Desktop</h3>
          <p>Open Settings, Modules, then Add modules, and paste the module URL or select pxylias.zip.</p>
          <p>The zip archive omits Android pages so Mochy Desktop places Pxylias on the Sources shelf instead of classifying it as a Look theme.</p>
        </div>
      </section>
    </main>

    <footer>
      <span>By krokei (arma), Antigravity</span>
      <div class="footer-links">
        <a class="inline-link" href="https://jukebox.work">Powered by Jukebox</a>
        <a class="inline-link" href="https://spectrima.org">Spectrima</a>
        <a class="inline-link" href="https://github.com/armaltheus/pyxlias">GitHub</a>
        <a class="inline-link" href="/manifest.json">manifest.json</a>
        <a class="inline-link" href="/health">Health</a>
        <a class="inline-link" href="/pxylias.zip" download="pxylias.zip">pxylias.zip</a>
      </div>
    </footer>
  </div>

  <script>
  (function () {
    var copyBtn = document.getElementById("copy-url");
    var urlInput = document.getElementById("module-url");
    var copyStatus = document.getElementById("copy-status");
    if (copyBtn && urlInput && copyStatus) {
      copyBtn.addEventListener("click", function () {
        var val = urlInput.value;
        function ok() { copyStatus.textContent = "Copied module link."; }
        function fallback() {
          try {
            urlInput.focus();
            urlInput.select();
            var copied = document.execCommand && document.execCommand("copy");
            copyStatus.textContent = copied ? "Copied module link." : "Select and copy the URL above.";
          } catch (_err) {
            copyStatus.textContent = "Select and copy the URL above.";
          }
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(val).then(ok, fallback);
        } else {
          fallback();
        }
      });
    }

    var panel = document.getElementById("turnstile-check");
    var labelEl = document.getElementById("turnstile-label");
    var detailEl = document.getElementById("turnstile-detail");
    var recheckBtn = document.getElementById("recheck-monochrome");
    var toggleBtn = document.getElementById("toggle-verify-frame");
    var frameWrap = document.getElementById("verify-frame-wrap");
    var frame = document.getElementById("monochrome-frame");

    function checkMonochrome() {
      if (!panel || !labelEl || !detailEl) return;
      panel.setAttribute("data-state", "loading");
      labelEl.textContent = "Checking Monochrome";
      detailEl.textContent = "Checking conductor.monochrome.st for Cloudflare Turnstile...";
      if (recheckBtn) recheckBtn.disabled = true;

      fetch("/status/monochrome", { headers: { Accept: "application/json" } })
        .then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.json();
        })
        .then(function (data) {
          var state = data && data.state ? String(data.state) : "unreachable";
          panel.setAttribute("data-state", state);
          if (state === "turnstile_required" || (data && data.turnstileRequired)) {
            panel.setAttribute("data-state", "turnstile_required");
            labelEl.textContent = "Cloudflare Turnstile verification required";
            var extra = data && data.httpStatus ? " (HTTP " + data.httpStatus + ", " + (data.reason || "challenge") + ")" : "";
            detailEl.textContent = (data.message || "Monochrome requires human verification on monochrome.st.") + extra;
          } else if (state === "session_active") {
            labelEl.textContent = "Monochrome session accepted";
            detailEl.textContent = data.message || "Current Monochrome session responded without a Turnstile challenge.";
          } else if (state === "rate_limited") {
            panel.setAttribute("data-state", "unreachable");
            labelEl.textContent = "Monochrome rate limited";
            detailEl.textContent = data.message || "Monochrome returned HTTP 429. Retry shortly.";
          } else {
            panel.setAttribute("data-state", "unreachable");
            labelEl.textContent = "Check unavailable";
            detailEl.textContent = (data && data.message) || "Could not verify Monochrome status right now.";
          }
        })
        .catch(function (err) {
          panel.setAttribute("data-state", "unreachable");
          labelEl.textContent = "Check failed";
          detailEl.textContent = "Could not reach /status/monochrome (" + (err && err.message ? err.message : "network error") + "). Use Re-check status to try again.";
        })
        .then(function () {
          if (recheckBtn) recheckBtn.disabled = false;
        });
    }

    function setFrameOpen(open) {
      if (!toggleBtn || !frameWrap || !frame) return;
      toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
      toggleBtn.textContent = open ? "Hide verification box" : "Open verification box here";
      if (open) {
        frameWrap.hidden = false;
        frame.src = "https://monochrome.st";
      } else {
        frameWrap.hidden = true;
        frame.src = "about:blank";
      }
    }

    if (recheckBtn) {
      recheckBtn.addEventListener("click", checkMonochrome);
    }
    if (toggleBtn && frameWrap) {
      toggleBtn.addEventListener("click", function () {
        setFrameOpen(frameWrap.hidden);
      });
      document.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && !frameWrap.hidden) {
          setFrameOpen(false);
          toggleBtn.focus();
        }
      });
    }

    checkMonochrome();
  })();
  </script>
</body>
</html>`;
}
