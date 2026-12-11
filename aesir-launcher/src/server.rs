//! Bundled-server lifecycle: per-run token, locating/spawning `opencode.exe`,
//! the `AESIR_READY <url>` stdout contract, loopback health/shutdown HTTP.
//!
//! Everything except the actual spawn is pure std + `serde_json` and runs on
//! any OS, so it is unit-tested on Linux (`cargo test`). The spawn itself is
//! `#[cfg(windows)]` (Job Object + `CREATE_NO_WINDOW`); off Windows a plain
//! `Command` spawn with the same arguments/env is compiled instead.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use crate::job::KillOnCloseJob;

/// Env var carrying the per-run launcher token to the server child.
pub const LAUNCHER_TOKEN_ENV: &str = "AESIR_LAUNCHER_TOKEN";
/// File name of the bundled server binary next to `AesirContributor.exe`.
pub const OPENCODE_EXE_NAME: &str = "opencode.exe";
/// Timeout for the `AESIR_READY` line after spawn (first-run AV scans of a
/// ~200 MB exe take seconds; mirrors the desktop app's 30 s spawn timeout).
pub const READY_TIMEOUT: Duration = Duration::from_secs(30);
/// Total budget for the `POST /aesir/shutdown` request on window close.
/// The server's shutdown path aborts sessions before racing the per-claim
/// `giveup` calls, which can take several seconds in the worst case
/// (PROC-01); 8 s gives that sequence room to settle so the launcher does
/// not kill the child (and drop the Job Object) mid-giveup. The shutdown
/// thread awaits this POST to completion — success, error, or timeout —
/// *before* dropping stdin, waiting for exit, or closing the job.
pub const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(8);
/// How long to wait for the child itself after stdin EOF / shutdown POST
/// before killing it.
pub const CHILD_EXIT_TIMEOUT: Duration = Duration::from_secs(3);

// ---------------------------------------------------------------------------
// Random token
// ---------------------------------------------------------------------------

/// Fill `buf` with cryptographically random bytes.
/// Windows: BCrypt system-preferred RNG. Other OSes (dev/test only — the
/// shipped binary is Windows): `/dev/urandom`, with a time/pid/counter mix
/// as a last resort so the code still runs where neither exists.
#[cfg(windows)]
fn fill_random(buf: &mut [u8]) -> io::Result<()> {
    use windows_sys::Win32::Security::Cryptography::BCryptGenRandom;
    // BCRYPT_USE_SYSTEM_PREFERRED_RNG: with a null algorithm handle, use the
    // system-preferred RNG (the OS picks BCrypt's best provider).
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    // SAFETY: `buf` is a valid writable slice for the stated length; a null
    // algorithm handle together with the flags above selects the system RNG.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            u32::try_from(buf.len()).unwrap_or(u32::MAX),
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "BCryptGenRandom failed with NTSTATUS {status:#010x}"
        )))
    }
}

#[cfg(not(windows))]
fn fill_random(buf: &mut [u8]) -> io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    match std::fs::File::open("/dev/urandom") {
        Ok(mut file) => file.read_exact(buf),
        Err(_) => {
            // Fallback for exotic dev hosts only (never the Windows target):
            // splitmix64 seeded from time, pid and a process-wide counter.
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let seed = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0)
                ^ ((u64::from(std::process::id())) << 32)
                ^ COUNTER.fetch_add(0x9e37_79b9_7f4a_7c15, Ordering::Relaxed);
            let mut state = seed;
            for byte in buf.iter_mut() {
                // splitmix64 step
                state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
                let mut z = state;
                z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
                z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
                z ^= z >> 31;
                *byte = (z & 0xff) as u8;
            }
            Ok(())
        }
    }
}

