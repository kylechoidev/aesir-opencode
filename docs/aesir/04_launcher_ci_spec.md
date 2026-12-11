# 04 — Aesir Contributor: WebView2 Launcher & Windows CI Spec

Status: engineering spec (implementation not started in this tree)
Base inspected: `b01366ce` · upstream version `2.5.1` · Bun `1.4.4` (`package.json:8`, `packageManager`)
Date of evidence checks: 2026-12-11

This spec covers only two artifacts and their contract:

1. `aesir-launcher/` — a tiny native Rust Windows GUI binary, shipped as
   `AesirContributor.exe`, that spawns the bundled `opencode.exe` server, waits for it,
   and shows the Aesir UI in a native WebView2 window.
2. `.github/workflows/aesir-windows-release.yml` — a `windows-latest` workflow that builds
   the standalone Windows x64 `opencode.exe`, the launcher, embeds Python 3.12, runs smoke
   tests, and publishes `AesirContributor-win64.zip` (+ SHA-256).

Explicitly out of scope (owned by sibling specs/agents, treated here as contracts):
the `opencode aesir` server command, `/aesir/health`, `/aesir/shutdown`,
`/aesir/pick-folder`, the Aesir web UI, and `tools/nwn2check.py` / `tools/setup_toolchain.py`.
Section 5 lists exactly what must exist before this workflow can go green.

Nothing in this spec modifies upstream packages. The Electron desktop app
(`packages/desktop`) is **not** used: it is a full Electron + electron-builder pipeline
(`packages/desktop/package.json:18-20`) and is far heavier than this job needs.

---

## 1. How upstream builds the standalone Windows x64 `opencode.exe` (verified)

### 1.1 Exact `package.json` scripts in this repo

There is **no root `build` script** and tests must not run from root
(`package.json:34`: `"test": "echo 'do not run tests from root' && exit 1"`).

| Package | Script (verbatim) | What it does |
|---|---|---|
| root `package.json:10-35` | `"dev": "bun run --cwd packages/cli src/index.ts"` | Runs the TS CLI from source. No build. |
| `packages/cli/package.json:19` | `"build": "bun run script/build.ts"` | **The standalone-binary build used below.** |
| `packages/cli/package.json:20` | `"build:node": "bun run script/build-node.ts"` | Node-runtime variant (`opencode2-node`). Not used by Aesir. |
| `packages/cli/package.json:7-10` | `"bin": { "opencode": "./bin/opencode.cjs" }` | npm shim only. **Not** the standalone exe. |
| `packages/script/package.json:6-8` | `"test": "bun test"` only | `@opencode/script` is a library (channel/version detection in `packages/script/src/index.ts`), not a builder. `packages/cli/script/build.ts` imports `Script` from it. |
| `packages/desktop/package.json:18` | `"build": "bun run script/build.ts"` | Electron app: copies icons/metainfo, bundles the CLI from `../cli/dist` (or downloads the published one), runs `bunx electron-vite build`. Not used by Aesir. |
| `packages/app/package.json:21` | `"build": "vite build"` | Builds the web UI into `packages/app/dist`. Invoked *inside* the CLI build (see 1.2). |
| `packages/cli-rs/package.json:7` | `"cargo": "bun run script/opentui-native.ts --quiet && cargo"` | Rust native TUI client. Not used by Aesir; its `windows-sys` patterns are reused by reference (§2.6). |

### 1.2 What `packages/cli/script/build.ts` actually does

It is **not** a `bun build --compile …` CLI invocation anywhere in the repo. It is a
programmatic `Bun.build({ compile: { … } })` call (`build.ts:203-252`) with:

- entrypoints `./src/index.ts`, `./src/photon-worker.ts`, `./src/claude-folder-worker.ts`
  (`build.ts:204`);
- `format: "esm"`, `minify: true`, `bytecode: true`, `splitting: true` (`build.ts:219-223`);
- `compile.target`: `bun-windows-x64` for our target — target names are built by
  `targetName()` (`build.ts:368-378`: `win32 → "windows"`), and `opencode` is replaced by
  `bun` (`build.ts:229`);
- `compile.outfile`: `dist/<name>/bin/opencode` where `<name>` is e.g. `cli-windows-x64`
  (`build.ts:200-201,231`); Bun appends `.exe` for Windows targets, confirmed by the
  verify call at `build.ts:259` which looks for `opencode.exe` under `win32`;
- `compile.execArgv`: `--smol`, `--user-agent=opencode/<channel>/<version>/cli`,
  `--use-system-ca`, `--no-warnings` (`build.ts:232-238`);
- compile-time defines `OPENCODE_VERSION`, `OPENCODE_CHANNEL`, `OPENCODE_ARTIFACT='cli'`,
  `OPENCODE_CLI_NAME` (`build.ts:241-251`).

Before compiling, it embeds the web UI: `buildAppArchive()` (`packages/cli/script/app-assets.ts:8-30`)
runs `bun run build` in `packages/app` with `VITE_OPENCODE_SERVER_MODE=origin` and
`VITE_OPENCODE_VERSION=<version>`, brotli-compresses every file in `packages/app/dist/**`
(except `.map`), and the bytes are injected as the `virtual:opencode-app-assets` module
(`build.ts:79-95`). Passing `--skip-web-ui` embeds an **empty** archive — never use it here.

Other flags understood by the script (`build.ts:31-37,63-73`):

- `OPENCODE_TARGET=windows-x64` (env) → builds only that one of the 12 targets in
  `allTargets` (`build.ts:43-61`). `windows-x64` is the non-baseline (AVX2) build;
  `windows-x64-baseline` is the separate fallback target upstream also publishes.
- `--single` → only the host OS/arch (non-baseline unless `--baseline` is also given).
- `--skip-install` → skips the `bun install --os="*" --cpu="*" --libc="*"` for native deps
  (`build.ts:76-77`). Do not use in CI; the install is needed for cross-checked native pkgs.
- `--skip-ripgrep` → for offline Nix-style builds. Do not use; we want the embedded ripgrep.

Version/channel come from `@opencode/script` (`packages/script/src/index.ts:24-40`):

- `OPENCODE_CHANNEL` env wins; else a non-`0.0.0-` `OPENCODE_VERSION` implies `latest`;
  else the sanitized git branch is the channel;
- `OPENCODE_VERSION` env wins; for non-latest channels the version becomes
  `0.0.0-<channel>-<run number or timestamp>`;
- latest-channel builds **require** `OPENCODE_VERSION` or they throw.

The models.dev catalog is bundled from `OPENCODE_MODELS_SNAPSHOT` if set, otherwise from the
committed `packages/core/src/models-dev/snapshot.txt` (11 MB, in-tree;
`packages/core/script/models-snapshot.ts:85-96`). It validates ≥100 providers either way.

Embedded Windows helpers are **unsigned by default in this build path**:
ripgrep is downloaded from the pinned BurntSushi release and SHA-256-checked
(`packages/cli/script/ripgrep.ts:31-45`), `opencode-pty.exe` comes from the
`@opencode/pty-win32-x64` npm package (`packages/cli/script/opencode-pty.ts:29-56`).
Upstream's *release* pipeline additionally signs these helpers first and passes
`OPENCODE_SIGNED_HELPERS_DIR` (`release.yml` jobs `build-windows-helpers` →
`sign-windows-helpers` → `build-cli`); Aesir v1 does not sign anything (§3.8).

Each output is verified in-script: `NativeArch.verify(…, arch)` (`build.ts:259`),
a forbidden-payload scan `verifyArtifact()` (`build.ts:276`,
`packages/cli/script/verify-artifact.ts`), and a `package.json` stamped
`@opencode/cli-windows-x64` with the build version is written next to the exe
(`build.ts:261-275`). Desktop builds read that version from the sibling file instead of
spawning `--version` (`packages/desktop/script/utils.ts:107-121`) — the launcher mirrors
this by not spawning `--version` at runtime (§2.5).

Upstream release workflow reference (`release.yml`, job `build-cli`): runs on Ubuntu,
`working-directory: packages/cli`, `bun run build && rm -rf dist/.bun`, with
`BUN_COMPILE_RELEASE: bun-v1.4.4`, `OPENCODE_MODELS_SNAPSHOT=…`, `GH_TOKEN` (rate-limit
for the Bun runtime download). `BUN_COMPILE_RELEASE` makes `compileExecutable()`
(`build.ts:279-330`) download the exact `bun-windows-x64.zip` runtime asset from the Bun
GitHub release and SHA-256-verify it against `SHASUMS256.txt` instead of using the running
Bun's bundled runtime. We set it in CI for reproducibility parity.

### 1.3 Exact commands for a standalone Windows x64 `opencode.exe`

From a clean checkout, on Windows (PowerShell shown; bash equivalents are identical):

