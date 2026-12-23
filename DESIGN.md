# Agent Anki · DESIGN.md (v2 · Whirl & AionUi Craft System)

## 1. Visual Theme and Atmosphere
Strict Monochrome Study Instrument with real tonal structure (distilled directly from `whirlchat/whirl` source tokens + `AionUi` desktop calm + `ibelick/zola` composer restraint). Light mode descends cleanly from pure `#ffffff` paper inside a `#f3f3f3` chassis; Dark mode climbs cleanly from `#181818` floor inside a `#202020` frame. Every hover and press is a calibrated lightness move, never random hue noise.

## 2. Exact Tonal Ladder (lifted from `whirl/apps/v2/app/globals.css`)
- Light mode:
  - `--bg`: `#f3f3f3` (outer chassis & sidebar rail; translucent `rgba(243,243,243,0.76)` on macOS vibrancy)
  - `--surface`: `#ffffff` (inset rounded main pane sitting proud inside the `#f3f3f3` frame)
  - `--well`: `#f3f3f3` (recessed inputs, hints, search bar, capsules) with `--well-outline: rgb(0 0 0 / 0.05)` and `--well-highlight: rgb(255 255 255 / 0.9)`
  - `--fg`: `#141414`, `--fg-soft`: `oklch(0.45 0 0)`, `--muted-fg`: `oklch(0.52 0 0)`
  - `--border`: `rgb(0 0 0 / 0.07)`
  - `--accent`: `#e7e8e8` (hover/active row pill), `--accent-pressed`: `#eeeeee` (press releases back toward rail)
  - `--primary`: `oklch(0.17 0 0)`, `--primary-hover`: `oklch(0.28 0 0)`, `--primary-fg`: `oklch(0.985 0 0)`
- Dark mode (`.dark`):
  - `--surface`: `#181818`, `--bg`: `#202020`, `--well`: `#242424` (`--well-outline: rgb(255 255 255 / 0.05)`, `--well-highlight: rgb(255 255 255 / 0.12)`)
  - `--fg`: `#f0f0f0`, `--fg-soft`: `oklch(0.78 0 0)`, `--muted-fg`: `oklch(0.72 0 0)`, `--border`: `rgb(255 255 255 / 0.06)`
  - `--accent`: `#313131`, `--accent-pressed`: `#2a2a2a`, `--primary`: `oklch(0.9 0 0)`, `--primary-fg`: `oklch(0.17 0 0)`
- Opt-in Accent Themes (`data-accent`: `graphite` default / `meadow` / `ocean` / `cherry` / `tangerine`, lifted from `whirl/apps/v2/app/accents.css`).

## 3. Signature Craft Mechanisms
- **Framed Inset Surface**: Desktop main workspace is an elevated rounded `#ffffff` (`#181818` dark) pane inset `8px` from top/right/bottom of the `#f3f3f3` (`#202020`) chassis (`my-2 mr-2 rounded-xl border border-border`).
- **Collapsible Gliding Sidebar**: `240ms cubic-bezier(0.32, 0.72, 0, 1)` width & padding glide between `244px` expanded rail and `56px` compact icon rail.
- **SquishButton**: Primary actions layer a subtle top translucent glaze (`linear-gradient(180deg, rgba(255,255,255,0.22), rgba(255,255,255,0))`) with `active: scale(0.96)` tactile feedback.
- **Recessed Wells**: Hints, Kimi pill composer, and search fields use `--well` with dual inset hairline + top catch-light shadow (`inset 0 0 0 1px var(--well-outline), inset 0 1px 0 0 var(--well-highlight)`).
- **Text Shimmer**: AI thinking states (`Kimi 正在思考…`) use Whirl's seamless monochrome sweeping shimmer instead of static gray text.
- **Borderless Study Focus**: On the pure `--surface` plane, the active review card sheds outer box clutter and breathes directly on the sheet with centered `60ch` measure and clean `1px` dividers.

## 4. Typography & Motion
- System sans (`-apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif`) with `"liga" 1, "calt" 1` and optional editorial serif toggle (`Georgia, "Songti SC", serif`) for study questions.
- Zero animation on high-frequency keyboard grading (`Space` / `1` / `2` / `Z`). `prefers-reduced-motion` honored globally.

## 5. Home & Review Decisions
- **Finishable groups**: home offers one group (10 / 20 / 40 / all, default 20, remembered in `aa:sessionSize`) instead of leading with the whole backlog.
- **One place per thing**: decks live on home, grouped by folder; the sidebar only navigates. Each screen has one primary button.
- **Still hands, still eyes**: the question keeps its position when the answer opens; show-answer and grade buttons share one fixed spot. Toasts stay above it.
- **Progress counts cards, not queue slots**: a forgotten card returns without making the remaining count grow.
- **Icons**: import from `src/icons.tsx` only (Phosphor, MIT).
