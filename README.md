# Agent Anki

Agent-native spaced repetition desktop & CLI app built on a shared pure-Rust core (`FSRS-7` + `SQLite/FTS5` + Markdown decks), `Tauri v2`, and an optional self-hosted `Axum + PostgreSQL 16` sync server.

## Architecture

- `crates/anki-core`: Shared Rust engine (Markdown card parser with stable `<!-- id: ... -->` anchors, `FSRS-7` scheduler & 34-param optimizer, bounded Card-Curation & Leech-Refactor Agent Loop, native study statistics engine, content-addressed media store, declarative `plugins/` loader).
- `crates/anki-cli`: Native CLI binary (`agent-anki`) for terminal workflows and external coding agents.
- `crates/anki-sync-proto` & `crates/anki-sync-server`: Event-sourced multi-device sync server (`Axum + SQLx + PostgreSQL 16`) with monotonic per-account sequence cursor and content-addressed image/audio blob sync.
- `src-tauri`: `Tauri v2` native shell (`anki-media://` with HTTP `Range` support, global quick-capture shortcut, `.md` file watcher, optional local `AnkiConnect` v6 loopback bridge).
- `src/`: React + TypeScript interface (Whirl monochrome design tokens, offline `KaTeX` math, inline `<audio>` player, Image Occlusion editor, 365-day review heatmap & FSRS-7 statistics dashboard).
- `plugins/`: Declarative `plugin.json` profiles (SHA-256 local opt-in approval, zero arbitrary script execution).

## Development & Build

```bash
pnpm install

# Build frontend & macOS native .app bundle
pnpm tauri build --bundles app

# Run Rust CLI
cargo run --release -p anki-cli -- stats --json
cargo run --release -p anki-cli -- study-stats --json
cargo run --release -p anki-cli -- due --json
cargo run --release -p anki-cli -- plugins --json
```

## Optional Local PostgreSQL Sync

```bash
./scripts/pg-local.sh start
cargo run --release -p anki-sync-server -- serve \
  --bind 127.0.0.1:8787 \
  --database-url "postgres://127.0.0.1:5439/agent_anki_sync"
```
