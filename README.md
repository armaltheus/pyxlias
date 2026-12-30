# Pxylias: Mochy Music & Mochy Desktop Web Module

> *Pretty sure all is from Monochrome and Spotify.*

Pxylias is a Web Module (`#modules-web`) for Mochy Music (Android) and Mochy Desktop (`ryukeicii/Mochy-Desktop`). It pairs Spotify catalog metadata with lossless and Hi-Res FLAC streaming from Monochrome, plus synced lyrics from three public providers. The same codebase runs locally on Bun (PC, VPS, or Termux) and deploys to Cloudflare Workers.

- Live instance: `https://pxylias.anntuongg.workers.dev`
- Desktop setup page: `https://pxylias.anntuongg.workers.dev/desktop`
- Desktop archive: `https://pxylias.anntuongg.workers.dev/pxylias.zip`
- Source repository: `https://github.com/armaltheus/pyxlias`

## Architecture & Endpoints

The core uses standard Web APIs (`Request`, `Response`, `fetch`, `crypto.subtle`) with zero external runtime dependencies.

- `GET /manifest.json`: Mochy module manifest without PWA keys, including module settings and Android `pages`.
- `GET /pxylias.zip`: Stored ZIP package for Mochy Desktop (`manifest.json`, `icon.png`, `banner.jpg`). The packaged manifest omits `pages` so Mochy Desktop places Pxylias on the Sources shelf instead of treating it as a Look theme.
- `GET /desktop` (or `GET /` with `Accept: text/html`): Setup page showing live Spotify and Monochrome status, a copyable module URL, the `pxylias.zip` download, and a link to connect Spotify. Non-HTML clients calling `GET /` still receive JSON.
- `GET /icon.png`: 128x128 PNG icon generated directly in TypeScript.
- `GET /banner.jpg`: 1600x800 (2:1) banner for the module header and Module Store, documented in [DESIGN.md](DESIGN.md).
- `GET /search`: Searches Spotify Web API when credentials are present, resolves public `open.spotify.com` links via Embed without credentials, or searches Monochrome directly as fallback.
- `GET /album?id=...` and `GET /artist?id=...`: Accepts both `sp:<id>` and `mc:<kind>:<id>` identifiers.
- `GET /stream/:id`: Matches a Spotify track to Monochrome (prioritizing ISRC, title/artist similarity, and duration difference within 5 seconds), probes FLAC `STREAMINFO`, and returns an HMAC-SHA256 signed proxy URL (or a direct upstream URL when `streamMode=direct` and the host is listed in `domains`).
- `GET /lyrics`: Queries three public lyrics sources that Mochy does not bundle: Lastwave Lyrics (`clashgram.org`, word-synced via ISRC, title, and artist), Megalobiz Public API (line-synced LRC fallback), and Lyrics.ovh (plain-text fallback). Selectable via the `lyricsSource` setting (`auto`, `lastwave`, `megalobiz`, `lyricsovh`).
- `GET /metadata`: Merges album details, release date, genres, label, description, and artwork from Spotify and Monochrome.
- `GET/HEAD /audio/:token`: Streaming proxy with HTTP `Range` support (`200`/`206`, `Accept-Ranges: bytes`, 6-hour token TTL) and SSRF/internal-redirect filtering.
- `GET /health`: Reports configuration booleans without exposing secret values.

## Notes on Spotify & Monochrome

1. **Spotify auto-auth (two modes)**
   - **Default (automatic Client Credentials)**: Set `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` from the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard). Pxylias fetches and caches app tokens automatically and re-authenticates on `401`. Without credentials, public `open.spotify.com/...` URLs still resolve through Spotify Embed and text searches fall back to Monochrome.
   - **Optional personal account linking (OAuth2 with refresh)**: Add `https://<your-host>/auth/spotify/callback` as a Redirect URI in the Spotify Developer Dashboard, then open `https://<your-host>/auth/spotify`. Tokens persist in Cloudflare KV (`AUTH_KV`) or local `.spotify-auth.json` and refresh before expiry, falling back to Client Credentials if refresh fails. Check status at `/auth/spotify/status` or unlink with `POST /auth/spotify/logout`.

2. **Monochrome playback sessions**
   - Catalog routes on `https://conductor.monochrome.st` (`/catalog/search/tracks`, `/catalog/releases/{id}`, `/catalog/artists/{id}`) work publicly.
   - Official playback routes (`/v2/play/{id}`, `/listen/{id}`) require a `?s=...` session gated by Monochrome's Cloudflare Turnstile check. Pxylias does not solve or bypass Turnstile or DRM.
   - You can supply playback access in two ways:
     - Paste a `?s=...` session copied manually from your browser at `https://monochrome.st` into `MONOCHROME_SESSION` or the **Monochrome session (optional)** module setting in Mochy.
     - Point `MONOCHROME_SERVERS` or **Custom Monochrome server** to a self-hosted or open Monochrome, Streamer, Relay, or HiFi server. Pxylias sends `MONOCHROME_SESSION` only to `*.monochrome.st` and never forwards it to third-party hosts.

## Install in Mochy Music (Android)

