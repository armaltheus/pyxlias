# Pxylias Design Direction

Design Read: Reading this as: a botanical-green audio module hub page, Android 2:1 header banner, and OAuth confirmation screen for Mochy Music and Mochy Desktop listeners, in a Botanical Hi-Fi Studio Sleeve (deep forest matte surfaces, studio emerald accent, archival vinyl print) language, dial ENERGY 2 / RHYTHM 3 / MOTION 1.

## Palette (R-29: 3 core colors + 1 accent)

- Deep Forest Ground (`#0E1914`): primary page background anchoring the green-styled main page without neon glow or flat `#000000`.
- Studio Pine Panel (`#15241D`): secondary elevated panel separating primary actions and verification controls from the ground (`#0A130F` for recessed input wells and `#284236` for hairline dividers).
- Archival Bone Ink (`#EEF3EF`): high-contrast foreground text and banner highlight tone, paired with Lichen Muted (`#B3C9BC`) for secondary copy.
- Studio Emerald (`#34D37B`): single deliberate accent for the primary copy action and focus indicator (`#08170F` dark ink on `#34D37B` fill; `#5CE59A` for text links on dark green surfaces).
- Functional warning state (used strictly when Cloudflare Turnstile verification is detected): warm amber `#F5B971` on `#241D14` with `#A17740` border.
- Interactive control border: `#4E7A65` (non-text boundary contrasting cleanly against `#15241D` and `#0E1914`).

## Mochy Module Banner (`assets/banner.jpg`, `1600x800`, 2:1)

- **Top 0% to 15%**: quiet dark space for Android status bar icons and back button scrim.
- **Focal band 15% to 59%**: pressed-vinyl micro-groove arc, Swiss/Braun archival sleeve-cut counterweight in silver-gelatin bone (`#E8E5DE`), horizontal datum hairline with 7 lyric-cadence tick marks, and one pine-emerald calibration dot.
- **Bottom 60% to 100%**: smooth shadow veil dissolving cleanly into dark charcoal so Mochy's overlaid icon, title, and author line remain legible.
- **Exclusions**: zero text, zero logos, zero watermarks, zero purple/blue/cyan gradients, zero glowing orbs, zero grids.

## Main Page & Desktop Setup (`src/desktop-page.ts`, `GET /` for browsers and `GET /desktop`)

- Dial: `ENERGY 2 / RHYTHM 3 / MOTION 1` (calm, static, high-contrast surfaces with varied section compositions: compact nav bar, asymmetric hero, 2-column hairline spec strip, full-width conditional Turnstile panel, 2-column platform install split, hairline footer).
- `<header>`: compact non-sticky `<nav aria-label="Primary">` linking to `#install`, `#backends`, `#turnstile-check`, and `https://github.com/armaltheus/pyxlias` (all real destinations).
- **Hero (`#install`)**: asymmetric `1.15fr / 1fr` grid with `<h1>Pxylias</h1>` (zero eyebrow pill above H1), concise description, `<label for="module-url">`, `16px` read-only URL input, `Copy module link` emerald button, secondary action links (`Download pxylias.zip`, `Connect Spotify account` when configured, `View manifest.json`), and `<img src="/banner.jpg" width="1600" height="800" fetchpriority="high">` on the right with zero overlaid text.
- **Backends strip (`#backends`)**: flat 2-column hairline-divided specification list (no boxed feature cards) reporting live `Audio default`, `Spatial audio`, `Spotify catalog`, and `Lyrics` states.
- **Monochrome Turnstile detection panel (`#turnstile-check`)**: live probe against `/status/monochrome` rendering loading, Turnstile-required (amber tint + text label + HTTP reason), active-session, and error states. Includes `Verify on monochrome.st` link, `Re-check status` button, and a collapsed-by-default verification box (`Open verification box here`, `aria-expanded`, `Escape` to close and return focus) that loads `https://monochrome.st` inside an iframe only after explicit user click.
- **Platform install split**: flat 2-column layout for Mochy Music (Android) and Mochy Desktop with plain paragraphs and no round 1-2-3 badges.
- **Responsive states**: 3 explicit layout states (`>= 960px` wide desktop, `640px` to `959px` tablet/small laptop, `< 640px` mobile scale with stacked columns and `min-height: 44px` tap targets).
- **Accessibility & performance**: native system fonts (zero render-blocking third-party assets), `cursor: pointer` base layer, `font-size: 16px` on form fields, visible `2px solid #5CE59A` `:focus-visible` outlines, distinct hover/active/disabled states, and `prefers-reduced-motion: reduce`.

## OAuth Callback HTML (`src/sources/spotify-auth.ts`)

- Centered `<main class="card">` with hairline border, plain status label (`Connected` or `Action needed`), system sans typography, `min-height: 44px` link targets, visible `:focus-visible`, and `prefers-reduced-motion: reduce`.

## One-Line Reasons (R-31)

- **Botanical green palette (`#0E1914`, `#15241D`, `#EEF3EF`, `#34D37B`)**: Answers the explicit request for a green-styled main page while staying rooted in matte physical studio tones instead of neon gradients.
- **Single-accent emerald CTA with dark ink (`#08170F` on `#34D37B`)**: Anchors the primary copy-link action cleanly with strong contrast while keeping supporting panels calm.
- **Varied section rhythm (RHYTHM 3)**: Separates the asymmetric hero, flat hairline spec strip, full-width live Turnstile detection box, and platform install split instead of repeating identical card grids.
- **Click-to-open Turnstile verification box**: Keeps initial page loads free of third-party iframe traffic while giving opt-in Monochrome users an immediate visible verification path without attempting any Turnstile bypass.
- **Amber warning surface reserved for Turnstile state**: Distinguishes human-verification gates visually and semantically from healthy emerald states without relying on color alone.
- **Three responsive breakpoints (`<640`, `640-959`, `>=960`)**: Ensures tablet and small-laptop widths neither stretch a phone stack nor cram the two-column desktop hero.
