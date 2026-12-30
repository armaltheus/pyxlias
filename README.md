# Pxylias — Mochy Music Web Module

> *Pretty sure all is from Monochrome and Spotify.*

Web Module (`#modules-web`) dành cho **Mochy Music**, kết hợp catalog/metadata từ **Spotify** và stream lossless FLAC từ **Monochrome**. Chạy được cả local bằng **Bun** (PC / VPS / Termux) lẫn deploy miễn phí lên **Cloudflare Workers**.

## Kiến trúc

- Core chuẩn Web Standards (`Request` / `Response` / `fetch` / `crypto.subtle`), không phụ thuộc thư viện runtime bên ngoài.
- `GET /manifest.json` — manifest chuẩn Mochy (không chứa key PWA).
- `GET /icon.png` — icon PNG 128×128 tự sinh bằng TypeScript thuần.
- `GET /banner.jpg`: ảnh bìa 1600×800 (2:1) cho trang module và Module Store, hướng thiết kế ghi trong `DESIGN.md`.
- `GET /lyrics`: tổng hợp lời bài hát từ 3 nguồn công khai mà Mochy chưa tích hợp sẵn: Lastwave Lyrics (`clashgram.org`, word-synced theo ISRC/title/artist), Megalobiz Public API (synced LRC dự phòng), và Lyrics.ovh (plain text dự phòng). Hỗ trợ tuỳ chọn `lyricsSource` (`auto`, `lastwave`, `megalobiz`, `lyricsovh`).
- `GET /search` — tìm qua Spotify Web API (khi có credentials), URL Spotify công khai qua Embed (không cần credentials), hoặc fallback/trực tiếp từ Monochrome.
- `GET /album?id=...` & `GET /artist?id=...` — hỗ trợ cả `sp:<id>` và `mc:<kind>:<id>`.
- `GET /stream/:id` — tự động match bài hát Spotify sang Monochrome (ưu tiên ISRC, độ tương đồng tiêu đề/nghệ sĩ và chênh lệch thời lượng <= 5s), probe FLAC STREAMINFO và trả URL proxy đã ký HMAC-SHA256 (hoặc direct nếu bật `streamMode=direct` và host nằm trong `domains`).
- `GET /metadata` — gộp thông tin album, ngày phát hành, thể loại, hãng đĩa, mô tả và ảnh bìa từ Spotify + Monochrome.
- `GET/HEAD /audio/:token` — streaming proxy hỗ trợ `Range` (`200`/`206`, `Accept-Ranges: bytes`) và chặn SSRF/redirect nội bộ.
- `GET /health` — trạng thái cấu hình (chỉ trả boolean, không lộ secret).

## Lưu ý về Spotify & Monochrome

1. **Spotify auto-auth (2 chế độ)**:
   - **Mặc định (Client Credentials tự động)**: điền `SPOTIFY_CLIENT_ID` và `SPOTIFY_CLIENT_SECRET` (tạo tại [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)). Pxylias tự xin token, cache và tự re-auth khi gặp `401`. Không có credentials thì vẫn resolve link `open.spotify.com/...` qua Embed công khai và fallback search sang Monochrome.
   - **Tuỳ chọn gắn tài khoản Spotify (OAuth2 + tự refresh)**: thêm Redirect URI `https://<host-của-bạn>/auth/spotify/callback` trong Spotify Developer Dashboard, rồi mở `https://<host-của-bạn>/auth/spotify`. Token được lưu trong **Cloudflare KV** (`AUTH_KV`) hoặc file local `.spotify-auth.json` và tự refresh khi sắp hết hạn (nếu refresh lỗi sẽ tự fallback về Client Credentials). Kiểm tra tại `/auth/spotify/status`, huỷ liên kết bằng `POST /auth/spotify/logout`.
2. **Monochrome stream session**:
   - Catalog của `https://conductor.monochrome.st` (`/catalog/search/tracks`, `/catalog/releases/{id}`, `/catalog/artists/{id}`) hoạt động công khai.
   - Endpoint phát nhạc chính thức (`/v2/play/{id}`, `/listen/{id}`) yêu cầu session `?s=...` (do Cloudflare Turnstile của Monochrome bảo vệ). Plugin **không** tự giải hoặc vượt Turnstile.
   - Bạn có 2 cách phát nhạc:
     - Dán session `?s=...` lấy thủ công từ trình duyệt tại `https://monochrome.st` vào biến `MONOCHROME_SESSION` hoặc ô **Monochrome session (optional)** trong Mochy.
     - Hoặc trỏ `MONOCHROME_SERVERS` / **Custom Monochrome server** sang server Monochrome/Streamer/Relay/HiFi tự host hoặc không yêu cầu session. Token `MONOCHROME_SESSION` chỉ được gửi tới `*.monochrome.st`, không gửi sang server bên thứ ba.

## Chạy local bằng Bun

```powershell
Copy-Item .env.example .env
# Điền SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, PROXY_SECRET (và tuỳ chọn MONOCHROME_SERVERS / MONOCHROME_SESSION)
bun install
bun run start
```

Mặc định server lắng nghe tại `http://127.0.0.1:8787`:
- Manifest: `http://127.0.0.1:8787/manifest.json`
- Health: `http://127.0.0.1:8787/health`