```powershell
# 1. Install exactly the pinned Bun (root package.json: packageManager bun@1.4.4)
#    (the repo's .github/actions/setup-bun does this + `bun install --frozen-lockfile`)
bun install --frozen-lockfile

# 2. Build only windows-x64
cd packages\cli
$env:OPENCODE_TARGET = "windows-x64"
$env:BUN_COMPILE_RELEASE = "bun-v1.4.4"   # optional but recommended; see 1.2
bun run build
```

Output:

```
packages/cli/dist/cli-windows-x64/
├── package.json          # "@opencode/cli-windows-x64", version = Script.version
└── bin/
    └── opencode.exe      # standalone Bun-compiled binary, web UI embedded
```

`--version` output format is `opencode v<version>` (parsed by
`packages/desktop/src/main/service/cli-version.ts:3-10` via last `" v"` marker; CI smoke §3.6
asserts exit 0 and a ` v` marker).

Environment variables for the build:

| Var | Value in Aesir CI | Effect |
|---|---|---|
| `OPENCODE_TARGET` | `windows-x64` | Single-target filter (`build.ts:33,63-65`). |
| `OPENCODE_VERSION` | tag version, or unset on branch builds | `Script.version`; `latest` builds throw without it. |
| `OPENCODE_CHANNEL` | `latest` on tags, unset otherwise | `Script.channel`. |
| `BUN_COMPILE_RELEASE` | `bun-v1.4.4` | Download + SHA-verify the exact Bun runtime asset. |
| `OPENCODE_MODELS_SNAPSHOT` | *unset* in v1 | Falls back to committed snapshot (see §3.3 rationale). |
| `OPENCODE_SIGNED_HELPERS_DIR` | *unset* | Unsigned helpers embedded; see §3.8. |
| `GH_TOKEN` | `github.token` | Raises API rate limit for Bun/ripgrep downloads. |

### 1.4 Server launch contract available today (what the launcher builds on)

There is **no `aesir` subcommand in this tree** (zero matches for `aesir` in
`packages/cli/src`). What exists today, and what the launcher must program against:

- `opencode serve [--hostname H] [--port N] [--cors …] [--service] [--stdio]`
  (`packages/cli/src/commands/commands.ts:634-650`; port schema allows `0`).
  Default hostname is `127.0.0.1` (`packages/cli/src/server-process.ts:72`);
  port `0` binds an OS-chosen ephemeral port.
- `serve --stdio --port 0` (used by `packages/cli/src/services/standalone.ts:17-32`):
  first stdout line is JSON `{"url":"http://127.0.0.1:<port>"}` (`server-process.ts:227`);
  stdin EOF ends the server's ownership lease (`server-process.ts:229-233,252-265`);
  the password arrives via env `OPENCODE_PASSWORD` and is *deleted* from the child env so
  tools don't inherit it (`server-process.ts:87-90`). Username for Basic auth is `opencode`
  (`packages/app/src/runtime/server/api.ts:6-8` builds `Basic btoa("opencode:" + password)`).
- Plain foreground `serve` prints `server listening on <url>` and, only when no env password
  was given, a second line `server password <pw>` (`server-process.ts:226-228`). The launcher
  always sets `OPENCODE_PASSWORD` itself, so that line never appears; the launcher knows the
  credential because it generated it. Never parse or log credentials from child stdout.
- The embedded web UI is served pre-auth from the same origin
  (`packages/cli/src/services/web-ui.ts:19-20`); API routes require Basic auth.
  Desktop Electron injects the header in its main process only for the top-level renderer
  frame and only to the exact sidecar origin
  (`packages/desktop/src/main/windows/security.ts:95-121`,
  `packages/desktop/src/main/service/sidecar-credentials.ts:36-41`) — the launcher must
  reproduce an equivalent rule in WebView2 (§2.9).

**Required new contract (server agent):** `opencode aesir [--hostname 127.0.0.1] [--port 0]`
must print a ready line on stdout in one of the two shapes above (JSON preferred, matching
`--stdio`), keep stdin open as its lease, and serve:

| Route | Contract |
|---|---|
| `GET /aesir/health` | `200` JSON (e.g. `{"ok":true,"version":"…"}`). Launcher sends Basic auth; endpoint may ignore it. |
| `POST /aesir/shutdown` | Releases any active claim (`giveup`), flushes `200`, then begins process exit within ~1 s. Launcher waits ≤6 s total, then proceeds regardless (§2.12). |
| `POST /aesir/pick-folder` | Optional fallback only (§2.11). Body `{title?, defaultPath?}` → `{path: string \| null}`. |

If the server agent instead standardizes on `aesir --stdio`, the launcher parser already
handles both shapes — this is deliberate, so the two agents cannot deadlock on formatting.

---

## 2. `AesirContributor.exe` — native Rust WebView2 launcher

### 2.1 Crate layout and dependencies

New top-level crate `aesir-launcher/` (repo root, **not** a member of the
`packages/cli-rs` workspace — that workspace is the OpenTUI native client with its own
`script/opentui-native.ts` pre-step; entangling it would drag that machinery into a
~2 MB utility):

```
aesir-launcher/
├── Cargo.toml
├── Cargo.lock          # committed; CI builds with --locked
├── rust-toolchain.toml # channel "1.99.1", profile minimal, components ["rustfmt"]
│                       # (same pin as packages/cli-rs/rust-toolchain.toml:4-7)
├── build.rs            # winresource: icon + version info (Windows targets only)
└── src/
    └── main.rs         # #![windows_subsystem = "windows"] first line; small modules below
```

Suggested module split inside one crate (single binary, no lib needed for v1):
`main.rs` (event loop + state machine), `server.rs` (spawn/ready-line/health/shutdown),
`job.rs`, `single_instance.rs`, `picker.rs`, `external.rs`, `log.rs`.
Keep the whole thing auditable in one sitting; target <1,500 lines.

```toml
# aesir-launcher/Cargo.toml
[package]
name = "aesir-launcher"
version = "0.1.0"
edition = "2024"
publish = false

[[bin]]
name = "AesirContributor"
path = "src/main.rs"

[dependencies]
tao = "0.38"
wry = "0.58"
serde_json = "1"
# Raw Win32 bindings for Job Objects / mutex / ShellExecuteW / BCrypt.
# Pinned to 0.61 to match packages/cli-rs/Cargo.toml:89.
windows-sys = { version = "0.61", features = [
    "Win32_Foundation",
    "Win32_Security_Cryptography",
    "Win32_System_JobObjects",
    "Win32_System_Threading",
    "Win32_UI_Shell",
    "Win32_UI_WindowsAndMessaging",
] }
# Only if the §2.9 header-injection spike needs raw ICoreWebView2 types.
# Must resolve to the same windows 0.62.x that wry 0.58.2 / webview2-com 0.39 use
# (verify with `cargo tree -d` — exactly one windows version allowed).
windows = { version = "0.62", features = [
    "Microsoft_Web_WebView2_Core",
    "Win32_Foundation",
    "Win32_System_Com",
] }

[build-dependencies]
winresource = "0.1"

[profile.release]
lto = "thin"
codegen-units = 1
strip = "symbols"
```

Deliberately **no** `reqwest`/`tokio`: the only HTTP the launcher speaks is three tiny
loopback requests (health poll, shutdown POST, optional picker fallback). A hand-rolled
HTTP/1.1 client over `TcpStream` (§2.7) keeps the binary small, avoids a TLS stack, and is
unit-testable against a `std::net::TcpListener` fixture. No `rfd` either: the picker is a
PowerShell STA dialog invoked by the launcher (§2.11), which is ~40 lines and needs no COM
crates initialization in this process.

Version evidence (checked 2026-12-11 against crates.io / docs.rs):
`wry 0.58.2` (deps include `windows ^0.62`, `webview2-com ^0.39`, tao as dev-dep `^0.38`),
`tao 0.38.0`, `winresource 0.1.34`, `windows-sys 0.101.0` latest but pinned `0.61` for repo
consistency. `wry 0.58.2` exposes `WebViewBuilder::new()`, `.with_url()`,
`.with_navigation_handler(Fn(String) -> bool)`,
`.with_new_window_req_handler(Fn(String) -> bool)`, `.with_ipc_handler`,
`.with_initialization_script`, `.build(&window: &impl HasWindowHandle)`, and the
`WebViewExtWindows` trait (`webview() -> ICoreWebView2`, `set_theme(Theme)`) on Windows.
`tao 0.38.0` retains the classic API: `EventLoop::<T>::with_user_event()`,
`run_return` via `EventLoopExtRunReturn`, `ControlFlow`, `WindowEvent::CloseRequested`.
Implementers must re-verify these signatures against the locked docs.rs pages; do not code
from memory of older wry/tao versions.

### 2.2 Icon and version info (`build.rs`, `winresource`)