1. Open Mochy Music and go to **Settings > Module Manager > Add > Web link**.
2. Paste the server URL, for example `https://pxylias.anntuongg.workers.dev` or `http://<lan-ip>:8787`.
3. Enable Pxylias and adjust settings as needed: **Audio quality**, **Catalog source**, **Spotify market**, **Stream delivery**, **Lyrics source**, **Custom Monochrome server**, and **Monochrome session (optional)**.
4. Tap **Test the module** to run the Search, Stream, and Decode checks.

If you host over plain HTTP on localhost, LAN, Termux, or Tailscale, enable **Settings > Security & privacy > Allow HTTP** in Mochy Music.

## Install in Mochy Desktop

Mochy Desktop (`ryukeicii/Mochy-Desktop`, native Rust app for Windows, macOS, and Linux) supports Pxylias in two ways:

1. **Web URL**: Open **Settings > Modules > Add modules**, paste `https://pxylias.anntuongg.workers.dev`, and select **Add**.
2. **ZIP package**: Download `https://pxylias.anntuongg.workers.dev/pxylias.zip` and pick it with **Choose a file**. Because the ZIP manifest omits `pages`, Mochy Desktop registers Pxylias under **Sources** rather than **Looks**.
3. **Browser setup & Spotify linking**: Open `/desktop` (or open the server URL directly in a browser) to check live status, copy the module URL, download `pxylias.zip`, or open `/auth/spotify`.

Desktop compatibility details: `/lyrics` strips YouTube Music video suffixes (`- Topic`, `VEVO`, `Official Music Video`, Japanese `「...」` brackets) and appends word-end `<mm:ss.xx>` timestamps for Mochy Desktop's enhanced LRC parser; Hi-Res candidate lookups run in parallel inside a `7.5s` deadline to stay below Desktop's `10s` request timeout; signed `/audio/:token` URLs carry a `6`-hour TTL for pause and resume.

## Run Locally with Bun

```powershell
Copy-Item .env.example .env
# Fill in SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, PROXY_SECRET (and optional MONOCHROME_SERVERS / MONOCHROME_SESSION)
bun install
bun run start
```

By default the server listens on `http://127.0.0.1:8787`:
- Manifest: `http://127.0.0.1:8787/manifest.json`
- Setup page: `http://127.0.0.1:8787/desktop`
- Health check: `http://127.0.0.1:8787/health`

## Self-Host HTTPS with Let's Encrypt

Mochy Music prefers HTTPS unless **Allow HTTP** is turned on for local networks. When self-hosting with Bun, pick one of three options.

### Mode 1: Built-in ACME v2 in Bun (no Certbot or Caddy)

Point your domain's DNS to the server, open ports `80` and `443`, and add these variables to `.env`:

```env
ACME_DOMAINS=music.example.com
ACME_EMAIL=you@example.com
# Test against Let's Encrypt staging first to avoid rate limits
ACME_STAGING=true
ACME_CERT_DIR=./certs
ACME_RENEW_DAYS=30
ACME_HTTP_PORT=80
HTTPS_PORT=443
```

Run `bun run start`. The server serves the HTTP-01 challenge on port `80`, requests an ECDSA P-256 certificate from Let's Encrypt, writes `fullchain.pem`, `privkey.pem`, and `account.key` into `./certs/<domain>/`, redirects HTTP to HTTPS (`301`), renews certificates with `<= 30` days left, and hot-reloads TLS without restarting. Once staging succeeds, set `ACME_STAGING=false`, delete `./certs/<domain>/`, and start the server again.

### Mode 2: Existing Certbot certificates (with hot-reload)

```env
TLS_CERT_PATH=/etc/letsencrypt/live/music.example.com/fullchain.pem
TLS_KEY_PATH=/etc/letsencrypt/live/music.example.com/privkey.pem
HTTPS_PORT=443
# Optional: serve HTTP-01 challenges for `certbot certonly --webroot`
# ACME_WEBROOT=/var/www/certbot
# ACME_HTTP_PORT=80
```

The server checks certificate mtimes hourly (and handles `SIGHUP` on Linux and macOS) to hot-reload renewed certificates from Certbot.

### Mode 3: Docker Compose + Caddy

```env
DOMAIN=music.example.com
```

```powershell
docker compose up -d --build
```

Caddy issues and renews Let's Encrypt certificates on ports `80` and `443` and reverse-proxies traffic to `app:8787`.

## Deploy to Cloudflare Workers

```powershell
bunx wrangler login
bunx wrangler secret put SPOTIFY_CLIENT_ID
bunx wrangler secret put SPOTIFY_CLIENT_SECRET
bunx wrangler secret put MONOCHROME_SESSION
bunx wrangler secret put PROXY_SECRET
bun run deploy
```

To expose custom Monochrome servers in `manifest.json` (`domains`), configure `MONOCHROME_SERVERS` in `wrangler.toml`:

```toml
[vars]
MONOCHROME_SERVERS = "conductor|https://conductor.example, hifi|https://hifi.example"
```

## Testing

```powershell
bun test
bun run typecheck
```
