# Project Aesir Contributor — Architecture

`kylechoidev/aesir-opencode` v0.2.1 is a fork of `anomalyco/opencode` that adds a Windows contributor app for restoring Neverwinter Nights 2 (GoG Complete, patch 1.23) to byte-perfect source. It is strictly BYOB: the contributor's GoG binaries are hashed and used locally only, and are never uploaded. The coordinator receives only decompiled source and match evidence.

Related specs in this repo: `docs/aesir/README.md`, `docs/aesir/01_server_arch.md`, `docs/aesir/02_providers_spec.md`, `docs/aesir/03_hybrid_loop_spec.md`, `docs/aesir/04_launcher_ci_spec.md`, `docs/aesir/05_security_audit.md`, `docs/aesir/06_e2e_contract_audit.md`.

## 1. Release identity (v0.2.1)

| Item | Value |
|---|---|
| Repository | `https://github.com/kylechoidev/aesir-opencode` (fork of `anomalyco/opencode`) |
| Default branch | `aesir` (switched from upstream `dev`) |
| Release tag | `aesir-v0.2.1` |
| Release commit | `8d74d882e8a9babb98485def7042cfd499643fa2` |
| Windows bundle | `AesirContributor-win64.zip` — 148,591,835 bytes |
| Bundle SHA-256 | `52c1bebb15e99c6c43688bf555c6919482a9018f9ea2a18371ac72442cc7aac2` |
| Download (stable) | `https://github.com/kylechoidev/aesir-opencode/releases/latest/download/AesirContributor-win64.zip` (+ `.zip.sha256`) |
| Project website | `https://nwn2.dnd35tools.top` |
| Developer / CLI / MCP guide | `https://nwn2.dnd35tools.top/join.html` |
| Coordinator base URL | `https://nwn2.dnd35tools.top` (`DEFAULT_COORDINATOR_BASE_URL` in `kit_setup.ts`) |
| Embedded Python | 3.12.10 embed-amd64, pinned SHA-256 `4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3` |
| Bun | 1.4.4 (pinned via `packageManager`) |
| Launcher crate | `aesir-contributor` 0.1.0, edition 2024, `rust-version = "1.85"`, binary `AesirContributor` (crate version is distinct from app v0.2.1) |
| Aesir test total | 358 tests: 305 server + 15 CLI + 38 launcher `cargo test` (see §7) |
| Full monorepo check | `bun run lint && bun run typecheck`: 40/40 tasks, 0 errors |

Release pipeline: `.github/workflows/aesir-windows-release.yml` runs a Linux gate (`test-linux`: Bun 1.4.4, server Aesir tests, `cargo test`), then `build-windows` on `windows-latest` (Bun CLI build with `OPENCODE_TARGET=windows-x64`, Rust release build with `crt-static`, `bun run script/aesir-pack-windows.ts` including all smokes), then publishes a GitHub Release on `aesir-v*` tags. Artifacts are unsigned.

## 2. Process and trust-boundary diagram

```
[User]
  | double-click AesirContributor.exe
  v
[aesir-launcher/ — Rust WebView2] --spawn: Job Object, CREATE_NO_WINDOW,
  |  single-instance mutex, token via env only        token via env only
  |  waits for AESIR_READY line + GET /aesir/health
  |                                                    |
  | origin-locked loopback UI only                     v
  |                                          [opencode.exe aesir --port 0]
  v                                                    | binds 127.0.0.1 only
[packages/aesir-ui/ in WebView2]                       | router.ts auth -> routes.ts
  | external https/mailto -> system browser            v
  | folder-picker IPC -> launcher          [hybrid_pool.ts: 1 unit = 1 fresh
  |                                          OpenCode session, Helpers 1-12]
  |                                                    |            |
  +--- SSE /aesir/events + REST /aesir/* --------------+            |
                                                                       v
  [Local decomp/ workspace]                              [Coordinator HTTPS]
  GoG 1.23 binaries hashed locally,                      claim / submit / giveup,
  compiled against locally, never uploaded               client_policy, kit download
                                                         only decompiled source +
                                                         match evidence flows out

  Kit: kit_setup.ts pinned SHA-256 download <--- coordinator (same-origin)
  Providers: live GET {baseURL}/models with the user's key, server-side only
```

