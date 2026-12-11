# Project Aesir Contributor — Changelog

> `CHANGELOG.md` preserves upstream OpenCode history. This file, `CHANGELOG.aesir.md`, tracks Project Aesir Contributor releases only.
>
> Project Aesir Contributor is the Windows app in this fork of `anomalyco/opencode` that helps owners of Neverwinter Nights 2 Complete (GoG, patch 1.23) contribute to a faithful, byte-matching C++ decompilation. The default branch is `aesir`.

## [0.2.1] — `aesir-v0.2.1`

Commit `8d74d882e8a9babb98485def7042cfd499643fa2`

### Added

- **Zero-update server-driven `client_policy`** in [`packages/server/src/aesir/client_policy.ts`](packages/server/src/aesir/client_policy.ts): the coordinator can dynamically configure max checks, turns, and timeout budgets and advisory instructions, clamped to hard local safety bounds, without requiring a new `.exe` reinstall. Schema: `aesir-client-policy/1`.
- **Automatic checker-kit refresh**: kits are SHA-256 verified and extracted with a protected-root tar guard in [`packages/server/src/aesir/kit_setup.ts`](packages/server/src/aesir/kit_setup.ts). Verified live example: `2026-12-10.5` -> `2026-12-11.9`.
- **Native Windows VC8 `dumpbin.exe /disasm` fallback** inside checker kit `2026-12-11.9` for aligned x86 assembly diffs.

### Changed

- **Accurate OpenCode v2 token accounting** in [`packages/server/src/aesir/hybrid_pool.ts`](packages/server/src/aesir/hybrid_pool.ts): per-message SSE token accounting and generation-only `tok/s`.
- **Canonical `decomp/` workspace layout** and a local multi-worker unit lock for 1–12 parallel helpers.

### Security

Hardening across launcher, server, and UI, including:

- Loopback `127.0.0.1` bind only.
- 256-bit BCrypt random `AESIR_LAUNCHER_TOKEN` plus HTTP Basic Auth.
- WebView2 strict loopback origin gating in [`aesir-launcher/src/webview.rs`](aesir-launcher/src/webview.rs).
- Kill-on-Close Windows Job Object in [`aesir-launcher/src/job.rs`](aesir-launcher/src/job.rs).
- Workspace-jailed tool permissions in [`packages/server/src/aesir/prompts.ts`](packages/server/src/aesir/prompts.ts), denying `--flags`, `--decomp`, `--batch`, `--tu-manifest`, `--units`, and `--exceptions`, and narrowing MCP tools to `save_draft`, `submit`, and `giveup`.
- Protected tar root denylist in [`packages/server/src/aesir/kit_setup.ts`](packages/server/src/aesir/kit_setup.ts).
- Secret redaction in [`packages/server/src/aesir/providers.ts`](packages/server/src/aesir/providers.ts) and [`packages/server/src/aesir/config.ts`](packages/server/src/aesir/config.ts).

### Verification on `aesir-v0.2.1`

| Check | Result |
|---|---|
| `packages/server/test/aesir/` | 305/305 pass, 3,735 assertions across 13 test files |
| `packages/cli/test/aesir.test.ts` | 15/15 pass, 81 assertions |
| `aesir-launcher` (`cargo test`) | 38/38 pass |
| `bun run lint && bun run typecheck` | 40/40 tasks, 0 errors |
| `AesirContributor-win64.zip` | 148,591,835 bytes, SHA-256 `52c1bebb15e99c6c43688bf555c6919482a9018f9ea2a18371ac72442cc7aac2` |

## [0.2.0] — `aesir-v0.2.0`

Commit `8f67e246`

### Fixed

- All R1–R5 P0/P1 release audit blockers: v2 providers, catalog pinning, SSE sanitization, MCP/submit verdict parity, and spaced-path PowerShell.
- Live `list_bands` `binary_id` and workspace default.
- Windows CI build fixes: use installed native Bun 1.4.4 directly on `windows-latest`, and ensure Git `usr/bin` (`unzip`) is on PATH for the Windows `opencode.exe` compile.

### Added / Changed

- Sync live OpenCode credentials via `/api/credential`, with fatal-stop on `401` surfaced in the UI.
- Removed default provider pre-selection. No provider is pre-selected for fresh users.
- 3-tier provider model discovery: live `GET {baseURL}/models` with the user's key, then the coordinator remote catalog (host-pinned, cached 1 h), then the bundled list.
- Neutral provider selector for OpenRouter, OpenCode Go, Google Gemini, Anthropic Claude, OpenAI, DeepSeek, Meta AI, and Custom OpenAI-Compatible Endpoint.
- Live helper cards, breathing graph, Token Meter, and AI model quips.
- Promoted Helpers (1–12) UI next to Start Helping, and bundled Windows Python prompt/rules.

## [0.1.0] — `aesir-v0.1.0`

Commit `075f03a3`

### Added

Initial Project Aesir Contributor mode: Hybrid SETI@home pool, WebView2 launcher, and Windows release CI.

| Piece | Where |
|---|---|
| Rust WebView2 launcher | [`aesir-launcher/src/main.rs`](aesir-launcher/src/main.rs), [`aesir-launcher/src/server.rs`](aesir-launcher/src/server.rs), [`aesir-launcher/src/webview.rs`](aesir-launcher/src/webview.rs), [`aesir-launcher/src/job.rs`](aesir-launcher/src/job.rs) |
| Forked OpenCode server and `opencode aesir` | [`packages/server/src/aesir/`](packages/server/src/aesir/), [`packages/cli/src/commands/handlers/aesir.ts`](packages/cli/src/commands/handlers/aesir.ts) |
| GoG detection and SHA-256 verification | [`packages/server/src/aesir/gog_detect.ts`](packages/server/src/aesir/gog_detect.ts), [`aesir-assets/known_binaries.json`](aesir-assets/known_binaries.json) |
| One-click kit and toolchain setup | [`packages/server/src/aesir/kit_setup.ts`](packages/server/src/aesir/kit_setup.ts) |
| GitHub device pairing | [`packages/server/src/aesir/pairing.ts`](packages/server/src/aesir/pairing.ts) |
| Coordinator client and hybrid worker pool | [`packages/server/src/aesir/coord_client.ts`](packages/server/src/aesir/coord_client.ts), [`packages/server/src/aesir/hybrid_pool.ts`](packages/server/src/aesir/hybrid_pool.ts) |
| SETI@home UI | [`packages/aesir-ui/index.html`](packages/aesir-ui/index.html), [`packages/aesir-ui/app.js`](packages/aesir-ui/app.js), [`packages/aesir-ui/graph.js`](packages/aesir-ui/graph.js), [`packages/aesir-ui/styles.css`](packages/aesir-ui/styles.css) |
| Windows packer and release workflow | [`script/aesir-pack-windows.ts`](script/aesir-pack-windows.ts), [`.github/workflows/aesir-windows-release.yml`](.github/workflows/aesir-windows-release.yml) |

The launcher spawns the bundled `opencode.exe aesir --port 0`, waits for the `AESIR_READY` line, polls `GET /aesir/health`, and on close posts `POST /aesir/shutdown`. Game binaries are verified locally and are never uploaded.