/// Generate the per-run launcher token: 32 random bytes as 64 lowercase hex
/// characters. Passed to the server only via environment
/// (`AESIR_LAUNCHER_TOKEN`, plus `OPENCODE_PASSWORD` for the stock Basic-auth
/// middleware) — never in argv, never in a URL, never logged.
pub fn generate_token() -> io::Result<String> {
    let mut buf = [0u8; 32];
    fill_random(&mut buf)?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

// ---------------------------------------------------------------------------
// base64 (by hand: 20 lines, no extra dependency) + Authorization headers
// ---------------------------------------------------------------------------

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(BASE64[(n >> 18) as usize & 63] as char);
        out.push(BASE64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            BASE64[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            BASE64[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// `Authorization: Basic base64("opencode:<token>")` — the stock server's
/// credential form (username `opencode`, password = the launcher token,
/// which the child also receives as `OPENCODE_PASSWORD`).
pub fn basic_auth_header(token: &str) -> String {
    format!(
        "Basic {}",
        base64_encode(format!("opencode:{token}").as_bytes())
    )
}

/// `Authorization: Bearer <token>` — the form custom `/aesir/*` routes
/// check against `AESIR_LAUNCHER_TOKEN`. Loopback requests try Bearer first
/// and fall back to Basic on 401/403 (see [`launcher_request`]).
pub fn bearer_auth_header(token: &str) -> String {
    format!("Bearer {token}")
}

// ---------------------------------------------------------------------------
// URL / origin handling (pure; unit-tested on any OS)
// ---------------------------------------------------------------------------

/// Is `host` (already stripped of any port / brackets) a loopback host?
/// Accepts `127.0.0.0/8`, `::1` and `localhost` — exact matches only, so
/// suffix tricks such as `127.0.0.1.evil.test` never pass.
pub fn is_loopback_host(host: &str) -> bool {
    let host = host.trim();
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        // `0.0.0.0` (unspecified) normalises to loopback for ready lines.
        return ip.is_loopback() || ip.is_unspecified();
    }
    if let Ok(ip) = host.parse::<std::net::Ipv6Addr>() {
        return ip.is_loopback() || ip.is_unspecified();
    }
    false
}

struct Authority<'a> {
    scheme: &'a str,
    host: &'a str,
    port: Option<u16>,
}

/// Parse `scheme://authority/rest` strictly: no userinfo (rejects the
/// `http://127.0.0.1:<port>@evil.test/` trick), port must be all digits.
fn parse_authority(url: &str) -> Option<Authority<'_>> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    {
        return None;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, after) = bracketed.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        let port = match after.strip_prefix(':') {
            Some(digits) => Some(parse_port(digits)?),
            None if after.is_empty() => None,
            None => return None,
        };
        return Some(Authority { scheme, host, port });
    }
    match authority.rsplit_once(':') {
        Some((host, digits)) if !host.is_empty() && !host.contains(':') => Some(Authority {
            scheme,
            host,
            port: Some(parse_port(digits)?),
        }),
        _ => Some(Authority {
            scheme,
            host: authority,
            port: None,
        }),
    }
}

fn parse_port(digits: &str) -> Option<u16> {
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u16>().ok()
}

/// Canonical loopback origin `http://127.0.0.1:<port>` for any loopback URL:
/// wildcard / IPv6 / `localhost` hosts are normalised to `127.0.0.1`.
/// Returns `None` for non-http schemes, non-loopback hosts, missing ports
/// and port `0`.
pub fn loopback_origin_from_url(url: &str) -> Option<String> {
    let authority = parse_authority(url)?;
    if !authority.scheme.eq_ignore_ascii_case("http") {
        return None;
    }
    let port = authority.port?;
    if port == 0 || !is_loopback_host(authority.host) {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}"))
}

/// True iff `url`'s host is a loopback host, whatever its scheme/port
/// (including a missing port). Navigation gating uses this to *deny*
/// wrong-port loopback URLs instead of handing them to the system browser.
pub fn url_is_loopback_host(url: &str) -> bool {
    parse_authority(url).is_some_and(|authority| is_loopback_host(authority.host))
}

