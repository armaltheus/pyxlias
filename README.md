# Pxylias

> *Pretty sure all is from Monochrome and Spotify.*

Mochy Web Module (`v1.4.0`) for Mochy Music (Android) and Mochy Desktop (`ryukeicii/Mochy-Desktop`). Combines Spotify catalog metadata, Hi-Res FLAC and Dolby Atmos (`eac3-joc`) playback via Spectrima, Jukebox, and Monochrome, and multi-source synced lyrics on standard Web APIs (Bun or Cloudflare Workers, zero runtime dependencies).

- Live Worker: `https://pxylias.anntuongg.workers.dev`
- Desktop setup: `https://pxylias.anntuongg.workers.dev/desktop`
- Desktop package: `https://pxylias.anntuongg.workers.dev/pxylias.zip`

## Features

- Searches Spotify Web API (with Embed fallback for public links) plus Conductor v2 backends (`api.spectrima.org`, `api.jukebox.work`, `conductor.monochrome.st`), supporting `sp:<id>` and `mc:<kind>:<id>`.
- Streams lossless and 24-bit Hi-Res FLAC (probed via `STREAMINFO`) through an HMAC-SHA256 signed Range proxy (6-hour TTL, SSRF-filtered) or direct mode.
- Requests Dolby Atmos (`eac3-joc`) when `atmos=auto` is enabled in Mochy; skips unsupported MPEG-H 3D / AC-4 mixes and falls back to stereo FLAC.
- Fetches lyrics from Lastwave (`clashgram.org`, word-synced), Megalobiz (line-synced LRC), and Lyrics.ovh (plain text), with YouTube title cleanup for Mochy Desktop.
- Ships a Desktop ZIP without Android `pages` so Mochy Desktop lists Pxylias under Sources instead of Looks.

## Install

### Mochy Music (Android)

1. Open **Settings > Module Manager > Add > Web link**.
2. Paste `https://pxylias.anntuongg.workers.dev` (or your self-hosted URL).
3. Enable Pxylias, choose **Audio backend** (`auto`, `spectrima`, `jukebox`, `monochrome`) or **Spatial audio** (`off` / `auto`), and run **Test the module**.
4. For plain HTTP on LAN, localhost, Termux, or Tailscale, enable **Settings > Security & privacy > Allow HTTP**.

### Mochy Desktop

- **Web URL**: **Settings > Modules > Add modules**, paste `https://pxylias.anntuongg.workers.dev`, select **Add**.
- **ZIP file**: Download `/pxylias.zip` and pick it with **Choose a file**.
- **Browser setup**: Open `/desktop` to check live status, copy the module URL, download the ZIP, or link a Spotify account.

## Auth & Sources

- **Spectrima**: Default open Conductor backend (`https://api.spectrima.org/api`) serving Hi-Res FLAC and Dolby Atmos without a session token.
- **Jukebox**: Powered by [Jukebox](https://jukebox.work). Set server-side `JUKEBOX_API_KEY` (never exposed to clients) so Pxylias exchanges and caches sessions via `POST /session` (renews 30 minutes before expiry and retries once on `401`), or paste a temporary `jukeboxSession`.
- **Spotify**: Runs automatically via Client Credentials when `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` are set. For optional personal OAuth2 linking (`AUTH_KV` or `.spotify-auth.json`), register `https://<your-host>/auth/spotify/callback` and open `/auth/spotify`.
- **Monochrome**: Catalog endpoints on `conductor.monochrome.st` are public. Official playback routes require a `?s=...` session gated by Cloudflare Turnstile; Pxylias does not bypass Turnstile or DRM. Paste a manual session into `MONOCHROME_SESSION` (`*.monochrome.st` only) or configure `MONOCHROME_SERVERS`.

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /manifest.json` | Mochy module manifest (Android `pages`, `atmos`, `streamProvider`, settings) |
| `GET /pxylias.zip` | Mochy Desktop ZIP (`manifest.json` without `pages`, `icon.png`, `banner.jpg`) |
| `GET /desktop` | Setup page (also returned on `GET /` when `Accept: text/html`) |
| `GET /search`, `/album`, `/artist` | Spotify and Conductor catalog lookup |
| `GET /stream/:id`, `/audio/:token` | Match, FLAC/Atmos probe, and signed HTTP `Range` proxy |
| `GET /lyrics`, `/metadata` | Multi-source lyrics and merged metadata |
| `GET /auth/spotify*` | OAuth2 login, callback, status, and `POST /auth/spotify/logout` |
| `GET /icon.png`, `/banner.jpg`, `/health` | PNG icon, 2:1 banner ([DESIGN.md](DESIGN.md)), and secret-free health booleans |

## Self-Host & Deploy

### Local (Bun)

```powershell
Copy-Item .env.example .env
bun install
bun run start
```

Listens on `http://127.0.0.1:8787`. Let's Encrypt HTTPS modes (ACME v2, Certbot hot-reload, Docker + Caddy) are documented in [.env.example](.env.example).

### Cloudflare Workers

```powershell
bunx wrangler login
bunx wrangler secret put SPOTIFY_CLIENT_ID
bunx wrangler secret put SPOTIFY_CLIENT_SECRET
bunx wrangler secret put JUKEBOX_API_KEY
bunx wrangler secret put PROXY_SECRET
bun run deploy
```

`MONOCHROME_SESSION`, `JUKEBOX_SESSION`, and custom `MONOCHROME_SERVERS` are optional.

## Development

```powershell
bun test
bun run typecheck
```