| Boundary | Control | Where |
|---|---|---|
| Loopback server | Bind `127.0.0.1` only. `GET /aesir/health` is unauthenticated liveness; all other `/aesir/*` requires the launcher credential (`Authorization: Bearer <AESIR_LAUNCHER_TOKEN>`, `X-Aesir-Launcher-Token`, stock Basic `opencode:<password>` fallback, or pairing-session cookie via `authorizedRequest`). | `router.ts`, `routes.ts` |
| Page script | Per-launch 256-bit BCrypt random `AESIR_LAUNCHER_TOKEN`; WebView2 Authorization injection is origin-locked to loopback and an HttpOnly/Strict session cookie is seeded — the token is never exposed to page script. Only the launcher's own loopback origin may navigate in the WebView; external links open in the system browser. | `aesir-launcher/src/webview.rs`, `server.rs` |
| Process lifecycle | Kill-on-close Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`); job creation/assignment is strict fail-closed — no tolerated "run without a job" path (PROC-03). | `aesir-launcher/src/job.rs` |
| Coordinator policy | `client_policy` is strictly validated, bounded, and sanitized, and clamped to hard local safety bounds; a misconfigured server can never brick a client or widen local sandbox permissions. | `client_policy.ts` |
| Kit download | Same-origin pinned download with SHA-256 verification; strict two-pass `.tar.gz` extraction with path-traversal, symlink/hardlink, member-count and total-byte limits enforced before anything is written; protected-root tar denylist. | `kit_setup.ts` |
| Secrets | Secret redaction on every surfaced string; config replies are redacted (masked hints only, never raw keys); `scrub` in the controller facade. | `providers.ts`, `config.ts`, `coord_client.ts`, `routes.ts` |
| Game files | GoG binaries are only read / hashed / copied locally into the workspace; never uploaded. | `gog_detect.ts`, `aesir-assets/known_binaries.json` |
| Tool sandbox | Workspace-jailed session permissions; checker flags `--flags`/`--decomp`/`--batch`/`--tu-manifest`/`--units`/`--exceptions` denied; MCP tools narrowed to `save_draft`/`submit`/`giveup`. | `prompts.ts` |

## 3. Launcher (`aesir-launcher/`)

Standalone Rust crate, deliberately **not** a member of the `packages/cli-rs` workspace: the empty `[workspace]` table in `aesir-launcher/Cargo.toml` pins it as its own workspace root, so `cargo test --manifest-path aesir-launcher/Cargo.toml` builds with `aesir-launcher/target/` and `aesir-launcher/Cargo.lock`. `serde_json = "=1.0.157"` is used on every platform; the GUI stack is Windows-only (`tao = "=0.38.0"`, `wry = "=0.58.2"`, `rfd = "=0.18.0"`, `webview2-com = "=0.39.1"`, `windows = "=0.62.2"`, `png = "=0.18.1"`, `windows-sys = "=0.61.2"`, build-dep `winresource = "=0.1.34"`), so pure logic compiles and tests on Linux and off-Windows `main` is a stub. Release profile: `lto = "thin"`, `codegen-units = 1`, `strip = "symbols"`. Log: `%LOCALAPPDATA%\AesirContributor\launcher.log`.

| File | Role |
|---|---|
| `aesir-launcher/src/main.rs` | Entry point: single-instance mutex, per-run token generation, spawn orchestration, WebView2 window (1120x780, min 900x640, dark), shutdown sequence, exit codes. |
| `aesir-launcher/src/server.rs` | Bundled-server lifecycle: token, locating/spawning `opencode.exe`, the `AESIR_READY <url>` stdout contract, loopback health/shutdown HTTP. Pure logic is unit-tested on any OS; the spawn itself is `#[cfg(windows)]`. |
| `aesir-launcher/src/webview.rs` | WebView2 window: navigation gating, external-link handoff, native folder-picker IPC bridge, embedded-ICO window icon, origin-locked Authorization header injection. Decision logic is cfg-free and unit-tested on Linux. |
| `aesir-launcher/src/job.rs` | Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (adapted from `packages/cli-rs/crates/util/src/win.rs`); no-op stub with the same API off Windows. |
| `aesir-launcher/build.rs` | Embeds `aesir-assets/AesirContributor.ico` as the exe's `RT_ICON` resource (the same file is embedded in `webview.rs` as `EMBEDDED_ICON` for the tao window icon). |
| `aesir-launcher/Cargo.toml`, `rust-toolchain.toml` | Crate manifest and pinned toolchain (see above). |

