//! WebView2 window: navigation gating, external-link handoff, the native
//! folder-picker IPC bridge, the embedded-ICO window icon, and the
//! origin-locked Authorization header injection.
//!
//! The decision logic (URL classification, IPC message parsing, reply-script
//! encoding, ICO parsing) is cfg-free and unit-tested on Linux. The actual
//! tao/wry/rfd/Win32 calls are `#[cfg(windows)]` with no-op stubs elsewhere.

use std::path::{Path, PathBuf};

use crate::server::{is_loopback_origin, url_is_loopback_host};

// ---------------------------------------------------------------------------
// Embedded icon (pure ICO parsing; PNG decode is windows-gated below)
// ---------------------------------------------------------------------------

/// The launcher icon, embedded at compile time. `build.rs` also embeds this
/// same file as the exe's RT_ICON resource for Explorer/taskbar.
pub const EMBEDDED_ICON: &[u8] = include_bytes!("../../aesir-assets/AesirContributor.ico");

/// Find the largest PNG-compressed entry in ICO `bytes`.
/// Returns `(width, height, png_bytes)`. Pure and unit-tested; BMP/DIB
/// entries are ignored (this icon is PNG-only, 16²–256²).
pub fn largest_ico_png(bytes: &[u8]) -> Option<(u32, u32, &[u8])> {
    if bytes.len() < 6 {
        return None;
    }
    let reserved = u16::from_le_bytes([bytes[0], bytes[1]]);
    let image_type = u16::from_le_bytes([bytes[2], bytes[3]]);
    let count = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
    if reserved != 0 || image_type != 1 || count == 0 {
        return None;
    }
    let mut best: Option<(u32, u32, &[u8])> = None;
    for i in 0..count {
        let entry = 6 + i * 16;
        let entry_bytes = bytes.get(entry..entry + 16)?;
        // width/height byte 0 means 256
        let width = match entry_bytes[0] {
            0 => 256,
            w => u32::from(w),
        };
        let height = match entry_bytes[1] {
            0 => 256,
            h => u32::from(h),
        };
        let size = u32::from_le_bytes(entry_bytes[8..12].try_into().ok()?) as usize;
        let offset = u32::from_le_bytes(entry_bytes[12..16].try_into().ok()?) as usize;
        let data = bytes.get(offset..offset.checked_add(size)?)?;
        if data.starts_with(b"\x89PNG\r\n\x1a\n")
            && best.is_none_or(|(bw, bh, _)| width * height > bw * bh)
        {
            best = Some((width, height, data));
        }
    }
    best
}

/// Load the tao window icon from the embedded ICO (largest PNG entry).
#[cfg(windows)]
pub fn load_window_icon() -> Option<tao::window::Icon> {
    let (_w, _h, png_bytes) = largest_ico_png(EMBEDDED_ICON)?;
    let (rgba, width, height) = decode_png_rgba(png_bytes)?;
    tao::window::Icon::from_rgba(rgba, width, height).ok()
}

/// Decode a PNG to RGBA8 with the `png` crate (EXPAND normalises palette /
/// greyscale / lower bit depths to 8-bit RGB(A)).
#[cfg(windows)]
fn decode_png_rgba(png_bytes: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    if info.bit_depth != png::BitDepth::Eight {
        return None;
    }
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((buf.len() / 3) * 4);
            for px in buf.chunks_exact(3) {
                out.extend_from_slice(px);
                out.push(255);
            }
            out
        }
        _ => return None,
    };
    Some((rgba, info.width, info.height))
}

// ---------------------------------------------------------------------------
// Navigation gating (pure)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavDecision {
    /// Our loopback origin (or app-internal about:/blob:): stay in WebView2.
    AllowInWebView,
    /// External http/https/mailto: deny in WebView2, open in system browser.
    OpenExternal,
    /// Anything else (wrong-port loopback, data:, javascript:, file:, …): deny.
    Deny,
}

