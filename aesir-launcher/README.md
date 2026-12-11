# AesirContributor.exe — Native Windows WebView2 Launcher

`AesirContributor.exe` is the small native Rust launcher for Project Aesir Contributor. Double-clicking it starts the bundled local server, opens the Aesir UI in a locked WebView2 window, and shuts everything down cleanly when the window closes.

Source: [`src/main.rs`](src/main.rs) · [`src/server.rs`](src/server.rs) · [`src/webview.rs`](src/webview.rs) · [`src/job.rs`](src/job.rs) · [`build.rs`](build.rs)

## What It Does

### At launch

1. Takes a single-instance mutex (`Local\` scope), so a second double-click focuses the running instance instead of starting a duplicate server.
2. Generates a per-run 256-bit BCrypt random token, passed to the server child only via the `AESIR_LAUNCHER_TOKEN` environment variable.
3. Spawns the bundled `opencode.exe aesir --port 0` next to `AesirContributor.exe`, using an argv vector with `CREATE_NO_WINDOW`, inside a kill-on-close Job Object.
4. Waits up to 30 seconds for the server's `AESIR_READY <url>` stdout line, then polls `GET /aesir/health` on loopback.
5. Opens the Aesir UI in a native WebView2 window (1120×780, minimum 900×640, dark). Only the launcher's own loopback origin may navigate inside the webview; every external `https`/`mailto` link — GitHub approval, provider key pages, and similar — opens in the system browser.
6. Injects the per-launch credential header origin-locked to loopback and seeds an HttpOnly/Strict session cookie; the token is never exposed to page script. If WebView2 is missing, the user is prompted to install it.

### At shutdown

1. Closing the window `POST`s `/aesir/shutdown` with the token, with an 8-second budget so active claims can `giveup` cleanly.
2. Drops the child's stdin lease and waits briefly (3 seconds) for exit.
3. Kills the child if needed, then drops the Job Object, which terminates the server and any grandchildren it spawned.

Exit codes: `0` clean shutdown, `1` startup failure (shown to the user), `2` the server exited unexpectedly mid-session.

## Modules

| File | Responsibility |
|---|---|
| [`src/main.rs`](src/main.rs) | GUI entry point: single-instance mutex, per-run token orchestration, window lifecycle, and exit codes. Off Windows, `main` is a stub so `cargo check` / `cargo test` pass on Linux/macOS. |
| [`src/server.rs`](src/server.rs) | Bundled-server lifecycle: per-run token generation, locating/spawning `opencode.exe`, the `AESIR_READY <url>` stdout contract, and loopback health/shutdown HTTP. Pure parsing, gating, token, and HTTP logic is unit-tested on any OS. |
| [`src/webview.rs`](src/webview.rs) | WebView2 window: navigation gating, external-link handoff to the system browser, native folder-picker IPC bridge, embedded-ICO window icon parsing, and origin-locked `Authorization` header injection. Decision logic is cfg-free and unit-tested on Linux. |
| [`src/job.rs`](src/job.rs) | Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`KillOnCloseJob`). Strict contract: creating the job or assigning the child either succeeds completely or the server is not started at all — there is no tolerated "run without a job" path. Off Windows this is a no-op stub with the same API. |
| [`build.rs`](build.rs) | Build script: embeds [`../aesir-assets/AesirContributor.ico`](../aesir-assets/AesirContributor.ico) as the exe's Windows icon/version resource (`RT_ICON`) via `winresource`, for Explorer and taskbar. |

## Static CRT Build

The release build links the CRT statically, so no external VC++ redistributable needs to ship beside the exe:

```bash
cd aesir-launcher && CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS="-C target-feature=+crt-static" cargo build --locked --release --target x86_64-pc-windows-msvc
```

Dependencies are pinned in [`Cargo.toml`](Cargo.toml), including `tao`, `wry`, `rfd`, `webview2-com`, `windows`, `windows-sys`, `png`, and `serde_json`. The GUI stack is gated behind `cfg(windows)`; `serde_json` is used on every platform for the `AESIR_READY` JSON-shape parser and for safely JSON-encoding folder-picker replies.

## Tests

Cross-platform `cargo test` coverage — 38 unit tests — runs on Linux, macOS, and Windows, covering token generation, loopback origin validation, ready-line parsing, auth headers, and IPC contracts:

```bash
cd aesir-launcher && cargo fmt --check && cargo test
```

From the repo root, the equivalent manifest form is:

```bash
cargo test --manifest-path aesir-launcher/Cargo.toml
```

The actual WebView2/Win32 calls are `#[cfg(windows)]`; the pure decision logic in `server.rs` and `webview.rs` compiles and is tested everywhere.