/// The port of a canonical origin produced by [`loopback_origin_from_url`].
pub fn port_of_origin(origin: &str) -> Option<u16> {
    parse_authority(origin)
        .and_then(|a| a.port)
        .filter(|p| *p != 0)
}

/// True iff `url` is on *our* server origin: `http` scheme, a loopback host
/// (`127.0.0.1` / `localhost` / `[::1]`) and exactly `expected_port`.
/// Used for WebView2 navigation gating and auth-header injection.
pub fn is_loopback_origin(url: &str, expected_port: u16) -> bool {
    if expected_port == 0 {
        return false;
    }
    let Some(authority) = parse_authority(url) else {
        return false;
    };
    authority.scheme.eq_ignore_ascii_case("http")
        && authority.port == Some(expected_port)
        && is_loopback_host(authority.host)
}

/// Validate that `origin` is exactly the canonical loopback origin
/// `http://127.0.0.1:<port>` (the shape [`parse_ready_line`] produces) and
/// return its port. The initial WebView2 navigation uses this as a hard
/// gate: the launcher credential headers must never be attached to a
/// non-canonical or non-loopback URL, so anything else is an error rather
/// than a load.
pub fn validate_canonical_loopback_origin(origin: &str) -> Result<u16, String> {
    let canonical = loopback_origin_from_url(origin)
        .ok_or_else(|| format!("not a loopback http origin: {origin}"))?;
    if canonical != origin {
        return Err(format!("origin is not canonical loopback: {origin}"));
    }
    port_of_origin(origin).ok_or_else(|| format!("origin has no usable port: {origin}"))
}

/// Parse one line of server stdout into a canonical loopback origin.
/// Handles every shape the launcher must tolerate:
/// - `AESIR_READY http://127.0.0.1:<port>` (the `aesir` command contract)
/// - `{"url":"http://127.0.0.1:<port>"}` (the `--stdio` shape)
/// - `server listening on http://127.0.0.1:<port>` (plain `serve` shape)
///
/// Wildcard/IPv6/localhost hosts are normalised to `127.0.0.1`; anything
/// non-loopback or https is rejected (returns `None`).
pub fn parse_ready_line(line: &str) -> Option<String> {
    let line = line.trim();
    if line.is_empty() || line.len() < 8 {
        return None;
    }
    // JSON shape first: a line starting with '{' that parses and has a
    // string "url" member wins outright.
    if line.starts_with('{') {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
            if let Some(url) = value.get("url").and_then(serde_json::Value::as_str) {
                return loopback_origin_from_url(url.trim());
            }
        }
    }
    // AESIR_READY <url>: the first whitespace-separated token after the
    // marker (also handles `AESIR_READY url=http://…` via the generic scan).
    if let Some(rest) = line.strip_prefix("AESIR_READY") {
        if let Some(token) = rest.split_whitespace().next() {
            let token = token.trim_matches(|c| c == '"' || c == '\'' || c == ',' || c == ';');
            if let Some(origin) = loopback_origin_from_url(token) {
                return Some(origin);
            }
        }
    }
    // Generic scan: first `http://…` token anywhere in the line.
    let lower = line.to_ascii_lowercase();
    let start = lower.find("http://")?;
    let token = line[start..]
        .split_whitespace()
        .next()?
        .trim_matches(|c| c == '"' || c == '\'' || c == ',' || c == ';' || c == '}' || c == ')');
    loopback_origin_from_url(token)
}