/// Classify a navigation / new-window URL against our server origin
/// `http://127.0.0.1:<expected_port>`. This is the allowlist that keeps the
/// user from getting trapped inside WebView2 (GitHub `/approve`, provider
/// key pages, `nwn2.dnd35tools.top`, …) and keeps foreign schemes out.
pub fn classify_navigation(url: &str, expected_port: u16) -> NavDecision {
    let url = url.trim();
    if url.eq_ignore_ascii_case("about:blank") {
        return NavDecision::AllowInWebView;
    }
    if let Some(inner) = url.strip_prefix("blob:") {
        return if is_loopback_origin(inner, expected_port) {
            NavDecision::AllowInWebView
        } else {
            NavDecision::Deny
        };
    }
    if url.to_ascii_lowercase().starts_with("data:") {
        return NavDecision::Deny;
    }
    if is_loopback_origin(url, expected_port) {
        return NavDecision::AllowInWebView;
    }
    // Loopback-looking but not our origin (wrong port, malformed port,
    // suffix/userinfo tricks): deny outright instead of treating it as an
    // external link. This catches authorities `parse_authority` rejects
    // wholesale, e.g. `http://localhost:43117.evil.test/`.
    {
        let lower = url.to_ascii_lowercase();
        for prefix in [
            "http://127.0.0.1",
            "https://127.0.0.1",
            "http://localhost",
            "https://localhost",
            "http://[::1]",
            "https://[::1]",
        ] {
            if lower.starts_with(prefix) {
                return NavDecision::Deny;
            }
        }
    }
    let Some((scheme, _)) = url.split_once(':') else {
        return NavDecision::Deny;
    };
    let scheme = scheme.trim().to_ascii_lowercase();
    match scheme.as_str() {
        "http" | "https" => {
            if url_is_loopback_host(url) {
                // Loopback host but not our origin (wrong port): deny rather
                // than handing a random local service to the system browser.
                NavDecision::Deny
            } else {
                NavDecision::OpenExternal
            }
        }
        "mailto" => NavDecision::OpenExternal,
        _ => NavDecision::Deny,
    }
}

// ---------------------------------------------------------------------------
// Downloads: denied outright (WV-01)
// ---------------------------------------------------------------------------

/// What the launcher does with a WebView2 download request. There is
/// exactly one variant today — downloads are denied outright.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadDecision {
    /// Cancel the download. The UI has no download feature, and a
    /// completed download must never be auto-opened: `ShellExecuteW` on an
    /// arbitrary downloaded file is arbitrary code execution (a page that
    /// can trigger a download could drop and run an `.exe`/`.scr`).
    Deny,
}

/// Classify a download request. Always [`DownloadDecision::Deny`], for
/// every origin, scheme, and file type — including same-origin loopback
/// URLs and innocuous-looking extensions. The parameters exist so the
/// decision point is explicit (and unit-tested) at the call site rather
/// than an unexamined `true` in a handler closure.
pub fn classify_download(_url: &str, _expected_port: u16) -> DownloadDecision {
    DownloadDecision::Deny
}

/// Redact a URL for logging: drop the query string and fragment (pairing
/// URLs carry short-lived `?code=` device codes, and credential-bearing
/// spellings must never reach the on-disk log verbatim).
pub fn redact_url_for_log(url: &str) -> String {
    match url.find(['?', '#']) {
        Some(index) => format!("{}…", &url[..index]),
        None => url.to_string(),
    }
}

// ---------------------------------------------------------------------------
// External URLs: ShellExecuteW (windows) / stub (elsewhere)
// ---------------------------------------------------------------------------

/// Open `url` (already validated as external http/https/mailto) in the
/// user's default browser via `ShellExecuteW("open", …)`. Never `cmd /c
/// start` (quoting/injection hazards with URLs containing `&`).
///
/// `expected_port` is our server port: classification re-runs against the
/// real port (not `0`), so loopback spellings — ours or wrong-port — are
/// refused here instead of being handed to the system browser. This is
/// the *only* `ShellExecuteW` call site left in the launcher; downloaded
/// files are never opened (see [`classify_download`]).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn open_external_url(url: &str, expected_port: u16, logger: &crate::Logger) -> bool {
    match classify_navigation(url, expected_port) {
        NavDecision::OpenExternal => shell_execute_open(url, logger),
        _ => {
            logger.warn(&format!(
                "refusing to open non-external URL externally: {}",
                redact_url_for_log(url)
            ));
            false
        }
    }
}

#[cfg(windows)]
fn shell_execute_open(target: &str, logger: &crate::Logger) -> bool {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let wide = |s: &str| -> Vec<u16> { OsStr::new(s).encode_wide().chain([0]).collect() };
    let operation = wide("open");
    let file = wide(target);
    // SAFETY: both strings are NUL-terminated and stay alive for the call;
    // null hwnd/parameters/directory are valid. Return value > 32 means
    // success (it is an HINSTANCE pseudo-handle otherwise).
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    let ok = (result as isize) > 32;
    if !ok {
        logger.warn(&format!(
            "ShellExecuteW failed for {}: code {}",
            redact_url_for_log(target),
            result as isize
        ));
    }
    ok
}

