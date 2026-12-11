#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Off Windows the GUI entry point is a stub, so Windows-only helpers are
// legitimately unused in Linux checks/tests.
#![cfg_attr(not(windows), allow(dead_code))]
//! Project Aesir Contributor — native Windows WebView2 launcher
//! (`AesirContributor.exe`).
//!
//! Double-clicking this binary: takes a single-instance mutex, generates a
//! per-run loopback token (`AESIR_LAUNCHER_TOKEN`), spawns the bundled
//! `opencode.exe aesir --port 0` inside a kill-on-close Job Object with no
//! console window, waits for its `AESIR_READY <url>` stdout line and
//! `GET /aesir/health`, then opens the Aesir UI in a native WebView2 window
//! (1120x780, min 900x640, dark). Only our own loopback origin may navigate
//! inside the webview; every external https/mailto link (GitHub `/approve`,
//! provider key pages, …) opens in the system browser. Closing the window
//! POSTs `/aesir/shutdown` with the token (up to 8 s so active claims can
//! `giveup` cleanly), drops the child's stdin lease, waits briefly, kills if
//! needed, and drops the Job Object.
//!
//! Exit codes: `0` clean shutdown, `1` startup failure (shown to the user),
//! `2` the server exited unexpectedly mid-session.
//!
//! Non-Windows: this binary is Windows-only. Off Windows `main` is a stub so
//! `cargo check` / `cargo test` pass on Linux; all logic modules compile
//! their pure, OS-independent parts everywhere.

