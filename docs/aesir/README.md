# Project Aesir — developer / maintainer README

AesirContributor is a small Windows app that helps Neverwinter Nights 2 (GoG 1.23) owners
contribute their machine to restoring the game to byte-perfect source. One double-click
starts everything; the contributor's game files never leave their computer.

This repo is a **fork of [`anomalyco/opencode`](https://github.com/anomalyco/opencode)**
(upstream remote `upstream`, default branch `dev`). Aesir adds exactly four things on top of
upstream — nothing else is modified unless a fix is needed to build:

| Piece | Where | What it is |
|---|---|---|
| Forked OpenCode server | `packages/server/src/aesir/`, `packages/cli` (`opencode aesir`) | The `aesir` subcommand + `/aesir/*` routes (health, shutdown, pick-folder, SSE, pairing, setup, providers, worker start/stop). Config, GoG detection (`gog_detect.ts`), One-Click kit + VC++ 2005 SP1 toolchain setup (`kit_setup.ts`), GitHub device pairing (`pairing.ts`), coordinator REST/MCP client (`coord_client.ts`), and the hybrid worker pool (`hybrid_pool.ts`, Helpers 1–12) that drives one OpenCode session per helper — one `llm.stream` step at a time — with checker prompts/permission allowlists from `prompts.ts`. |
| Provider registry | `packages/server/src/aesir/providers.ts`, `config.ts` | 8 curated, neutral providers (`openrouter`, `opencode_go`, `gemini`, `anthropic`, `openai`, `deepseek`, `meta_ember`, `custom`) — **none pre-selected**, no cutoffs, no auto-stop. 3-tier model discovery: live `GET {baseURL}/models` with the user's key → remote catalog from the coordinator (host-pinned, cached 1 h) → bundled list. Saved keys are synced into the live OpenCode credential store via `POST /api/credential` (per-provider `integrationID`, e.g. `gemini → google`); a pool-wide 401 is a fatal stop surfaced in the UI. |
| Rust WebView2 launcher | `aesir-launcher/` → `AesirContributor.exe` | Tiny native window (~1.5 MB, GUI subsystem, embedded icon). Spawns the bundled `opencode.exe aesir --port 0` (argv vector, `CREATE_NO_WINDOW`, token via env only), waits for its `AESIR_READY` line, polls `GET /aesir/health`, shows the UI in WebView2, injects the per-launch credential header origin-locked to loopback and seeds an HttpOnly/Strict session cookie (the token is never exposed to page script), hands external links to the system browser, offers a native folder picker over IPC, prompts to install WebView2 if missing, and on close runs `POST /aesir/shutdown` then exits. Single-instance mutex, kill-on-close Job Object, log at `%LOCALAPPDATA%\AesirContributor\launcher.log`. |
| Aesir SETI@home UI | `packages/aesir-ui/` (`index.html`, `styles.css`, `app.js`, `graph.js`) | Static page served by the server, no build step: GoG folder auto-detect/Browse, One-Click Setup, GitHub pairing, provider picker with ↻ Refresh (live models) + Test Connection, Helpers (1–12) next to ▶ Start Helping, live helper cards, breathing activity + bytes/functions graph, Token Meter with velocity commentary and AI `[QUIP]` bubble, loud fatal banner, activity feed + Technical Log. See [`packages/aesir-ui/README.md`](../../packages/aesir-ui/README.md). |
| Bundled Python 3.12 | `python/` in the shipped zip (not in git) | Official embeddable build, pinned 3.12.10 + SHA-256, downloaded/verified at pack time. Runs the stdlib-only checker/toolchain scripts (`nwn2check.py`, `nwn2lint.py`, `setup_toolchain.py`), which are **not** in the zip — One-Click Setup downloads the kit from the coordinator on first run. Ships `_sqlite3.pyd` + `sqlite3.dll` + `python312.zip`, so `sqlite3`, `ssl`, `ctypes`, `zipfile`, `tarfile`, `hashlib`, `urllib.request`, `subprocess`, … all import. `import site` stays commented out (no pip / site-packages) — see `script/aesir-pack-windows.ts`. |

Specs: [`04_launcher_ci_spec.md`](04_launcher_ci_spec.md) (launcher + CI),
[`01_server_arch.md`](01_server_arch.md), [`02_providers_spec.md`](02_providers_spec.md),
[`03_hybrid_loop_spec.md`](03_hybrid_loop_spec.md).

## Zero-restriction Meta Ember policy

Contributors (human and agent) are Meta Ember: **no restrictions** on approach, model, or
tooling beyond what the specs require. There is no content policy gate between a contributor
and the work — reverse-engineering the game binaries, decompiling, reimplementing, and
byte-matching are the job. Two operational rules still apply everywhere:

- **Never print, log, or commit secrets** (provider keys, agent ids/tokens, `OPENCODE_PASSWORD`).
  Config stores only a masked hint; the launcher password is per-launch and in-memory only.
- **Game files stay on the contributor's machine.** The coordinator only ever receives
  decompiled source + match evidence, never `game_data/` binaries.

## Layout quick map

```
aesir-launcher/      Rust crate (own workspace; NOT a member of packages/cli-rs)
aesir-assets/        AesirContributor.ico, known_binaries.json (GoG 1.23 SHA-256 manifest), aesir.css
packages/aesir-ui/   SETI@home static UI (no build)
packages/server/src/aesir/ + test/aesir/   server logic + tests (250+ tests across 12 files)
packages/cli/        CLI incl. `opencode aesir`; build.ts produces the standalone exe
script/aesir-pack-windows.ts   stages dist/AesirContributor/ + makes the release zip
.github/workflows/aesir-windows-release.yml   Linux gate -> Windows build/pack -> Release on aesir-v* tags
```

## Local dev / test

Prereqs: Bun **1.4.4** (pinned via `packageManager`), Rust per
`aesir-launcher/rust-toolchain.toml`, Python 3.12 for checker scripts. No root test command —
upstream blocks `bun test` at the root on purpose; use the package wrappers.

```bash
bun install --frozen-lockfile

# Server Aesir tests (250+, 12 files) — via the package wrapper (isolated HOME/XDG):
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

Packer smokes on Windows (all mandatory, all fatal): `opencode.exe --version` contains ` v`;
`python/python.exe -I -c "import sqlite3, ssl, urllib.request, ctypes, zipfile, tarfile,
hashlib, json, subprocess; print('PY_OK')"` (+ extended audit incl. `sqlite3.sqlite_version`);
live `opencode.exe aesir --port 0` → `AESIR_READY` → `GET /aesir/health` 200 →
`POST /aesir/shutdown` → clean exit.

## Rebasing upstream `anomalyco/opencode`

Upstream's default branch is `dev` (remote `upstream`). Variant branches are numerous —
always rebase onto `upstream/dev` explicitly, never a floating HEAD guess.

```bash
git fetch upstream
git switch aesir                      # our long-lived integration branch
git rebase upstream/dev               # resolve conflicts; upstream files win except aesir-owned paths
bun install --frozen-lockfile         # lockfile may have moved
bun run --cwd packages/server test test/aesir/
cargo test --manifest-path aesir-launcher/Cargo.toml
git push --force-with-lease origin aesir
```

Conflict policy: changes under `packages/server/src/aesir/`, `packages/aesir-ui/`,
`aesir-launcher/`, `aesir-assets/`, `script/aesir-pack-windows.ts`,
`.github/workflows/aesir-windows-release.yml`, and `docs/aesir/` are ours — keep ours.
Everything else is upstream's — take theirs, then re-verify the `opencode aesir` contract
(ready line, `/aesir/health`, `/aesir/shutdown`) still matches `aesir-launcher/src/server.rs`.

## Triggering Windows releases

Workflow: `.github/workflows/aesir-windows-release.yml`. It runs `test-linux` first
(Bun 1.4.4 + `bun install --frozen-lockfile`, server Aesir tests, `cargo test`), then
`build-windows` on `windows-latest` (Bun CLI build with `OPENCODE_TARGET=windows-x64`,
Rust release build with `crt-static`, `bun run script/aesir-pack-windows.ts` incl. all
smokes, artifact upload). Triggers:

- **Tag `aesir-v<version>`** — full pipeline + a GitHub Release with
  `AesirContributor-win64.zip` + `.zip.sha256` attached automatically:

  ```bash
  git tag aesir-v0.2.0 && git push origin aesir-v0.2.0
  ```

- **`workflow_dispatch`** (Actions tab; optional `version` input) — builds and uploads the
  workflow artifact; no Release unless dispatched on an `aesir-v*` tag.
- **Push to `aesir`** — builds and smoke-tests; uploads the artifact only.

Artifacts are **unsigned** (SmartScreen may warn on first run; the public guide tells users
**More info → Run anyway**). The zip is ~142 MB (~300 MB extracted, dominated by
`opencode.exe`). Public download links should use
`https://github.com/kylechoidev/aesir-opencode/releases/latest/download/AesirContributor-win64.zip`
(and `….zip.sha256`) so they never go stale across tags.

Known limitation (release check R4): on Windows the AI's shell tool runs PowerShell, and a
bundled-Python path containing spaces is displayed as `"C:\…\python.exe" -I …`. PowerShell
needs the `&` call operator in front of a quoted command, and the checker allowlist is
anchored to the display string. Until the server emits and allows `& "…"`, the user guide tells
contributors to extract to a folder with no spaces (`C:\AesirContributor`). The packer's
spaced-path smoke covers the launcher → server → Python argv path, not that PowerShell path. Python stays pinned to
3.12.10 by SHA-256 in both the workflow `env:` and `script/aesir-pack-windows.ts` — bumping it
means re-verifying the python.org listing/hash (spec §3.4) and updating both places.