#[cfg(not(windows))]
fn shell_execute_open(target: &str, logger: &crate::Logger) -> bool {
    logger.warn(&format!(
        "(non-Windows stub) would ShellExecuteW open {}",
        redact_url_for_log(target)
    ));
    false
}

// ---------------------------------------------------------------------------
// Native folder picker IPC
// ---------------------------------------------------------------------------

/// A parsed `window.ipc.postMessage(…)` folder-picker request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickFolderRequest {
    /// UI-generated correlation id ("" for the plain "pick-folder" form).
    pub id: String,
    pub title: String,
    pub default_path: Option<String>,
}

/// Parse an IPC message body. Accepts both contracts:
///
/// - plain string `"pick-folder"` (the simple bridge form)
/// - JSON `{"type":"aesir:pick-folder","id":"…","title":"…","defaultPath":"…"}`
///   (also `"pick-folder"` / `"pickFolder"` as the type)
///
/// Anything else is rejected — the page is same-origin, but the handler
/// treats it as untrusted input regardless.
pub fn parse_pick_folder_message(body: &str) -> Option<PickFolderRequest> {
    let body = body.trim();
    if body == "pick-folder" {
        return Some(PickFolderRequest {
            id: String::new(),
            title: "Browse NWN2 Folder".to_string(),
            default_path: None,
        });
    }
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let msg_type = value.get("type")?.as_str()?;
    if !matches!(msg_type, "aesir:pick-folder" | "pick-folder" | "pickFolder") {
        return None;
    }
    Some(PickFolderRequest {
        id: value
            .get("id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string(),
        title: value
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Browse NWN2 Folder")
            .to_string(),
        default_path: value
            .get("defaultPath")
            .or_else(|| value.get("default_path"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
    })
}

/// Build the JS that reports a picker result back to the page. Both args go
/// through `serde_json` string encoding — paths with quotes, backslashes or
/// Unicode can never break out of the string literal. The script calls the
/// documented `window.__aesirFolderPicked(id, path)` callback (with fewer
/// args for 1-arity callbacks), dispatches a `aesir:folder-picked`
/// CustomEvent, and mirrors the result to `window.__AESIR_PICKED_FOLDER`.
/// Cancel is reported as `null`, never as an error.
pub fn folder_picked_script(id: &str, path: Option<&Path>) -> String {
    let id_json = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_string());
    let path_json = match path {
        Some(p) => {
            serde_json::to_string(&p.to_string_lossy()).unwrap_or_else(|_| "null".to_string())
        }
        None => "null".to_string(),
    };
    format!(
        "(()=>{{const id={id_json};const p={path_json};\
         const f=window.__aesirFolderPicked;\
         if(typeof f==='function'){{if(f.length>=2){{f(id,p);}}else{{f(p);}}}}\
         window.__AESIR_PICKED_FOLDER=p;\
         window.dispatchEvent(new CustomEvent('aesir:folder-picked',{{detail:{{id:id,path:p}}}}));}})()"
    )
}

/// Show the native folder picker. Windows: `rfd::FileDialog::pick_folder`
/// (IFileOpenDialog). Other OSes: stub returning `None` (cancelled) so the
/// launcher compiles and tests on Linux; the real dialog is Windows-only.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn pick_folder_dialog(title: &str, default_path: Option<&Path>) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let mut dialog = rfd::FileDialog::new().set_title(title.to_string());
        if let Some(dir) = default_path {
            dialog = dialog.set_directory(dir);
        }
        dialog.pick_folder()
    }
    #[cfg(not(windows))]
    {
        let _ = (title, default_path);
        None
    }
}

// ---------------------------------------------------------------------------
// Launcher cookie bootstrap (F-01)
// ---------------------------------------------------------------------------
//
// Page authentication has two same-origin carriers, both origin-locked:
//
// 1. Header injection ([`install_auth_header_injection`]): WebView2 adds
//    the Basic/`X-Aesir-Launcher-Token` headers to every request on our
//    exact loopback origin — this covers `fetch()` *and* `EventSource`,
//    which cannot set headers itself. This is the primary mechanism and
//    its registration failure is fatal to startup (see `main.rs`).
// 2. The cookie below: seeded into the WebView2 profile *before* the
//    first navigation, domain-locked to `127.0.0.1`, `HttpOnly` +
//    `SameSite=Strict`. Same-origin `fetch()` and
//    `EventSource("/aesir/events")` send cookies automatically, so the
//    cookie gives those requests a credential even in a future WebView2
//    where header injection regresses. The name matches the server's
//    documented bootstrap cookie (`aesir_launcher_token` in
//    `packages/server/src/aesir/routes.ts`).
//
// The token is deliberately *not* exposed to page JS: there is no
// `window.__AESIR_LAUNCHER_TOKEN` initialization script (AUTH-03) — any
// script running in the page (XSS in a UI asset, a future widget) could
// otherwise read the full server credential. Credentials are likewise
// never put in the navigation URL (`?token=` would persist in history
// and logs); the initial load authenticates with headers, and the seed
// cookie is set natively over COM.