### Lifecycle

1. Take the single-instance mutex (`Local\` per-user scope); if an instance is already running, focus it via `FindWindowW` on the window title `Project Aesir Contributor`.
2. Generate a per-run loopback token and pass it to the child only via the `AESIR_LAUNCHER_TOKEN` environment variable.
3. Spawn the bundled `opencode.exe aesir --port 0` (argv vector, `CREATE_NO_WINDOW`, no console window) inside the kill-on-close Job Object.
4. Wait for the `AESIR_READY <url>` stdout line (30 s budget — first-run AV scans of a ~200 MB exe take seconds), then poll `GET /aesir/health`.
5. Open the Aesir UI in a native WebView2 window. Only the launcher's own loopback origin may navigate inside the webview; every external `https`/`mailto` link (GitHub `/approve`, provider key pages, …) opens in the system browser.
6. On window close: `POST /aesir/shutdown` with the token (8 s budget, so active claims can `giveup` cleanly), drop the child's stdin lease, wait briefly for exit (3 s), kill if needed, then drop the Job Object.

### Contracts

| Contract | Value |
|---|---|
| Ready line | `AESIR_READY <url>` on child stdout (`READY_TIMEOUT` = 30 s in `server.rs`) |
| Health | `GET /aesir/health` polled with Bearer-then-Basic |
| Shutdown | `POST /aesir/shutdown` awaited to completion before stdin/job teardown (`SHUTDOWN_TIMEOUT` = 8 s); child-exit wait `CHILD_EXIT_TIMEOUT` = 3 s |
| Token env var | `AESIR_LAUNCHER_TOKEN` (`LAUNCHER_TOKEN_ENV`); server binary name `opencode.exe` (`OPENCODE_EXE_NAME`) |
| Exit codes | `0` clean shutdown, `1` startup failure (shown to the user), `2` server exited unexpectedly mid-session |
| Folder picker | Native `IFileOpenDialog` via COM (`rfd`); IPC bridge in `webview.rs`, replies JSON-encoded (never hand-quoted paths) |

## 4. Server modules (`packages/server/src/aesir/`)

All 14 files. The stack is mounted only when `ServerOptions.aesir` is set (normal `opencode serve` never sees it): `router.ts` provides two composable Transforms for the listener in `packages/server/src/process.ts` — `createAesirRouter` for `/aesir/*` and `createAesirStaticRouter` for the SPA at `/` from `uiDir` (`AESIR_UI_DIR` when unset; `/api`, `/auth`, `/openapi.json`, `/aesir/*` always delegate untouched). The CLI entry is `opencode aesir` (`packages/cli/src/commands/handlers/aesir.ts`, assets in `packages/cli/src/services/aesir-assets.ts`). Hosts import from the barrel `index.ts` rather than individual modules.

| # | Module | Size | Responsibility / key exports and controls |
|---|---|---|---|
| 1 | `agent_id.ts` | 6,841 B | Deterministic, model-scoped `agent_id` derivation. `AGENT_ID_RE = /^[A-Za-z0-9._-]{1,32}$/`; `sanitizeHostSlug` (empty-after-sanitize ⇒ `"host"`). The coordinator binds `(handle, agent_id)` to the first `model` ever registered and never rebinds, so every `(providerId, modelId)` pair derives a new id — a provider/model switch can never produce `409 agent_model`. |
| 2 | `client_policy.ts` | 11,269 B | Server-driven contributor policy `aesir-client-policy/1` (`POLICY_SCHEMA`) and kit version comparison for zero-update operation. `CLIENT_FEATURES`: `client_policy/1`, `budget_enforcement/1`, `kit_autoupdate/1`. `POLICY_BOUNDS` hard-clamp budgets (see §5.1). Coordinator may return policy on `start_here` (global, optional `model_overrides`) and on `claim`/`packet` (unit, optional `unit_instructions`); every field is strictly validated, bounded, and sanitized. |
| 3 | `config.ts` | 28,417 B | Atomic JSON config store: `$AESIR_DATA_DIR` override, else `%LOCALAPPDATA%\AesirContributor` (Windows) or `~/.local/share/aesir-contributor` (Linux, honoring `$XDG_DATA_HOME`). Writes are tmp-file + rename with a `.bak` copy for corrupt-main recovery; files are `0600` on POSIX. `AesirConfig` remembers per-provider keys/models independently (`apiKeyByProvider`, `modelByProvider`, plus `gameDir`, `aesirApiKey`, `githubHandle`, `providerId`, `model`, `customBaseUrl`, `maxApiCalls`) so users can switch providers freely. |
| 4 | `coord_client.ts` | 27,372 B | Zero-dependency `fetch`-based coordinator REST client (port of `coord_client.py:29-216`). Single `_request` choke-point enforces a 4 MiB response cap, HTML-login-page detection, timeouts (AbortSignal + timer), secret redaction on every surfaced string, and `CoordError{status, code, payload}` with the coordinator's code parsed from its error envelope. |
| 5 | `gog_detect.ts` | 34,293 B | GoG NWN2 Complete 1.23 detection, SHA-256 verification, and BYOB staging (port of `gog_detect.py`). Original game binaries are only ever read / hashed / copied locally into the workspace; never uploaded. `CORE_VC8_FILES` lists the 8 `vc8_sp1` core binaries the doctor gates on. Hashes are checked against `aesir-assets/known_binaries.json`. |
| 6 | `hybrid_pool.ts` | 196,890 B | Hybrid SETI@home worker pool: `1 unit = 1 fresh OpenCode session`, created after the claim and destroyed after judging, never reused across units. Enforces deterministic model-scoped `agent_id` per slot and zero-penalty `giveup` on every abnormal exit (Stop, crash, timeout, unsubmitted unit) with the claim's own `agent_id`. Wired to real OpenCode server APIs (programmatic session create, MCP attach, prompt, SSE observation, abort). Prefers `prompts.ts` builders via cached dynamic `import("./prompts")`, then injected builders, then local fallbacks. No provider-specific date logic anywhere in this module. |
| 7 | `index.ts` | 1,711 B | Barrel for the server-side contributor stack. Re-exports from `routes.ts`: `AESIR_VERSION`, `AesirController`, `AesirEventHub`, `HttpProblem`, `createAesirRouter`, `createAesirStaticRouter`, `createHybridPool`, `createStubPool`, `launcherAuthMiddleware`, `pickFolderWindows`, `scrub`, plus types. |
| 8 | `kit_setup.ts` | 55,008 B | One-click kit + toolchain setup: bundled-Python resolution, same-origin pinned kit download with SHA-256 verification, strict two-pass `.tar.gz` extraction, toolchain staging, capability reports. No shell `tar`, no third-party tar dependency — native streaming gunzip + ustar parser with traversal/symlink/hardlink/member-count/total-byte limits enforced before anything is written. Limits: `MAX_KIT_MEMBERS` 5000, `MAX_KIT_FILE_BYTES` 200 MiB, `MAX_KIT_TOTAL_BYTES` 500 MiB, `MAX_COORD_RESPONSE_BYTES` 4 MiB, `MAX_TAR_PSEUDO_ENTRY_BYTES` 1 MiB. |
| 9 | `pairing.ts` | 9,594 B | GitHub RFC 8628 device-code pairing manager. State machine: `idle --start()--> awaiting-approval --token ok--> paired`; `slow_down` ⇒ interval += 5; `authorization_pending` ⇒ keep polling; `expired_token`/`access_denied` ⇒ `failed`; deadline ⇒ `expired`; any `--cancel()--> idle`. The received `ak_…` token is handed to the `persistKey` callback only — never stored on the object, never logged, never put in events (at most a redacted `ak_…last4` hint). |
| 10 | `prompts.ts` | 21,219 B | Solver prompts + session permission lockdown. `buildUnitSolvePrompt` is the initial user message for the one fresh session per unit; `buildAesirSessionPermissions` is the `Permission.Ruleset` passed at session create (session rules layer after agent rules, last matching rule wins). Nothing provider-specific is encoded: the controller passes `{providerID, modelID}` and the exact model-scoped `agent_id`. Workspace-jailed: denies `--flags`/`--decomp`/`--batch`/`--tu-manifest`/`--units`/`--exceptions`; MCP narrowed to `save_draft`/`submit`/`giveup`. Also renders coordinator notes via `renderCoordinatorNotes` from `client_policy.ts`. |
| 11 | `providers.ts` | 49,814 B | Curated provider registry: 8 neutral providers (`openrouter`, `opencode_go`, `gemini`, `anthropic`, `openai`, `deepseek`, `meta_ember`, `custom`) — **none pre-selected**, no cutoffs, no auto-stop. `AuthKind`: `bearer` \| `x-api-key` \| `x-goog-api-key`; `REDACTED = "[REDACTED]"`. 3-tier model discovery: live `GET {baseURL}/models` with the user's key → remote catalog from the coordinator (host-pinned, cached 1 h) → bundled list. Saved keys sync into the live OpenCode credential store via `POST /api/credential` (per-provider `integrationID`, e.g. `gemini → google`); a pool-wide 401 is a fatal stop surfaced in the UI. |
| 12 | `router.ts` | 25,134 B | Contributor mode for the listener in `process.ts`. `createAesirRouter`: `GET /aesir/health` unauthenticated liveness; everything else requires the launcher credential (Bearer / `X-Aesir-Launcher-Token` / Basic fallback / pairing cookie). `POST /aesir/shutdown` runs controller shutdown (give up active claims, then embedder `onShutdown`), flushes its 200, then triggers `requestExit` on a short delay so the response always reaches the launcher first. `createAesirStaticRouter`: Aesir SPA at `/` from `uiDir`. |
| 13 | `routes.ts` | 106,367 B | Local HTTP routes (Hono) + controller facade implementing every endpoint the UI and launcher expect, primary paths first with documented fallbacks as aliases (see §4.1). Exports `AesirController`, `AesirEventHub`, `launcherAuthMiddleware`, `scrub`, `pickFolderWindows`, `createStubPool`. |
| 14 | `types.ts` | 20,791 B | Shared types for the hybrid-loop server modules. Pure types, no runtime behaviour. Coordinator-facing shapes use snake_case (`CoordinatorModelRef {provider_id, model_id}`); internal shapes follow the `/aesir/*` contract (`ModelRef {providerID, id, variant?}`). |

### 4.1 Local HTTP surface (`routes.ts` / `router.ts`)

| Method & path | Purpose |
|---|---|
| `GET /aesir/health` | `{ ok, version, running, pid }` (unauthenticated liveness) |
| `POST /aesir/shutdown` | Stop pool (giveup active claims) + `onShutdown` |
| `GET /aesir/progress` | Coordinator `/api/v1/progress` (cached fallback) |
| `GET /aesir/config` / `POST /aesir/config` | Redacted config (never raw keys) / persist selection or key (write-only, redacted reply) |
| `GET /aesir/providers` | Curated providers + live models + selected |
| `POST /aesir/providers/test` | Cheap `models` probe (ephemeral key) |
| `POST /aesir/providers/models` | Live → remote catalog → built-in model discovery (typed-but-unsaved key is ephemeral) |
| `GET /aesir/gog/detect` / `POST /aesir/gog/verify` | Auto-detect candidates / verify a folder server-side |
| `POST /aesir/pick-folder` | Native folder dialog (Windows PowerShell fallback) |
| `GET /aesir/setup/status` | Setup snapshot |
| `POST /aesir/setup/run` (+ `/aesir/setup`) | One-click kit + toolchain setup; progress via SSE `setup_progress` |
| `POST /aesir/setup/auto-detect`, `POST /aesir/setup/browse-game` | UI fallback setup paths |
| `POST /aesir/pair/start` \| `GET /aesir/pair/status` \| `POST /aesir/pair/cancel` | GitHub device-code pairing |
| `POST /aesir/setup/key` | Manual Aesir-key fallback (validated + stored server-side) |
| `POST /aesir/worker/start` (+ `/aesir/start`) \| `POST /aesir/worker/stop` (+ `/aesir/stop`) | Start / Stop Helping |
| `GET /aesir/worker/status` (+ `/aesir/status`) | Full worker snapshot |
| `GET /aesir/events` | SSE: snapshot + live events + heartbeat |

## 5. Key v0.2.1 subsystems

### 5.1 Server-driven `client_policy` and hard budgets

The coordinator dynamically configures budgets and advisory instructions without requiring `.exe` reinstalls (zero-update client operation). Policy arrives on `start_here` (global scope, optional `model_overrides`) and on `claim`/`packet` (unit scope, optional `unit_instructions`). The client strictly validates, bounds, and sanitizes every field, then clamps to hard local safety bounds — a misconfigured server can never brick a client or widen local sandbox permissions.

| Bound | Default | Min | Max |
|---|---|---|---|
| `maxChecksPerUnit` | 15 | 1 | 50 |
| `maxTurnsPerUnit` | 40 | 8 | 400 |
| `unitTimeoutMs` | 15 min (`15 * 60_000`) | 5 min (`5 * 60_000`) | 4 h (`4 * 60 * 60_000`) |

Advertised client features (`CLIENT_FEATURES`): `client_policy/1`, `budget_enforcement/1`, `kit_autoupdate/1`. Schema: `aesir-client-policy/1` (`POLICY_SCHEMA` in `client_policy.ts`).

### 5.2 Automatic checker-kit refresh + Windows VC8 `dumpbin.exe /disasm` fallback

`kit_setup.ts` resolves the bundled Python, downloads the checker kit same-origin from the coordinator with SHA-256 verification, and extracts it under strict limits (see §4, module 8) including the protected-root tar extraction guard / protected tar root denylist. Kit refresh is automatic: e.g. the kit auto-upgraded `2026-12-10.5` → `2026-12-11.9` live on Windows, SHA-256 verified. Checker kit `2026-12-11.9` includes a native Windows VC8 `dumpbin.exe /disasm` fallback for aligned x86 assembly diffs.

The shipped zip contains only the pinned embedded Python 3.12.10 (`python/` in the zip, not in git; `_sqlite3.pyd` + `sqlite3.dll` + `python312.zip`, `import site` stays commented out — no pip/site-packages). The stdlib-only checker/toolchain scripts (`nwn2check.py`, `nwn2lint.py`, `setup_toolchain.py`) are **not** in the zip — One-Click Setup downloads the kit from the coordinator on first run. Python stays pinned to 3.12.10 by SHA-256 in both `.github/workflows/aesir-windows-release.yml` `env:` and `script/aesir-pack-windows.ts`.

### 5.3 OpenCode v2 SSE per-message token accounting and generation-only `tok/s`

`hybrid_pool.ts` observes each fresh session over SSE (session create, MCP attach, prompt, SSE observation, abort) and performs accurate OpenCode v2 per-message token accounting, with generation-only `tok/s` velocity. The UI Token Meter ingests `total_tokens`, `tokens_input`, `tokens_output`, `tokens_reasoning`, `tokens_per_sec`, and `latest_quip` from `status.pool`, SSE `snapshot` (pool), and SSE `progress`/`quip` events alike, and renders velocity commentary plus an AI `[QUIP]` bubble.

### 5.4 Canonical `decomp/` workspace and multi-worker unit lock

Work happens in the canonical `decomp/` workspace layout. Parallel helpers (Helpers 1–12, up to the account tier cap) share a local multi-worker unit lock so claimed units are not duplicated across workers; each helper still runs exactly one fresh OpenCode session per unit (`hybrid_pool.ts`). The helper count is one synced `workerCount` value beside Start Helping, persisted via `POST /aesir/config {workers}` and disabled while running.

## 6. Frontend UI (`packages/aesir-ui/`)

Vanilla ES modules — zero build step, zero framework dependencies — served directly by the local server. Visual language matches `aesir-assets/aesir.css` (dark fantasy slate + warm gold).

| File | Purpose |
|---|---|
| `packages/aesir-ui/index.html` | Single page: community progress, 3 setup cards, Start/Stop, impact tiles, live graph, activity feed, Technical Log drawer. |
| `packages/aesir-ui/styles.css` | Scoped design system (same tokens as `aesir-assets/aesir.css`). |
| `packages/aesir-ui/graph.js` | `createProgressGraph(canvas)` — Canvas 2D live graph of bytes matched (gold) & functions matched (emerald) over session time, plus a teal live-activity heartbeat that breathes while helpers run, check pulses, and a reassuring overlay while bytes = 0. HiDPI-aware, responsive resize (window + `ResizeObserver`), reduced-motion aware, ring-buffered series. Also exports `formatBytes`. |
| `packages/aesir-ui/app.js` | All page logic: REST calls, SSE subscription with auto-reconnect, provider switching, pairing, setup, start/stop. |

Experience contract:

- **One prominent button:** `▶ Start Helping` / `■ Stop Helping`, with the **Helpers (1–12)** selector right beside it. Everything else is setup.
- **Loud fatal error banner:** a pool-wide SSE `error` (e.g. `401 invalid_api_key` / `provider.auth`) or `pool.fatal` immediately shows a high-contrast red, dismissible banner inside the Start Helping card. It clears when the user presses Start Helping or Test Connection succeeds; dismissing hides only that exact message (the Technical Log keeps the detail).
- **3 setup cards, in order:** (1) GoG NWN2 1.23 folder — auto-detect badge + verified-files count, Browse (native picker), manual path + Verify, "Find it for me"; (2) Local Compiler & Checker Kit — readiness badge + progress bar + **Set Up Automatically**; (3) Connect & Pick AI Provider — GitHub device-code pairing, provider dropdown, model selector + custom-model input, masked API-key field with a `Saved ✓` badge (the raw key is never echoed back), Test Connection, optional Custom Base URL (custom provider only), and a session-limits drawer.
- **Neutral provider default:** no provider is pre-selected for fresh users — the dropdown starts on a "Choose an AI provider…" placeholder (OpenRouter, OpenCode Go, Google Gemini, Anthropic Claude, OpenAI, DeepSeek, Meta AI Ember, Custom OpenAI-compatible). The list renders from `GET /aesir/providers`; a built-in fallback with the same order and registry ids is used only if the server hasn't answered yet. Users switch freely with remembered per-provider keys and models.
- **Live session impact tiles:** Functions Matched, Bytes Matched, Near-Miss Assists, Active Helpers — driven by SSE `snapshot`/`match`/`assist` events and the community progress endpoint.
- **Live graph + activity feed + collapsible Technical Log drawer:** server strings are rendered via `textContent` and key-shaped values are scrubbed before display.

SSE events handled: `setup_progress`, `setup_done`, `pair_code`, `pair_done`, `status`, `info`, `tech`, `error`, `progress`, `match`, `assist`, `account`, `snapshot`, `quip` — routed by `kind` (named SSE events and plain `message` events both work; duplicate `id`s are ignored).

Launcher integration: when `window.ipc` exists, Browse calls `window.ipc.postMessage("pick-folder")` (JSON form offered next if unanswered) and the launcher replies via `window.__aesirFolderPicked(id, path)`; outside the launcher it falls back to `POST /aesir/pick-folder`, then to the manual path field. External links use `target="_blank" rel="noopener"` so the launcher hands them to the system browser. Auth is handled by the launcher's origin-locked header injection / bootstrap cookie — this UI sends no credentials of its own.

Privacy: GoG binaries are verified locally; only the folder path is sent to the local server for verification. Provider keys live in the server credential store; the UI never displays a saved key, never logs one (responses are scrubbed), and clears key fields immediately after saving. The connection-test key is ephemeral.

Verify: `node --check packages/aesir-ui/app.js && node --check packages/aesir-ui/graph.js`.

## 7. Test suite inventory

358 Aesir tests total: 305 server + 15 CLI + 38 launcher.

| Suite | Files | Tests | Assertions | Result |
|---|---|---|---|---|
| `packages/server/test/aesir/` | 13 | 305 | 3,735 | 305/305 pass |
| `packages/cli/test/aesir.test.ts` | 1 | 15 | 81 | 15/15 pass |
| `aesir-launcher` (`cargo test`) | — | 38 | — | 38/38 pass |
| **Total** | | **358** | | |

| # | File | Focus (by filename) |
|---|---|---|
| 1 | `packages/server/test/aesir/agent_id_and_coord.test.ts` | `agent_id` derivation + coordinator client |
| 2 | `packages/server/test/aesir/client_policy_and_budgets.test.ts` | `client_policy` validation/clamping + hard budgets |
| 3 | `packages/server/test/aesir/gog_and_kit.test.ts` | GoG detection + kit setup/extraction |
| 4 | `packages/server/test/aesir/hybrid_pool.test.ts` | Hybrid worker pool lifecycle |
| 5 | `packages/server/test/aesir/live_coord_telemetry.test.ts` | Live coordinator telemetry |
| 6 | `packages/server/test/aesir/live_credential_and_tokens.test.ts` | Live credential sync + token accounting |
| 7 | `packages/server/test/aesir/multi_provider_credential_matrix.test.ts` | Multi-provider credential matrix |
| 8 | `packages/server/test/aesir/prompts.test.ts` | Solver prompts + session permissions |
| 9 | `packages/server/test/aesir/providers_and_config.test.ts` | Provider registry + config store |
| 10 | `packages/server/test/aesir/routes.test.ts` | Local HTTP routes + controller |
| 11 | `packages/server/test/aesir/token_meter_and_quips.test.ts` | Token Meter + quips |
| 12 | `packages/server/test/aesir/windows_paths_and_python.test.ts` | Windows paths + bundled Python |
| 13 | `packages/server/test/aesir/worker_start_wiring.test.ts` | Worker start wiring |
| 14 | `packages/cli/test/aesir.test.ts` | CLI `opencode aesir` command (15 tests, 81 assertions) |
| 15 | `aesir-launcher` (`cargo test`) | Launcher pure logic: token, URL/origin gating, IPC parsing, ICO parsing, lifecycle helpers (38 tests) |

Run commands (no root test command — upstream blocks `bun test` at the root on purpose; use the package wrappers, which isolate HOME/XDG):

```bash
bun run --cwd packages/server test test/aesir/
cargo test --manifest-path aesir-launcher/Cargo.toml
cargo fmt --manifest-path aesir-launcher/Cargo.toml -- --check
bun run --cwd packages/cli src/index.ts aesir --port 0   # prints AESIR_READY http://127.0.0.1:<port>
```

The same server + launcher tests gate every Windows release in `.github/workflows/aesir-windows-release.yml` (`test-linux` job) before the Windows build/pack job runs its mandatory smokes (`opencode.exe --version`, embedded-Python import audit, live `AESIR_READY` → `GET /aesir/health` → `POST /aesir/shutdown` round-trip).
