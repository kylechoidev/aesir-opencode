# Security Policy — Project Aesir Contributor

This policy covers the Aesir Contributor Mode in this repository — a fork of [`anomalyco/opencode`](https://github.com/anomalyco/opencode) — including `AesirContributor.exe`, the bundled `opencode.exe` running `opencode aesir`, and the `AesirContributor-win64.zip` release bundle. The latest verified release referenced below is `aesir-v0.2.1` (commit `8d74d882e8a9babb98485def7042cfd499643fa2`).

If you arrived here because Windows SmartScreen or an antivirus scanner flagged the download, start with [§3](#3-why-windows-smartscreen--antivirus-scanners-flag-unsigned-releases--how-to-verify). Unsigned does not mean unverifiable: every release is built in public GitHub Actions, packed by an inspected script, and published with a SHA-256 checksum you can check before you run anything.

## 1. Security Architecture & Threat Model of Aesir Contributor Mode

**Threat model.** Aesir Contributor Mode assumes coordinator responses, kit archives, unit instructions, and web content may be untrusted or misconfigured; that other local processes may probe the local server; and that secrets must never leak into logs, the UI, or SSE streams. The controls below are the enforcement points for those assumptions.

### 1.1 Upstream OpenCode vs. Aesir Contributor Mode

| Aspect | Upstream general-purpose OpenCode | Aesir Contributor Mode (`opencode aesir` + `AesirContributor.exe`) |
|---|---|---|
| Purpose | General-purpose coding agent for a developer's own projects | Narrow contributor workflow: claim one decompilation unit, solve it in one fresh session, submit source + match evidence |
| Entry point | `opencode` CLI / `opencode serve` | `opencode aesir` subcommand, normally spawned by the Rust launcher |
| Server surface | Broad OpenCode server/API, un-sandboxed by design | `/aesir/*` router + static UI mounted only when `ServerOptions.aesir` is set; normal `opencode serve` never sees them ([`packages/server/src/aesir/router.ts`](packages/server/src/aesir/router.ts)) |
| Agent permissions | Broad tool access by design | Workspace-jailed session permissions, denied checker flags, MCP tools narrowed to `save_draft` / `submit` / `giveup` ([`packages/server/src/aesir/prompts.ts`](packages/server/src/aesir/prompts.ts)) |
| Network | Developer-configured providers and tools | Loopback-only local server; coordinator and your chosen AI provider only for the defined flows in [§2](#2-strict-byob-privacy-guarantee-what-leaves-your-pc-vs-what-stays-local) |

### 1.2 Controls

| Control | Implementation | What it prevents |
|---|---|---|
| Loopback-only local server | Binds strictly to `127.0.0.1:<ephemeral port>`, never `0.0.0.0`. The launcher spawns `opencode.exe aesir --port 0`, waits for the `AESIR_READY http://127.0.0.1:<port>` line, then polls `GET /aesir/health` ([`aesir-launcher/src/main.rs`](aesir-launcher/src/main.rs), [`aesir-launcher/src/server.rs`](aesir-launcher/src/server.rs)) | Remote or LAN access to the contributor server |
| Per-run 256-bit cryptographic auth | [`aesir-launcher/src/server.rs`](aesir-launcher/src/server.rs) generates a 32-byte BCrypt random token passed only via environment variables (`AESIR_LAUNCHER_TOKEN` / `OPENCODE_PASSWORD`), never CLI argv or URLs. [`packages/server/src/aesir/router.ts`](packages/server/src/aesir/router.ts) validates `Authorization: Bearer <token>`, the `X-Aesir-Launcher-Token` header, or HTTP Basic Auth. The WebView2 layer injects the credential origin-locked and seeds an HttpOnly/Strict session cookie; the token is never exposed to page script | Other local processes or web pages driving the local API without the per-launch credential |
| WebView2 origin isolation | [`aesir-launcher/src/webview.rs`](aesir-launcher/src/webview.rs) locks in-window navigation strictly to the canonical `http://127.0.0.1:<port>` origin (`is_loopback_origin` / `url_is_loopback_host`); every external `https`/`mailto` link opens in the system browser. The native folder picker uses an explicit IPC bridge (`window.ipc.postMessage("pick-folder")` → `window.__aesirFolderPicked(id, path)`) | Malicious or third-party web content navigating or scripting inside the app window |
| Deterministic cleanup | [`aesir-launcher/src/job.rs`](aesir-launcher/src/job.rs) wraps `opencode.exe` in a Windows `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object; job creation/assignment failure refuses startup entirely — there is no "run without a job" path. On window close the launcher `POST`s `/aesir/shutdown` (8 s budget) so active claims can `giveup` cleanly, then drops stdin, waits briefly (3 s), kills if needed, and drops the Job Object | Orphaned server processes after a crash, Task Manager kill, or window close |
| Workspace-jailed AI agent permissions | [`packages/server/src/aesir/prompts.ts`](packages/server/src/aesir/prompts.ts) passes a `Permission.Ruleset` at session create: shell use is restricted to workspace verification, with explicit denies for `--flags`, `--decomp`, `--batch`, `--tu-manifest`, `--units`, `--exceptions`, and MCP tools narrowed strictly to `save_draft`, `submit`, and `giveup`. [`packages/server/src/aesir/hybrid_pool.ts`](packages/server/src/aesir/hybrid_pool.ts) uses one fresh OpenCode session per claimed unit, destroyed after judging, with zero-penalty `giveup` on every abnormal exit | A prompt-injected or misbehaving agent escaping the workspace, rewriting manifests, or calling unrelated coordinator actions |
| Safe checker-kit auto-updates | [`packages/server/src/aesir/kit_setup.ts`](packages/server/src/aesir/kit_setup.ts) verifies the kit SHA-256 against the coordinator manifest before use, then extracts with a native streaming gunzip + ustar parser enforcing path-traversal, symlink/hardlink, member-count (`MAX_KIT_MEMBERS = 5000`), per-file (200 MiB), and total-byte (500 MiB) limits before anything is written. A `PROTECTED_KIT_ROOTS` denylist (`game_data`, `decomp`, `work`, `.tools`, `.downloads`, `kit_manifest.json`, `config.json`, dotfiles) blocks writes to protected roots | Malicious or corrupted kit archives overwriting game files, workspace source, or local config |
| Server policy clamping | [`packages/server/src/aesir/client_policy.ts`](packages/server/src/aesir/client_policy.ts) strictly schema-validates (`aesir-client-policy/1`), bounds, and sanitizes server-delivered budgets and advisory notes, clamped to hard local `POLICY_BOUNDS`: `maxChecksPerUnit` 1–50 (default 15), `maxTurnsPerUnit` 8–400 (default 40), `unitTimeoutMs` 5 min–4 h (default 15 min). A misconfigured server can never brick a client or widen local sandbox permissions | A compromised or misconfigured coordinator widening local permissions or exhausting the contributor's machine |
| Secret handling | [`packages/server/src/aesir/config.ts`](packages/server/src/aesir/config.ts) stores config atomically (tmp file + rename, `.bak` recovery copy) at `%LOCALAPPDATA%\AesirContributor\config.json`, with per-provider keys/models remembered independently. `GET /aesir/config` returns redacted config only (never raw keys); `POST /aesir/config` is write-only with a redacted reply. [`packages/server/src/aesir/providers.ts`](packages/server/src/aesir/providers.ts) and `config.ts` scrub Bearer/Basic/API-key material from logs and SSE streams; the GitHub pairing token is never logged and events carry at most a redacted hint ([`packages/server/src/aesir/pairing.ts`](packages/server/src/aesir/pairing.ts)) | Secret leakage via UI echo, logs, SSE, or error messages |
| Coordinator client limits | [`packages/server/src/aesir/coord_client.ts`](packages/server/src/aesir/coord_client.ts) routes every coordinator request through one choke point enforcing a 4 MiB response cap, HTML-login-page detection, timeouts, and secret redaction on every surfaced string | Oversized, malformed, or credential-bearing coordinator responses reaching the UI or agent |

## 2. Strict BYOB Privacy Guarantee (What Leaves Your PC vs. What Stays Local)

Aesir is strictly BYOB: GoG Neverwinter Nights 2 Complete patch 1.23 only (not Aspyr EE). You bring your own legally owned copy; the app verifies it locally and never uploads it.

**Never leaves your PC:**

- GoG NWN2 Complete 1.23 executables/DLLs — read, hashed, and staged locally only ([`packages/server/src/aesir/gog_detect.ts`](packages/server/src/aesir/gog_detect.ts) against [`aesir-assets/known_binaries.json`](aesir-assets/known_binaries.json)). The coordinator only ever receives decompiled source + match evidence, never `game_data/` binaries.
- Local VC++ 2005 SP1 compiler/toolchain artifacts and checker-kit execution on your disk.
- AI provider API keys — stored locally in `%LOCALAPPDATA%\AesirContributor\config.json` and the local OpenCode credential store (synced via the local `POST /api/credential` endpoint), never sent to the Project Aesir coordinator, and never echoed back by the UI.
- The per-run launcher token — environment/header/cookie only, never argv, URLs, or page script.

**Transmitted, only as listed:**

- To the coordinator at `https://nwn2.dnd35tools.top`: GitHub device-code pairing (public handle attribution only), and claimed-unit work — C++ source drafts plus byte-check JSON summaries / match evidence via the `save_draft` / `submit` / `giveup` flow. Kit and policy downloads flow inbound from the coordinator and are SHA-256-verified and clamped per §1.2.
- To the AI provider **you explicitly configure**: decompilation prompts/unit context for your session, plus model-discovery/test requests to that provider's base URL when you refresh or test. Supported providers are OpenRouter, OpenCode Go, Google Gemini, Anthropic Claude, OpenAI, DeepSeek, Meta AI, and Custom OpenAI-Compatible Endpoint. No provider is pre-selected for fresh users — the picker starts on a "Choose an AI provider…" placeholder and you pick freely.
- To GitHub: only when you approve a device code, or open an external approval/provider link in your system browser.

## 3. Why Windows SmartScreen / Antivirus Scanners Flag Unsigned Releases & How to Verify

Release artifacts are **unsigned** — there is no paid EV code-signing certificate. A single-file Bun executable (`opencode.exe`, ~200 MB; first-run AV scans of it routinely take seconds) and a newly compiled Rust binary (`AesirContributor.exe`) therefore trigger heuristic/reputation warnings from SmartScreen and VirusTotal-style scanners. That warning is expected for unsigned builds; it is not, by itself, proof of maliciousness — and it is not a reason to run anything unverified. Verify first, then decide. The public guide's **More info → Run anyway** step should only follow a successful hash check.

**Verified `aesir-v0.2.1` bundle:**

- File: `AesirContributor-win64.zip` — 148,591,835 bytes
- SHA-256: `52c1bebb15e99c6c43688bf555c6919482a9018f9ea2a18371ac72442cc7aac2`
- Download: <https://github.com/kylechoidev/aesir-opencode/releases/latest/download/AesirContributor-win64.zip> (with `AesirContributor-win64.zip.sha256` alongside)

**Verification steps:**

a. **Check the checksum with PowerShell** and compare against both the `.sha256` file and the hash above. If it mismatches, do not run the bundle.

   ```powershell
   Get-FileHash .\AesirContributor-win64.zip -Algorithm SHA256
   ```

b. **Inspect the public build logs** at <https://github.com/kylechoidev/aesir-opencode/actions/workflows/aesir-windows-release.yml>. The workflow runs a Linux test gate (server Aesir tests + `cargo test`) before the Windows build/pack job, and the packer's smokes are mandatory and fatal.

c. **Inspect the packer**, [`script/aesir-pack-windows.ts`](script/aesir-pack-windows.ts), including the pinned embedded Python 3.12.10 (`embed-amd64`, SHA-256 `4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3`). Its mandatory Windows smokes cover `opencode.exe --version`, the embedded-Python import audit, and a live `opencode.exe aesir --port 0` → `AESIR_READY` → `GET /aesir/health` → `POST /aesir/shutdown` round-trip.

d. **Build from source yourself.** Prerequisites: Bun 1.4.4 (pinned), Rust per [`aesir-launcher/rust-toolchain.toml`](aesir-launcher/rust-toolchain.toml), Python 3.12 for checker scripts.

   ```bash
   bun install --frozen-lockfile
   bun run --cwd packages/server test test/aesir/
   cargo test --manifest-path aesir-launcher/Cargo.toml
   ```

   ```powershell
   cd packages/cli
   $env:OPENCODE_TARGET="windows-x64"
   bun run build
   cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path aesir-launcher/Cargo.toml
   bun run script/aesir-pack-windows.ts
   ```

e. **Use an already-signed coding agent instead.** If you prefer not to run an unsigned bundle at all, the developer / CLI / MCP guide at <https://nwn2.dnd35tools.top/join.html> describes contributing with your own already-installed, signed coding agent.

## 4. Audit Checklist (Where to Look First)

Verified at `aesir-v0.2.1`: `packages/server/test/aesir/` 305/305 pass (3,735 assertions across 13 test files), `packages/cli/test/aesir.test.ts` 15/15 pass (81 assertions), `aesir-launcher` `cargo test` 38/38 pass, and full-monorepo `bun run lint && bun run typecheck` 40/40 tasks with 0 errors.

| # | File(s) | What to verify |
|---|---|---|
| 1 | [`aesir-launcher/src/main.rs`](aesir-launcher/src/main.rs), [`aesir-launcher/src/server.rs`](aesir-launcher/src/server.rs) | Single-instance mutex; 256-bit BCrypt token via env only; spawn argv/env (`opencode.exe aesir --port 0`, no console window); `AESIR_READY` 30 s timeout; health poll; shutdown 8 s / child-exit 3 s budgets |
| 2 | [`aesir-launcher/src/webview.rs`](aesir-launcher/src/webview.rs) | `is_loopback_origin` navigation lock; external links to system browser; origin-locked Authorization injection; folder-picker IPC bridge |
| 3 | [`aesir-launcher/src/job.rs`](aesir-launcher/src/job.rs) | `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; strict failure — no tolerated run-without-a-job path |
| 4 | [`packages/server/src/aesir/router.ts`](packages/server/src/aesir/router.ts), [`packages/server/src/aesir/routes.ts`](packages/server/src/aesir/routes.ts) | Aesir routes mounted only when `ServerOptions.aesir` is set; Bearer / `X-Aesir-Launcher-Token` / Basic validation; redacted config responses; SSE scrubbing |
| 5 | [`packages/server/src/aesir/prompts.ts`](packages/server/src/aesir/prompts.ts), [`packages/server/src/aesir/hybrid_pool.ts`](packages/server/src/aesir/hybrid_pool.ts) | `Permission.Ruleset` workspace jail; denies for `--flags`, `--decomp`, `--batch`, `--tu-manifest`, `--units`, `--exceptions`; MCP narrowed to `save_draft`/`submit`/`giveup`; one fresh session per unit; `giveup` on abnormal exit |
| 6 | [`packages/server/src/aesir/kit_setup.ts`](packages/server/src/aesir/kit_setup.ts) | Kit SHA-256 verification before use; native streaming gunzip + ustar extraction (no shell `tar`) enforcing path-traversal, symlink/hardlink, member-count (`MAX_KIT_MEMBERS = 5000`), per-file (200 MiB), and total-byte (500 MiB) limits before writing; `PROTECTED_KIT_ROOTS` denylist blocks writes to protected roots |
| 7 | [`packages/server/src/aesir/client_policy.ts`](packages/server/src/aesir/client_policy.ts) | Strict `aesir-client-policy/1` schema validation, bounds, and sanitization of server-delivered budgets/notes, clamped to hard local `POLICY_BOUNDS` (`maxChecksPerUnit` 1–50, default 15; `maxTurnsPerUnit` 8–400, default 40; `unitTimeoutMs` 5 min–4 h, default 15 min); never widens local sandbox permissions |
| 8 | [`packages/server/src/aesir/config.ts`](packages/server/src/aesir/config.ts), [`packages/server/src/aesir/providers.ts`](packages/server/src/aesir/providers.ts) | Atomic config store (tmp file + rename, `.bak` recovery) at `%LOCALAPPDATA%\AesirContributor\config.json` with per-provider keys/models remembered independently; redacted/write-only config responses; secret redaction/scrubbing of Bearer/Basic/API-key material from logs, UI, and SSE |
| 9 | [`packages/server/src/aesir/gog_detect.ts`](packages/server/src/aesir/gog_detect.ts), [`aesir-assets/known_binaries.json`](aesir-assets/known_binaries.json) | GoG NWN2 Complete 1.23 detection and SHA-256 verification against the known-binaries manifest; original game binaries are only read, hashed, and staged locally — never uploaded |
| 10 | [`script/aesir-pack-windows.ts`](script/aesir-pack-windows.ts), [`.github/workflows/aesir-windows-release.yml`](.github/workflows/aesir-windows-release.yml) | Public, inspectable release build: Linux test gate (server Aesir tests + `cargo test`) before the Windows build/pack job; pinned embedded Python 3.12.10 by SHA-256; mandatory fatal smokes (`opencode.exe --version`, embedded-Python import audit, live `opencode.exe aesir --port 0` → `AESIR_READY` → `GET /aesir/health` → `POST /aesir/shutdown`); `aesir-v*` tags publish the release bundle + checksum |

## 5. Reporting Security Vulnerabilities

Please report Aesir-specific vulnerabilities privately via GitHub Security Advisories for [`kylechoidev/aesir-opencode`](https://github.com/kylechoidev/aesir-opencode/security/advisories/new) — do not open a public issue or pull request for a suspected vulnerability.

Include: affected version/tag (e.g. `aesir-v0.2.1`), component, reproduction steps, impact, and any suggested fix. Never include provider API keys, the per-run launcher token, `config.json` contents, or other secrets in a report.

If the issue is in upstream OpenCode rather than Aesir Contributor Mode, report it to [`anomalyco/opencode`](https://github.com/anomalyco/opencode) through that project's private security reporting instead.