Nếu dùng qua HTTP local / LAN / Termux / Tailscale, bật trong Mochy: **Settings → Security & privacy → Allow HTTP**.

## HTTPS với Let's Encrypt (3 cách)

Mochy Music ưu tiên HTTPS (chỉ cần bật **Allow HTTP** nếu chạy LAN/localhost). Khi tự host bằng Bun, bạn có thể chọn 1 trong 3 cách:

### Cách 1: Tự động bằng ACME v2 built-in trong Bun (không cần Certbot/Caddy)

Trỏ DNS domain về máy chủ và mở port `80` + `443`, sau đó thêm vào `.env`:

```env
ACME_DOMAINS=music.example.com
ACME_EMAIL=you@example.com
# Nên thử staging trước để tránh rate limit của Let's Encrypt
ACME_STAGING=true
ACME_CERT_DIR=./certs
ACME_RENEW_DAYS=30
ACME_HTTP_PORT=80
HTTPS_PORT=443
```

Chạy `bun run start`. Server tự mở HTTP-01 challenge ở port `80`, xin chứng chỉ ECDSA P-256 từ Let's Encrypt, lưu `fullchain.pem`/`privkey.pem`/`account.key` vào `./certs/<domain>/`, chuyển hướng HTTP → HTTPS (`301`), tự gia hạn khi còn `<= 30` ngày và **hot-reload TLS** không cần restart. Sau khi staging chạy ổn, đổi `ACME_STAGING=false`, xoá thư mục `./certs/<domain>/` và chạy lại.

### Cách 2: Dùng chứng chỉ Certbot có sẵn (tự reload khi đổi file)

```env
TLS_CERT_PATH=/etc/letsencrypt/live/music.example.com/fullchain.pem
TLS_KEY_PATH=/etc/letsencrypt/live/music.example.com/privkey.pem
HTTPS_PORT=443
# Tuỳ chọn: bật HTTP server phục vụ challenge cho `certbot certonly --webroot`
# ACME_WEBROOT=/var/www/certbot
# ACME_HTTP_PORT=80
```

Server tự theo dõi mtime mỗi giờ (và hỗ trợ tín hiệu `SIGHUP` trên Linux/macOS) để hot-reload chứng chỉ mới từ Certbot.

### Cách 3: Docker Compose + Caddy

```env
DOMAIN=music.example.com
```

```powershell
docker compose up -d --build
```

Caddy tự động xin và gia hạn chứng chỉ Let's Encrypt trên port `80`/`443` rồi reverse proxy vào `app:8787`.

## Deploy lên Cloudflare Workers (HTTPS miễn phí)

```powershell
bunx wrangler login
bunx wrangler secret put SPOTIFY_CLIENT_ID
bunx wrangler secret put SPOTIFY_CLIENT_SECRET
bunx wrangler secret put MONOCHROME_SESSION
bunx wrangler secret put PROXY_SECRET
bun run deploy
```

Để thêm custom Monochrome server vào `manifest.json` (`domains`), sửa `MONOCHROME_SERVERS` trong `wrangler.toml`:

```toml
[vars]
MONOCHROME_SERVERS = "conductor|https://conductor.example, hifi|https://hifi.example"
```

## Thêm vào Mochy Music

1. Mở Mochy Music → **Settings → Module Manager → Add → Web link**.
2. Dán URL server (vd: `https://mochy-spotify-monochrome.<subdomain>.workers.dev` hoặc `http://<lan-ip>:8787`).
3. Bật module và chọn các tuỳ chọn: **Catalog source**, **Spotify market**, **Stream delivery**, **Custom Monochrome server**, **Monochrome session**.
4. Bấm **Test the module** để kiểm tra toàn bộ pipeline `Search → Stream → Decode`.

## Dùng với Mochy Desktop

Mochy Desktop (`ryukeicii/Mochy-Desktop`, ứng dụng Rust cho Windows/macOS/Linux) hỗ trợ Pxylias qua cả 2 cách:
1. **Dán link**: vào **Settings > Modules > Add modules**, dán URL server (vd: `https://pxylias.anntuongg.workers.dev`) rồi bấm **Add**.
2. **Tải file zip**: tải `https://pxylias.anntuongg.workers.dev/pxylias.zip` rồi chọn **Choose a file**. File zip đã bỏ key `pages` của Android để Mochy Desktop đặt đúng vào mục **Sources** (không bị nhận nhầm là Look theme).
3. **Liên kết Spotify trên máy tính**: mở `/desktop` (hoặc mở thẳng URL server bằng trình duyệt) để xem trạng thái live, copy link, tải `pxylias.zip` và bấm **Connect Spotify account**.

Chi tiết tương thích: bộ lọc `/lyrics` tự dọn tiêu đề MV từ YouTube Music (vd: `- Topic`, `VEVO`, `Official Music Video`, ngoặc Nhật `「...」`) và gắn timestamp kết thúc `<mm:ss.xx>` cho từ cuối cùng; tìm stream Hi-Res chạy song song với budget `7.5s` để nằm gọn dưới timeout `10s` của Desktop; token proxy có TTL `6` giờ cho pause/resume.

## Kiểm thử

```powershell
bun test
bun run typecheck
```