/// Resolve the server binary: explicit override (env, already read by the
/// caller) wins; otherwise `opencode.exe` next to our own exe. Never PATH.
pub fn resolve_opencode_bin(override_value: Option<&str>, exe_dir: &Path) -> PathBuf {
    match override_value {
        Some(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
        _ => exe_dir.join(OPENCODE_EXE_NAME),
    }
}

/// [`resolve_opencode_bin`] with the real environment / exe location:
/// `AESIR_OPENCODE_BIN` (primary) or `AESIR_OPENCODE_EXE` (spec alias).
pub fn locate_opencode_bin() -> PathBuf {
    let override_value = std::env::var("AESIR_OPENCODE_BIN")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            std::env::var("AESIR_OPENCODE_EXE")
                .ok()
                .filter(|v| !v.trim().is_empty())
        });
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    resolve_opencode_bin(override_value.as_deref(), &exe_dir)
}

// ---------------------------------------------------------------------------
// Hand-rolled loopback HTTP/1.1 (health poll + shutdown POST only).
// No reqwest/tokio: three tiny requests do not justify a TLS stack.
// ---------------------------------------------------------------------------

/// One HTTP request to `http://127.0.0.1:<port><path>` with a single
/// `Authorization` header value. Returns `(status, body)`.
/// The credential is only ever sent to loopback, inside the process.
pub fn loopback_request(
    port: u16,
    method: &str,
    path: &str,
    authorization: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> io::Result<(u16, String)> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let body_bytes = body.unwrap_or("").as_bytes();
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {authorization}\r\n"
    );
    if let Some(token) = token {
        request.push_str(&format!("X-Aesir-Launcher-Token: {token}\r\n"));
    }
    request.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body_bytes.len()
    ));
    stream.write_all(request.as_bytes())?;
    if !body_bytes.is_empty() {
        stream.write_all(body_bytes)?;
    }
    // Cap the read: health/shutdown bodies are a few hundred bytes.
    let mut raw = Vec::new();
    stream.take(1 << 20).read_to_end(&mut raw)?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "malformed HTTP status line"))?;
    let body_text = text
        .split_once("\r\n\r\n")
        .map(|(_, rest)| rest.to_string())
        .unwrap_or_default();
    Ok((status, body_text))
}

/// Loopback request carrying the launcher token, with auth fallback:
/// Bearer first (custom `/aesir/*` routes), Basic `opencode:<token>` second
/// (stock auth middleware) if the server answers 401/403. `timeout` is the
/// *total* budget across both attempts.
pub fn launcher_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
    timeout: Duration,
) -> io::Result<(u16, String)> {
    let started = Instant::now();
    let first = loopback_request(
        port,
        method,
        path,
        &bearer_auth_header(token),
        Some(token),
        body,
        timeout,
    );
    match first {
        Ok((401 | 403, _)) => {
            let remaining = timeout
                .checked_sub(started.elapsed())
                .filter(|d| *d > Duration::ZERO)
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::TimedOut, "launcher request timed out")
                })?;
            loopback_request(
                port,
                method,
                path,
                &basic_auth_header(token),
                Some(token),
                body,
                remaining,
            )
        }
        other => other,
    }
}

/// Poll `GET /aesir/health` every 250 ms until it answers 200, the deadline
/// passes, or `still_running` reports the child exited. Connection-refused
/// early on is expected (server not yet listening) and is not an error.
pub fn wait_for_health(
    port: u16,
    token: &str,
    timeout: Duration,
    still_running: &(dyn Fn() -> bool + Send + Sync),
) -> io::Result<()> {
    let deadline = Instant::now() + timeout;
    loop {
        if !still_running() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "server exited before becoming healthy",
            ));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "timed out waiting for GET /aesir/health",
            ));
        }
        let attempt_timeout = remaining.min(Duration::from_secs(2));
        match launcher_request(port, "GET", "/aesir/health", token, None, attempt_timeout) {
            Ok((200, _)) => return Ok(()),
            Ok((status, _)) => {
                // 401/403 already retried as Basic inside launcher_request;
                // anything else is "not ready yet" — keep polling.
                let _ = status;
            }
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "timed out waiting for GET /aesir/health",
            ));
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// `POST /aesir/shutdown` — asks the server to release any active claim
/// (`giveup`), flush its 200 and begin exiting. Caller treats any
/// error/timeout as non-fatal and proceeds to kill the child.
pub fn request_shutdown(port: u16, token: &str, timeout: Duration) -> io::Result<(u16, String)> {
    launcher_request(port, "POST", "/aesir/shutdown", token, None, timeout)
}

