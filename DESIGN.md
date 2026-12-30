# Pxylias Design Direction

Design Read: Reading this as: a 2:1 Android audio module header banner and minimal OAuth confirmation screen for audiophile Mochy Music listeners, in a Tactile Acoustic Sleeve (Swiss / Braun / archival vinyl print) language, dial ENERGY 2 / RHYTHM 2 / MOTION 1.

## Palette (R-29: 3 core colors + 1 accent)

- Deep Warm Botanical Charcoal (`#1B1F1E`): primary dark ground so Mochy's page-tint extraction yields a calm dark slate-pine wash with strong white-text readability, avoiding flat `#000000`.
- Brushed Smoked Pewter (`#5F6764`): machined metal and vinyl-groove midtone separating concentric acoustic geometry without neon glow.
- Archival Silver-Gelatin Bone (`#E8E5DE`): monochrome highlight tone representing lossless acoustic clarity and Monochrome's black-and-white character.
- Studio Pine-Emerald (`#2D8A56`): single physical-pigment accent referencing Spotify as an inlaid enameled mark rather than glowing acid green.
- Accessible text tokens derived for dark surfaces:
  - Secondary body text: `#B7BEB9` (>7.5:1 on `#232826` and `#1B1F1E`)
  - Primary body text: `#E8E5DE` (>11.8:1 on `#232826` and `#1B1F1E`)
  - Success link / status text: `#6BD197` (>8.2:1 on `#232826`)
  - Error link / status text: `#F08A84` (>6.4:1 on `#232826`)

## Mochy Module Banner (`assets/banner.jpg`, `1600x800`, 2:1)

- **Top 0% to 15%**: quiet low-contrast dark charcoal space for Android status bar icons and the back button scrim.
- **Focal band 15% to 59% (centered horizontally for both `2:1` and `1.04:1` Mochy crops)**:
  - Monumental pressed-vinyl micro-groove arc sweeping from upper-right, built from 7 grouped LP track bands with varied pitch spacing, subtle inter-track mirror gaps, anodized platter chamfer, matte center label, and soft oblique anisotropic bone light sheen from upper left.
  - Asymmetric Swiss/Braun archival sleeve-cut counterweight in matte silver-gelatin bone (`#E8E5DE`) paired with smoked pewter framing, creating disciplined negative-space figure-ground tension.
  - Single horizontal datum hairline carrying 7 asymmetric lyric-cadence tick marks as a quiet reference to word-timed lyrics without resembling a generic equalizer.
  - One solid matte pine-emerald (`#2D8A56`) inlaid calibration dot marking the fulcrum between sleeve and vinyl.
  - Subtle seeded monochrome archival paper/film grain across the entire canvas so every flat surface reads as heavyweight tactile print rather than sterile vector.
- **Bottom 60% to 100%**: smooth shadow veil dissolving into uncluttered dark matte charcoal (`#141817` to `#1B1F1E`) so Mochy's overlaid square icon, `Pxylias` heading, author line, and progressive bottom blur land cleanly.
- **Exclusions**: zero text, zero logos, zero watermarks, zero purple/blue/cyan/pink gradients, zero glowing orbs, zero neon lasers, zero equalizer bars, zero musical notes, zero grids.

## OAuth Callback HTML (`src/sources/spotify-auth.ts`)

- Single centered `<main class="card">` on `#1B1F1E` ground with `#232826` card surface and a subtle `1px solid #343C39` hairline border.
- No decorative colored top or left border stripe; state is communicated plainly through a short functional status label (`Connected` or `Action needed`) paired with heading and clear next action.
- Typography: native system sans stack (`system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`) for instant zero-CLS rendering inside Android Custom Tabs and WebViews without external font downloads.
- Controls: links styled with `cursor: pointer`, minimum 44px tap target height (`min-height: 44px; display: inline-flex; align-items: center`), distinct `:hover`, `:active`, and `:focus-visible` outline (`2px solid` matching state accent, `outline-offset: 2px`), and `prefers-reduced-motion: reduce` respected.

## Desktop Setup Page (`src/desktop-page.ts`, `GET /desktop` and browser `GET /`)

- Reuses the exact `DESIGN.md` palette on a calm, single-purpose page (`ENERGY 2 / RHYTHM 2 / MOTION 1`) for installing Pxylias in Mochy Desktop and linking Spotify OAuth.
- `<header>`: full-bleed `2:1` container hosting `<img src="/banner.jpg" width="1600" height="800" fetchpriority="high">` with a subtle bottom fade into `#1B1F1E`, followed directly by `<h1>Pxylias</h1>` and the module description (zero eyebrow badge above H1).
- `<main>`: asymmetric two-column layout (`1.35fr` install column, `1fr` live status column) collapsing cleanly to a single column below `780px`.
  - Install column: visible `<label for="module-url">`, read-only URL input, working `Copy module link` button (`#6BD197` fill with `#121715` dark ink, ~9.8:1 contrast), secondary `Download pxylias.zip` link, and concise plain install instructions (no round 1-2-3 step badges).
  - Status column: flat key-value `<dl>` showing live `Version`, `Spotify auth`, `Monochrome session`, and `Lyrics` sources, plus real links (`Connect Spotify account` when configured, `View auth JSON`, `View manifest.json`).
- `<footer>`: compact hairline footer with `/health`, `https://monochrome.st`, and author credit (`krokei (arma), Antigravity`).
- Accessibility and performance: native system fonts (zero external blocking resources), `min-height: 44px` on all controls, `cursor: pointer`, distinct `:hover` / `:active` / `:focus-visible`, `prefers-reduced-motion: reduce`, and explicit image dimensions (`width="1600" height="800"`).

## One-Line Reasons (R-31)

- **Palette (`#1B1F1E`, `#5F6764`, `#E8E5DE`, `#2D8A56`)**: Grounds both the banner and OAuth screen in physical matte audio materials that keep Mochy's auto-tinted page readable without generic neon or pure black.
- **Zero-text archival sleeve graphic**: Communicates lossless hi-fi craft through real LP track bands, sleeve cut geometry, and grain while preventing duplicate titles behind Mochy's native `Pxylias` overlay.
- **Upper-middle focal band & quiet bottom 40%**: Mirrors `ModuleScreen.kt` and `ModuleBrowserParts.kt` where the icon, title, and progressive blur cover the lower stretch of the 2:1 banner and center `1.04:1` featured cards crop horizontally.
- **One pine-emerald inlaid mark**: References Spotify subtly inside an otherwise monochrome composition so the single accent lands once instead of flooding the frame.
- **Flat single-card OAuth screen with system font**: Matches the transient Android browser handoff context with zero render-blocking assets, verified WCAG AA contrast, and clean keyboard/touch affordances.
- **Asymmetric two-column `/desktop` page**: Separates the primary install action from live server state without repeating a uniform card grid, giving desktop users the Spotify OAuth link that Mochy Desktop does not render natively.
- **Dark ink (`#121715`) on `#6BD197` primary button**: Keeps button contrast above 9:1 instead of forcing low-contrast white text on mid-green.
- **Typography & motion dials (`ENERGY 2 / RHYTHM 2 / MOTION 1`)**: Keeps the audio module header purposeful and tactile while leaving the confirmation screen calm and static.
