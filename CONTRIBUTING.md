# Contributing to Project Aesir Contributor

Project Aesir Contributor (`kylechoidev/aesir-opencode`) is the open-source Windows Contributor App for Project Aesir — a faithful, byte-matching C++ decompilation of Neverwinter Nights 2 Complete, GoG patch 1.23 — built on top of the OpenCode AI coding-agent engine forked from `anomalyco/opencode`.

This guide covers developing, auditing, testing, and building the contributor app. For help decompiling NWN2 without writing code, see [Project Aesir Website](https://nwn2.dnd35tools.top).

## Prerequisites

| Requirement | Notes |
|---|---|
| Bun `1.4.4` | Pinned version for server, CLI, and packaging scripts |
| Rust toolchain | For `aesir-launcher/`; reads [`aesir-launcher/rust-toolchain.toml`](aesir-launcher/rust-toolchain.toml) |
| Windows 10/11 x64 | Required for full Windows bundling |
| Linux/macOS | Supported for all server, CLI, and Rust unit tests |

## Repository Layout

Aesir additions are kept modular and separate from upstream OpenCode:

| Path | Purpose |
|---|---|
| [`aesir-launcher/`](aesir-launcher/) | Native Rust WebView2 launcher (`AesirContributor.exe`) |
| [`packages/server/src/aesir/`](packages/server/src/aesir/) | Forked OpenCode server: `/aesir/*` routes, hybrid worker pool, providers, GoG detection, kit setup, pairing, and coordinator client |
| [`packages/aesir-ui/`](packages/aesir-ui/) | SETI@home-style contributor UI, served with no build step |
| [`aesir-assets/`](aesir-assets/) | Launcher icon, styles, and [`known_binaries.json`](aesir-assets/known_binaries.json) GoG 1.23 SHA-256 manifest |
| [`docs/aesir/`](docs/aesir/) | Server, provider, hybrid-loop, launcher/CI, and security specifications |
| [`script/aesir-pack-windows.ts`](script/aesir-pack-windows.ts) | Stages and smokes the Windows release bundle |
| [`.github/workflows/aesir-windows-release.yml`](.github/workflows/aesir-windows-release.yml) | Linux test gate, Windows build/pack, and release workflow |

## Fork Maintenance Conventions

- `aesir` is the default branch carrying Project Aesir Contributor.
- Upstream `anomalyco/opencode` history lives on `dev`.
- Keep Aesir additions modular under `aesir-launcher/`, `packages/server/src/aesir/`, `packages/aesir-ui/`, `aesir-assets/`, `docs/aesir/`, and `script/aesir-pack-windows.ts`.
- Preserve the launcher contract in [`aesir-launcher/src/server.rs`](aesir-launcher/src/server.rs): the server prints `AESIR_READY <url>`, serves `GET /aesir/health`, and accepts `POST /aesir/shutdown`.

## Testing

> **Note:** `bunfig.toml` blocks `bun test` from the repo root — tests MUST be run inside package directories.

### Server Aesir test suite — 305 tests / 13 files

```bash
cd packages/server && bun test test/aesir/
```

### CLI Aesir test suite — 15 tests

```bash
cd packages/cli && bun test test/aesir.test.ts
```

### Launcher Rust suite — 38 tests, runs on Linux/macOS/Windows

```bash
cd aesir-launcher && cargo fmt --check && cargo test
```

### Full monorepo lint & typecheck

```bash
bun run lint && bun run typecheck
```

Verified on `aesir-v0.2.1`: server `305/305` pass, CLI `15/15` pass, launcher `38/38` pass, and full monorepo lint/typecheck `40/40` tasks with 0 errors.

## Windows Build & Pack

These steps mirror [`.github/workflows/aesir-windows-release.yml`](.github/workflows/aesir-windows-release.yml). Full bundling requires Windows 10/11 x64.

Build the standalone CLI server:

```bash
cd packages/cli && bun run script/build.ts --single --platform windows --arch x64
```

Build the launcher with a static CRT:

```bash
cd aesir-launcher && CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS="-C target-feature=+crt-static" cargo build --locked --release --target x86_64-pc-windows-msvc
```

Pack the Windows bundle:

```bash
bun run script/aesir-pack-windows.ts
```

On Linux/macOS, dry-run the packer to print the staging/smoke plan without writing the bundle:

```bash
bun run script/aesir-pack-windows.ts --dry-run
```

The packer stages `dist/AesirContributor/` and produces `dist/AesirContributor-win64.zip` with its `.zip.sha256` checksum. Release artifacts are unsigned; Windows SmartScreen may warn on first run.

## Security & Auditing Notes

- The local server binds to loopback `127.0.0.1` only.
- The launcher generates a per-run 256-bit BCrypt random `AESIR_LAUNCHER_TOKEN` and passes it to the server child via environment only.
- The WebView2 window in [`aesir-launcher/src/webview.rs`](aesir-launcher/src/webview.rs) is origin-locked to the loopback server; external links open in the system browser.
- The bundled server runs inside a kill-on-close Windows Job Object from [`aesir-launcher/src/job.rs`](aesir-launcher/src/job.rs), so closing or killing the launcher does not orphan the server.
- GoG binaries are strictly BYOB: Neverwinter Nights 2 Complete, GoG patch 1.23 only. Files are hashed locally by [`packages/server/src/aesir/gog_detect.ts`](packages/server/src/aesir/gog_detect.ts) against [`aesir-assets/known_binaries.json`](aesir-assets/known_binaries.json) and compiled against locally; game binaries are never uploaded.
- Provider keys are stored per-provider, redacted in config responses, and never echoed back to the UI. See [`packages/server/src/aesir/providers.ts`](packages/server/src/aesir/providers.ts) and [`packages/server/src/aesir/config.ts`](packages/server/src/aesir/config.ts).
- Session tool permissions are workspace-jailed in [`packages/server/src/aesir/prompts.ts`](packages/server/src/aesir/prompts.ts).
- See [`docs/aesir/05_security_audit.md`](docs/aesir/05_security_audit.md) for the full audit specification.

## Provider Neutrality

No provider is pre-selected. Contributors may freely choose and switch between OpenRouter, OpenCode Go, Google Gemini, Anthropic Claude, OpenAI, DeepSeek, Meta AI, and Custom OpenAI-Compatible Endpoint, with per-provider keys and models remembered independently.

## Non-Code Contributors

To help decompile NWN2 with the contributor app — no coding required — visit [https://nwn2.dnd35tools.top](https://nwn2.dnd35tools.top) and the [Developer / CLI / MCP guide](https://nwn2.dnd35tools.top/join.html).