mod job;
mod server;
mod webview;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Native window title (also the `FindWindowW` title used to focus an
/// already-running instance).
pub const WINDOW_TITLE: &str = "Project Aesir Contributor";
/// Single-instance mutex name (`Local\` = per-user scope, no privilege
/// needed — unlike `Global\`).
pub const MUTEX_NAME: &str = r"Local\ProjectAesirContributorLauncher";
/// Microsoft's WebView2 Evergreen bootstrapper page (download prompt).
pub const WEBVIEW2_DOWNLOAD_URL: &str =
    "https://developer.microsoft.com/en-us/microsoft-edge/webview2/";

// ---------------------------------------------------------------------------
// Logging: %LOCALAPPDATA%\AesirContributor\launcher.log
// ---------------------------------------------------------------------------

/// Log path under `base` (the user's LOCALAPPDATA dir off Windows in tests).
pub fn log_path_in(base: &Path) -> PathBuf {
    base.join("AesirContributor").join("launcher.log")
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn launcher_log_path() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    log_path_in(&base)
}

/// Append-only line logger: `[<unix-seconds>] <LEVEL> <msg>`.
/// Never logs the token or any Authorization value.
pub struct Logger {
    file: Option<Mutex<std::fs::File>>,
    path: PathBuf,
}

impl Logger {
    pub fn new(path: &Path) -> Self {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // Rotate once at >1 MB: launcher.log -> launcher.log.old
        if let Ok(meta) = std::fs::metadata(path) {
            if meta.len() > 1_000_000 {
                let old = path.with_extension("log.old");
                let _ = std::fs::remove_file(&old);
                let _ = std::fs::rename(path, &old);
            }
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .ok()
            .map(Mutex::new);
        Logger {
            file,
            path: path.to_path_buf(),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn info(&self, msg: &str) {
        self.line("INFO", msg);
    }

    pub fn warn(&self, msg: &str) {
        self.line("WARN", msg);
    }

    #[allow(dead_code)]
    pub fn error(&self, msg: &str) {
        self.line("ERROR", msg);
    }

    fn line(&self, level: &str, msg: &str) {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let text = format!("[{secs}] {level} {msg}\n");
        match &self.file {
            Some(file) => {
                if let Ok(mut guard) = file.lock() {
                    use std::io::Write;
                    let _ = guard.write_all(text.as_bytes());
                    let _ = guard.flush();
                }
            }
            None => eprint!("{text}"),
        }
    }
}

// ---------------------------------------------------------------------------
// Events between worker/IPC threads and the tao main loop
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub enum UserEvent {
    /// A same-origin `window.open`/`target="_blank"`: navigate in place.
    LoadInPlace(String),
    /// `window.ipc.postMessage("pick-folder" | {type:"aesir:pick-folder"…})`.
    PickFolder(webview::PickFolderRequest),
    /// The server child exited on its own (exit code if known).
    ServerExited(Option<i32>),
    /// Shutdown thread finished (POST done/timed out, child reaped, job dropped).
    ShutdownComplete,
}

// ---------------------------------------------------------------------------
// Message boxes (pre-window failures + server-exited notice)
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn message_box(text: &str, style: u32) -> i32 {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW;
    let wide = |s: &str| -> Vec<u16> { OsStr::new(s).encode_wide().chain([0]).collect() };
    let text_w = wide(text);
    let title_w = wide(WINDOW_TITLE);
    // SAFETY: both strings are NUL-terminated and alive for the call; a null
    // hwnd makes the box belong to the desktop (no window exists yet in the
    // pre-window failure paths that use this).
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text_w.as_ptr(),
            title_w.as_ptr(),
            style,
        )
    }
}

#[cfg(not(windows))]
fn message_box(text: &str, _style: u32) -> i32 {
    eprintln!("[{WINDOW_TITLE}] {text}");
    1 // IDOK-ish; stub only
}

#[cfg(windows)]
const MB_STYLE_ERROR: u32 = 0x0000_0010 | 0x0001_0000; // MB_ICONERROR | MB_SETFOREGROUND | MB_OK
#[cfg(windows)]
const MB_STYLE_INFO: u32 = 0x0001_0000; // MB_SETFOREGROUND | MB_OK
#[cfg(windows)]
const MB_STYLE_YESNO: u32 = 0x0000_0004 | 0x0001_0000 | 0x0000_0020; // MB_YESNO | MB_SETFOREGROUND | MB_ICONQUESTION
#[cfg(windows)]
const ID_YES: i32 = 6;

// ---------------------------------------------------------------------------
// Single instance (named mutex, held for the whole process lifetime)
// ---------------------------------------------------------------------------

#[cfg(windows)]
pub struct SingleInstance(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl Drop for SingleInstance {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: the handle is open and owned by this struct; releasing
        // before CloseHandle (in the OwnedHandle's own Drop) is the tidy order.
        unsafe {
            windows_sys::Win32::System::Threading::ReleaseMutex(self.0.as_raw_handle());
        }
    }
}

#[cfg(windows)]
enum SingleInstanceAcquire {
    Held(SingleInstance),
    AlreadyRunning,
}

#[cfg(windows)]
fn acquire_single_instance(_logger: &Logger) -> Result<SingleInstanceAcquire, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let name: Vec<u16> = OsStr::new(MUTEX_NAME).encode_wide().chain([0]).collect();
    // SAFETY: `name` is a NUL-terminated wide string alive for the call; the
    // returned handle (if any) becomes owned by `OwnedHandle` below.
    let handle = unsafe { CreateMutexW(std::ptr::null(), 1, name.as_ptr()) };
    if handle.is_null() {
        return Err(format!(
            "could not create the single-instance mutex: {}",
            std::io::Error::last_os_error()
        ));
    }
    let already_exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    // SAFETY: `handle` is open and owned by nothing else.
    let owned = unsafe { OwnedHandle::from_raw_handle(handle) };
    if already_exists {
        // Best effort: bring the running instance's window to the front.
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            FindWindowW, SW_RESTORE, SetForegroundWindow, ShowWindow,
        };
        let title: Vec<u16> = OsStr::new(WINDOW_TITLE).encode_wide().chain([0]).collect();
        // SAFETY: null class name + NUL-terminated title; the found HWND is
        // only passed back to user32. `owned` drops (closes our duplicate
        // handle) when this function returns.
        unsafe {
            let hwnd = FindWindowW(std::ptr::null(), title.as_ptr());
            if !hwnd.is_null() {
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
        }
        return Ok(SingleInstanceAcquire::AlreadyRunning);
    }
    Ok(SingleInstanceAcquire::Held(SingleInstance(owned)))
}

#[cfg(not(windows))]
#[allow(dead_code)]
struct SingleInstance;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn main() {
    std::process::exit(windows_main());
}

#[cfg(not(windows))]
fn main() {
    eprintln!(
        "{WINDOW_TITLE} launcher is Windows-only (native WebView2). Nothing to run on this OS."
    );
}

#[cfg(windows)]
#[derive(PartialEq)]
enum Phase {
    Ready,
    Closing,
}

#[cfg(windows)]
struct AppState {
    phase: Phase,
    exit_code: i32,
    picker_open: bool,
    close_ignored_logged: bool,
    port: u16,
    token: String,
    child: Option<std::sync::Arc<Mutex<std::process::Child>>>,
    stdin: Option<std::process::ChildStdin>,
    job: Option<job::KillOnCloseJob>,
    shutdown_flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
    logger: std::sync::Arc<Logger>,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
}

#[cfg(windows)]
impl AppState {
    /// Ready -> Closing: hide the window and hand child/stdin/job to the
    /// shutdown thread, which performs POST /aesir/shutdown (≤8 s, awaited
    /// to completion first), lease EOF, child exit wait (≤3 s), kill if
    /// needed, then drops the job.
    fn begin_close(&mut self, window: &tao::window::Window) {
        if self.phase != Phase::Ready {
            return;
        }
        self.phase = Phase::Closing;
        window.set_visible(false);
        self.shutdown_flag
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let child = self.child.take();
        let stdin = self.stdin.take();
        let job = self.job.take();
        match child {
            Some(child) => spawn_shutdown_thread(
                self.port,
                self.token.clone(),
                child,
                stdin,
                job,
                self.logger.clone(),
                self.proxy.clone(),
            ),
            None => {
                // No child (should not happen in Ready): still drop the job
                // and finish the close.
                drop(job);
                let _ = self.proxy.send_event(UserEvent::ShutdownComplete);
            }
        }
    }
}

#[cfg(windows)]
fn wait_child_exit(
    child: &Mutex<std::process::Child>,
    timeout: std::time::Duration,
    logger: &Logger,
) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.lock() {
            Ok(mut guard) => match guard.try_wait() {
                Ok(Some(status)) => {
                    let code = status
                        .code()
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "signal".to_string());
                    logger.info(&format!("child exited code={code}"));
                    return true;
                }
                Ok(None) => {}
                Err(e) => {
                    logger.warn(&format!("waiting for child failed: {e}"));
                    return false;
                }
            },
            Err(_) => return false,
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

#[cfg(windows)]
fn spawn_shutdown_thread(
    port: u16,
    token: String,
    child: std::sync::Arc<Mutex<std::process::Child>>,
    stdin: Option<std::process::ChildStdin>,
    job: Option<job::KillOnCloseJob>,
    logger: std::sync::Arc<Logger>,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) {
    std::thread::spawn(move || {
        logger.info(&format!(
            "shutdown requested origin=http://127.0.0.1:{port}"
        ));
        // Await the shutdown POST (full SHUTDOWN_TIMEOUT budget) BEFORE
        // stdin EOF, the exit wait, the kill, or closing the Job Object:
        // the server gives up active claims during this request, and
        // cutting it short would abandon in-flight giveups (PROC-01).
        match server::request_shutdown(port, &token, server::SHUTDOWN_TIMEOUT) {
            Ok((status, _)) => logger.info(&format!("shutdown response status={status}")),
            Err(e) => logger.warn(&format!("shutdown request failed (continuing): {e}")),
        }
        // Dropping the stdin pipe is the lease EOF: the server ends its
        // ownership even if the POST above went unanswered.
        drop(stdin);
        if !wait_child_exit(&child, server::CHILD_EXIT_TIMEOUT, &logger) {
            if let Ok(mut guard) = child.lock() {
                let _ = guard.kill();
                let _ = guard.wait();
            }
            logger.warn("child killed after shutdown wait");
        }
        // Closing the last job handle kills anything left inside it.
        drop(job);
        logger.info("job object dropped");
        let _ = proxy.send_event(UserEvent::ShutdownComplete);
    });
}

#[cfg(windows)]
fn spawn_child_monitor(
    child: std::sync::Arc<Mutex<std::process::Child>>,
    flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) {
    std::thread::spawn(move || {
        loop {
            if flag.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let exited = match child.lock() {
                Ok(mut guard) => guard.try_wait().ok().flatten(),
                Err(_) => None,
            };
            if let Some(status) = exited {
                let _ = proxy.send_event(UserEvent::ServerExited(status.code()));
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
    });
}

#[cfg(windows)]
fn kill_spawned(spawned: server::SpawnedServer, logger: &Logger) {
    let server::SpawnedServer {
        child,
        stdin,
        stdout: _,
        job,
    } = spawned;
    drop(stdin);
    if let Ok(mut guard) = child.lock() {
        let _ = guard.kill();
        let _ = guard.wait();
    }
    // Closing the last job handle kills anything left inside it.
    drop(job);
    logger.warn("startup failed: server killed, job dropped");
}

#[cfg(windows)]
fn windows_main() -> i32 {
    use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
    use tao::dpi::LogicalSize;
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::run_return::EventLoopExtRunReturn;
    use tao::window::{Theme, WindowBuilder};

    let log_path = launcher_log_path();
    let logger = std::sync::Arc::new(Logger::new(&log_path));
    logger.info(&format!("starting pid={}", std::process::id()));

    // Declared FIRST so it drops LAST (reverse declaration order): the mutex
    // handle is held for the entire process lifetime, after the event loop,
    // the job and the child are gone.
    let _single_instance = match acquire_single_instance(&logger) {
        Ok(SingleInstanceAcquire::Held(guard)) => guard,
        Ok(SingleInstanceAcquire::AlreadyRunning) => {
            logger.info("another instance is already running; exiting");
            message_box(
                "Project Aesir Contributor is already running.\n\nThe existing window has been brought to the front.",
                MB_STYLE_INFO,
            );
            return 0;
        }
        Err(e) => {
            logger.error(&e);
            message_box(
                &format!("{e}\n\nSee log: {}", log_path.display()),
                MB_STYLE_ERROR,
            );
            return 1;
        }
    };

    let token = match server::generate_token() {
        Ok(token) => token,
        Err(e) => {
            logger.error(&format!("token generation failed: {e}"));
            message_box(
                &format!(
                    "Could not generate a secure launch token.\n\nSee log: {}",
                    log_path.display()
                ),
                MB_STYLE_ERROR,
            );
            return 1;
        }
    };

    let opencode_bin = server::locate_opencode_bin();
    if !opencode_bin.is_file() {
        let msg = format!(
            "The bundled server was not found.\n\nExpected: {}\n\nReinstall Project Aesir Contributor, or set AESIR_OPENCODE_BIN to its location.\n\nSee log: {}",
            opencode_bin.display(),
            log_path.display()
        );
        logger.error(&msg.replace('\n', " "));
        message_box(&msg, MB_STYLE_ERROR);
        return 1;
    }

    // Window + webview first (hidden), server second: no white error-page
    // flash if the server is slow to answer.
    let mut event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = match WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_inner_size(LogicalSize::new(1120.0, 780.0))
        .with_min_inner_size(LogicalSize::new(900.0, 640.0))
        .with_visible(false)
        .with_theme(Some(Theme::Dark))
        .with_window_icon(webview::load_window_icon())
        .build(&event_loop)
    {
        Ok(window) => window,
        Err(e) => {
            logger.error(&format!("window creation failed: {e}"));
            message_box(
                &format!(
                    "Could not create the main window.\n\nSee log: {}",
                    log_path.display()
                ),
                MB_STYLE_ERROR,
            );
            return 1;
        }
    };

    let webview_dir = log_path
        .parent()
        .map(|p| p.join("WebView2"))
        .unwrap_or_else(|| {
            std::env::temp_dir()
                .join("AesirContributor")
                .join("WebView2")
        });
    let _ = std::fs::create_dir_all(&webview_dir);
    let mut web_context = wry::WebContext::new(Some(webview_dir));
    let port_cell = std::sync::Arc::new(AtomicU16::new(0));
    let webview = match webview::create_webview(
        &window,
        &mut web_context,
        port_cell.clone(),
        proxy.clone(),
        logger.clone(),
    ) {
        Ok(webview) => webview,
        Err(e) => {
            logger.error(&format!("WebView2 creation failed: {e}"));
            let answer = message_box(
                "The Microsoft Edge WebView2 runtime is missing or failed to start.\n\nDownload it now?",
                MB_STYLE_YESNO,
            );
            if answer == ID_YES {
                // Port 0: no server origin exists yet; classification
                // still refuses every loopback spelling.
                webview::open_external_url(WEBVIEW2_DOWNLOAD_URL, 0, &logger);
            }
            return 1;
        }
    };
    // Dark title bar / prefers-color-scheme inside WebView2 (best effort).
    {
        use wry::WebViewExtWindows;
        let _ = webview.set_theme(wry::Theme::Dark);
    }

    // Spawn the bundled server and wait for readiness + health.
    let mut spawned = match server::spawn_server(&opencode_bin, &token, &log_path, &logger) {
        Ok(spawned) => spawned,
        Err(e) => {
            logger.error(&format!("could not start the bundled server: {e}"));
            message_box(
                &format!(
                    "Could not start the bundled server.\n\nSee log: {}",
                    log_path.display()
                ),
                MB_STYLE_ERROR,
            );
            return 1;
        }
    };
    let server_stdout = spawned.stdout.take().expect("spawned server stdout");
    let origin = match server::wait_for_ready_line(server_stdout, server::READY_TIMEOUT) {
        Ok(origin) => origin,
        Err(e) => {
            logger.error(&format!("server never became ready: {e}"));
            kill_spawned(spawned, &logger);
            message_box(
                &format!(
                    "The bundled server did not start in time.\n\nSee log: {}",
                    log_path.display()
                ),
                MB_STYLE_ERROR,
            );
            return 1;
        }
    };
    let port = server::port_of_origin(&origin).unwrap_or(0);
    let health_child = spawned.child.clone();
    let still_running = move || {
        health_child
            .lock()
            .map(|mut guard| guard.try_wait().map(|s| s.is_none()).unwrap_or(false))
            .unwrap_or(false)
    };
    if let Err(e) = server::wait_for_health(port, &token, server::READY_TIMEOUT, &still_running) {
        logger.error(&format!("health check failed: {e}"));
        kill_spawned(spawned, &logger);
        message_box(
            &format!(
                "The bundled server did not answer its health check.\n\nSee log: {}",
                log_path.display()
            ),
            MB_STYLE_ERROR,
        );
        return 1;
    }
    logger.info(&format!("health ok origin={origin}"));
    port_cell.store(port, Ordering::SeqCst);

    // F-01 bootstrap, in order, all before the window is shown:
    // 1. Header injection (primary): authenticates fetch()/EventSource
    //    on the exact loopback origin. Failure is FATAL — warn-and-
    //    continue would show a UI whose every API call 401s forever.
    if let Err(e) = webview::install_auth_header_injection(&webview, port, &token) {
        logger.error(&format!("auth header injection failed: {e}"));
        kill_spawned(spawned, &logger);
        message_box(
            &format!(
                "Could not securely sign in to the bundled server.\n\nSee log: {}",
                log_path.display()
            ),
            MB_STYLE_ERROR,
        );
        return 1;
    }
    // 2. Seed cookie (secondary carrier): HttpOnly/Strict, domain-locked
    //    to 127.0.0.1, sent automatically by same-origin fetch() and
    //    EventSource("/aesir/events"). Seeded before first navigation so
    //    the initial document already carries it. A failure here is not
    //    fatal: header injection above is installed and covers the same
    //    requests — but it is logged loudly, not silently.
    if let Err(e) = webview::seed_launcher_cookie(&webview, &token) {
        logger.warn(&format!(
            "launcher cookie seeding failed (header injection still active): {e}"
        ));
    }
    // 3. Initial navigation with Basic + X-Aesir-Launcher-Token headers
    //    (origin validated canonical-loopback inside; the credential is
    //    never placed in the URL). Failure is fatal: a blank webview
    //    would strand the user with no recovery path.
    if let Err(e) = webview::navigate_with_auth(&webview, &origin, &token, &logger) {
        logger.error(&format!("initial navigation with auth failed: {e}"));
        kill_spawned(spawned, &logger);
        message_box(
            &format!(
                "Could not open the bundled server's page.\n\nSee log: {}",
                log_path.display()
            ),
            MB_STYLE_ERROR,
        );
        return 1;
    }
    window.set_visible(true);
    window.set_focus();

    let shutdown_flag = std::sync::Arc::new(AtomicBool::new(false));
    spawn_child_monitor(spawned.child.clone(), shutdown_flag.clone(), proxy.clone());

    let mut state = AppState {
        phase: Phase::Ready,
        exit_code: 0,
        picker_open: false,
        close_ignored_logged: false,
        port,
        token: token.clone(),
        child: Some(spawned.child.clone()),
        stdin: spawned.stdin.take(),
        job: Some(spawned.job),
        shutdown_flag: shutdown_flag.clone(),
        logger: logger.clone(),
        proxy: proxy.clone(),
    };

    let exit_code = event_loop.run_return(|event, _target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if state.phase == Phase::Ready {
                    state.begin_close(&window);
                } else if !state.close_ignored_logged {
                    state.close_ignored_logged = true;
                    logger.warn("ignored close request while shutting down");
                }
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(size),
                ..
            } => {
                let logical = size.to_logical::<u32>(window.scale_factor());
                let _ = webview.set_bounds(wry::Rect {
                    position: wry::dpi::LogicalPosition::new(0, 0).into(),
                    size: wry::dpi::LogicalSize::new(logical.width, logical.height).into(),
                });
            }
            Event::UserEvent(UserEvent::LoadInPlace(url)) => {
                if webview::classify_navigation(&url, state.port)
                    == webview::NavDecision::AllowInWebView
                {
                    if let Err(e) = webview.load_url(&url) {
                        logger.warn(&format!("in-place navigation failed: {e}"));
                    }
                }
            }
            Event::UserEvent(UserEvent::PickFolder(request)) => {
                if state.picker_open {
                    logger.warn("pick-folder: a picker is already open; answering null");
                    let _ =
                        webview.evaluate_script(&webview::folder_picked_script(&request.id, None));
                    return;
                }
                state.picker_open = true;
                let default_path = request
                    .default_path
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from);
                let picked = webview::pick_folder_dialog(&request.title, default_path.as_deref());
                state.picker_open = false;
                match webview.evaluate_script(&webview::folder_picked_script(
                    &request.id,
                    picked.as_deref(),
                )) {
                    Ok(()) => logger.info(&format!("pick-folder result: {}", picked_map(&picked))),
                    Err(e) => logger.warn(&format!("pick-folder reply failed: {e}")),
                }
            }
            Event::UserEvent(UserEvent::ServerExited(code)) => {
                if state.phase == Phase::Ready {
                    state.exit_code = 2;
                    logger.warn(&format!("child exited unexpectedly code={code:?}"));
                    message_box(
                        &format!(
                            "The bundled server exited unexpectedly (code {}).\n\nSee log: {}",
                            code.map(|c| c.to_string())
                                .unwrap_or_else(|| "?".to_string()),
                            log_path.display()
                        ),
                        MB_STYLE_ERROR,
                    );
                    state.begin_close(&window);
                }
            }
            Event::UserEvent(UserEvent::ShutdownComplete) => {
                *control_flow = ControlFlow::ExitWithCode(state.exit_code);
            }
            _ => {}
        }
    });

    shutdown_flag.store(true, Ordering::SeqCst);
    logger.info(&format!("exit code={exit_code}"));
    exit_code
}