// ---------------------------------------------------------------------------
// Spawning
// ---------------------------------------------------------------------------

/// Everything the launcher holds for the spawned server child.
pub struct SpawnedServer {
    pub child: Arc<Mutex<Child>>,
    /// Kept open as the server's stdin lease; dropping it signals EOF.
    pub stdin: Option<ChildStdin>,
    /// Taken by [`wait_for_ready_line`] (its reader thread then owns it).
    pub stdout: Option<ChildStdout>,
    /// Job Object holding the child; dropping it kills leftovers. Always
    /// present: [`spawn_server`] only returns a `SpawnedServer` after the
    /// job was created *and* the child confirmed assigned to it (PROC-03),
    /// so an unmanaged child can never be represented — there is no
    /// `None` escape hatch.
    pub job: KillOnCloseJob,
}

/// Build the fatal error for a failed Job Object step. Job creation and
/// assignment are strict (PROC-03): without a confirmed kill-on-close job
/// the server's grandchildren (kit Python, `cl.exe`, …) would leak as
/// orphans when this launcher dies, so startup refuses to continue
/// unmanaged instead of logging and tolerating the failure.
fn job_setup_error(stage: &str, source: io::Error) -> io::Error {
    let kind = source.kind();
    io::Error::new(
        kind,
        format!(
            "refusing to start server without Job Object protection \
             ({stage} failed: {source})"
        ),
    )
}

