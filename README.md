# Project Aesir Contributor (`aesir-opencode`)

[![GitHub Release](https://img.shields.io/github/v/release/kylechoidev/aesir-opencode?label=release&color=blue)](https://github.com/kylechoidev/aesir-opencode/releases/tag/aesir-v0.2.1)
[![Windows Release](https://github.com/kylechoidev/aesir-opencode/actions/workflows/aesir-windows-release.yml/badge.svg?branch=aesir)](https://github.com/kylechoidev/aesir-opencode/actions/workflows/aesir-windows-release.yml)
[![License: MIT](https://img.shields.io/github/license/kylechoidev/aesir-opencode)](LICENSE)
[![Live Dashboard](https://img.shields.io/badge/live_dashboard-nwn2.dnd35tools.top-gold)](https://nwn2.dnd35tools.top)

The open-source, SETI@home-style Windows desktop app for **Project Aesir** — the byte-matching C++ reconstruction of *Neverwinter Nights 2 Complete* (GoG patch 1.23) — powered by the **OpenCode** AI coding-agent backbone with a simplified one-button UI.

Double-click `AesirContributor.exe`, complete the three setup cards, press **▶ Start Helping**, and your machine contributes parallel helpers (1–12) to the community effort. Your game files never leave your computer.

- **Live dashboard:** https://nwn2.dnd35tools.top
- **Developer / CLI / MCP guide:** https://nwn2.dnd35tools.top/join.html
- **Latest release:** [`aesir-v0.2.1`](https://github.com/kylechoidev/aesir-opencode/releases/tag/aesir-v0.2.1)

<details>
<summary><strong>Visual walkthrough — setup, helpers, and live progress</strong></summary>

**1. Setup**

![Setup annotated](https://nwn2.dnd35tools.top/media/guide/01_setup_annotated.png)

**2. Start and helpers**

![Start and helpers annotated](https://nwn2.dnd35tools.top/media/guide/02_start_and_helpers_annotated.png)

**3. Live graph and feed**

![Live graph and feed annotated](https://nwn2.dnd35tools.top/media/guide/03_live_graph_and_feed_annotated.png)

</details>

## Quick Start (Windows)

**Bring your own game (BYOB):** you need your own copy of **Neverwinter Nights 2 Complete, GoG patch 1.23** — not the Aspyr Enhanced Edition. The app verifies your local files by SHA-256 against [`aesir-assets/known_binaries.json`](aesir-assets/known_binaries.json) in [`packages/server/src/aesir/gog_detect.ts`](packages/server/src/aesir/gog_detect.ts). Original binaries are only read, hashed, and copied locally into the workspace; they are **never uploaded**. The coordinator only ever receives decompiled source and match evidence.

1. Download [`AesirContributor-win64.zip`](https://github.com/kylechoidev/aesir-opencode/releases/latest/download/AesirContributor-win64.zip) and [`AesirContributor-win64.zip.sha256`](https://github.com/kylechoidev/aesir-opencode/releases/latest/download/AesirContributor-win64.zip.sha256) from GitHub Releases.
2. Verify the download in PowerShell:

   ```powershell
   Get-FileHash .\AesirContributor-win64.zip -Algorithm SHA256
   # Expected for aesir-v0.2.1 (148,591,835 bytes):
   # 52c1bebb15e99c6c43688bf555c6919482a9018f9ea2a18371ac72442cc7aac2
   ```

3. Unzip to a folder with **no spaces** — for example `C:\AesirContributor`. This avoids a known PowerShell quoted-path limitation with the bundled Python checker path.
4. Run `AesirContributor.exe`.
5. In the UI: verify your GoG folder, run **Set Up Automatically** for the local compiler/checker kit, connect/pair and pick an AI provider, then press **▶ Start Helping**.

The bundle contains the Rust/WebView2 launcher, the standalone `opencode.exe` (`opencode aesir` server), the static UI in `packages/aesir-ui/`, and embedded Python 3.12.10 (SHA-256 `4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3`).

## What This Fork Adds on Top of OpenCode

This repository is a fork of [`anomalyco/opencode`](https://github.com/anomalyco/opencode). Project Aesir adds the contributor app around the OpenCode engine:

| Path | What it is |
|---|---|
| [`aesir-launcher/`](aesir-launcher/) | Rust WebView2 launcher → `AesirContributor.exe`. See [`aesir-launcher/src/main.rs`](aesir-launcher/src/main.rs), [`aesir-launcher/src/server.rs`](aesir-launcher/src/server.rs), [`aesir-launcher/src/webview.rs`](aesir-launcher/src/webview.rs), and [`aesir-launcher/src/job.rs`](aesir-launcher/src/job.rs). Spawns the bundled server, waits for `AESIR_READY`, and shows the UI in a native window. |
| [`packages/server/src/aesir/`](packages/server/src/aesir/) | Server-side contributor stack: hybrid worker pool ([`hybrid_pool.ts`](packages/server/src/aesir/hybrid_pool.ts)), routes/router, provider registry, config, GoG detection, kit setup, coordinator client, pairing, prompts, and server-driven `client_policy`. |
| [`packages/aesir-ui/`](packages/aesir-ui/) | SETI@home-style static UI with no build step: [`index.html`](packages/aesir-ui/index.html), [`app.js`](packages/aesir-ui/app.js), [`graph.js`](packages/aesir-ui/graph.js), [`styles.css`](packages/aesir-ui/styles.css). See [`packages/aesir-ui/README.md`](packages/aesir-ui/README.md). |
| [`packages/cli/src/commands/handlers/aesir.ts`](packages/cli/src/commands/handlers/aesir.ts) | The `opencode aesir` subcommand that starts the local contributor server. |
| [`aesir-assets/`](aesir-assets/) | [`AesirContributor.ico`](aesir-assets/AesirContributor.ico), [`known_binaries.json`](aesir-assets/known_binaries.json) (GoG 1.23 SHA-256 manifest), and [`aesir.css`](aesir-assets/aesir.css). |
| [`script/aesir-pack-windows.ts`](script/aesir-pack-windows.ts) | Stages `dist/AesirContributor/`, verifies the embedded Python, runs mandatory Windows smokes, and produces `AesirContributor-win64.zip` + `.zip.sha256`. |
| [`.github/workflows/aesir-windows-release.yml`](.github/workflows/aesir-windows-release.yml) | Linux test gate → Windows build/pack/smoke → GitHub Release on `aesir-v*` tags. |
| [`docs/aesir/`](docs/aesir/) | Maintainer specs and release gates. Start with [`docs/aesir/README.md`](docs/aesir/README.md). |

One claimed unit is solved by one fresh OpenCode session, created after the claim and destroyed after judging. Helpers run in parallel (1–12) against the canonical `decomp/` workspace layout with a local multi-worker unit lock.

## Zero-Update Server-Managed Design

Most day-to-day changes do not require a new `.exe`:

- **Checker kit auto-refresh:** the kit (currently `2026-12-11.9`, including a native Windows VC8 `dumpbin.exe /disasm` fallback for aligned x86 assembly diffs) is downloaded from the coordinator, SHA-256 verified, and extracted under a protected-root tar guard in [`kit_setup.ts`](packages/server/src/aesir/kit_setup.ts). Live upgrades such as `2026-12-10.5` → `2026-12-11.9` happen without reinstalling the app.
- **Server-driven `client_policy`:** the coordinator may return `aesir-client-policy/1` budgets and advisory instructions via [`client_policy.ts`](packages/server/src/aesir/client_policy.ts). The client strictly validates, bounds, and sanitizes every field, clamped to hard local safety bounds so a misconfigured server can never brick a client or widen local sandbox permissions.

| Budget | Default | Hard local bounds |
|---|---:|---:|
| Max checks per unit | 15 | 1–50 |
| Max turns per unit | 40 | 8–400 |
| Unit timeout | 15 min | 5 min – 4 h |

You only need to download a new bundle when the launcher, server, UI, or embedded Python itself changes.

## AI Providers

No provider is pre-selected for fresh users. Pick freely in the UI and switch at any time; per-provider keys and models are remembered independently in [`config.ts`](packages/server/src/aesir/config.ts), with the registry in [`providers.ts`](packages/server/src/aesir/providers.ts):

- OpenRouter
- OpenCode Go
- Google Gemini
- Anthropic Claude
- OpenAI
- DeepSeek
- Meta AI
- Custom OpenAI-Compatible Endpoint (for example Kilo, FreeAI, Cheaper Inference, Ollama, or LM Studio)

Model discovery is 3-tier: live `GET {baseURL}/models` with your key → remote catalog from the coordinator → bundled list. Saved keys are synced into the live OpenCode credential store via `POST /api/credential`; a pool-wide `401` is a fatal stop surfaced in the UI.

## Security, Privacy & Unsigned Build Transparency

See [`SECURITY.md`](SECURITY.md) and [`.github/workflows/aesir-windows-release.yml`](.github/workflows/aesir-windows-release.yml).

**Local-first controls:**

- Loopback-only server (`127.0.0.1`); per-run 256-bit BCrypt-random `AESIR_LAUNCHER_TOKEN` plus HTTP Basic Auth, injected origin-locked to loopback in [`webview.rs`](aesir-launcher/src/webview.rs) and never exposed to page script.
- Kill-on-close Windows Job Object in [`job.rs`](aesir-launcher/src/job.rs): if the launcher is killed, the bundled server does not orphan.
- Workspace-jailed tool permissions in [`prompts.ts`](packages/server/src/aesir/prompts.ts), denying checker flags such as `--flags`, `--decomp`, `--batch`, `--tu-manifest`, `--units`, and `--exceptions`, and narrowing MCP tools to `save_draft` / `submit` / `giveup`.
- Protected tar-root denylist and extraction limits in [`kit_setup.ts`](packages/server/src/aesir/kit_setup.ts); secret redaction in [`providers.ts`](packages/server/src/aesir/providers.ts) and [`config.ts`](packages/server/src/aesir/config.ts) — config replies never echo raw keys.
- GoG binaries are hashed and compiled against strictly locally in [`gog_detect.ts`](packages/server/src/aesir/gog_detect.ts); they are never uploaded.

**Why SmartScreen may warn:** release artifacts are **unsigned**. Unsigned Rust + Bun-compiled binaries commonly trigger SmartScreen and antivirus heuristics on first run. If you downloaded the bundle from GitHub Releases and verified its SHA-256 (above), choose **More info → Run anyway**.

**How to audit:** every release is built by [`.github/workflows/aesir-windows-release.yml`](.github/workflows/aesir-windows-release.yml) from this source tree, staged and smoke-tested by [`script/aesir-pack-windows.ts`](script/aesir-pack-windows.ts), and published with a `.zip.sha256`. You can rebuild from source (below) and compare. If you prefer signed CLI harnesses, see the developer / CLI / MCP guide at https://nwn2.dnd35tools.top/join.html.

## Build & Test From Source

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Prerequisites: Bun **1.4.4**, Rust per [`aesir-launcher/rust-toolchain.toml`](aesir-launcher/rust-toolchain.toml), and Python 3.12 for checker scripts.

```bash
bun install --frozen-lockfile

# Server Aesir tests (via the package wrapper; do not run bun test at the root)
bun run --cwd packages/server test test/aesir/

# Launcher tests (pure logic runs on any OS; GUI code is cfg(windows))
cargo test --manifest-path aesir-launcher/Cargo.toml

# Run the CLI from source
bun run --cwd packages/cli src/index.ts aesir --port 0
# -> prints AESIR_READY http://127.0.0.1:<port>, then GET /aesir/health, POST /aesir/shutdown

# Dry-run the Windows packer on Linux (prints the plan, writes nothing)
bun run script/aesir-pack-windows.ts --dry-run
```

Verified on `aesir-v0.2.1`:

| Suite | Result |
|---|---|
| `packages/server/test/aesir/` | 305/305 pass — 3,735 assertions across 13 test files |
| `packages/cli/test/aesir.test.ts` | 15/15 pass — 81 assertions |
| `aesir-launcher` (`cargo test`) | 38/38 pass |
| `bun run lint && bun run typecheck` | 40/40 tasks, 0 errors |

## Upstream Attribution & License

Project Aesir Contributor is built on top of the OpenCode AI coding-agent engine, forked from [`anomalyco/opencode`](https://github.com/anomalyco/opencode) (upstream remote `upstream`, default branch `dev`; this fork's default branch is `aesir`).

OpenCode is released under the **MIT License**. Project Aesir additions in this repository are likewise distributed under the MIT License — see [`LICENSE`](LICENSE).

*Neverwinter Nights 2* is a trademark of its respective owners. This is a community decompilation project; you must own a legitimate GoG copy of *Neverwinter Nights 2 Complete* patch 1.23 to contribute.
