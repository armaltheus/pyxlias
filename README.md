# Pxylias

> *Spotify catalog with Hi-Res FLAC and Dolby Atmos via Spectrima and Jukebox.*

Mochy Web Module (`v1.5.0`) for Mochy Music (Android) and Mochy Desktop (`ryukeicii/Mochy-Desktop`). Defaults to Jukebox (when keyed) and Spectrima for lossless, 24-bit Hi-Res FLAC, and Dolby Atmos (`eac3-joc`) playback, decoupling Monochrome into an opt-in backend with live Cloudflare Turnstile detection.

- Main page & Desktop setup: `https://pxylias.anntuongg.workers.dev`
- Desktop package: `https://pxylias.anntuongg.workers.dev/pxylias.zip`
- Monochrome Turnstile check: `https://pxylias.anntuongg.workers.dev/status/monochrome`

## Features

- Forces `jukebox_spectrima` by default so playback never hits `conductor.monochrome.st` unless you explicitly select Monochrome.
- Supports Spotify Web API catalog (with Embed fallback for public links) plus `api.spectrima.org` and `api.jukebox.work`, with FLAC `STREAMINFO` probing and an HMAC-SHA256 signed `Range` proxy (6-hour TTL, SSRF-filtered).
- Requests Dolby Atmos (`eac3-joc`) when `atmos=auto` is enabled; skips unsupported MPEG-H 3D / AC-4 mixes and falls back to stereo FLAC.
- Detects Cloudflare Turnstile challenges (`cf-mitigated: challenge`, Turnstile HTML, and Monochrome `401`) on opt-in Monochrome calls without attempting to bypass Turnstile, returning `turnstileRequired: true` and `https://monochrome.st`.
- Fetches synced lyrics from Lastwave (`clashgram.org`), Megalobiz (LRC), and Lyrics.ovh (plain text), with YouTube title cleanup for Mochy Desktop.
- Ships `/pxylias.zip` without Android `pages` so Mochy Desktop registers Pxylias on the Sources shelf.

## Install

### Mochy Music (Android)

1. Open **Settings > Module Manager > Add > Web link**.
2. Paste `https://pxylias.anntuongg.workers.dev` (or your self-hosted URL).
3. Keep **Audio backend** on `Jukebox + Spectrima (Default)` or select `Spectrima only` / `Jukebox only`. Enable **Spatial audio > Dolby Atmos** if your device decodes E-AC-3 JOC.
4. For plain HTTP on LAN, localhost, Termux, or Tailscale, enable **Settings > Security & privacy > Allow HTTP**.

### Mochy Desktop

- **Web URL**: **Settings > Modules > Add modules**, paste `https://pxylias.anntuongg.workers.dev`, select **Add**.
- **ZIP file**: Download `/pxylias.zip` and pick it with **Choose a file**.

## Auth & Backends

- **Spectrima**: Open Conductor backend (`https://api.spectrima.org/api`) serving Hi-Res FLAC and Dolby Atmos without a session token.
- **Jukebox**: Powered by [Jukebox](https://jukebox.work). Set server-side `JUKEBOX_API_KEY` so Pxylias exchanges and caches sessions via `POST /session` (renews 30 minutes early, retries once on `401`), or paste a temporary `jukeboxSession`.
- **Spotify**: Runs automatically via Client Credentials when `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` are set. For optional personal OAuth2 linking (`AUTH_KV` or `.spotify-auth.json`), register `https://<your-host>/auth/spotify/callback` and open `/auth/spotify`.
- **Monochrome (opt-in)**: Excluded from default playback. Select `Monochrome (Opt-in)` only if you supply a manual session verified at `https://monochrome.st`. Pxylias never bypasses Turnstile or DRM.

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /`, `GET /desktop` | Green main setup page with live Turnstile check (JSON on non-HTML `Accept`) |
| `GET /manifest.json` | Mochy manifest (`jukebox_spectrima` default, `atmos`, settings, Android `pages`) |
| `GET /pxylias.zip` | Mochy Desktop ZIP (`manifest.json` without `pages`, `icon.png`, `banner.jpg`) |
| `GET /status/monochrome` | Live probe returning Cloudflare Turnstile detection status JSON |
| `GET /search`, `/album`, `/artist` | Spotify and Conductor catalog lookup |
| `GET /stream/:id`, `/audio/:token` | Match, FLAC/Atmos probe, Turnstile error reporting, and signed `Range` proxy |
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

Listens on `http://127.0.0.1:8787`. Let's Encrypt HTTPS modes are documented in [.env.example](.env.example).

### Cloudflare Workers

```powershell
bunx wrangler login
bunx wrangler secret put SPOTIFY_CLIENT_ID
bunx wrangler secret put SPOTIFY_CLIENT_SECRET
bunx wrangler secret put JUKEBOX_API_KEY
bunx wrangler secret put PROXY_SECRET
bunx wrangler deploy
```

## Development

```powershell
bun test
bun run typecheck
```