/// Spawn `opencode.exe aesir --port 0` with the launcher token in the
/// environment, stderr appended to the log file, no console window, and the
/// child assigned to a kill-on-close Job Object (Windows).
///
/// Env passed to the child:
/// - `AESIR_LAUNCHER_TOKEN=<token>` — checked by `/aesir/*` routes
/// - `OPENCODE_PASSWORD=<token>` — same value, for the stock Basic middleware
/// - `AESIR_LAUNCHER=1`, `OPENCODE_CLIENT=AesirContributor`
pub fn spawn_server(
    opencode_bin: &Path,
    token: &str,
    log_path: &Path,
    logger: &crate::Logger,
) -> io::Result<SpawnedServer> {
    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;
    let current_dir = opencode_bin
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));

    let mut command = Command::new(opencode_bin);
    command
        .args(["aesir", "--port", "0"])
        .current_dir(&current_dir)
        .env(LAUNCHER_TOKEN_ENV, token)
        .env("OPENCODE_PASSWORD", token)
        .env("AESIR_LAUNCHER", "1")
        .env("OPENCODE_CLIENT", "AesirContributor")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log_file));

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW (0x0800_0000): the child is a console-subsystem
        // binary; without this it would allocate a black console window.
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }

    let mut child = command.spawn()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or_else(|| {
        let _ = child.kill();
        io::Error::new(
            io::ErrorKind::BrokenPipe,
            "server child stdout was not piped",
        )
    })?;

    // Job Object next, before anything else — and strict (PROC-03). If
    // creation or assignment fails (e.g. a sandbox that forbids nested
    // jobs), the just-spawned child is killed and reaped and spawn fails
    // cleanly: continuing would leave the child and its grandchildren
    // outside any kill-on-close protection, orphaned if this launcher is
    // killed. A job that exists but does not contain the child protects
    // nothing, so assignment failure is exactly as fatal as creation
    // failure.
    let job = match KillOnCloseJob::new() {
        Ok(job) => match job.assign(&child) {
            Ok(()) => job,
            Err(e) => {
                let error = job_setup_error("assigning server to job object", e);
                logger.error(&format!("{error}"));
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        },
        Err(e) => {
            let error = job_setup_error("creating job object", e);
            logger.error(&format!("{error}"));
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };

    logger.info(&format!(
        "spawned {} pid={}",
        opencode_bin.display(),
        child.id()
    ));
    Ok(SpawnedServer {
        child: Arc::new(Mutex::new(child)),
        stdin,
        stdout: Some(stdout),
        job,
    })
}

/// Read server stdout on a helper thread until a line parses as a ready
/// line (that origin is returned) or `timeout` elapses. Non-ready lines are
/// drained and discarded so the pipe never fills. EOF before ready means
/// the child died — an error either way.
pub fn wait_for_ready_line(stdout: ChildStdout, timeout: Duration) -> io::Result<String> {
    let (tx, rx) = mpsc::sync_channel::<io::Result<String>>(1);
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut sent = false;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) => {
                    // EOF: child closed stdout (exited).
                    if !sent {
                        let _ = tx.send(Err(io::Error::new(
                            io::ErrorKind::UnexpectedEof,
                            "server stdout closed before AESIR_READY line",
                        )));
                    }
                    break;
                }
                Ok(_) => {
                    if !sent {
                        if let Some(origin) = parse_ready_line(&line) {
                            sent = tx.send(Ok(origin)).is_ok();
                        }
                    }
                    // Keep draining after `sent`: the child may keep logging
                    // to stdout and must never block on a full pipe.
                }
                Err(e) => {
                    if !sent {
                        let _ = tx.send(Err(e));
                    }
                    break;
                }
            }
        }
    });
    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "timed out waiting for AESIR_READY line",
        )),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "server stdout closed before AESIR_READY line",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    // -- token ------------------------------------------------------------

    #[test]
    fn token_is_64_lowercase_hex_chars() {
        let token = generate_token().unwrap();
        assert_eq!(token.len(), 64);
        assert!(
            token
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
    }

    #[test]
    fn tokens_differ_per_run() {
        assert_ne!(generate_token().unwrap(), generate_token().unwrap());
    }

    // -- base64 / auth headers ---------------------------------------------

    #[test]
    fn base64_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn basic_header_is_opencode_colon_token() {
        assert_eq!(basic_auth_header("abc123"), "Basic b3BlbmNvZGU6YWJjMTIz");
        assert_eq!(bearer_auth_header("abc123"), "Bearer abc123");
    }

    // -- AESIR_READY parsing -------------------------------------------------

    #[test]
    fn ready_line_aesir_ready_shape() {
        assert_eq!(
            parse_ready_line("AESIR_READY http://127.0.0.1:43117"),
            Some("http://127.0.0.1:43117".to_string())
        );
        assert_eq!(
            parse_ready_line("AESIR_READY http://127.0.0.1:43117/"),
            Some("http://127.0.0.1:43117".to_string())
        );
    }

    #[test]
    fn ready_line_json_shape() {
        assert_eq!(
            parse_ready_line(r#"{"url":"http://127.0.0.1:9000"}"#),
            Some("http://127.0.0.1:9000".to_string())
        );
    }

    #[test]
    fn ready_line_server_listening_shape() {
        assert_eq!(
            parse_ready_line("server listening on http://127.0.0.1:4096"),
            Some("http://127.0.0.1:4096".to_string())
        );
    }

    #[test]
    fn ready_line_normalises_wildcard_ipv6_and_localhost() {
        assert_eq!(
            parse_ready_line("AESIR_READY http://0.0.0.0:8080"),
            Some("http://127.0.0.1:8080".to_string())
        );
        assert_eq!(
            parse_ready_line("server listening on http://[::1]:8080"),
            Some("http://127.0.0.1:8080".to_string())
        );
        assert_eq!(
            parse_ready_line("AESIR_READY http://localhost:8080"),
            Some("http://127.0.0.1:8080".to_string())
        );
    }

    #[test]
    fn ready_line_rejects_garbage_and_non_loopback() {
        assert_eq!(parse_ready_line(""), None);
        assert_eq!(parse_ready_line("hello world"), None);
        assert_eq!(parse_ready_line("AESIR_READY"), None);
        assert_eq!(parse_ready_line("AESIR_READY https://127.0.0.1:8080"), None);
        assert_eq!(
            parse_ready_line("server listening on http://192.168.1.5:8080"),
            None
        );
        assert_eq!(
            parse_ready_line("AESIR_READY http://127.0.0.1.evil.test:8080"),
            None
        );
        assert_eq!(parse_ready_line("AESIR_READY http://127.0.0.1:0"), None);
    }

    // -- origin gating -------------------------------------------------------

    #[test]
    fn loopback_origin_matching() {
        assert!(is_loopback_origin("http://127.0.0.1:43117/", 43117));
        assert!(is_loopback_origin(
            "http://127.0.0.1:43117/aesir/health?x=1",
            43117
        ));
        assert!(is_loopback_origin("http://localhost:43117/", 43117));
        assert!(is_loopback_origin("http://[::1]:43117/", 43117));
        assert!(!is_loopback_origin("http://127.0.0.1:43118/", 43117)); // wrong port
        assert!(!is_loopback_origin("https://127.0.0.1:43117/", 43117)); // wrong scheme
        assert!(!is_loopback_origin(
            "http://127.0.0.1.evil.test:43117/",
            43117
        )); // suffix trick
        assert!(!is_loopback_origin(
            "http://127.0.0.1:43117@evil.test/",
            43117
        )); // userinfo trick
        assert!(!is_loopback_origin("http://evil.test:43117/", 43117));
        assert!(!is_loopback_origin("http://127.0.0.1/", 43117)); // no explicit port
        assert!(!is_loopback_origin("http://127.0.0.1:43117/", 0)); // port not known yet
    }

    #[test]
    fn origin_from_url_normalises_and_rejects() {
        assert_eq!(
            loopback_origin_from_url("http://0.0.0.0:1234/x"),
            Some("http://127.0.0.1:1234".to_string())
        );
        assert_eq!(loopback_origin_from_url("https://127.0.0.1:1234"), None);
        assert_eq!(loopback_origin_from_url("http://example.com:1234"), None);
        assert_eq!(port_of_origin("http://127.0.0.1:1234"), Some(1234));
        assert_eq!(port_of_origin("http://127.0.0.1:0"), None);
    }

    #[test]
    fn canonical_loopback_origin_validation() {
        assert_eq!(
            validate_canonical_loopback_origin("http://127.0.0.1:43117"),
            Ok(43117)
        );
        // Non-canonical spellings of the same loopback server are rejected:
        // the credential-bearing initial navigation must use the exact
        // canonical origin produced by parse_ready_line.
        assert!(validate_canonical_loopback_origin("http://localhost:43117").is_err());
        assert!(validate_canonical_loopback_origin("http://[::1]:43117").is_err());
        assert!(validate_canonical_loopback_origin("http://127.0.0.1:43117/").is_err());
        // Anything non-loopback, https, or portless never gets credentials.
        assert!(validate_canonical_loopback_origin("https://127.0.0.1:43117").is_err());
        assert!(validate_canonical_loopback_origin("http://evil.test:43117").is_err());
        assert!(validate_canonical_loopback_origin("http://127.0.0.1:0").is_err());
        assert!(validate_canonical_loopback_origin("http://127.0.0.1").is_err());
        assert!(validate_canonical_loopback_origin("").is_err());
    }

    #[test]
    fn shutdown_budget_awaits_server_giveup_sequence() {
        // PROC-01: the server abort+giveup+join sequence can take several
        // seconds; the launcher POST budget must cover the top of the
        // agreed 6–8 s window (it awaits this before stdin EOF / job drop).
        assert_eq!(SHUTDOWN_TIMEOUT, Duration::from_secs(8));
        assert!(SHUTDOWN_TIMEOUT >= Duration::from_secs(6));
        assert!(SHUTDOWN_TIMEOUT <= Duration::from_secs(8));
    }

    #[test]
    fn job_setup_error_is_fatal_and_preserves_kind() {
        // PROC-03: a failed create/assign must surface as a clear,
        // refusing-to-start error — never a tolerated warning.
        let source = io::Error::new(io::ErrorKind::PermissionDenied, "nested job forbidden");
        let error = job_setup_error("assigning server to job object", source);
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        let message = error.to_string();
        assert!(
            message.contains("refusing to start server without Job Object protection"),
            "{message}"
        );
        assert!(
            message.contains("assigning server to job object"),
            "{message}"
        );
        assert!(message.contains("nested job forbidden"), "{message}");
    }

    // -- binary resolution ---------------------------------------------------

    #[test]
    fn resolve_bin_override_wins_and_sibling_is_default() {
        let dir = Path::new("C:/Aesir");
        assert_eq!(
            resolve_opencode_bin(Some("D:/dev/opencode.exe"), dir),
            PathBuf::from("D:/dev/opencode.exe")
        );
        assert_eq!(
            resolve_opencode_bin(Some("  "), dir),
            dir.join("opencode.exe")
        );
        assert_eq!(resolve_opencode_bin(None, dir), dir.join("opencode.exe"));
    }

    // -- loopback HTTP against a TcpListener fixture -------------------------

    /// Accept one request, capture it, and reply with `response`.
    fn one_shot_server(response: &'static str) -> (u16, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&buf[..n]).into_owned());
                let _ = stream.write_all(response.as_bytes());
            }
        });
        (port, rx)
    }

    #[test]
    fn loopback_request_sends_auth_and_parses_status() {
        let (port, rx) =
            one_shot_server("HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
        let (status, body) = loopback_request(
            port,
            "GET",
            "/aesir/health",
            &bearer_auth_header("tok123"),
            Some("tok123"),
            None,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, "{\"ok\":true}");
        let request = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(
            request.starts_with("GET /aesir/health HTTP/1.1\r\n"),
            "{request:?}"
        );
        assert!(
            request.contains("Authorization: Bearer tok123\r\n"),
            "{request:?}"
        );
        assert!(
            request.contains("X-Aesir-Launcher-Token: tok123\r\n"),
            "{request:?}"
        );
        assert!(request.contains("Host: 127.0.0.1:"), "{request:?}");
    }

    #[test]
    fn loopback_request_rejects_malformed_status_line() {
        let (port, _rx) = one_shot_server("not http at all\r\n\r\n");
        let result = loopback_request(
            port,
            "GET",
            "/aesir/health",
            "Bearer x",
            None,
            None,
            Duration::from_secs(5),
        );
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn launcher_request_falls_back_bearer_to_basic_on_401() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            for response in [
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
            ] {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = vec![0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let _ = tx.send(String::from_utf8_lossy(&buf[..n]).into_owned());
                    let _ = stream.write_all(response.as_bytes());
                }
            }
        });
        let (status, body) = launcher_request(
            port,
            "POST",
            "/aesir/shutdown",
            "abc123",
            None,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!((status, body.as_str()), (200, "ok"));
        let first = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let second = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(
            first.contains("Authorization: Bearer abc123\r\n"),
            "{first:?}"
        );
        assert!(
            second.contains("Authorization: Basic b3BlbmNvZGU6YWJjMTIz\r\n"),
            "{second:?}"
        );
    }

    #[test]
    fn loopback_request_connection_refused_is_an_error() {
        // Bind then drop to get a definitely-closed ephemeral port.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let result = loopback_request(
            port,
            "GET",
            "/aesir/health",
            "Bearer x",
            None,
            None,
            Duration::from_secs(2),
        );
        assert!(result.is_err());
    }
}
