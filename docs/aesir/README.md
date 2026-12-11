# Project Aesir — developer / maintainer README

AesirContributor is a small Windows app that helps Neverwinter Nights 2 (GoG 1.23) owners contribute their machine to restoring the game to byte-perfect source. One double-click starts everything; the contributor's game files never leave their computer.

This repo is a **fork of [`anomalyco/opencode`](https://github.com/anomalyco/opencode)** (upstream remote `upstream`, default branch `dev`). The default branch here is `aesir`, so visitors immediately see Project Aesir Contributor. Repository: <https://github.com/kylechoidev/aesir-opencode>

> **Current vs. historical:** [`ARCHITECTURE.md`](ARCHITECTURE.md) is the current implementation reference for the shipped **v0.2.1** code. The numbered specs in this folder and the gates under `release_check/` are historical design specs and audit gates from development. They remain valuable for rationale and history, but where they differ from v0.2.1 code, the code and `ARCHITECTURE.md` win.

## Start here

| Read first | Status | What it is |
|---|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | **Current — v0.2.1** | Complete technical architecture: process diagram, module-by-module breakdown of `packages/server/src/aesir/`, the v0.2.1 subsystems (server-driven `client_policy`, kit auto-refresh, OpenCode v2 token accounting, canonical `decomp/` workspace), security model, and the full test inventory. |
| [packages/aesir-ui/README.md](../../packages/aesir-ui/README.md) | **Current** | Contributor UI contract for `packages/aesir-ui/`: files, experience contract, endpoints used, SSE events, launcher integration, and privacy notes. |
| [01_server_arch.md](01_server_arch.md) – [06_e2e_contract_audit.md](06_e2e_contract_audit.md) | Historical design specs | The original design intent for the server, providers, hybrid loop, launcher/CI, security audit, and end-to-end contract audit. |
| [release_check/](release_check/) | Historical audit gates | Release gates used to audit earlier builds. Kept for traceability; not a description of current v0.2.1 behaviour. |

Project website: <https://nwn2.dnd35tools.top> · Developer / CLI / MCP guide: <https://nwn2.dnd35tools.top/join.html>

## Documentation map

### Current architecture (v0.2.1)

| Doc | Covers |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Shipped v0.2.1 implementation reference. Start here for how the launcher, server, worker pool, coordinator client, kit setup, GoG detection, providers, config, pairing, and UI fit together today. |
| [packages/aesir-ui/README.md](../../packages/aesir-ui/README.md) | Current UI contract: zero-build vanilla UI, SETI@home experience, SSE handling, provider switching, pairing, and setup cards. |

### Design specs (historical)

| Doc | Original subject |
|---|---|
| [01_server_arch.md](01_server_arch.md) | Forked OpenCode server architecture and the real OpenCode server APIs the hybrid loop is wired to. |
| [02_providers_spec.md](02_providers_spec.md) | Curated provider registry, model references, and provider configuration design. |
| [03_hybrid_loop_spec.md](03_hybrid_loop_spec.md) | Hybrid SETI@home loop: deterministic `agent_id`, GoG detection, coordinator REST/MCP contract, one-session-per-unit worker pool, prompts and permissions. |
| [04_launcher_ci_spec.md](04_launcher_ci_spec.md) | Rust WebView2 launcher, launcher auth, and Windows release CI design. |
| [05_security_audit.md](05_security_audit.md) | Security audit notes from development. |
| [06_e2e_contract_audit.md](06_e2e_contract_audit.md) | End-to-end contract audit notes from development. |

### Release-check gates (historical)

| Doc | Original subject |
|---|---|
| [01_functional_gate.md](release_check/01_functional_gate.md) | Functional release gate. |
| [02_providers_gate.md](release_check/02_providers_gate.md) | Providers release gate. |
| [03_security_gate.md](release_check/03_security_gate.md) | Security release gate. |
| [04_packaging_ux_gate.md](release_check/04_packaging_ux_gate.md) | Packaging and UX release gate. |
| [05_coord_and_fork_gate.md](release_check/05_coord_and_fork_gate.md) | Coordinator and fork release gate. |

## What Aesir adds on top of upstream

Aesir adds exactly the pieces below on top of upstream — nothing else is modified unless a fix is needed to build:

| Piece | Where | What it is |
|---|---|---|
| Forked OpenCode server | `packages/server/src/aesir/`, `packages/cli` (`opencode aesir`) | The `aesir` subcommand + `/aesir/*` routes (health, shutdown, pick-folder, SSE, pairing, setup, providers, worker start/stop). Config, GoG detection (`gog_detect.ts`), One-Click kit + VC++ 2005 SP1 toolchain setup (`kit_setup.ts`), GitHub device pairing (`pairing.ts`), coordinator REST/MCP client (`coord_client.ts`), and the hybrid worker pool (`hybrid_pool.ts`, Helpers 1–12) that drives one OpenCode session per helper — one `llm.stream` step at a time — with checker prompts/permission allowlists from `prompts.ts`. |
| Provider registry | `packages/server/src/aesir/providers.ts`, `packages/server/src/aesir/config.ts` | 8 curated, neutral providers (`openrouter`, `opencode_go`, `gemini`, `anthropic`, `openai`, `deepseek`, `meta_ember`, `custom`) — **none pre-selected**. Display names: OpenRouter, OpenCode Go, Google Gemini, Anthropic Claude, OpenAI, DeepSeek, Meta AI, and Custom OpenAI-Compatible Endpoint. 3-tier model discovery: live `GET {baseURL}/models` with the user's key → remote catalog from the coordinator (host-pinned, cached 1 h) → bundled list. Saved keys are synced into the live OpenCode credential store via `POST /api/credential` (per-provider `integrationID`, e.g. `gemini → google`); a pool-wide 401 is a fatal stop surfaced in the UI. |
| Rust WebView2 launcher | `aesir-launcher/` → `AesirContributor.exe` | Tiny native window (~1.5 MB, GUI subsystem, embedded icon). Spawns the bundled `opencode.exe aesir --port 0` (argv vector, `CREATE_NO_WINDOW`, token via env only), waits for its `AESIR_READY` line, polls `GET /aesir/health`, shows the UI in WebView2, injects the per-launch credential header origin-locked to loopback and seeds an HttpOnly/Strict session cookie (the token is never exposed to page script), hands external links to the system browser, offers a native folder picker over IPC, prompts to install WebView2 if missing, and on close runs `POST /aesir/shutdown` then exits. Single-instance mutex, kill-on-close Job Object, log at `%LOCALAPPDATA%\AesirContributor\launcher.log`. |
| Aesir SETI@home UI | `packages/aesir-ui/` (`index.html`, `styles.css`, `app.js`, `graph.js`) | Static page served by the server, no build step: GoG folder auto-detect/Browse, One-Click Setup, GitHub pairing, provider picker with ↻ Refresh (live models) + Test Connection, Helpers (1–12) next to ▶ Start Helping, live helper cards, breathing activity + bytes/functions graph, Token Meter with velocity commentary and AI `[QUIP]` bubble, loud fatal banner, activity feed + Technical Log. See [`packages/aesir-ui/README.md`](../../packages/aesir-ui/README.md). |
| Bundled Python 3.12 | `python/` in the shipped zip (not in git) | Official embeddable build, pinned 3.12.10 + SHA-256, downloaded/verified at pack time. Runs the stdlib-only checker/toolchain scripts (`nwn2check.py`, `nwn2lint.py`, `setup_toolchain.py`), which are **not** in the zip — One-Click Setup downloads the kit from the coordinator on first run. Ships `_sqlite3.pyd` + `sqlite3.dll` + `python312.zip`, so `sqlite3`, `ssl`, `ctypes`, `zipfile`, `tarfile`, `hashlib`, `urllib.request`, `subprocess`, … all import. `import site` stays commented out (no pip / site-packages) — see `script/aesir-pack-windows.ts`. |

For the module-by-module breakdown of the server stack, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Verified v0.2.1 release identity

| Item | Value |
|---|---|
| Latest release tag | `aesir-v0.2.1` |
| Release commit | `8d74d882e8a9babb98485def7042cfd499643fa2` |
| Windows bundle | `AesirContributor-win64.zip` (148,591,835 bytes) |
| Bundle SHA-256 | `52c1bebb15e99c6c43688bf555c6919482a9018f9ea2a18371ac72442cc7aac2` |
| Embedded Python | 3.12.10 embed-amd64, SHA-256 `4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3` |
| Download (stable link) | <https://github.com/kylechoidev/aesir-opencode/releases/latest/download/AesirContributor-win64.zip> (and `….zip.sha256`) |

Verified test counts on v0.2.1 (358 Aesir tests in total; full inventory in [ARCHITECTURE.md](ARCHITECTURE.md#7-test-suite-inventory)):

- `packages/server/test/aesir/`: 305/305 pass (3,735 assertions across 13 test files)
- `packages/cli/test/aesir.test.ts`: 15/15 pass (81 assertions)
- `aesir-launcher` (`cargo test`): 38/38 pass
- Full monorepo `bun run lint && bun run typecheck`: 40/40 tasks, 0 errors

## Layout quick map

```
aesir-launcher/      Rust crate (own workspace; NOT a member of packages/cli-rs)
aesir-assets/        AesirContributor.ico, known_binaries.json (GoG 1.23 SHA-256 manifest), aesir.css
packages/aesir-ui/   SETI@home static UI (no build)
packages/server/src/aesir/ + test/aesir/   server logic + tests (305 tests across 13 files on v0.2.1)
packages/cli/        CLI incl. `opencode aesir`; build.ts produces the standalone exe
script/aesir-pack-windows.ts   stages dist/AesirContributor/ + makes the release zip
.github/workflows/aesir-windows-release.yml   Linux gate -> Windows build/pack -> Release on aesir-v* tags
docs/aesir/          This index, ARCHITECTURE.md (current), historical specs 01-06, release_check/ gates 01-05
```

## Local dev / test

Prereqs: Bun **1.4.4** (pinned via `packageManager`), Rust per `aesir-launcher/rust-toolchain.toml`, Python 3.12 for checker scripts. No root test command — upstream blocks `bun test` at the root on purpose; use the package wrappers.

```bash
bun install --frozen-lockfile

# Server Aesir tests (305 tests, 13 files) — via the package wrapper (isolated HOME/XDG):
bun run --cwd packages/server test test/aesir/

# Launcher tests (pure logic runs on any OS; GUI code is cfg(windows)):
cargo test --manifest-path aesir-launcher/Cargo.toml
cargo fmt --manifest-path aesir-launcher/Cargo.toml -- --check

# Run the CLI from source:
bun run --cwd packages/cli src/index.ts aesir --port 0
#   -> prints AESIR_READY http://127.0.0.1:<port>, then GET /aesir/health, POST /aesir/shutdown

# Dry-run the Windows packer on Linux (prints the full staging/smoke plan, writes nothing):
bun run script/aesir-pack-windows.ts --dry-run

# Real Windows pack (Windows host; builds must already exist):
#   cd packages/cli && $env:OPENCODE_TARGET="windows-x64"; bun run build
#   cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path aesir-launcher/Cargo.toml
bun run script/aesir-pack-windows.ts            # + --skip-smoke / --skip-download / --enable-site / --version VER
#   -> dist/AesirContributor-win64.zip + .zip.sha256
```

Packer smokes on Windows (all mandatory, all fatal): `opencode.exe --version` contains ` v`; `python/python.exe -I -c "import sqlite3, ssl, urllib.request, ctypes, zipfile, tarfile, hashlib, json, subprocess; print('PY_OK')"` (+ extended audit incl. `sqlite3.sqlite_version`); live `opencode.exe aesir --port 0` → `AESIR_READY` → `GET /aesir/health` 200 → `POST /aesir/shutdown` → clean exit.

## Rebasing upstream `anomalyco/opencode`

Upstream's default branch is `dev` (remote `upstream`). Variant branches are numerous — always rebase onto `upstream/dev` explicitly, never a floating HEAD guess.

```bash
git fetch upstream
git switch aesir                      # our long-lived integration branch
git rebase upstream/dev               # resolve conflicts; upstream files win except aesir-owned paths
bun install --frozen-lockfile         # lockfile may have moved
bun run --cwd packages/server test test/aesir/
cargo test --manifest-path aesir-launcher/Cargo.toml
git push --force-with-lease origin aesir
```

Conflict policy: changes under `packages/server/src/aesir/`, `packages/aesir-ui/`, `aesir-launcher/`, `aesir-assets/`, `script/aesir-pack-windows.ts`, `.github/workflows/aesir-windows-release.yml`, and `docs/aesir/` are ours — keep ours. Everything else is upstream's — take theirs, then re-verify the `opencode aesir` contract (ready line, `/aesir/health`, `/aesir/shutdown`) still matches `aesir-launcher/src/server.rs`.

## Triggering Windows releases

Workflow: `.github/workflows/aesir-windows-release.yml`. It runs `test-linux` first (Bun 1.4.4 + `bun install --frozen-lockfile`, server Aesir tests, `cargo test`), then `build-windows` on `windows-latest` (Bun CLI build with `OPENCODE_TARGET=windows-x64`, Rust release build with `crt-static`, `bun run script/aesir-pack-windows.ts` incl. all smokes, artifact upload). Triggers:

- **Tag `aesir-v<version>`** — full pipeline + a GitHub Release with `AesirContributor-win64.zip` + `.zip.sha256` attached automatically:

  ```bash
  git tag aesir-v0.2.0 && git push origin aesir-v0.2.0
  ```

- **`workflow_dispatch`** (Actions tab; optional `version` input) — builds and uploads the workflow artifact; no Release unless dispatched on an `aesir-v*` tag.
- **Push to `aesir`** — builds and smoke-tests; uploads the artifact only.

Artifacts are **unsigned** (SmartScreen may warn on first run; the public guide tells users **More info → Run anyway**). Public download links should use `https://github.com/kylechoidev/aesir-opencode/releases/latest/download/AesirContributor-win64.zip` (and `….zip.sha256`) so they never go stale across tags.

Known limitation (release check R4): on Windows the AI's shell tool runs PowerShell, and a bundled-Python path containing spaces is displayed as `"C:\…\python.exe" -I …`. PowerShell needs the `&` call operator in front of a quoted command, and the checker allowlist is anchored to the display string. Until the server emits and allows `& "…"`, the user guide tells contributors to extract to a folder with no spaces (`C:\AesirContributor`). The packer's spaced-path smoke covers the launcher → server → Python argv path, not that PowerShell path. Python stays pinned to 3.12.10 by SHA-256 in both the workflow `env:` and `script/aesir-pack-windows.ts` — bumping it means re-verifying the python.org listing/hash (spec §3.4) and updating both places.

## Operating principles

- **Never print, log, or commit secrets** (provider keys, agent ids/tokens, `OPENCODE_PASSWORD`). Config stores only a masked hint; the launcher password is per-launch and in-memory only.
- **Game files stay on the contributor's machine.** The coordinator only ever receives decompiled source + match evidence, never `game_data/` binaries. GoG binaries are hashed and compiled against strictly locally; they are never uploaded.
- **Strictly BYOB:** GoG Neverwinter Nights 2 Complete patch 1.23 only, not Aspyr EE.
- **Neutral provider choice:** no provider is pre-selected. Contributors freely pick among OpenRouter, OpenCode Go, Google Gemini, Anthropic Claude, OpenAI, DeepSeek, Meta AI, and Custom OpenAI-Compatible Endpoint, and can switch at any time with per-provider keys and models remembered independently.