/// Cookie name carrying the launcher token (server-side bootstrap name).
pub const LAUNCHER_COOKIE_NAME: &str = "aesir_launcher_token";
/// Cookie domain: the canonical loopback host. Cookies are port-agnostic,
/// but this WebView2 profile only ever navigates to our own origin
/// (wrong-port loopback is denied) and external links leave the webview,
/// so the credential can only ever be sent to our loopback server.
pub const LAUNCHER_COOKIE_DOMAIN: &str = "127.0.0.1";
/// Cookie path: sent on every same-origin request (`/aesir/*` included).
pub const LAUNCHER_COOKIE_PATH: &str = "/";

/// The cookie to seed, as pure data (unit-tested on any OS; the Windows
/// COM call that installs it is [`seed_launcher_cookie`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LauncherCookieSpec {
    pub name: &'static str,
    pub value: String,
    pub domain: &'static str,
    pub path: &'static str,
    pub http_only: bool,
    pub same_site_strict: bool,
    /// `false`: the server is plain http on loopback; a `Secure` cookie
    /// must not be required for same-origin fetch/EventSource to send it.
    pub secure: bool,
}

/// Build the seed-cookie spec for `token`. HttpOnly (page JS cannot read
/// it), SameSite=Strict (never sent on cross-site requests), loopback
/// domain only.
pub fn launcher_cookie_spec(token: &str) -> LauncherCookieSpec {
    LauncherCookieSpec {
        name: LAUNCHER_COOKIE_NAME,
        value: token.to_string(),
        domain: LAUNCHER_COOKIE_DOMAIN,
        path: LAUNCHER_COOKIE_PATH,
        http_only: true,
        same_site_strict: true,
        secure: false,
    }
}

/// Seed the launcher cookie into the WebView2 profile via wry's
/// CookieManager bridge (`CreateCookie` + `AddOrUpdateCookie`), before
/// the first navigation to our origin. Overwrites any value left by a
/// previous run (the token is per-run). Never called with, and never
/// applied to, any non-loopback origin.
#[cfg(windows)]
pub fn seed_launcher_cookie(webview: &wry::WebView, token: &str) -> Result<(), String> {
    if token.trim().is_empty() {
        return Err("refusing to seed an empty launcher cookie".to_string());
    }
    let spec = launcher_cookie_spec(token);
    debug_assert!(spec.same_site_strict && spec.http_only && !spec.secure);
    let cookie = wry::cookie::Cookie::build((spec.name, spec.value.as_str()))
        .domain(spec.domain)
        .path(spec.path)
        .http_only(spec.http_only)
        .same_site(wry::cookie::SameSite::Strict)
        .secure(spec.secure)
        .build();
    webview
        .set_cookie(&cookie)
        .map_err(|e| format!("seeding launcher cookie: {e}"))
}

// ---------------------------------------------------------------------------
// Windows GUI construction
// ---------------------------------------------------------------------------