The icon exists in-tree: `aesir-assets/AesirContributor.ico` (67,676 bytes, 7-image ICO,
16²–256² PNG entries — verified with `file`). `winresource` embeds it plus version info so
Explorer/taskbar/Alt-Tab show the right identity:

```rust
// aesir-launcher/build.rs
fn main() {
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("../aesir-assets/AesirContributor.ico")
            .set("CompanyName", "Project Aesir")
            .set("FileDescription", "Project Aesir Contributor")
            .set("ProductName", "Project Aesir Contributor")
            .set("LegalCopyright", "Project Aesir Contributors")
            .set_version_info(0x0409, "040904B0") // LANG_EN_US / SUBLANG_EN_US codepage
            .compile()
            .expect("winresource compile");
    }
    println!("cargo:rerun-if-changed=../aesir-assets/AesirContributor.ico");
}
```

`#[cfg(windows)]`-gating means `cargo check` on Linux still works for the non-Windows code
paths (the launcher itself is Windows-only; gate `main` with a stub that prints
"Windows only" elsewhere). On `windows-latest` the Windows SDK `rc.exe` is present, which
is what `winresource` invokes.

GUI subsystem (no console flash when double-clicked):

```rust
// src/main.rs — must be the first line
#![windows_subsystem = "windows"]
```

Note this only suppresses the *launcher's own* console. The child `opencode.exe` is a
console-subsystem binary; spawned naively it would allocate a black console window.
`CREATE_NO_WINDOW` on the child (§2.5) is what actually prevents that flash.

### 2.3 Startup state machine

One discriminated state (mirroring the repo's state-machine guidance in
`packages/app/AGENTS.md`), driven on the tao main thread; all blocking work happens on
worker threads that report back through `EventLoopProxy<UserEvent>`:

```
Starting ──spawn ok──▶ WaitingReady ──ready line──▶ WaitingHealth ──200──▶ Ready
    │                      │                            │
    │                      └─ child exit / 30 s ────────┤
    ▼                                                   ▼
  Failed(msg) ──MessageBoxW──▶ exit 1            Failed(msg) ──MessageBoxW──▶ exit 1

Ready ──CloseRequested──▶ Closing ──shutdown done/6 s + child exit/3 s (+kill)──▶ Exited(0)
Ready ──child exits on its own──▶ Failed("server exited") ──MessageBoxW──▶ exit 1
Closing ──second CloseRequested──▶ (ignored; log once)
```

Worker threads: (1) *server thread* owns stdout/stderr draining and the child-wait;
(2) *health thread* polls until 200 then sends `UserEvent::Ready`;
(3) *shutdown thread* (spawned only on close) performs §2.12 and sends
`UserEvent::ShutdownComplete`. No thread may touch tao/wry objects. Every queue between
threads is bounded (`sync_channel(1)` or proxy events only).

WebView2 runtime prerequisite: Windows 11 ships the Evergreen runtime; some Windows 10
machines do not. If `WebViewBuilder::build` fails with the runtime-missing HRESULT, show a
`MessageBoxW` (Yes/No: "WebView2 runtime is missing. Download it now?") and on Yes
`ShellExecuteW` the Microsoft Evergreen bootstrapper page. Do **not** bundle the bootstrapper
in v1 (licensing/redistribution + freshness); revisit if support load proves otherwise.

### 2.4 Single instance (named mutex)

Per-user scope `Local\` (the `Global\` scope needs `SeCreateGlobalPrivilege` and breaks for
standard users):

```rust
// SAFETY: name is a NUL-terminated wide string living for the call;
// returned handle is owned by SingleInstance and released on Drop.
let mutex = unsafe {
    CreateMutexW(std::ptr::null(), 1 /*bInitialOwner*/, wide("Local\\ProjectAesirContributor\0").as_ptr())
};
if mutex.is_null() { /* MessageBox: could not create mutex, GetLastError */ }
if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
    // Bring the running instance forward (best effort), then exit 0.
    // FindWindowW(null, "Project Aesir Contributor"), ShowWindow(SW_RESTORE) if iconic,
    // SetForegroundWindow. Then return.
}
struct SingleInstance(HANDLE); // Drop: ReleaseMutex + CloseHandle — held for process lifetime
```

Required `windows-sys` features are already in the manifest (`Win32_Foundation` covers
`GetLastError`/`CloseHandle`; `Win32_System_Threading` covers `CreateMutexW`/`ReleaseMutex`;
`Win32_UI_WindowsAndMessaging` covers `FindWindowW`/`SetForegroundWindow`/`ShowWindow`).
Holding the handle in a struct that lives until after the
event loop exits is the whole mechanism — document that in a comment at the declaration.

### 2.5 Locating and spawning `opencode.exe`

Resolution order: `$env:AESIR_OPENCODE_EXE` (dev override) → sibling of `current_exe()`:
`<exe dir>\opencode.exe`. Missing file is a hard `Failed` with the expected absolute path in
the message box and log — never search `PATH` (a stray dev `opencode` must not be picked up).

Spawn (`std::process::Command` + `CommandExt::creation_flags`):

```rust
let password = random_password_hex(32); // §2.7
let mut child = Command::new(&opencode_exe)
    .args(["aesir", "--hostname", "127.0.0.1", "--port", "0"])
    .current_dir(exe_dir)
    .env("OPENCODE_PASSWORD", &password)      // overrides any inherited value
    .env("OPENCODE_CLIENT", "AesirContributor") // server app name, server-process.ts:104
    .env("AESIR_LAUNCHER", "1")
    .stdin(Stdio::piped())                     // lease pipe; EOF = shutdown (§1.4)
    .stdout(Stdio::piped())                    // ready line
    .stderr(Stdio::from(log_file.try_clone()?))
    .creation_flags(CREATE_NO_WINDOW)          // 0x0800_0000, Win32_System_Threading
    .spawn()?;
