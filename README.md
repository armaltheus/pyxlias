# Pxylias

> *Spotify catalog with Hi-Res FLAC and Dolby Atmos via Spectrima and Jukebox.*

Mochy Web Module (`v1.7.0`) for Mochy Music (Android) and Mochy Desktop (`ryukeicii/Mochy-Desktop`). Defaults to Jukebox (when keyed), Spectrima, and cached live HiFi peers with health-aware rotation, self-healing audio proxying, circuit-breaker cooldowns, and Cloudflare Workers Cron (`*/20 * * * *`) session maintenance.

- Main page & Desktop setup: `https://pxylias.anntuongg.workers.dev`
- Desktop package: `https://pxylias.anntuongg.workers.dev/pxylias.zip`
- Health & backend status: `https://pxylias.anntuongg.workers.dev/health`
- Monochrome Turnstile check: `https://pxylias.anntuongg.workers.dev/status/monochrome`

## Features

- Forces `jukebox_spectrima` by default so playback never calls `conductor.monochrome.st` unless you select `rotate_all` (with a Monochrome session) or `monochrome`.
- Rotates healthy backends with round-robin balancing by latency bucket, `429` `Retry-After` cooldowns, exponential backoff on `5xx`, and `5`-minute Turnstile skips (never penalizing `404`), while tracking per-backend success and failure counts.
- Self-heals `/audio/:token` playback by synthesizing `Content-Length` on `206` responses, retrying transient `5xx` drops, re-opening fresh streams on `410`/`403`/`404`/`5xx` via `failed={rid}` or alternate backends, and caching healed URLs across Range chunks in memory and `AUTH_KV`.
- Shares Spotify `429` cooldown state across Workers isolates in `AUTH_KV` and applies multi-pass fallback queries on `/search` so strict Conductor search does not trigger empty-result misses.
- Runs Workers Cron every 20 minutes to proactively refresh Spotify OAuth, renew Jukebox sessions (single session per key, 30m early), sync the live HiFi uptime pool (clearing stale dead peers), and record backend health in `AUTH_KV`.
- Streams lossless, 24-bit Hi-Res FLAC (`STREAMINFO`-probed), and Dolby Atmos (`eac3-joc`) with MPEG-H 3D / AC-4 fallback to stereo FLAC, plus an HMAC-SHA256 signed `Range` proxy (6-hour TTL).
- Fetches synced lyrics from Lastwave (`clashgram.org`), Megalobiz (LRC), and Lyrics.ovh (plain text), with YouTube title cleanup for Mochy Desktop.

## Install

### Mochy Music (Android)

1. Open **Settings > Module Manager > Add > Web link**.
2. Paste `https://pxylias.anntuongg.workers.dev` (or your self-hosted URL).
3. Keep **Audio backend** on `Jukebox + Spectrima (Default)`, or pick `Rotate all healthy backends`, `Spectrima only`, `Jukebox only`, or `Monochrome (Opt-in)`. Enable **Spatial audio > Dolby Atmos** if your device decodes E-AC-3 JOC.
4. For plain HTTP on LAN, localhost, Termux, or Tailscale, enable **Settings > Security & privacy > Allow HTTP**.

### Mochy Desktop

- **Web URL**: **Settings > Modules > Add modules**, paste `https://pxylias.anntuongg.workers.dev`, select **Add**.
- **ZIP file**: Download `/pxylias.zip` (omits Android `pages` so it stays on the Sources shelf) and pick it with **Choose a file**.

## Auth & Backends

- **Spectrima**: Open Conductor backend (`https://api.spectrima.org/api`) serving Hi-Res FLAC and Dolby Atmos without a session token.
- **Jukebox**: Powered by [Jukebox](https://jukebox.work). Set server-side `JUKEBOX_API_KEY` for automatic `POST /session` renewal in `AUTH_KV`, or pass a temporary `jukeboxSession`.
- **Spotify**: Uses Client Credentials automatically or optional OAuth2 with `AUTH_KV` / `.spotify-auth.json` persistence and Cron pre-refresh.
- **Monochrome (opt-in)**: Excluded from default playback. Turnstile human verification cannot be auto-solved; expired sessions are detected proactively and routed around when other healthy backends are available.

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /`, `GET /desktop` | Green main setup page with live Turnstile check (JSON on non-HTML `Accept`) |
| `GET /manifest.json` | Mochy manifest (`jukebox_spectrima` default, `rotate_all`, `atmos`, settings) |
| `GET /pxylias.zip` | Mochy Desktop ZIP (`manifest.json` without `pages`, `icon.png`, `banner.jpg`) |
| `GET /health` | Secret-free health, backend rotation state, Spotify rate-limit cooldown, and last Cron run |
| `GET /status/monochrome` | Live probe returning Cloudflare Turnstile detection status JSON |
| `GET /search`, `/album`, `/artist` | Spotify and Conductor/HiFi catalog lookup |
| `GET /stream/:id`, `/audio/:token` | Rotated match, FLAC/Atmos probe, Turnstile error reporting, and signed `Range` proxy |
| `GET /lyrics`, `/metadata` | Multi-source lyrics and merged metadata |
| `GET /auth/spotify*` | OAuth2 login, callback, status, and `POST /auth/spotify/logout` |

## Self-Host & Deploy

```powershell
Copy-Item .env.example .env
bun install
bun run start
```

Optional rotation variables (`BACKEND_SERVERS`, `HIFI_UPTIME_URL`) and Let's Encrypt HTTPS modes are documented in [.env.example](.env.example).

```powershell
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