/// Build the WebView2 webview under `window` (still hidden, `about:blank`).
/// Navigation/new-window gating and the IPC picker are wired here; the
/// Authorization header injection and the seed cookie are installed later
/// by [`install_auth_header_injection`] / [`seed_launcher_cookie`] once
/// the server port is known. No token is given to the page at build time:
/// there is deliberately no initialization script exposing it to page JS
/// (AUTH-03/F-01) — authentication rides on origin-locked request headers
/// and the HttpOnly cookie, installed natively before first navigation.
#[cfg(windows)]
pub fn create_webview(
    window: &tao::window::Window,
    context: &mut wry::WebContext,
    port_cell: std::sync::Arc<std::sync::atomic::AtomicU16>,
    proxy: tao::event_loop::EventLoopProxy<crate::UserEvent>,
    logger: std::sync::Arc<crate::Logger>,
) -> Result<wry::WebView, String> {
    use std::sync::atomic::Ordering;

    let nav_port = port_cell.clone();
    let nav_logger = logger.clone();
    let nav_proxy = proxy.clone();
    let newwin_port = port_cell.clone();
    let newwin_logger = logger.clone();
    let ipc_proxy = proxy.clone();
    let ipc_logger = logger.clone();
    let download_logger = logger.clone();
    let download_start_logger = logger.clone();
    let download_port = port_cell.clone();

    let builder = wry::WebViewBuilder::new_with_web_context(context)
        .with_url("about:blank")
        .with_devtools(cfg!(debug_assertions))
        .with_navigation_handler(move |url: String| {
            let port = nav_port.load(Ordering::SeqCst);
            match classify_navigation(&url, port) {
                NavDecision::AllowInWebView => true,
                NavDecision::OpenExternal => {
                    nav_logger.info(&format!(
                        "external navigation -> system browser: {}",
                        redact_url_for_log(&url)
                    ));
                    open_external_url(&url, port, &nav_logger);
                    false
                }
                NavDecision::Deny => {
                    nav_logger.warn(&format!("blocked navigation: {}", redact_url_for_log(&url)));
                    false
                }
            }
        })
        .with_new_window_req_handler(move |url: String, _features| {
            let port = newwin_port.load(Ordering::SeqCst);
            match classify_navigation(&url, port) {
                NavDecision::AllowInWebView => {
                    // Same-origin *_blank/window.open: keep it in place
                    // instead of trapping the UI in a bare new window.
                    if nav_proxy
                        .send_event(crate::UserEvent::LoadInPlace(url))
                        .is_err()
                    {
                        newwin_logger.warn("new-window same-origin load: event loop gone");
                    }
                    wry::NewWindowResponse::Deny
                }
                NavDecision::OpenExternal => {
                    newwin_logger.info(&format!(
                        "new-window external -> system browser: {}",
                        redact_url_for_log(&url)
                    ));
                    open_external_url(&url, port, &newwin_logger);
                    wry::NewWindowResponse::Deny
                }
                NavDecision::Deny => {
                    newwin_logger.warn(&format!(
                        "blocked new-window request: {}",
                        redact_url_for_log(&url)
                    ));
                    wry::NewWindowResponse::Deny
                }
            }
        })
        .with_ipc_handler(
            move |request: wry::http::Request<String>| match parse_pick_folder_message(
                request.body(),
            ) {
                Some(pick) => {
                    if ipc_proxy
                        .send_event(crate::UserEvent::PickFolder(pick))
                        .is_err()
                    {
                        ipc_logger.warn("pick-folder: event loop gone");
                    }
                }
                None => {
                    ipc_logger.warn("ignoring unknown IPC message from page");
                }
            },
        )
        // WV-01: downloads are denied outright — the started handler
        // returns false for every request (returning false cancels the
        // download), and nothing downloaded is ever handed to
        // ShellExecuteW. The completed handler is defence in depth: even
        // if a download somehow completes, it is only logged (redacted),
        // never opened.
        .with_download_started_handler(move |url: String, _path: &mut PathBuf| {
            let port = download_port.load(Ordering::SeqCst);
            match classify_download(&url, port) {
                DownloadDecision::Deny => {
                    download_start_logger
                        .warn(&format!("download denied: {}", redact_url_for_log(&url)));
                    false
                }
            }
        })
        .with_download_completed_handler(
            move |url: String, _path: Option<PathBuf>, success: bool| {
                if success {
                    download_logger.warn(&format!(
                        "download completed but will not be opened (downloads denied): {}",
                        redact_url_for_log(&url)
                    ));
                } else {
                    download_logger.warn(&format!(
                        "download failed, cancelled, or denied: {}",
                        redact_url_for_log(&url)
                    ));
                }
            },
        );

    builder.build(window).map_err(|e| e.to_string())
}