#[cfg(windows)]
fn picked_map(picked: &Option<PathBuf>) -> String {
    match picked {
        Some(path) => format!("selected {}", path.display()),
        None => "cancelled".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constants_match_contract() {
        assert_eq!(WINDOW_TITLE, "Project Aesir Contributor");
        assert_eq!(MUTEX_NAME, r"Local\ProjectAesirContributorLauncher");
        assert!(WEBVIEW2_DOWNLOAD_URL.starts_with("https://"));
    }

    #[test]
    fn log_path_layout() {
        assert_eq!(
            log_path_in(Path::new("/home/user/.local/share")),
            PathBuf::from("/home/user/.local/share/AesirContributor/launcher.log")
        );
    }

    #[test]
    fn bundled_bin_file_name() {
        assert_eq!(server::OPENCODE_EXE_NAME, "opencode.exe");
        assert_eq!(server::LAUNCHER_TOKEN_ENV, "AESIR_LAUNCHER_TOKEN");
    }

    #[test]
    fn shutdown_post_budget_is_eight_seconds() {
        // PROC-01 / item 4: the shutdown thread awaits POST
        // /aesir/shutdown for the full budget before stdin EOF or job
        // close; the budget is the top of the agreed 6–8 s window.
        assert_eq!(server::SHUTDOWN_TIMEOUT, std::time::Duration::from_secs(8));
        assert!(server::SHUTDOWN_TIMEOUT > server::CHILD_EXIT_TIMEOUT);
    }
}