```

- Assign to the Job Object immediately after spawn (§2.6), before doing anything else.
- A reader thread parses the **first non-empty stdout line** (other lines are drained and
  discarded to avoid pipe-buffer stalls — same reason as `standalone.ts:41-46`):
  - starts with `{` → `serde_json` → `{"url": "http://127.0.0.1:<port>"}` (stdio shape);
  - else find `http://127.0.0.1:<port>` in the line (`server listening on …` shape).
  Then normalize: host `0.0.0.0`/`::` → `127.0.0.1` (precedent:
  `packages/desktop/src/main/service/background-service.ts:171`).
- Ready-line timeout 30 s. Rationale: desktop uses `RUN_TIMEOUT_MS = 30_000` for a bare
  `--version` spawn because first-run antivirus scanning of a ~200 MB exe takes seconds
  (`desktop-cli.ts:17-18`). Child exit before ready → `Failed` with log tail.
- Stderr goes to the log file (§2.13), never to a console, never into a `MessageBox` in full.

### 2.6 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)

Copy the proven in-repo pattern rather than inventing one:
`packages/cli-rs/crates/util/src/win.rs:339-382` (`KillOnCloseJob`) does
`CreateJobObjectW(null, null)` → `SetInformationJobObject(JobObjectExtendedLimitInformation)`
with `LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` → `AssignProcessToJobObject`.
Adapt it into `job.rs` (plus `// SAFETY:` comments per that crate's lint rules,
`packages/cli-rs/Cargo.toml:22-23`):

```rust
pub struct KillOnCloseJob(OwnedHandle);
impl KillOnCloseJob {
    pub fn new() -> io::Result<Self> { /* as win.rs:343-371 */ }
    pub fn assign(&self, child: &Child) -> io::Result<()> { /* as win.rs:374-381 */ }
}
```

Rules:

- The job handle is owned by the launcher struct and lives until after `child.wait()`
  returns in the shutdown path. Closing the last job handle terminates everything in it.
- If `AssignProcessToJobObject` fails (e.g. the launcher itself already runs inside a
  job that forbids nesting — some CI/sandbox environments), **log and continue**: graceful
  shutdown (§2.12) still kills the direct child explicitly. Never abort launch over this.
- Known race, accepted for v1: `Command::spawn` creates the process resumed, then we assign.
  Children the server spawns in its first milliseconds could theoretically escape the job.
  The in-repo precedent accepts the same race. Phase 2 hardening (only if a bug report
  warrants it): `CreateProcessW` with `CREATE_SUSPENDED`, assign, then `ResumeThread`.

### 2.7 Launcher token and loopback HTTP

Generate the server password (never reuse an inherited `OPENCODE_PASSWORD`):

```rust
// 32 random bytes → 64-char hex. No base64 crate needed; the value is only ever
// used as OPENCODE_PASSWORD env and to build the Basic header in-process.
let mut buf = [0u8; 32];
let ok = unsafe { BCryptGenRandom(None, &mut buf, 0x0000_0002 /*BCRYPT_USE_SYSTEM_PREFERRED_RNG*/) };
assert_eq!(ok, 0); // STATUS_SUCCESS
```

Basic header: `Authorization: Basic base64("opencode:" + password)`, base64 implied
encoding by hand (30 lines, unit-tested against the known vector in
`packages/app/src/runtime/server/api.test.ts:79-83` style) or a `base64` dep — either is
fine, but the credential must never be logged, put in a URL, or written to the log file.

Hand-rolled loopback HTTP (worker threads only), sufficient for all three calls plus tests:

```rust
fn http_request(addr: SocketAddr, method: &str, path: &str, auth: &str,
                body: Option<&str>, timeout: Duration) -> io::Result<(u16, String)>
// → TcpStream::connect_timeout, write
//   "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth}\r\n
//     Content-Length: {n}\r\nConnection: close\r\n\r\n{body}"
// → set read/write timeouts, read to EOF, parse status line; body is best-effort decode.
```

Health poll: `GET /aesir/health` every 250 ms, deadline 30 s from spawn, status `200` →
`UserEvent::Ready`. Connection-refused is expected early (server not yet listening) and is
not an error. If the child exits first, fail fast with its exit code.

### 2.8 Window and WebView2 configuration

| Setting | Value | Notes |
|---|---|---|
| Title | `Project Aesir Contributor` | Also the `FindWindowW` title for §2.4. |
| Inner size | `1120 × 780` logical | `with_inner_size(LogicalSize::new(1120.0, 780.0))`. |
| Min inner size | `900 × 640` logical | `with_min_inner_size(LogicalSize::new(900.0, 640.0))`. |
| Theme | Dark | `WindowBuilder::with_theme(Theme::Dark)` (tao) **and**, once the webview exists, `WebViewExtWindows::set_theme(Theme::Dark)` (wry; needs Runtime ≥101.0.1210.39 — ignore `Err`). This yields the dark title bar + `prefers-color-scheme: dark` on Win11. Failure is non-fatal. |
| Icon | from exe resource | `winresource` (§2.2); do not also set a tao window icon. |
| Visibility | hidden until health OK | `with_visible(false)`, then `set_visible(true)` + focus on `Ready`. |
| WebView user-data dir | `%LOCALAPPDATA%\ProjectAesir\WebView2` | `WebContext::new(Some(dir))` + `WebViewBuilder::new_with_web_context(&mut ctx)`. Never the install dir (may be read-only). Keep the `WebContext` alive in the loop struct. |
| DevTools | debug builds only | `.with_devtools(cfg!(debug_assertions))`. |
| Initial URL | `about:blank`, then navigate | Create the webview under the hidden window, navigate on `Ready` (avoids a white flash of an error page if the server is slow). |
| Resize | follow window | On `WindowEvent::Resized`, set webview bounds to the full inner size at `(0,0)` per the pinned wry tao example. |

Event loop: `EventLoop::<UserEvent>::with_user_event()`, run via
`EventLoopExtRunReturn::run_return` (returns an `i32` exit code and — critically — lets
`Drop` for the mutex/job guards run deterministically, unlike `run() -> !`).
Set `ControlFlow::Wait` normally, `Poll` while `Closing` if a tick is needed;
exit by setting `ControlFlow::Exit` on `ShutdownComplete`.

### 2.9 Getting the Basic credential into WebView2 (no session leak)

Problem: Electron solves this with `onBeforeSendHeaders` (main-frame only, exact origin).
WebView2 has no `onBeforeSendHeaders`; wry's `.with_url_and_headers()` only covers the
**initial** document request, not subsequent `fetch`/XHR/WebSocket calls the app makes.
Options, in order:

**Primary: `WebResourceRequested` header injection.** After `build`, take
`webview.webview()` (`WebViewExtWindows`) and:

1. `AddWebResourceRequestedFilter("{origin}/*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)`.
2. Register one handler via `add_WebResourceRequested`. For each request whose URI origin
   **exactly equals** the server origin (scheme + `127.0.0.1` + port; loopback aliases
   `localhost`/`[::1]` on the same port count as the same server, per
   `packages/app/src/runtime/server/loopback.ts:5-22`) and which has no `Authorization`
   header yet, set `Authorization: Basic …` on `args.get_Request().get_Headers()`.
3. This is slightly broader than Electron's frame check (WebResourceRequested cannot see
   frames), which is acceptable here *because* the origin is an ephemeral private port
   serving both the UI and API (`web-ui.ts` serves the shell pre-auth precisely so the
   app can then sign in). The hard invariants mirror Electron's: header only ever added
   for the exact server origin, never for any other URL, credential never leaves the
   launcher process except as that header to loopback.

Implementation spike (first launcher milestone, timeboxed): prove the handler typechecks
against one unified `windows 0.62.x` (wry 0.58.2 → `webview2-com 0.39` → `windows ^0.62`;
`cargo tree -d` must show a single `windows` version). If the COM handler plumbing stalls,
fall through to the fallback instead of sinking the launcher.

**Fallback: bootstrap cookie.** Launcher navigates to
`GET {origin}/aesir/bootstrap?token=<one-time launch token>`; server validates and consumes
the token, replies `302` to `/` with
`Set-Cookie: aesir_session=<random>; HttpOnly; Path=/; SameSite=Strict`, and accepts that
cookie for `/aesir/*` routes. This requires server-middleware work, so the recommendation
to the server agent is to accept **both** Basic and the cookie for `/aesir/*` from day one
(cheap), keeping the fallback viable without touching core API auth. The one-time token may
live in that first URL's history entry; acceptable on a single-user loopback tool, noted
here so it is a conscious trade-off, not an oversight.

**Rejected:** wrapping `fetch`/`XMLHttpRequest`/`WebSocket` from an initialization script.
Brittle against app internals, misses non-JS request paths, and fights the app's CSP/login
flow (`web-ui.ts:88-90`). Not a substitute for request-level injection.

### 2.10 External links: never trap the user inside WebView2

Mirror the Electron policy (`packages/desktop/src/main/windows/security.ts:82-93`,
`wireNavigationPolicy`): allow only the app's own origin inside the webview; send everything
else to the system browser. URL eligibility mirrors `resolveExternalURL`
(`packages/desktop/src/main/files/external-url.ts:1-8`): only `http:`, `https:`, `mailto:`.

| Event | Same server origin | External http/https/mailto | Anything else |
|---|---|---|---|
| Main-frame navigation (`with_navigation_handler` returns bool) | allow (`true`) | deny (`false`) + `ShellExecuteW(url, SW_SHOWNORMAL)` | deny, log warning |
| New window / `target="_blank"` / `window.open` (`with_new_window_req_handler`) | deny new window; ask loop (proxy event `LoadInPlace(url)`) to navigate the current webview there | deny + `ShellExecuteW` | deny |
| `about:blank`, `data:`, `blob:` (app-internal) | allow for `about:`/`blob:` as needed by the app; `data:` document navigation deny+log | — | deny |