/// Navigate the webview to the server origin carrying the launcher token
/// headers (initial document request; later requests get the header via
/// [`install_auth_header_injection`] and the seed cookie). Authorization
/// is Basic (stock middleware) plus the `X-Aesir-Launcher-Token`
/// passthrough header.
///
/// `origin` must be the canonical loopback origin
/// (`http://127.0.0.1:<port>`, as produced by `parse_ready_line`) and the
/// token non-empty — otherwise this fails *before* attaching any
/// credential, so the token can never be sent to a non-loopback origin
/// by this call. The credential is carried in headers, never in the URL,
/// so it cannot persist in history or leak via referrers/logs.
#[cfg(windows)]
pub fn navigate_with_auth(
    webview: &wry::WebView,
    origin: &str,
    token: &str,
    logger: &crate::Logger,
) -> Result<(), String> {
    use wry::http::HeaderMap;
    crate::server::validate_canonical_loopback_origin(origin)?;
    if token.trim().is_empty() {
        return Err("refusing to navigate with an empty launcher token".to_string());
    }
    let mut headers = HeaderMap::new();
    let basic = crate::server::basic_auth_header(token);
    headers.insert(
        wry::http::header::AUTHORIZATION,
        basic.parse().map_err(|e| format!("auth header: {e}"))?,
    );
    headers.insert(
        "X-Aesir-Launcher-Token",
        token.parse().map_err(|e| format!("token header: {e}"))?,
    );
    let url = format!("{origin}/");
    webview
        .load_url_with_headers(&url, headers)
        .map_err(|e| e.to_string())?;
    logger.info(&format!("navigating webview to {origin}"));
    Ok(())
}

