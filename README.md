# Pxylias

> *Pretty sure all is from Monochrome and Spotify.*

Mochy Web Module (`v1.3.0`) for Mochy Music (Android) and Mochy Desktop (`ryukeicii/Mochy-Desktop`). Combines Spotify catalog metadata, Monochrome lossless and Hi-Res FLAC playback, and multi-source synced lyrics on standard Web APIs (Bun or Cloudflare Workers, zero runtime dependencies).

- Live Worker: `https://pxylias.anntuongg.workers.dev`
- Desktop setup: `https://pxylias.anntuongg.workers.dev/desktop`
- Desktop package: `https://pxylias.anntuongg.workers.dev/pxylias.zip`

## Features

- Searches Spotify Web API (with Embed fallback for public links) and Monochrome, supporting `sp:<id>` and `mc:<kind>:<id>` tracks, albums, and artists.
- Matches Spotify tracks to Monochrome by ISRC, title/artist similarity, and duration, probes FLAC `STREAMINFO`, and streams through an HMAC-SHA256 signed Range proxy (6-hour TTL, SSRF-filtered) or direct mode.
- Fetches lyrics from three public providers not bundled in Mochy: Lastwave (`clashgram.org`, word-synced), Megalobiz (line-synced LRC), and Lyrics.ovh (plain text), with YouTube title cleanup for Mochy Desktop.
- Ships a Desktop ZIP without Android `pages` so Mochy Desktop lists Pxylias under Sources instead of Looks.

## Install

### Mochy Music (Android)

1. Open **Settings > Module Manager > Add > Web link**.
2. Paste `https://pxylias.anntuongg.workers.dev` (or your self-hosted URL).
3. Enable Pxylias, configure settings if needed, and run **Test the module**.
4. For plain HTTP on LAN, localhost, Termux, or Tailscale, enable **Settings > Security & privacy > Allow HTTP**.

### Mochy Desktop

- **Web URL**: **Settings > Modules > Add modules**, paste `https://pxylias.anntuongg.workers.dev`, select **Add**.
- **ZIP file**: Download `/pxylias.zip` and pick it with **Choose a file**.
- **Browser setup**: Open `/desktop` to check live status, copy the module URL, download the ZIP, or link a Spotify account.

## Auth & Sources

- **Spotify**: Runs automatically via Client Credentials when `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` are set (auto-cached, re-authenticated on `401`). For optional personal OAuth2 linking with auto-refresh (`AUTH_KV` or `.spotify-auth.json`), register `https://<your-host>/auth/spotify/callback` and open `/auth/spotify`.
- **Monochrome**: Catalog endpoints on `conductor.monochrome.st` are public. Official playback routes require a `?s=...` session gated by Cloudflare Turnstile; Pxylias does not bypass Turnstile or DRM. Paste a manual session from `https://monochrome.st` into `MONOCHROME_SESSION` / module settings, or set `MONOCHROME_SERVERS` to a self-hosted server (`MONOCHROME_SESSION` is only sent to `*.monochrome.st`).

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /manifest.json` | Mochy module manifest (includes Android `pages` and settings) |
| `GET /pxylias.zip` | Mochy Desktop ZIP (`manifest.json` without `pages`, `icon.png`, `banner.jpg`) |
| `GET /desktop` | Setup page (also returned on `GET /` when `Accept: text/html`) |
| `GET /search`, `/album`, `/artist` | Spotify and Monochrome catalog lookup |
| `GET /stream/:id`, `/audio/:token` | Track matching, FLAC probe, and signed HTTP `Range` proxy |
| `GET /lyrics`, `/metadata` | Multi-source lyrics (`lastwave`, `megalobiz`, `lyricsovh`) and merged metadata |
| `GET /auth/spotify*` | OAuth2 login, callback, status, and `POST /auth/spotify/logout` |
| `GET /icon.png`, `/banner.jpg`, `/health` | Generated PNG icon, 2:1 banner ([DESIGN.md](DESIGN.md)), and secret-free health booleans |

## Self-Host & Deploy

### Local (Bun)

```powershell
Copy-Item .env.example .env
bun install
bun run start
```

Listens on `http://127.0.0.1:8787` by default (`/manifest.json`, `/desktop`, `/health`).

### HTTPS with Let's Encrypt

Configure one of the three modes documented in [.env.example](.env.example):

1. **Built-in ACME v2**: Set `ACME_DOMAINS` and `ACME_EMAIL` (ports `80`/`443` open). Auto-issues, renews (`<= 30` days), and hot-reloads TLS without restarting.
2. **Certbot / manual certs**: Set `TLS_CERT_PATH` and `TLS_KEY_PATH` (optional `ACME_WEBROOT`). Hot-reloads on mtime change or `SIGHUP`.
3. **Docker Compose + Caddy**: Set `DOMAIN=music.example.com` and run `docker compose up -d --build`.

### Cloudflare Workers

```powershell
bunx wrangler login
bunx wrangler secret put SPOTIFY_CLIENT_ID
bunx wrangler secret put SPOTIFY_CLIENT_SECRET
bunx wrangler secret put MONOCHROME_SESSION
bunx wrangler secret put PROXY_SECRET
bun run deploy
```

Add custom Monochrome servers in `wrangler.toml` under `[vars]` (`MONOCHROME_SERVERS`).

## Development

```powershell
bun test
bun run typecheck
```