This covers the flows that must not be trapped: GitHub `/approve` device-authorization
pages, provider signup/console pages, `mailto:`, docs links. Opening the Aesir UI itself in
the system browser via a same-origin `_blank` is deliberately avoided above (it would 401
there — no header injection in a real browser — and lose the user's place).

`ShellExecuteW` via `windows-sys` (`Win32_UI_Shell`, feature already in manifest):
`ShellExecuteW(null, "open", url_wide, null, null, SW_SHOWNORMAL)`, check return `> 32`.
No `cmd /c start` (quoting/injection hazards with URLs containing `&`).

Downloads: register `with_download_started_handler`/`with_download_completed_handler`;
on completion, offer the file via `ShellExecuteW` on its path (exports the UI produces).
Do not implement a custom save UI in v1.

### 2.11 "Browse NWN2 Folder" — native folder picker

**Primary: launcher IPC bridge** (the dialog must be modal to the native window and owned
by the GUI process). wry's `.with_ipc_handler` exposes `window.ipc.postMessage(string)` to
the page. Contract for the UI agent:

```js
// UI side (only when running inside the launcher):
window.ipc?.postMessage(JSON.stringify({
  type: "aesir:pick-folder", id: "<ui-generated>", title: "Browse NWN2 Folder",
  defaultPath: "<optional current folder>",
}));
// Launcher replies by evaluating (JSON-string-encoded, never string-interpolated raw):
window.__aesirFolderPicked?.("<id>", "<absolute path or null>");
```

Launcher side: parse with `serde_json`, validate `type`, show the dialog, reply via
`webview.evaluate_script(&format!("window.__aesirFolderPicked?.({},{})", json!(id), json!(path)))`
where both args go through `serde_json::to_string` (no manual quoting).
Cancel ⇒ `null`, not an error. Only one picker at a time; a second request while one is
open is answered `null` immediately (log it).

The dialog itself: PowerShell STA `FolderBrowserDialog` hosted by a short-lived
`powershell.exe` child — no COM apartment wrangling in the launcher, no extra crates:

```powershell
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = $args[0]; if ($args[1]) { $d.SelectedPath = $args[1] }
if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
```

Invoke as `powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -Command <script> -- <title> <defaultPath>`
with `CREATE_NO_WINDOW`, stdout piped (the path, no trailing newline guarantees — trim),
stderr to log, 120 s timeout ⇒ kill + answer `null` + log. Title/defaultPath are passed as
arguments, never interpolated into the script text. (`ExecutionPolicy Bypass` scoped to this
one-liner invocation only; add a comment saying why.)

**Fallback: `POST /aesir/pick-folder` endpoint** (server agent) for running the UI in a
plain browser, where no IPC bridge exists. Same PowerShell snippet, run by the server
process, returning `{path}` JSON per §1.4. The UI must try the bridge first
(`window.ipc` present) and only fall back to the endpoint. Note the desktop precedent for
the native side: `dialog.showOpenDialog({properties:["openDirectory","createDirectory"]})`
(`packages/desktop/src/main/files/index.ts:73-87`) — our dialog deliberately omits
"create folder" (the NWN2 folder must already exist).

### 2.12 Shutdown sequence (close ⇒ `giveup` ⇒ exit)

On `WindowEvent::CloseRequested` while `Ready`:

1. Transition to `Closing`, `set_visible(false)` for instant feedback, ignore further
   close requests. Spawn the shutdown thread with a clone of everything it needs
   (server origin, auth header value, child handle behind `Arc<Mutex<…>>`).
2. `POST /aesir/shutdown` (empty body, Basic auth) with a **6 s total client timeout**.
   The server uses this window to let active claims `giveup` cleanly and flush its 200.
   Timeout/failure ⇒ log `warn`, continue — shutdown must never hang on a wedged server.
3. Close the child's stdin pipe (lease EOF, §1.4) if still open.
4. Wait for child exit up to **3 s** (precedent: `forceKillAfter: "3 seconds"` in
   `standalone.ts:31`); log the exit code if it exits.
5. Still alive ⇒ `child.kill()` (`TerminateProcess`). Log it.
6. Drop the `KillOnCloseJob` handle now (any escaped grandchildren in the job die here),
   then send `UserEvent::ShutdownComplete`; main loop sets `ControlFlow::Exit`.
7. Guards drop in order after the loop: job (already dropped), child handle, log file,
   single-instance mutex last. Log `exit code=0` as the final line.
   Non-zero exit codes are reserved for startup failures (missing exe, spawn fail,
   ready/health timeout, WebView2 build fail) — document them in `main.rs` header comment:
   `0` clean, `1` startup failure shown to user, `2` server exited unexpectedly mid-session.

CI smoke asserts on these log lines (§3.6), so the exact spellings above are contractual:
`health ok`, `shutdown requested`, `child exited`, `exit code=`.

### 2.13 Logging and diagnostics

- File: `%LOCALAPPDATA%\ProjectAesir\logs\launcher.log`, append; rotate once at >1 MB to
  `launcher.log.old`. Created on startup (create dirs). Child stderr appends to the same file.
- Line format: `[<unix-seconds>] <LEVEL> <msg>` — no chrono dep; `SystemTime::now()`
  duration-since-epoch seconds is enough for support triage. Never log: the password, the
  `Authorization` value, or full env. URLs are origin-only (`http://127.0.0.1:<port>`).
- Failure `MessageBoxW`s (pre-window failures only; after `Ready`, prefer in-page errors):
  title `Project Aesir Contributor`, `MB_OK | MB_ICONERROR | MB_SETFOREGROUND`, text states
  the concrete cause + "See log: `<path>`". Keyboard-focus the box.

### 2.14 Security checklist (launcher)

- Server binds `127.0.0.1` only — launcher always passes `--hostname 127.0.0.1` explicitly
  and refuses ready URLs whose host is not loopback (defense if the server defaults change).
- Password: generated per launch (§2.7), passed only via env to the direct child, deleted
  from that child's env by the server itself in stdio mode (`server-process.ts:88`); never
  in argv (visible to any process via process listing), never in a URL, never logged.
- Header injection (§2.9) is origin-locked; navigation policy (§2.10) is default-deny.
- IPC handler (§2.11) accepts only exact known `type` strings, validates JSON shape, and
  treats the page as untrusted input (it is same-origin, but defense in depth is free here).
- No `ShellExecuteW` of anything except validated `http/https/mailto` URLs (§2.10) and
  completed-download file paths from WebView2 itself.
- All `unsafe` Win32 blocks carry `// SAFETY:` comments (repo rule,
  `packages/cli-rs/Cargo.toml:22-23`), and handles are RAII (`OwnedHandle`) everywhere.

### 2.15 Launcher testing

| Layer | Cases |
|---|---|
| Unit (`cargo test`, runs on any OS for pure fns) | ready-line parser: JSON shape, `server listening on …` shape, garbage line, `0.0.0.0` normalization; loopback-origin matcher (aliases, wrong port, suffix-host tricks like `127.0.0.1.evil.test`); Basic-auth base64 vectors; hand-rolled HTTP against a `TcpListener` fixture (200, connection-refused, malformed status line); picker reply JSON encoding (quotes/backslashes/Unicode in paths). |
| Windows manual checklist | double-click: no console flash, one window, dark title bar; second launch focuses first; close during an active server-side claim ⇒ claim released (server log) and no orphan `opencode.exe` in Task Manager; kill launcher via Task Manager ⇒ server dies too (job); GitHub `/approve` link opens in system browser; Browse button picks a folder and survives spaces/Unicode in the path; missing `opencode.exe` next to launcher ⇒ message box with expected path; machine without WebView2 runtime ⇒ download prompt. |
| CI smoke (§3.6) | headless launch on `windows-latest`, health-ok log line, `CloseMainWindow` ⇒ graceful exit within deadline. |

---

## 3. `.github/workflows/aesir-windows-release.yml`

### 3.1 Design decisions baked into the YAML

- Runner: `windows-latest` (prompt requirement). `defaults.run.shell: bash` like upstream
  `release.yml` (Git Bash), with explicit `shell: pwsh` steps where PowerShell is the right
  tool (hashing, `Expand-Archive`, `Compress-Archive`, GUI smoke). Mixing shells explicitly
  per-step is the single biggest avoids-a-broken-pipeline decision here.
- Bun setup reuses the repo's own composite action `./.github/actions/setup-bun`
  (Node 24 + pinned Bun 1.4.4 + `bun install --frozen-lockfile`; it skips cache restore on
  Windows by design, `.github/actions/setup-bun/action.yml:52-53`).
- Action versions are pinned to the exact SHAs this repo already uses
  (`actions/checkout@34e1148… # v4.3.1`, `actions/upload-artifact@ea165f8… # v4.6.2`,
  `actions/download-artifact@d3f86a1… # v4.3.0`) — no new third-party actions introduced.
  Release publishing uses preinstalled `gh` (as upstream publish jobs do), not a marketplace
  release action.
- Rust via `rustup toolchain install` reading `aesir-launcher/rust-toolchain.toml`
  (the same pattern as `release-cli-rs.yml:147`), target pinned
  `x86_64-pc-windows-msvc`, `crt-static` rustflag copied from `release-cli-rs.yml:119-120`
  so the exe needs no VC++ redistributable beside it.
- Python pinned to **3.12.10** (see §3.4 for why newer 3.12.x cannot be used) with a
  hardcoded SHA-256 verified in pwsh before unpacking.
- No code-signing in v1: artifacts are unsigned (documented SmartScreen cost, §3.8).
  Upstream signs in a separate hardened pipeline (`release.yml` sign-* jobs); Aesir must not
  copy secrets into this workflow until that exists.

### 3.2 The exact workflow file

```yaml
name: aesir-windows-release

# Builds the Project Aesir Contributor Windows x64 bundle:
#   opencode.exe (standalone, Bun-compiled) + AesirContributor.exe (Rust/WebView2
#   launcher) + embedded Python 3.12 (python/ + tools/) -> AesirContributor-win64.zip
# PRs touching the launcher/tools/assets build + smoke-test it (no publish).
# Tags aesir-v<version> additionally publish a GitHub Release.

on:
  pull_request:
    paths:
      - aesir-launcher/**
      - aesir-assets/**
      - tools/**
      - .github/workflows/aesir-windows-release.yml
  push:
    tags:
      - "aesir-v*"
  workflow_dispatch:
    inputs:
      version:
        description: "Version without the aesir-v prefix (e.g. 0.1.0). Empty = preview build from the branch."
        required: false
        type: string

permissions:
  contents: read

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

defaults:
  run:
    shell: bash

env:
  # Last 3.12.x for which python.org publishes an embed zip (see spec §3.4).
  PYTHON_VERSION: "3.12.10"
  PYTHON_EMBED_SHA256: "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"

jobs:
  build:
    name: Build + smoke (windows-x64)
    runs-on: windows-latest
    timeout-minutes: 45
    steps:
      - name: Check out
        uses: actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4.3.1
        with:
          persist-credentials: false

      - name: Set up Bun + dependencies
        uses: ./.github/actions/setup-bun
        with:
          bun-version: 1.4.4

      - name: Derive opencode version/channel
        run: |
          version="${{ inputs.version }}"
          if [ "${{ github.ref_type }}" = "tag" ]; then
            version="${GITHUB_REF_NAME#aesir-v}"
          fi
          if [ -n "$version" ]; then
            echo "OPENCODE_VERSION=$version" >> "$GITHUB_ENV"
            echo "OPENCODE_CHANNEL=latest" >> "$GITHUB_ENV"
          fi
          # Preview builds leave both unset: @opencode/script derives
          # 0.0.0-<branch>-<run number> (packages/script/src/index.ts).

      - name: Build standalone opencode.exe (windows-x64)
        working-directory: packages/cli
        run: bun run build
        env:
          OPENCODE_TARGET: windows-x64
          BUN_COMPILE_RELEASE: bun-v1.4.4
          GH_TOKEN: ${{ github.token }}

      - name: Verify CLI output + embedded UI bundle
        run: |
          test -f packages/cli/dist/cli-windows-x64/bin/opencode.exe
          test -s packages/cli/dist/cli-windows-x64/bin/opencode.exe
          test -f packages/app/dist/index.html

      - name: Install Rust toolchain
        working-directory: aesir-launcher
        run: rustup toolchain install

      - name: Check launcher (fmt + clippy)
        working-directory: aesir-launcher
        run: |
          cargo fmt --check
          cargo clippy --locked --target x86_64-pc-windows-msvc --all-targets -- -D warnings

      - name: Build AesirContributor.exe
        working-directory: aesir-launcher
        run: cargo build --locked --release --target x86_64-pc-windows-msvc
        env:
          # No VC++ runtime needs to ship beside the exe (release-cli-rs.yml precedent).
          CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS: -C target-feature=+crt-static

      - name: Stage dist/AesirContributor
        run: |
          set -euo pipefail
          dest="dist/AesirContributor"
          rm -rf "$dest"
          mkdir -p "$dest/python" "$dest/tools" "$dest/aesir-assets"
          cp aesir-launcher/target/x86_64-pc-windows-msvc/release/AesirContributor.exe "$dest/"
          cp packages/cli/dist/cli-windows-x64/bin/opencode.exe "$dest/"
          cp aesir-assets/known_binaries.json aesir-assets/aesir.css "$dest/aesir-assets/"
          test -f tools/nwn2check.py
          test -f tools/setup_toolchain.py
          cp tools/nwn2check.py tools/setup_toolchain.py "$dest/tools/"

      - name: Download + verify + unpack Python embeddable
        shell: pwsh
        run: |
          $ErrorActionPreference = 'Stop'
          $url  = "https://www.python.org/ftp/python/$env:PYTHON_VERSION/python-$env:PYTHON_VERSION-embed-amd64.zip"
          $zip  = Join-Path $env:RUNNER_TEMP "python-$env:PYTHON_VERSION-embed-amd64.zip"
          curl.exe -fsSL --retry 3 -o $zip $url
          $hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
          if ($hash -ne $env:PYTHON_EMBED_SHA256) { throw "Python embed SHA256 mismatch: $hash" }
          "verified python-$env:PYTHON_VERSION-embed-amd64.zip sha256=$hash"
          Expand-Archive $zip -DestinationPath dist/AesirContributor/python -Force
          if (-not (Test-Path dist/AesirContributor/python/python.exe)) { throw "python.exe missing after unpack" }
          # _pth: stdlib zip + scripts/assets dirs; site stays commented out (no pip/site-packages).
          @(
            'python312.zip'
            '.'
            '..\tools'
            '..\aesir-assets'
            ''
            '# Uncomment to run site.main() automatically'
            '#import site'
          ) | Set-Content -Encoding ascii dist/AesirContributor/python/python312._pth

      - name: Smoke — opencode.exe --version
        shell: pwsh
        run: |
          $ErrorActionPreference = 'Stop'
          $out = & dist/AesirContributor/opencode.exe --version
          if ($LASTEXITCODE -ne 0) { throw "opencode.exe --version exited $LASTEXITCODE" }
          $out
          if ($out -notmatch ' v') { throw "unexpected --version output: $out" }

      - name: Smoke — embedded Python imports
        shell: pwsh
        run: |
          $ErrorActionPreference = 'Stop'
          & dist/AesirContributor/python/python.exe -c "import sqlite3, ssl, urllib.request, ctypes, zipfile, tarfile, zlib, hashlib, subprocess, shutil, pathlib, json, tempfile, platform; print('sqlite', sqlite3.sqlite_version); print('ssl ok'); print('imports ok')"
          if ($LASTEXITCODE -ne 0) { throw "python import smoke failed ($LASTEXITCODE)" }

      - name: Smoke — bundled Python tools (--help must be side-effect free)
        shell: pwsh
        run: |
          $ErrorActionPreference = 'Stop'
          & dist/AesirContributor/python/python.exe dist/AesirContributor/tools/nwn2check.py --help | Select-Object -First 3
          if ($LASTEXITCODE -ne 0) { throw "nwn2check.py --help failed ($LASTEXITCODE)" }
          & dist/AesirContributor/python/python.exe dist/AesirContributor/tools/setup_toolchain.py --help | Select-Object -First 3
          if ($LASTEXITCODE -ne 0) { throw "setup_toolchain.py --help failed ($LASTEXITCODE)" }

      - name: Smoke — launcher starts, becomes healthy, closes gracefully
        shell: pwsh
        run: |
          $ErrorActionPreference = 'Stop'
          $log = Join-Path $env:LOCALAPPDATA 'ProjectAesir\logs\launcher.log'
          if (Test-Path $log) { Remove-Item $log -Force }
          $p = Start-Process dist/AesirContributor/AesirContributor.exe -PassThru
          $deadline = (Get-Date).AddSeconds(45)
          $healthy = $false
          while ((Get-Date) -lt $deadline) {
            if ($p.HasExited) { throw "launcher exited early with code $($p.ExitCode)" }
            if ((Test-Path $log) -and ((Get-Content $log -Raw) -match 'health ok')) { $healthy = $true; break }
            Start-Sleep -Milliseconds 500
          }
          if (-not $healthy) { throw "launcher never became healthy; log: $log" }
          if (-not $p.CloseMainWindow()) { throw "CloseMainWindow failed" }
          if (-not $p.WaitForExit(15000)) {
            taskkill.exe /pid $p.Id /T /F | Out-Null
            throw "launcher did not exit within 15s of WM_CLOSE (graceful shutdown broken)"
          }
          "launcher exited cleanly, code=$($p.ExitCode)"
          Get-Content $log

      - name: Zip bundle + SHA-256
        shell: pwsh
        run: |
          $ErrorActionPreference = 'Stop'
          Compress-Archive -Path 'dist/AesirContributor/*' -DestinationPath 'dist/AesirContributor-win64.zip' -CompressionLevel Optimal
          Add-Type -AssemblyName System.IO.Compression.FileSystem
          $entries = [System.IO.Compression.ZipFile]::OpenRead("$PWD/dist/AesirContributor-win64.zip").Entries.FullName
          foreach ($need in @('AesirContributor.exe','opencode.exe','python/python.exe','python/_sqlite3.pyd','python/python312.zip','tools/nwn2check.py','tools/setup_toolchain.py','aesir-assets/known_binaries.json')) {
            if ($entries -notcontains $need) { throw "zip is missing $need" }
          }
          $hash = (Get-FileHash 'dist/AesirContributor-win64.zip' -Algorithm SHA256).Hash.ToLower()
          "$hash  AesirContributor-win64.zip" | Set-Content -Encoding ascii dist/SHA256SUMS.txt
          "AesirContributor-win64.zip" | Out-File -Append $env:GITHUB_STEP_SUMMARY
          "SHA256: ``$hash``" | Out-File -Append $env:GITHUB_STEP_SUMMARY
          Get-Content dist/SHA256SUMS.txt

      - name: Upload artifact
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: AesirContributor-win64
          path: |
            dist/AesirContributor-win64.zip
            dist/SHA256SUMS.txt
          if-no-files-found: error

  release:
    name: GitHub Release (tags aesir-v*)
    needs: build
    if: startsWith(github.ref, 'refs/tags/aesir-v')
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    permissions:
      contents: write
    steps:
      - name: Download artifact
        uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0
        with:
          name: AesirContributor-win64
          path: dist
      - name: Create or update GitHub Release
        run: |
          set -euo pipefail
          version="${GITHUB_REF_NAME#aesir-v}"
          if ! gh release view "$GITHUB_REF_NAME" >/dev/null 2>&1; then
            gh release create "$GITHUB_REF_NAME" \
              --title "Project Aesir Contributor $version" \
              --notes "Windows x64 bundle: AesirContributor.exe launcher + standalone opencode.exe + embedded Python 3.12.10 (tools/nwn2check.py, tools/setup_toolchain.py).

          SHA-256 checksums are in SHA256SUMS.txt. Unsigned build: Windows SmartScreen may warn on first run."
          fi
          gh release upload "$GITHUB_REF_NAME" dist/AesirContributor-win64.zip dist/SHA256SUMS.txt --clobber
        env:
          GH_TOKEN: ${{ github.token }}
          GH_REPO: ${{ github.repository }}
```

### 3.3 Step rationale and pitfalls

- **`Derive opencode version/channel`** — encodes §1.2's rules exactly. Writing empty env
  vars would be falsy in the script's checks, but the step only writes non-empty values so
  behavior is unambiguous on every path (tag / dispatch-with-version / preview).
- **CLI build before Rust build** — order is deliberate: the expensive/heavy failure
  (Bun compile) surfaces first; the launcher build never depends on CLI output at compile
  time (sibling-exe lookup is runtime, §2.5), so no other ordering constraint exists.
- **Models snapshot env omitted** — upstream *release* fetches a fresh catalog and threads
  `OPENCODE_MODELS_SNAPSHOT` through several jobs (`release.yml` `models-catalog` job).
  Reproducing that on `windows-latest` requires MSYS→Windows path conversion for the env
  var (`$(pwd)` in Git Bash yields `/c/…`, which native Bun may not accept). v1 uses the
  committed snapshot fallback designed into `bundledModelsSnapshot()`
  (`models-snapshot.ts:86`); the binary still live-fetches catalog updates at runtime.
  Upgrade path when parity with upstream releases is wanted: mirror the `models-catalog`
  job and set the env from a pwsh step with a converted path.
- **`BUN_COMPILE_RELEASE=bun-v1.4.4`** — downloads `bun-windows-x64.zip` +
  `SHASUMS256.txt` from the Bun release and verifies before use (`build.ts:302-326`).
  Needs network; `GH_TOKEN` is passed read-only for rate limits, as upstream does.
- **PR builds run the whole pipeline** including both smokes and the GUI launch. That is
  intentional: the launcher/server contract is exactly the kind of thing that rots silently.
  Cost is one Windows runner for the job's duration; the 45-minute timeout is a ceiling,
  not an expectation (typical target <20 min).
- **`persist-credentials: false`** matches upstream build jobs; nothing here pushes.
- Bash steps must tolerate Git Bash path quirks: all paths in the YAML are forward-slash
  relative paths, which both Git Bash and the Windows binaries (Bun, cargo, cp) accept.
  The zip-contents assertion normalizes on pwsh's `ZipFile` entry names (`/`-separated —
  if a future `Compress-Archive` version emits `\`, the assertion list must be updated,
  which the smoke will catch immediately).

### 3.4 Embedded Python 3.12 — evidence and the `sqlite3` question

Pinned artifact: `python-3.12.10-embed-amd64.zip`
(SHA-256 `4acbed6d…a3c3`, computed from the python.org download during spec research and
hardcoded in the workflow `env:`; the `Get-FileHash` check in CI is the enforcement point).

**Why 3.12.10 and not "latest 3.12.x":** as of 2026-12-11, `python.org/ftp/python/3.12.11/`
through `3.12.16/` contain only source tarballs — every `python-3.12.x-embed-amd64.zip`
URL returns 404 (verified by directory listing + HEAD requests for each version).
3.12.10 is the last 3.12.x with a published embeddable ZIP. Floating the version would
break this workflow; bumping the pin requires re-verifying a published zip + hash.

**Does embeddable Python include `sqlite3`? Yes — verified by listing the actual zip:**

```
_asyncio.pyd  _bz2.pyd  _ctypes.pyd  _decimal.pyd  _elementtree.pyd  _hashlib.pyd
_lzma.pyd  _msi.pyd  _multiprocessing.pyd  _overlapped.pyd  _queue.pyd  _socket.pyd
_sqlite3.pyd  _ssl.pyd  _uuid.pyd  _wmi.pyd  _zoneinfo.pyd
libcrypto-3.dll  libffi-8.dll  libssl-3.dll  pyexpat.pyd  python.exe  pythonw.exe
python3.dll  python312.dll  python312._pth  python312.zip  select.pyd
sqlite3.dll  unicodedata.pyd  vcruntime140.dll  vcruntime140_1.dll  winsound.pyd
```

- `_sqlite3.pyd` **and** the `sqlite3.dll` it links are both in the zip.
- Inside `python312.zip` (599 stdlib `.pyc` entries) are present:
  `sqlite3/__init__.pyc`, `sqlite3/dbapi2.pyc`, `ssl.pyc`, `ctypes/__init__.pyc`,
  `zipfile/__init__.pyc`, `tarfile.pyc`, `urllib/request.pyc`, `hashlib.pyc`, `json/…`,
  plus `pathlib`, `subprocess`, `shutil`, `tempfile`, `platform`, `sysconfig`, `encodings`.
- Companion DLLs for the smoke list are all present: `libssl-3.dll`+`libcrypto-3.dll`
  (`ssl`/`hashlib`), `libffi-8.dll` (`ctypes`), `_bz2.pyd`/`_lzma.pyd` (compression).
  There is no separate `_zlib.pyd` — on Windows CPython ≥3.12 links zlib into
  `python312.dll`; including `zlib` in the smoke import list (§3.2) proves this on the
  runner rather than assuming it.
- One naming trap: python.org also publishes `python-3.12.10-embeddable-amd64.zip`
  (SHA-256 `156c7eea…c6da`, the PyManager-index file, different zip bytes). This spec
  pins the **`embed-`** file named in the task, not the `embeddable-` alias.

**What embeddable Python does *not* give you** (docs.python.org `using/windows`,
"The embeddable package", and the shipped `python312._pth`):

- `_pth` ships as `python312.zip` + `.` with `#import site` **commented out** → `site`
  initialization is off, `site-packages` is not on `sys.path`, and there is **no pip**.
  The workflow patches `_pth` only to add `..\tools` and `..\aesir-assets` (relative to
  the `_pth` file's directory) and keeps `site` commented. **All bundled scripts must be
  stdlib-only.** No exceptions in v1; vendoring a wheel would also require enabling site.
- It is isolated from user/system installs, registry, and (relevant here) `PYTHONPATH`
  games — scripts must locate data via `__file__`-relative paths. Contract for the tools
  agent: `nwn2check.py` finds `known_binaries.json` at `../aesir-assets/known_binaries.json`
  relative to its own location once staged; in-repo it lives at repo-root `aesir-assets/`.
- `python.exe` (console) and `pythonw.exe` (windowed) both ship. The *server* (not this
  workflow) should invoke tools with `CREATE_NO_WINDOW` — same rule as §2.5 — and may use
  either exe since stdio is piped.

Required stdlib surface for `nwn2check.py`/`setup_toolchain.py` (the smoke list in §3.2 is
the enforceable version of this table):

| Area | Modules |
|---|---|
| NWN2 install inspection | `pathlib`, `hashlib` (SHA-256 vs `known_binaries.json`), `json`, `sqlite3` (NWN2 SQLite stores), `ctypes` (Win32), `platform`, `sysconfig` |
| Download/verify/unpack toolchain | `urllib.request`, `ssl`, `zipfile`, `tarfile`, `zlib`, `bz2`, `lzma`, `shutil`, `tempfile`, `subprocess` |

### 3.5 Bundle layout (`AesirContributor-win64.zip` contents)

```
AesirContributor-win64.zip
├── AesirContributor.exe          # Rust/WebView2 launcher (GUI subsystem, crt-static)
├── opencode.exe                  # standalone Bun-compiled server, UI embedded
├── python/                       # CPython 3.12.10 embeddable, _pth patched (§3.4)
│   ├── python.exe  pythonw.exe  python312.dll  python312.zip  python312._pth
│   ├── _sqlite3.pyd  sqlite3.dll  _ssl.pyd  _ctypes.pyd  … (see §3.4 listing)
│   └── libssl-3.dll  libcrypto-3.dll  libffi-8.dll  vcruntime140*.dll  …
├── tools/
│   ├── nwn2check.py              # stdlib-only, --help side-effect free
│   └── setup_toolchain.py        # stdlib-only, --help side-effect free
└── aesir-assets/
    ├── known_binaries.json       # NWN2 1.23 GoG SHA-256 manifest (in-tree)
    └── aesir.css                 # shared design system (in-tree)
```

Root `.gitignore` already ignores `dist` and `target` at any depth, so staging and cargo
output never pollute git status. The `.ico` is build-time only (embedded by `winresource`,
§2.2) and is intentionally not shipped.

### 3.6 Smoke tests (all in the `build` job, all fatal)

1. **CLI version** — `opencode.exe --version` exits 0 and matches ` v`
   (the `parseCliVersion` rule, `cli-version.ts:3-10`). Catches a corrupt/wrong-arch exe.
2. **Python imports** — the §3.4 module list + prints `sqlite3.sqlite_version`.
   This is the authoritative proof for the `_sqlite3.pyd`/`sqlite3.dll`/`libssl`/`libffi`
   presence argued from the zip listing. A failure here means the embed pin changed
   contents — investigate before touching the import list.
3. **Tools `--help`** — both bundled scripts exit 0 on `--help` with no side effects.
   Contract imposed on the tools agent by this spec; catches syntax errors, missing
   stdlib modules at import time, and `_pth` path breakage in the *staged* layout
   (scripts are run from `dist/…/tools/`, exactly as shipped).
4. **Launcher GUI smoke** — starts the real `AesirContributor.exe` on the runner,
   waits ≤45 s for `health ok` in `%LOCALAPPDATA%\ProjectAesir\logs\launcher.log`,
   asserts the process is still alive, then `CloseMainWindow()` (real `WM_CLOSE`) and
   asserts exit within 15 s. This exercises: sibling `opencode.exe` discovery, spawn,
   ready-line parse, health poll, WebView2 creation, and the §2.12 graceful path
   (including the ≤6 s `POST /aesir/shutdown` wait — a server that never answers must
   still let the launcher exit inside the deadline; if it doesn't, this step fails with
   the log attached in the step output). `taskkill` is only the cleanup after a failure.
5. **Zip contents** — entry list asserted against the §3.5 tree before hashing.

### 3.7 Artifacts and release publishing

- Every run (PR, dispatch, tag) uploads artifact `AesirContributor-win64` containing
  `AesirContributor-win64.zip` + `SHA256SUMS.txt` (`<sha256>  AesirContributor-win64.zip`,
  two-space format, matching the convention in `packages/cli/script/pack.ts`).
  The hash is also printed to the job summary (`GITHUB_STEP_SUMMARY`) and the step log.
- Tag runs (`aesir-v*`) additionally run the `release` job on Ubuntu: downloads the
  artifact, `gh release create` if the tag has no release yet (idempotent re-runs),
  then `gh release upload --clobber` for both files. This job is the only one with
  `contents: write`; the build job never has it. Release notes are generated inline —
  replace with `--notes-file` from a changelog if the project later wants curated notes.

### 3.8 Explicit non-goals / accepted v1 gaps (documented, not accidental)

- **No Authenticode signing.** Upstream signs via Azure Trusted Signing in a separate
  environment-gated pipeline (`release.yml` sign-* jobs, `.github/release/`). Until the
  Aesir project has its own signing identity, first run will hit SmartScreen; the release
  notes in §3.2 say so. The launcher's `taskkill`-free graceful path and Job Object make
  unsigned operation *safe*, just not reputation-clean.
- **Unsigned embedded helpers** (`rg.exe`, `opencode-pty.exe`) for the same reason (§1.2).
- **No installer** — ship the zip; the user extracts and double-clicks
  `AesirContributor.exe`. (Desktop's NSIS pipeline is upstream's; not ours to reuse.)
- **WebView2 runtime not bundled** (§2.3) — detection + guided download instead.
- **No ARM64 / baseline-x64 variants** — `windows-x64` (AVX2) only, per task scope.
  Adding `windows-x64-baseline` later is an `OPENCODE_TARGET` matrix entry, nothing more.
- **No models-catalog fetch job** (§3.3) — committed snapshot in v1.

---

## 4. Prerequisites, merge order, and risks

This workflow is a gate, not just a builder. It cannot pass until these land:

1. `aesir-launcher/` crate per §2 (includes `rust-toolchain.toml` — the
   `rustup toolchain install` step fails without it).
2. Server: `opencode aesir` command + ready-line shape (§1.4) and
   `GET /aesir/health`, `POST /aesir/shutdown` (§2.12 consumer side).
3. `tools/nwn2check.py` + `tools/setup_toolchain.py`, stdlib-only, `--help` exits 0
   side-effect-free (§3.4, §3.6.3). Until they exist, the stage step's `test -f` fails
   the build by design.
4. UI awareness (IPC-first picker, §2.11; external-link behavior is launcher-enforced,
   so the UI needs no special handling beyond `target="_blank"` semantics working).

Suggested order: server contract (§1.4) → tools → launcher (§2.9 spike first) →
this workflow (§3.2 verbatim) → first tag `aesir-v0.1.0` as the integration proof.

Top risks, in order:

1. **§2.9 COM handler plumbing** (wry/windows type unification). Mitigated by the
   timeboxed spike + fully-specified cookie fallback; decide before the server agent
   freezes its auth middleware.
2. **`serve --stdio` vs `aesir` ready-line drift.** Mitigated: parser accepts both
   shapes (§2.5); contract table in §1.4 is the single source of truth.
3. **GUI smoke flakiness on runners** (session/desktop availability). The smoke asserts
   on log lines with generous deadlines; if `Start-Process` GUI launches prove unstable
   on `windows-latest`, fall back to asserting `health ok` only and `taskkill /T` —
   but try the real `WM_CLOSE` path first, it is the only automated test of §2.12.
4. **Python embed availability** (§3.4): upstream may stop serving even 3.12.10, or the
   pin may age out. The hash check fails loudly; remedy is a deliberate re-pin
   (verify new zip listing + hash, bump both `env:` values and §3.4 together).
5. **First-run AV scanning** of the ~200 MB `opencode.exe` on contributor machines
   (known upstream pain, `desktop-cli.ts:17-18,97-100`). The 30 s ready/health budgets
   in §2.5/§2.7 are sized for it; do not shorten them when "cleaning up" timeouts.

---

## 5. Verification performed for this spec

All claims above were checked against this tree / the live services on 2026-12-11:

- Read: root `package.json`; `packages/{cli,desktop,app,script,cli-rs}/package.json`;
  `packages/script/src/index.ts`; `packages/cli/script/{build,app-assets,ripgrep,opencode-pty,verify-artifact,stage-windows-helpers,pack}.ts`;
  `packages/cli/src/{index,server-process,services/standalone,services/service-config,services/web-ui,commands/handlers/serve,commands/commands}.ts`;
  `packages/desktop/src/main/{files/index,files/external-url,windows/security,service/desktop-cli,service/background-service,service/sidecar-credentials,service/cli-version}.ts`;
  `packages/desktop/script/{build,utils}.ts`;
  `packages/cli-rs/{Cargo.toml,rust-toolchain.toml,crates/util/Cargo.toml,crates/util/src/win.rs}`;
  `.github/workflows/{release,release-cli-rs,check-cli-rs}.yml`;
  `.github/actions/setup-bun/action.yml`; `AGENTS.md` (root + cli/desktop/cli-rs/app).
- Grepped: `aesir` (no server code exists yet), `serve/--stdio/OPENCODE_PASSWORD`,
  `showOpenDialog|openExternal|wireNavigationPolicy`, `windows-sys` Job Object usage,
  `aesir/health|nwn2check|giveup` (absent — hence §1.4/§4 contracts).
- `aesir-assets/AesirContributor.ico`: 67,676 bytes, 7-image ICO (`file`).
- Python: downloaded `python-3.12.10-embed-amd64.zip` from python.org, recorded
  SHA-256 `4acbed6d…a3c3`, listed all entries + `python312.zip` stdlib contents
  (sqlite3/ssl/ctypes/zipfile/tarfile present, §3.4) and read `python312._pth`.
  HEAD-checked `3.12.11`–`3.12.16` embed URLs: all 404; directory listings confirm
  source-only. Distinguished from `embeddable-amd64` alias (SHA `156c7eea…c6da`).
- Crates: queried crates.io API for current `wry`/`tao`/`winresource`/`windows-sys`
  versions; fetched docs.rs for wry 0.58.2 (`WebViewBuilder` methods,
  `WebViewExtWindows`) and tao 0.38.0 (`WindowBuilder::with_theme`, `Theme::Dark`,
  classic `EventLoop`/`run_return` API, `WindowEvent::CloseRequested/Destroyed`);
  confirmed wry 0.58.2 → `windows ^0.62` + `webview2-com 0.39` dependency chain.
- Not done (cannot be, from this environment): actually compiling
  `packages/cli` for Windows or running the GUI smoke. The §3.2 workflow's first
  `aesir-v*` tag run is the integration proof; §2.9's spike is the first launcher task.