/// Install the WebResourceRequested handler that injects the Authorization
/// header into every request whose origin exactly equals our loopback
/// server origin (spec §2.9, primary mechanism). This is what
/// authenticates the page's `fetch()` calls and its
/// `EventSource("/aesir/events")` (which cannot set headers) — the
/// initial-document headers do not persist to those requests, and no
/// token is exposed to page JS. Requests that already carry an
/// Authorization header are left untouched; no other origin ever receives
/// the credential (COM filter *and* an exact `is_loopback_origin`
/// re-check per request).
///
/// Failure is fatal to startup (F-01): the caller must not warn-and-
/// continue, because without this handler every API/SSE request 401s
/// with no in-page recovery. The seed cookie (see
/// [`seed_launcher_cookie`]) is the secondary same-origin carrier, not a
/// reason to tolerate a broken primary.
#[cfg(windows)]
pub fn install_auth_header_injection(
    webview: &wry::WebView,
    port: u16,
    token: &str,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use windows::core::{BOOL, HSTRING, PWSTR};
    use wry::WebViewExtWindows;

    if port == 0 {
        return Err("refusing to install auth injection for port 0".to_string());
    }
    if token.trim().is_empty() {
        return Err("refusing to install auth injection with an empty token".to_string());
    }

    let core = webview.webview();
    let filter = HSTRING::from(format!("http://127.0.0.1:{port}/*"));
    // SAFETY: `core` is a live WebView2 instance created by wry on this
    // thread; the filter string is a valid URI pattern for our origin.
    unsafe {
        core.AddWebResourceRequestedFilter(&filter, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)
            .map_err(|e| format!("AddWebResourceRequestedFilter: {e}"))?;
    }

    let basic = crate::server::basic_auth_header(token);
    let token_owned = token.to_string();
    let handler =
        webview2_com::WebResourceRequestedEventHandler::create(Box::new(move |_sender, args| {
            // SAFETY: WebView2 invokes this handler on the UI thread with a
            // live args object; every COM call below is on interfaces owned
            // by that invocation for its duration.
            unsafe {
                let Some(args) = args else { return Ok(()) };
                let request = args.Request()?;
                let mut uri = PWSTR::null();
                request.Uri(&mut uri)?;
                let uri_str = webview2_com::take_pwstr(uri);
                if !is_loopback_origin(&uri_str, port) {
                    return Ok(());
                }
                let headers = request.Headers()?;
                let mut has_auth = BOOL(0);
                headers.Contains(&HSTRING::from("Authorization"), &mut has_auth)?;
                if !has_auth.as_bool() {
                    headers.SetHeader(
                        &HSTRING::from("Authorization"),
                        &HSTRING::from(basic.as_str()),
                    )?;
                }
                let mut has_token_header = BOOL(0);
                headers.Contains(
                    &HSTRING::from("X-Aesir-Launcher-Token"),
                    &mut has_token_header,
                )?;
                if !has_token_header.as_bool() {
                    headers.SetHeader(
                        &HSTRING::from("X-Aesir-Launcher-Token"),
                        &HSTRING::from(token_owned.as_str()),
                    )?;
                }
                Ok(())
            }
        }));
    let mut registration_token: i64 = 0;
    // SAFETY: `core` is live; `handler` implements the requested event
    // interface; the token outlives the registration call.
    unsafe {
        core.add_WebResourceRequested(&handler, &mut registration_token)
            .map_err(|e| format!("add_WebResourceRequested: {e}"))?;
    }
    // Intentionally leaked for the process lifetime: exactly one webview,
    // one registration, removed never (the handler dies with the webview).
    let _leaked = Box::leak(Box::new((handler, registration_token)));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // -- embedded ICO ---------------------------------------------------------

    #[test]
    fn embedded_icon_largest_entry_is_256_png() {
        let (w, h, png) = largest_ico_png(EMBEDDED_ICON).expect("embedded icon parses");
        assert_eq!((w, h), (256, 256));
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn ico_parser_rejects_garbage_and_non_png() {
        assert_eq!(largest_ico_png(b""), None);
        assert_eq!(largest_ico_png(b"not an ico file at all"), None);
        // Minimal ICO header whose single entry is BMP data, not PNG.
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&0u16.to_le_bytes()); // reserved
        bytes.extend_from_slice(&1u16.to_le_bytes()); // type = icon
        bytes.extend_from_slice(&1u16.to_le_bytes()); // count
        bytes.push(32); // width
        bytes.push(32); // height
        bytes.extend_from_slice(&[0, 0]);
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&32u16.to_le_bytes());
        bytes.extend_from_slice(&4u32.to_le_bytes()); // size
        bytes.extend_from_slice(&22u32.to_le_bytes()); // offset (6 + 16)
        bytes.extend_from_slice(b"BMxx");
        assert_eq!(largest_ico_png(&bytes), None);
    }

    // -- navigation gating ----------------------------------------------------

    #[test]
    fn same_origin_stays_in_webview() {
        assert_eq!(
            classify_navigation("http://127.0.0.1:43117/", 43117),
            NavDecision::AllowInWebView
        );
        assert_eq!(
            classify_navigation("http://127.0.0.1:43117/aesir/health", 43117),
            NavDecision::AllowInWebView
        );
        assert_eq!(
            classify_navigation("about:blank", 43117),
            NavDecision::AllowInWebView
        );
        assert_eq!(
            classify_navigation("blob:http://127.0.0.1:43117/9f3c", 43117),
            NavDecision::AllowInWebView
        );
    }

    #[test]
    fn external_https_opens_in_system_browser() {
        // GitHub device-authorisation page, provider key pages, docs host.
        assert_eq!(
            classify_navigation("https://github.com/login/device/approve", 43117),
            NavDecision::OpenExternal
        );
        assert_eq!(
            classify_navigation("https://nwn2.dnd35tools.top/", 43117),
            NavDecision::OpenExternal
        );
        assert_eq!(
            classify_navigation("https://aistudio.google.com/apikey", 43117),
            NavDecision::OpenExternal
        );
        assert_eq!(
            classify_navigation("mailto:someone@example.com", 43117),
            NavDecision::OpenExternal
        );
        assert_eq!(
            classify_navigation("http://example.com/docs", 43117),
            NavDecision::OpenExternal
        );
    }

    #[test]
    fn dangerous_and_foreign_urls_are_denied() {
        assert_eq!(
            classify_navigation("javascript:alert(1)", 43117),
            NavDecision::Deny
        );
        assert_eq!(
            classify_navigation("data:text/html,<h1>x</h1>", 43117),
            NavDecision::Deny
        );
        assert_eq!(
            classify_navigation("file:///C:/Windows/win.ini", 43117),
            NavDecision::Deny
        );
        assert_eq!(
            classify_navigation("ftp://example.com/x", 43117),
            NavDecision::Deny
        );
        // Wrong-port loopback: deny (not external, not ours).
        assert_eq!(
            classify_navigation("http://127.0.0.1:9999/", 43117),
            NavDecision::Deny
        );
        assert_eq!(
            classify_navigation("http://localhost:43117.evil.test/", 43117),
            NavDecision::Deny
        );
        // Before the server port is known nothing loopback is allowed in.
        assert_eq!(
            classify_navigation("http://127.0.0.1:43117/", 0),
            NavDecision::Deny
        );
    }

    // -- folder picker IPC ------------------------------------------------------

    #[test]
    fn pick_folder_plain_string_message() {
        let req = parse_pick_folder_message("pick-folder").unwrap();
        assert_eq!(req.id, "");
        assert_eq!(req.title, "Browse NWN2 Folder");
        assert_eq!(req.default_path, None);
    }

    #[test]
    fn pick_folder_json_message() {
        let req = parse_pick_folder_message(
            r#"{"type":"aesir:pick-folder","id":"abc-1","title":"Browse NWN2 Folder","defaultPath":"C:\\Games\\NWN2"}"#,
        )
        .unwrap();
        assert_eq!(req.id, "abc-1");
        assert_eq!(req.default_path.as_deref(), Some(r"C:\Games\NWN2"));
    }

    #[test]
    fn pick_folder_rejects_unknown_messages() {
        assert_eq!(parse_pick_folder_message("something-else"), None);
        assert_eq!(parse_pick_folder_message("{}"), None);
        assert_eq!(
            parse_pick_folder_message(r#"{"type":"other","id":"x"}"#),
            None
        );
        assert_eq!(parse_pick_folder_message(""), None);
    }

    #[test]
    fn folder_picked_script_json_encodes_path_safely() {
        let path = Path::new(r#"C:\Games\NWN2 "quoted" ünïcode"#);
        let script = folder_picked_script("id-1", Some(path));
        // The path must appear exactly as serde_json encodes it (escaped),
        // never interpolated raw.
        let encoded = serde_json::to_string(&path.to_string_lossy()).unwrap();
        assert!(script.contains(&encoded), "{script}");
        assert!(script.contains(r#""id-1""#), "{script}");
        assert!(script.contains("__aesirFolderPicked"), "{script}");
    }

    #[test]
    fn folder_picked_script_cancel_is_null() {
        let script = folder_picked_script("id-2", None);
        assert!(script.contains("const p=null;"), "{script}");
    }

    // -- downloads (WV-01) ----------------------------------------------------

    #[test]
    fn all_downloads_are_denied_including_executables_and_loopback() {
        // Deny-all: origin, scheme, and extension make no difference. In
        // particular a same-origin `.exe` must never download-and-open.
        for url in [
            "http://127.0.0.1:43117/evil.exe",
            "http://127.0.0.1:43117/evil.scr",
            "http://127.0.0.1:43117/installer.msi",
            "http://127.0.0.1:43117/notes.txt",
            "http://127.0.0.1:43117/export.json",
            "https://example.com/payload.exe",
            "http://127.0.0.1:9999/wrong-port.exe",
            "data:text/plain;base64,SGVsbG8=",
            "file:///C:/Windows/win.ini",
            "",
        ] {
            assert_eq!(
                classify_download(url, 43117),
                DownloadDecision::Deny,
                "{url}"
            );
        }
        // Even before the server port is known.
        assert_eq!(
            classify_download("http://127.0.0.1:43117/x.exe", 0),
            DownloadDecision::Deny
        );
    }

    // -- log redaction ---------------------------------------------------------

    #[test]
    fn log_redaction_strips_query_and_fragment() {
        assert_eq!(
            redact_url_for_log("https://github.com/login/device/approve?code=ABCD-EFGH"),
            "https://github.com/login/device/approve…"
        );
        assert_eq!(
            redact_url_for_log("http://127.0.0.1:43117/aesir/events#frag"),
            "http://127.0.0.1:43117/aesir/events…"
        );
        assert_eq!(
            redact_url_for_log("http://127.0.0.1:43117/"),
            "http://127.0.0.1:43117/"
        );
        assert_eq!(redact_url_for_log(""), "");
    }

    // -- launcher cookie (F-01) ------------------------------------------------

    #[test]
    fn launcher_cookie_is_httponly_strict_and_loopback_only() {
        let spec = launcher_cookie_spec("abc123token");
        assert_eq!(spec.name, "aesir_launcher_token");
        assert_eq!(spec.value, "abc123token");
        // Domain-locked to the canonical loopback host — the cookie can
        // only ever be sent to 127.0.0.1 (never an external origin), and
        // this profile only navigates to our own port.
        assert_eq!(spec.domain, "127.0.0.1");
        assert_eq!(spec.path, "/");
        // HttpOnly: page JS cannot read the credential. Strict: never
        // sent cross-site. Not Secure: the loopback server is plain http,
        // and same-origin fetch/EventSource must send it.
        assert!(spec.http_only);
        assert!(spec.same_site_strict);
        assert!(!spec.secure);
    }

    #[test]
    fn launcher_cookie_covers_fetch_and_eventsource_paths() {
        // Path=/ means the cookie rides on every same-origin request the
        // UI makes: fetch("/aesir/...") and EventSource("/aesir/events")
        // alike (both send same-origin cookies automatically).
        let spec = launcher_cookie_spec("tok");
        assert_eq!(spec.path, "/");
        assert_eq!(LAUNCHER_COOKIE_NAME, spec.name);
        assert_eq!(LAUNCHER_COOKIE_PATH, spec.path);
        assert_eq!(LAUNCHER_COOKIE_DOMAIN, spec.domain);
    }
}
