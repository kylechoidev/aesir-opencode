// One-click kit + toolchain setup (spec §3): bundled-Python resolution,
// same-origin pinned kit download with SHA-256 verification, strict
// two-pass `.tar.gz` extraction, toolchain staging and capability reports.
//
// No shell `tar` and no third-party tar dependency: extraction uses a native
// streaming gunzip + ustar parser with path-traversal, symlink/hardlink,
// member-count and total-byte limits enforced *before* anything is written.

import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { accessSync, constants as fsConstants, createReadStream, createWriteStream, statSync } from "node:fs"
import { copyFile, lstat, mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { basename, delimiter, dirname, join, resolve, sep } from "node:path"
import { createGunzip } from "node:zlib"

export const DEFAULT_COORDINATOR_BASE_URL = "https://nwn2.dnd35tools.top"
export const MAX_KIT_MEMBERS = 5000
export const MAX_KIT_FILE_BYTES = 200 * 1024 * 1024
export const MAX_KIT_TOTAL_BYTES = 500 * 1024 * 1024
export const MAX_COORD_RESPONSE_BYTES = 4 * 1024 * 1024
/** Cap for GNU-longname (`L`) / PAX (`x`) pseudo-entries before buffering (TAR-01). */
export const MAX_TAR_PSEUDO_ENTRY_BYTES = 1024 * 1024

export interface PythonCommand {
  argvPrefix: string[]
  display: string
  kind: "bundled" | "system" | "frozen-exec"
  /** Executable / command name (same value as `argvPrefix[0]`). */
  command: string
  executable: string
  path: string
  version?: string
}

export interface ResolvePythonOptions {
  appDir?: string
  exeDir?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  platform?: string
}

export interface KitArtifact {
  name?: string
  url: string
  sha256?: string | null
  [key: string]: unknown
}

export interface KitManifest {
  kit_version: string
  kitVersion?: string
  kit_sha256?: string | null
  artifacts?: KitArtifact[]
  standards_version?: string | null
  [key: string]: unknown
}

export interface ProgressInfo {
  percent: number
  stage: string
  message: string
  downloadedBytes?: number
  totalBytes?: number
}

export type ProgressCallback = (info: ProgressInfo) => void

export interface EnsureKitOptions {
  baseUrl?: string
  coordinatorBaseUrl?: string
  coordinatorUrl?: string
  coordinator?: string | { baseUrl?: string; baseURL?: string; origin?: string }
  origin?: string
  apiBaseUrl?: string
  baseURL?: string
  /** Optional coordinator client; when it can fetch the manifest, it is used. */
  client?: {
    baseUrl?: string
    baseURL?: string
    origin?: string
    fetchKitLatest?: (options?: { signal?: AbortSignal }) => Promise<KitManifest>
  }
  fetch?: typeof fetch
  fetchFn?: typeof fetch
  fetchImpl?: typeof fetch
  onProgress?: ProgressCallback
  onChunk?: (chunk: string) => void
  signal?: AbortSignal
  timeoutMs?: number
  maxMembers?: number
  maxFileBytes?: number
  maxTotalBytes?: number
  maxDownloadBytes?: number
}

export interface EnsureToolchainOptions {
  onProgress?: ProgressCallback
  onChunk?: (chunk: string, stream?: "stdout" | "stderr") => void
  onOutput?: (chunk: string, stream?: "stdout" | "stderr") => void
  onStdout?: (chunk: string) => void
  signal?: AbortSignal
  timeoutMs?: number
  setupTimeoutMs?: number
  doctorTimeoutMs?: number
  /** Kill the command after this long with NO stdout/stderr output (stall guard). Default in `ensureToolchain`: 10 min. */
  inactivityTimeoutMs?: number
  env?: Record<string, string>
  skipSetup?: boolean
  skipDoctor?: boolean
  gameDir?: string
  destDir?: string
}

export interface RunReportCapsOptions {
  agentId?: string
  agent_id?: string
  identity?: { agentId?: string; agent_id?: string; [key: string]: unknown }
  id?: string
  kitVersion?: string
  kit_version?: string
  version?: string
  manifest?: { kit_version?: string; kitVersion?: string }
  kitManifest?: { kit_version?: string; kitVersion?: string }
  gameDir?: string
  game_dir?: string
  onProgress?: ProgressCallback
  onChunk?: (chunk: string, stream?: "stdout" | "stderr") => void
  signal?: AbortSignal
  timeoutMs?: number
  env?: Record<string, string>
}

export interface SafeExtractOptions {
  maxMembers?: number
  maxFileBytes?: number
  maxTotalBytes?: number
  signal?: AbortSignal
  onProgress?: ProgressCallback
}

type PythonInput =
  | string
  | string[]
  | PythonCommand
  | { argvPrefix?: string[]; command?: string; executable?: string; path?: string; display?: string }
  | null
  | undefined

function makeAbortError(message = "Aborted"): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError()
}

function emitProgress(cb: ProgressCallback | undefined, info: ProgressInfo): void {
  if (!cb) return
  try {
    cb(info)
  } catch {
    /* progress listeners must never break setup */
  }
}

function manifestVersion(m: KitManifest): string {
  return String(m.kit_version ?? m.kitVersion ?? "")
}

// ---------------------------------------------------------------------------
// §3.1 Bundled Python resolution
// ---------------------------------------------------------------------------

interface PythonProbe {
  ok: boolean
  version?: string
  versionParts?: [number, number, number]
  raw: string
}

function probePython(exe: string, prefixArgs: string[] = []): PythonProbe {
  try {
    const res = spawnSync(exe, [...prefixArgs, "--version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    })
    const raw = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim()
    const m = raw.match(/Python\s+(\d+)\.(\d+)(?:\.(\d+))?/i)
    const versionParts: [number, number, number] | undefined = m
      ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)]
      : undefined
    return { ok: res.status === 0, version: versionParts?.join("."), versionParts, raw }
  } catch {
    return { ok: false, raw: "" }
  }
}

function probeAcceptable(probe: PythonProbe): boolean {
  if (!probe.ok) return false
  if (probe.versionParts) {
    const [major, minor] = probe.versionParts
    return major > 3 || (major === 3 && minor >= 10)
  }
  // Executable ran successfully but printed nothing parseable: accept.
  return true
}

function isExecutableFile(path: string): boolean {
  try {
    const st = requireStatSync(path)
    if (!st) return false
    try {
      accessSync(path, fsConstants.X_OK)
      return true
    } catch {
      // Windows filesystems report X_OK oddly for .exe; existence is enough there.
      return process.platform === "win32"
    }
  } catch {
    return false
  }
}

function requireStatSync(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathValue = env.PATH ?? ""
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

function bundledCandidates(appDir: string): string[] {
  return [
    join(appDir, "python", "python.exe"),
    join(appDir, "python", "bin", "python3"),
    join(appDir, "python", "bin", "python"),
    join(appDir, "python", "python3"),
    join(appDir, "python", "python"),
    join(appDir, "python.exe"),
    join(appDir, "bin", "python3"),
  ]
}

/** Shell-display quoting: a path containing whitespace (e.g. `C:\Program Files\...`) must be quoted. */
function quoteForDisplay(part: string): string {
  return part.length > 0 && !/\s/.test(part) && !part.includes('"') ? part : `"${part.replaceAll('"', "")}"`
}

/** `argvPrefix` -> display string, quoting any element that contains whitespace. */
function displayFor(argvPrefix: string[]): string {
  return argvPrefix.map(quoteForDisplay).join(" ")
}

function tryPythonCandidate(exe: string, kind: PythonCommand["kind"], prefixArgs: string[] = []): PythonCommand | null {
  const probe = prefixArgs.length > 0 ? probePython(exe, prefixArgs) : probePython(exe)
  if (!probeAcceptable(probe)) return null
  const argvPrefix = [exe, ...prefixArgs, "-I"]
  return {
    argvPrefix,
    display: displayFor(argvPrefix),
    kind,
    command: exe,
    executable: exe,
    path: exe,
    version: probe.version,
  }
}

/**
 * Resolve a Python ≥3.10 command. Order: bundled embeddable Python under
 * `<appDir>/python/` first (Windows `python.exe`, then POSIX layouts),
 * then `$AESIR_PYTHON`, then the `py -3` launcher (Windows), then
 * `python3` / `python` on PATH. Every candidate is verified with a
 * `--version` probe. Returns `null` when nothing usable is found.
 *
 * Synchronous (probe via `spawnSync`) so callers may use it with or
 * without `await`.
 */
export function resolvePythonCommand(
  input?: string | ResolvePythonOptions | null,
  maybeOpts?: ResolvePythonOptions,
): PythonCommand | null {
  const opts: ResolvePythonOptions =
    typeof input === "string" ? { ...(maybeOpts ?? {}), appDir: input } : { ...(input ?? {}), ...(maybeOpts ?? {}) }
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const cwd = opts.cwd ?? process.cwd()

  const explicitDirs: string[] = []
  if (opts.appDir) explicitDirs.push(opts.appDir)
  if (opts.exeDir) explicitDirs.push(opts.exeDir)
  const envAppDir = env.AESIR_APP_DIR
  if (envAppDir && !explicitDirs.includes(envAppDir)) explicitDirs.push(envAppDir)

  // 1. Bundled embeddable Python shipped beside the app.
  for (const dir of explicitDirs) {
    for (const candidate of bundledCandidates(dir)) {
      if (!isExecutableFile(candidate)) continue
      const found = tryPythonCandidate(candidate, "bundled")
      if (found) return found
    }
  }

  // 2. Explicit env override.
  const envPython = env.AESIR_PYTHON
  if (envPython) {
    if (isExecutableFile(envPython)) {
      const found = tryPythonCandidate(envPython, "bundled")
      if (found) return found
    } else {
      // A bare command name (no separators) may still resolve via PATH probe.
      const probe = probePython(envPython)
      if (probeAcceptable(probe)) {
        return {
          argvPrefix: [envPython, "-I"],
          display: displayFor([envPython, "-I"]),
          kind: "bundled",
          command: envPython,
          executable: envPython,
          path: envPython,
          version: probe.version,
        }
      }
    }
  }

  // Bundled layouts relative to cwd / the running executable (dev convenience).
  const implicitDirs = [cwd, dirname(process.execPath)]
  for (const dir of implicitDirs) {
    if (explicitDirs.includes(dir)) continue
    for (const candidate of bundledCandidates(dir)) {
      if (!isExecutableFile(candidate)) continue
      const found = tryPythonCandidate(candidate, "bundled")
      if (found) return found
    }
  }

  // 3. System Python.
  if (platform === "win32") {
    const pyProbe = probePython("py", ["-3"])
    if (probeAcceptable(pyProbe)) {
      return {
        argvPrefix: ["py", "-3", "-I"],
        display: "py -3 -I",
        kind: "system",
        command: "py",
        executable: "py",
        path: "py",
        version: pyProbe.version,
      }
    }
    for (const name of ["python3.exe", "python.exe", "python3", "python"]) {
      const foundPath = findOnPath(name, env)
      if (!foundPath) continue
      const found = tryPythonCandidate(foundPath, "system")
      if (found) return found
    }
    return null
  }

  for (const name of ["python3", "python"]) {
    const foundPath = findOnPath(name, env)
    if (!foundPath) continue
    const found = tryPythonCandidate(foundPath, "system")
    if (found) return found
  }
  return null
}

function normalizePythonCommand(input: PythonInput): { argvPrefix: string[]; display: string } {
  if (input == null) {
    throw new Error("No Python command provided. Call resolvePythonCommand(appDir) first.")
  }
  let argv: string[]
  if (typeof input === "string") {
    argv = input.trim() ? [input] : []
  } else if (Array.isArray(input)) {
    argv = [...input]
  } else if (Array.isArray((input as PythonCommand).argvPrefix)) {
    argv = [...(input as PythonCommand).argvPrefix]
  } else {
    const obj = input as { command?: string; executable?: string; path?: string; display?: string }
    const exe = obj.command ?? obj.executable ?? obj.path ?? obj.display ?? ""
    argv = exe.trim() ? [exe] : []
  }
  if (argv.length === 0) {
    throw new Error("No Python command provided. Call resolvePythonCommand(appDir) first.")
  }
  const hasIsolated = argv.includes("-I")
  const hasFrozenExec = argv.includes("--aesir-exec")
  if (!hasIsolated && !hasFrozenExec) argv = [argv[0] as string, "-I", ...argv.slice(1)]
  return { argvPrefix: argv, display: displayFor(argv) }
}

// ---------------------------------------------------------------------------
// Checked subprocess runner (streaming, timeout, abort)
// ---------------------------------------------------------------------------

interface RunCommandOptions {
  cwd?: string
  env?: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number
  /** Stall guard: kill after this long without any stdout/stderr chunk. */
  inactivityTimeoutMs?: number
  onChunk?: (chunk: string, stream: "stdout" | "stderr") => void
}

/**
 * Minimal child env for kit/toolchain subprocesses (SECRET-02): PATH-family
 * and locale/temp basics only. Anything key-shaped (`*_API_KEY`, `*_TOKEN`,
 * `GH_*`, `LLM_*`, `AESIR_*` credentials) is dropped even under an allowlisted
 * name, and `opts.env` extras go through the same rejection in runCommand.
 */
export const KIT_ENV_ALLOWLIST = [
  "PATH",
  "Pathext",
  "SystemRoot",
  "windir",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "LANG",
  "LC_ALL",
  "TZ",
  "COMSPEC",
  // Linux / Wine / Colab runtime paths (strictly non-secret).
  "WINEPREFIX",
  "WINEARCH",
  "WINEDEBUG",
  "WINEDLLOVERRIDES",
  "WINEESYNC",
  "WINEFSYNC",
  "WINELOADER",
  "WINESERVER",
  "AESIR_WINE_POOL_DIR",
  "AESIR_WINE_SLOTS",
  "AESIR_WINE_SLOT",
  "AESIR_WINE_RUN",
  "WINE",
  "AESIR_VC8_DIR",
  "AESIR_DXSDK_DIR",
  "AESIR_TOOLS_DIR",
  "XDG_RUNTIME_DIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "DISPLAY",
  "LD_LIBRARY_PATH",
] as const

function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase()
  return (
    upper.includes("API_KEY") ||
    upper.includes("APIKEY") ||
    upper.includes("TOKEN") ||
    upper.includes("SECRET") ||
    upper.includes("PASSWORD") ||
    upper.startsWith("LLM_") ||
    upper.startsWith("GH_") ||
    upper.includes("PRIVATE_KEY")
  )
}

export function scrubbedKitEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of KIT_ENV_ALLOWLIST) {
    const value = source[name]
    if (value !== undefined && !isSecretEnvName(name)) out[name] = value
  }
  // Defence in depth: never let an allowlisted alias smuggle a key value.
  for (const name of Object.keys(out)) {
    if (isSecretEnvName(name)) delete out[name]
  }
  return out
}

async function runCommand(
  argv: string[],
  opts: RunCommandOptions = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  throwIfAborted(opts.signal)
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd: opts.cwd,
      // SECRET-02: downloaded-kit Python must never inherit the server's
      // secrets (LLM_*, *_API_KEY, *_TOKEN, GH_*, AESIR_LAUNCHER_TOKEN…).
      // Allowlist only what a toolchain child legitimately needs; caller
      // extras are filtered through the same rejection.
      env: {
        ...scrubbedKitEnv(),
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        ...Object.fromEntries(Object.entries(opts.env ?? {}).filter(([k]) => !isSecretEnvName(k))),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })

    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    let stdoutLen = 0
    let stderrLen = 0
    const MAX_CAPTURE = 8 * 1024 * 1024
    let settled = false
    let timedOut = false
    let stalled = false

    // Inactivity / stall timeout: a throttled Archive.org download may run for
    // an hour as long as bytes keep arriving, but a silent stall must not hang.
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined
    const armInactivity = () => {
      if (!opts.inactivityTimeoutMs || opts.inactivityTimeoutMs <= 0) return
      if (inactivityTimer) clearTimeout(inactivityTimer)
      inactivityTimer = setTimeout(() => {
        stalled = true
        try {
          child.kill("SIGKILL")
        } catch {
          try {
            child.kill("SIGTERM")
          } catch {
            /* already gone */
          }
        }
      }, opts.inactivityTimeoutMs)
    }
    armInactivity()

    const pushChunk = (buf: Buffer, stream: "stdout" | "stderr") => {
      armInactivity()
      const text = buf.toString("utf8")
      try {
        opts.onChunk?.(text, stream)
      } catch {
        /* listeners must not break the child */
      }
      if (stream === "stdout") {
        stdoutChunks.push(text)
        stdoutLen += text.length
        while (stdoutLen > MAX_CAPTURE && stdoutChunks.length > 1) {
          stdoutLen -= (stdoutChunks.shift() as string).length
        }
      } else {
        stderrChunks.push(text)
        stderrLen += text.length
        while (stderrLen > MAX_CAPTURE && stderrChunks.length > 1) {
          stderrLen -= (stderrChunks.shift() as string).length
        }
      }
    }
    child.stdout?.on("data", (b: Buffer) => pushChunk(b, "stdout"))
    child.stderr?.on("data", (b: Buffer) => pushChunk(b, "stderr"))

    const onAbort = () => {
      try {
        child.kill("SIGTERM")
      } catch {
        /* already gone */
      }
    }
    opts.signal?.addEventListener?.("abort", onAbort, { once: true })

    let timer: ReturnType<typeof setTimeout> | undefined
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill("SIGKILL")
        } catch {
          onAbort()
        }
      }, opts.timeoutMs)
    }

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (inactivityTimer) clearTimeout(inactivityTimer)
      opts.signal?.removeEventListener?.("abort", onAbort)
      fn()
    }

    child.on("error", (err) => {
      finish(() => {
        if (opts.signal?.aborted) rejectPromise(makeAbortError())
        else rejectPromise(err)
      })
    })
    child.on("close", (code) => {
      finish(() => {
        const stdout = stdoutChunks.join("")
        const stderr = stderrChunks.join("")
        if (opts.signal?.aborted) {
          rejectPromise(makeAbortError())
          return
        }
        if (stalled) {
          rejectPromise(
            new Error(
              `Command stalled (no output for ${opts.inactivityTimeoutMs}ms): ${argv.join(" ")}`,
            ),
          )
          return
        }
        if (timedOut) {
          rejectPromise(new Error(`Command timed out after ${opts.timeoutMs}ms: ${argv.join(" ")}`))
          return
        }
        if (code !== 0) {
          const tail = (stderr || stdout).trim().slice(-4000)
          rejectPromise(new Error(`Command failed (exit ${code}): ${argv.join(" ")}${tail ? `\n${tail}` : ""}`))
          return
        }
        resolvePromise({ stdout, stderr, exitCode: code ?? 0 })
      })
    })
  })
}

function extractJson<T>(text: string): T {
  const trimmed = String(text ?? "").trim()
  try {
    return JSON.parse(trimmed) as T
  } catch {
    /* fall through to substring extraction */
  }
  const firstBrace = trimmed.indexOf("{")
  const firstBracket = trimmed.indexOf("[")
  const starts = [firstBrace, firstBracket].filter((i) => i >= 0)
  if (starts.length > 0) {
    const start = Math.min(...starts)
    const lastBrace = trimmed.lastIndexOf("}")
    const lastBracket = trimmed.lastIndexOf("]")
    const end = Math.max(lastBrace, lastBracket)
    if (end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as T
      } catch {
        /* fall through */
      }
    }
  }
  throw new Error(`Expected JSON output but could not parse: ${trimmed.slice(0, 500)}`)
}

// ---------------------------------------------------------------------------
// §3.2 Safe `.tar.gz` extraction (two-pass, strict limits)
// ---------------------------------------------------------------------------

interface TarEntryMeta {
  name: string
  size: number
  typeflag: string
  mtime: number
}

function parseOctalField(buf: Buffer, offset: number, length: number): number {
  // Base-256 (GNU tar large values): high bit of first byte set.
  if (buf[offset] !== undefined && (buf[offset] as number) & 0x80) {
    let value = (buf[offset] as number) & 0x7f
    for (let i = 1; i < length; i++) value = value * 256 + (buf[offset + i] as number)
    return value
  }
  const raw = buf
    .subarray(offset, offset + length)
    .toString("utf8")
    .replace(/\0.*$/s, "")
    .trim()
  if (!raw) return 0
  const value = parseInt(raw, 8)
  return Number.isFinite(value) ? value : 0
}

function readNulTerminated(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return (end >= 0 ? slice.subarray(0, end) : slice).toString("utf8")
}

function parsePaxPath(content: Buffer): string | null {
  const text = content.toString("utf8")
  let rest = text
  while (rest.length > 0) {
    const nl = rest.indexOf("\n")
    if (nl < 0) break
    const line = rest.slice(0, nl)
    rest = rest.slice(nl + 1)
    const eq = line.indexOf(" path=")
    if (eq >= 0) return line.slice(eq + 6)
  }
  return null
}

/** Top-level workspace roots a kit archive must NEVER write into. */
export const PROTECTED_KIT_ROOTS = new Set([
  "game_data",
  "decomp",
  "work",
  ".tools",
  ".downloads",
  ".kit-staging",
  ".kit-prev",
  "kit_manifest.json",
  "config.json",
])

function validateTarMemberPath(name: string, destResolved: string): { parts: string[]; target: string } {
  if (!name || name.includes("\0")) {
    throw new Error(`Unsafe kit archive member path: ${JSON.stringify(name)}`)
  }
  const normalized = name.replaceAll("\\", "/")
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) || /^[A-Za-z]:$/.test(normalized)) {
    throw new Error(`Unsafe kit archive path (absolute path / path traversal): ${name}`)
  }
  const parts = normalized.split("/").filter((p) => p !== "" && p !== ".")
  if (parts.includes("..")) {
    throw new Error(`Unsafe kit archive path (path traversal): ${name}`)
  }
  if (parts.length === 0) return { parts, target: destResolved }
  const top = parts[0]!.toLowerCase()
  if (PROTECTED_KIT_ROOTS.has(top) || top.startsWith(".")) {
    throw new Error(`Unsafe kit archive path (protected workspace root "${parts[0]}"): ${name}`)
  }
  const target = resolve(destResolved, ...parts)
  if (target !== destResolved && !target.startsWith(destResolved + sep)) {
    throw new Error(`Unsafe kit archive path (path traversal): ${name}`)
  }
  return { parts, target }
}

class GunzipChunkReader {
  private iterator: AsyncIterator<Buffer>
  private buffer: Buffer = Buffer.alloc(0)
  private done = false

  constructor(stream: NodeJS.ReadableStream) {
    this.iterator = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]()
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false
    const next = await this.iterator.next()
    if (next.done) {
      this.done = true
      return false
    }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as unknown as Uint8Array)
    // TAR-01: never let the decompression bomb buffer grow without bound.
    // Readers consume promptly (512 B headers, bounded pseudo-entries,
    // streamed file bodies), so anything past this is a zip bomb.
    if (this.buffer.length + chunk.length > MAX_KIT_TOTAL_BYTES) {
      throw new Error("Kit archive decompressed buffer exceeds maximum total size: unsafe archive")
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    return true
  }

  async readExact(n: number, signal?: AbortSignal): Promise<Buffer | null> {
    while (this.buffer.length < n) {
      throwIfAborted(signal)
      const advanced = await this.fill()
      if (!advanced) break
    }
    if (this.buffer.length === 0) return null
    if (this.buffer.length < n) throw new Error("Truncated kit archive (unexpected end of tar stream)")
    const out = Buffer.from(this.buffer.subarray(0, n))
    this.buffer = this.buffer.subarray(n)
    return out
  }

  async readUpTo(n: number, signal?: AbortSignal): Promise<Buffer> {
    throwIfAborted(signal)
    if (this.buffer.length === 0) {
      await this.fill()
    }
    if (this.buffer.length === 0) return Buffer.alloc(0)
    const take = Math.min(n, this.buffer.length)
    const out = Buffer.from(this.buffer.subarray(0, take))
    this.buffer = this.buffer.subarray(take)
    return out
  }

  async skip(n: number, signal?: AbortSignal): Promise<void> {
    let remaining = n
    while (remaining > 0) {
      const chunk = await this.readUpTo(remaining, signal)
      if (chunk.length === 0) throw new Error("Truncated kit archive (unexpected end of tar stream)")
      remaining -= chunk.length
    }
  }

  async close(): Promise<void> {
    try {
      await this.iterator.return?.()
    } catch {
      /* ignore */
    }
  }
}

interface TarParseHandlers {
  onDirectory?: (meta: TarEntryMeta, target: string, parts: string[]) => Promise<void>
  onFileStart?: (meta: TarEntryMeta, target: string, parts: string[]) => Promise<void>
  onFileData?: (chunk: Buffer) => Promise<void>
  onFileEnd?: () => Promise<void>
}

async function parseTarGz(
  archivePath: string,
  destResolved: string,
  limits: Required<Pick<SafeExtractOptions, "maxMembers" | "maxFileBytes" | "maxTotalBytes">>,
  signal: AbortSignal | undefined,
  handlers: TarParseHandlers,
): Promise<{ members: number; files: number; bytes: number }> {
  const stream = createReadStream(archivePath).pipe(createGunzip())
  const reader = new GunzipChunkReader(stream)
  let members = 0
  let files = 0
  let totalBytes = 0
  // Budget accounting: every tar header (regular, directory AND metadata
  // pseudo-entries L/x/g) consumes one unit of headerCount, and every
  // metadata payload byte (L/x/g bodies and directory-entry payloads)
  // consumes metaBytes. Both are checked against the caller-supplied limits
  // during the validation pass so nothing is written for a rejected archive.
  let headerCount = 0
  let metaBytes = 0
  let longName: string | null = null
  let paxPath: string | null = null

  try {
    for (;;) {
      throwIfAborted(signal)
      let header: Buffer | null
      try {
        header = await reader.readExact(512, signal)
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") throw e
        throw new Error(`Failed to read kit archive: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (header === null) break // clean EOF at a block boundary
      if (header.every((b) => b === 0)) break // end-of-archive blocks

      // Archive-header budget: maxMembers caps the TOTAL number of tar
      // headers, including metadata pseudo-entries (L/x/g), so an unbounded
      // stream of tiny metadata headers cannot bypass the member limit.
      headerCount++
      if (headerCount > limits.maxMembers) {
        throw new Error(`Kit archive exceeds maximum member count (${limits.maxMembers}): unsafe archive`)
      }

      const headerName = readNulTerminated(header, 0, 100)
      const prefix = readNulTerminated(header, 345, 155)
      const size = parseOctalField(header, 124, 12)
      const mtime = parseOctalField(header, 136, 12)
      const typeByte = header[156] as number
      const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte)
      const padding = (512 - (size % 512)) % 512

      if (!Number.isFinite(size) || size < 0) {
        throw new Error(`Unsafe kit archive member size for '${headerName}': ${size}`)
      }

      // Metadata byte budget: pseudo-entry payloads (L/x/g) and directory
      // entry payloads count toward maxTotalBytes even though they are not
      // regular-file content; regular-file bytes are tracked separately in
      // totalBytes so the returned semantic `bytes` field stays unchanged.
      if (typeflag === "L" || typeflag === "x" || typeflag === "g" || typeflag === "5") {
        if (size > 0) {
          metaBytes += size
          if (totalBytes + metaBytes > limits.maxTotalBytes) {
            throw new Error(`Kit archive exceeds maximum total size (${limits.maxTotalBytes} bytes)`)
          }
        }
      }

      // Pseudo-entries carrying the real name of the next member.
      // TAR-01: bound them BEFORE buffering — a multi-GB `L`/`x` entry must
      // never be readExact'ed into memory. Real names are short.
      if (typeflag === "L" || typeflag === "x") {
        if (size > MAX_TAR_PSEUDO_ENTRY_BYTES) {
          throw new Error(
            `Kit archive ${typeflag === "L" ? "longname" : "PAX"} pseudo-entry exceeds maximum size (${MAX_TAR_PSEUDO_ENTRY_BYTES} bytes): unsafe archive`,
          )
        }
        const content = await reader.readExact(size, signal)
        if (typeflag === "L") {
          longName = content ? content.toString("utf8").replace(/\0.*$/s, "") : ""
        } else {
          paxPath = content ? parsePaxPath(content) : null
        }
        if (padding) await reader.skip(padding, signal)
        continue
      }
      if (typeflag === "g") {
        if (size) await reader.skip(size, signal)
        if (padding) await reader.skip(padding, signal)
        continue
      }

      const resolvedName = paxPath ?? longName ?? (prefix ? `${prefix}/${headerName}` : headerName)
      longName = null
      paxPath = null

      members++
      if (members > limits.maxMembers) {
        throw new Error(`Kit archive exceeds maximum member count (${limits.maxMembers}): unsafe archive`)
      }
      if (typeflag !== "0" && typeflag !== "5") {
        const kind = typeflag === "2" ? "symlink" : typeflag === "1" ? "hardlink" : `typeflag '${typeflag}'`
        throw new Error(
          `Unsafe kit archive member '${resolvedName}': ${kind} members are not allowed (symlink/hardlink/device entries are rejected)`,
        )
      }
      if (typeflag === "0") {
        if (size > limits.maxFileBytes) {
          throw new Error(
            `Kit archive member '${resolvedName}' exceeds maximum file size (${limits.maxFileBytes} bytes)`,
          )
        }
        totalBytes += size
        if (totalBytes + metaBytes > limits.maxTotalBytes) {
          throw new Error(`Kit archive exceeds maximum total size (${limits.maxTotalBytes} bytes)`)
        }
      }

      const { parts, target } = validateTarMemberPath(resolvedName, destResolved)
      const meta: TarEntryMeta = { name: resolvedName, size, typeflag, mtime }

      if (typeflag === "5") {
        if (size > 0) await reader.skip(size, signal)
        if (padding) await reader.skip(padding, signal)
        if (parts.length > 0) await handlers.onDirectory?.(meta, target, parts)
        continue
      }

      // Regular file: stream exactly `size` bytes to the handler.
      files++
      await handlers.onFileStart?.(meta, target, parts)
      let remaining = size
      try {
        while (remaining > 0) {
          throwIfAborted(signal)
          const chunk = await reader.readUpTo(Math.min(remaining, 1024 * 1024), signal)
          if (chunk.length === 0) {
            throw new Error(`Truncated kit archive in member '${resolvedName}'`)
          }
          remaining -= chunk.length
          await handlers.onFileData?.(chunk)
        }
        if (padding) await reader.skip(padding, signal)
      } finally {
        await handlers.onFileEnd?.()
      }
    }
  } finally {
    await reader.close().catch(() => undefined)
    stream.destroy()
  }

  if (members === 0) throw new Error("Kit archive is empty (no members)")
  return { members, files, bytes: totalBytes }
}

async function assertSafeParentComponents(destResolved: string, parts: string[], isFile: boolean): Promise<void> {
  let cur = destResolved
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i] as string)
    const isFinal = i === parts.length - 1
    let st
    try {
      st = await lstat(cur)
    } catch {
      return // does not exist yet: everything below will be created fresh
    }
    if (st.isSymbolicLink()) {
      if (isFinal && isFile) {
        await rm(cur, { force: true }) // unlink the link itself; never follow it
        return
      }
      throw new Error(`Unsafe kit archive path (symlinked component): ${parts.join("/")}`)
    }
    if (!isFinal && !st.isDirectory()) {
      throw new Error(`Unsafe kit archive path (non-directory component): ${parts.join("/")}`)
    }
  }
}

/**
 * Safely extract a `.tar.gz` kit archive into `destDir`. The whole archive
 * is validated first (two-pass): any symlink/hardlink/device member,
 * path-traversal/absolute path, or limit violation rejects the entire
 * archive before a single byte is written.
 */
export async function safeExtractTarGz(
  archivePath: string,
  destDir: string,
  opts: SafeExtractOptions = {},
): Promise<{ members: number; files: number; bytes: number }> {
  const limits = {
    maxMembers: opts.maxMembers ?? MAX_KIT_MEMBERS,
    maxFileBytes: opts.maxFileBytes ?? MAX_KIT_FILE_BYTES,
    maxTotalBytes: opts.maxTotalBytes ?? MAX_KIT_TOTAL_BYTES,
  }
  // All limits must be positive finite integers; a NaN/0/negative/float
  // limit would silently disable or corrupt the budget checks.
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Invalid extraction limit ${key}: ${String(value)} (must be a positive integer)`)
    }
  }
  const destResolved = resolve(destDir)
  await mkdir(destResolved, { recursive: true })

  // Pass 1: validate everything, write nothing.
  const validated = await parseTarGz(archivePath, destResolved, limits, opts.signal, {})

  // Pass 2: extract only the already-validated regular files/dirs.
  let writeStream: ReturnType<typeof createWriteStream> | null = null
  let currentTarget = ""
  let currentMtime = 0
  const closeWriter = async () => {
    if (!writeStream) return
    const ws = writeStream
    writeStream = null
    await new Promise<void>((resolvePromise, rejectPromise) => {
      ws.end((err?: Error | null) => (err ? rejectPromise(err) : resolvePromise()))
    })
    if (currentMtime > 0 && currentTarget) {
      try {
        const when = new Date(currentMtime * 1000)
        await utimes(currentTarget, when, when)
      } catch {
        /* best effort */
      }
    }
  }

  try {
    const extracted = await parseTarGz(archivePath, destResolved, limits, opts.signal, {
      onDirectory: async (_meta, target, parts) => {
        await assertSafeParentComponents(destResolved, parts, false)
        await mkdir(target, { recursive: true })
      },
      onFileStart: async (meta, target, parts) => {
        if (parts.length === 0) throw new Error(`Unsafe kit archive member path: ${meta.name}`)
        await assertSafeParentComponents(destResolved, parts, true)
        await mkdir(dirname(target), { recursive: true })
        currentTarget = target
        currentMtime = meta.mtime
        writeStream = createWriteStream(target)
      },
      onFileData: async (chunk) => {
        if (!writeStream) return
        if (!writeStream.write(chunk)) {
          await new Promise<void>((res) => writeStream?.once("drain", res))
        }
      },
      onFileEnd: async () => {
        await closeWriter()
      },
    })
    return extracted
  } catch (e) {
    await closeWriter().catch(() => undefined)
    throw e
  } finally {
    void validated
  }
}

// ---------------------------------------------------------------------------
// §3.2 Kit download: `ensureKit`
// ---------------------------------------------------------------------------

function resolveCoordinatorBase(opts: EnsureKitOptions): string {
  const coordinator =
    typeof opts.coordinator === "string"
      ? opts.coordinator
      : (opts.coordinator?.baseUrl ?? opts.coordinator?.baseURL ?? opts.coordinator?.origin)
  const clientBase = opts.client?.baseUrl ?? opts.client?.baseURL ?? opts.client?.origin
  const raw =
    opts.baseUrl ??
    opts.coordinatorBaseUrl ??
    opts.coordinatorUrl ??
    opts.baseURL ??
    opts.apiBaseUrl ??
    opts.origin ??
    coordinator ??
    clientBase ??
    DEFAULT_COORDINATOR_BASE_URL
  return String(raw).replace(/\/+$/, "")
}

function resolveFetch(opts: EnsureKitOptions): typeof fetch {
  return (opts.fetch ?? opts.fetchFn ?? opts.fetchImpl ?? globalThis.fetch) as typeof fetch
}

/**
 * KIT-01: fetch with `redirect: "manual"` and revalidate EVERY hop against
 * the coordinator origin (same-origin pinning is otherwise defeated by a
 * single 302 to an attacker host). Follows at most 5 same-origin redirects.
 * The returned response is the final 2xx (or the non-redirect response).
 */
async function fetchPinned(
  fetchFn: typeof fetch,
  initialUrl: string,
  baseUrl: string,
  init: RequestInit,
): Promise<Response> {
  let current = initialUrl
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetchFn(current, { ...init, redirect: "manual" })
    const status = res.status
    const isRedirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308
    const location = res.headers?.get?.("location") ?? null
    if (!isRedirect || !location) return res
    // Revalidate the target origin BEFORE following it.
    current = validateKitUrl(new URL(location, current).href, baseUrl)
    if (hop === 5) throw new Error("Kit download exceeded maximum redirects")
  }
  throw new Error("Kit download exceeded maximum redirects")
}

/**
 * Validate that a kit download URL is pinned to the coordinator origin.
 * Relative URLs resolve against the coordinator; absolute URLs must have
 * the identical scheme+host(+port). Returns the resolved URL string.
 */
export function validateKitUrl(urlInput: string, coordinatorBase: string): string {
  const base = new URL(coordinatorBase)
  let candidate: URL
  try {
    candidate = new URL(urlInput, base)
  } catch {
    throw new Error(`Invalid kit download URL: ${urlInput}`)
  }
  // KIT-01: https required except for loopback coordinators (dev servers);
  // a plain-http coordinator must never be able to serve a kit (or its SHA).
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(candidate.hostname.toLowerCase())
  if (candidate.protocol !== "https:" && !(candidate.protocol === "http:" && loopback)) {
    throw new Error(`Untrusted kit download URL (expected same origin as coordinator ${base.origin}): ${urlInput}`)
  }
  if (candidate.username || candidate.password) {
    throw new Error(`Untrusted kit download URL (credentials not allowed): ${urlInput}`)
  }
  if (candidate.origin !== base.origin) {
    throw new Error(
      `Untrusted kit download URL (expected same origin as coordinator ${base.origin}, got ${candidate.origin}): ${urlInput}`,
    )
  }
  return candidate.href
}

export const validateKitDownloadUrl = validateKitUrl

function combineSignal(
  external: AbortSignal | undefined,
  timeoutMs?: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => controller.abort()
  if (external) {
    if (external.aborted) controller.abort()
    else external.addEventListener?.("abort", onAbort, { once: true })
  }
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs)
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer)
      external?.removeEventListener?.("abort", onAbort)
    },
  }
}

async function readResponseBytesCapped(res: Response, cap: number, signal?: AbortSignal): Promise<Buffer> {
  if (res.body && typeof (res.body as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      throwIfAborted(signal)
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > cap) {
        try {
          await reader.cancel()
        } catch {
          /* ignore */
        }
        throw new Error(`Coordinator response exceeds ${cap} bytes`)
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }
  if (typeof res.arrayBuffer === "function") {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > cap) throw new Error(`Coordinator response exceeds ${cap} bytes`)
    return buf
  }
  if (typeof res.text === "function") {
    const text = await res.text()
    const buf = Buffer.from(text, "utf8")
    if (buf.length > cap) throw new Error(`Coordinator response exceeds ${cap} bytes`)
    return buf
  }
  if (typeof res.json === "function") {
    const buf = Buffer.from(JSON.stringify(await res.json()), "utf8")
    if (buf.length > cap) throw new Error(`Coordinator response exceeds ${cap} bytes`)
    return buf
  }
  throw new Error("Coordinator response has no readable body")
}

async function streamResponseToFile(
  res: Response,
  partPath: string,
  opts: {
    capBytes: number
    expectedSha?: string
    signal?: AbortSignal
    onProgress?: (downloaded: number, total: number | null) => void
  },
): Promise<string> {
  const hash = createHash("sha256")
  const out = createWriteStream(partPath)
  let downloaded = 0
  const totalHeader = res.headers?.get?.("content-length") ?? null
  const total = totalHeader ? Number(totalHeader) : null
  let outError: Error | null = null
  out.on("error", (e) => {
    outError = e as Error
  })
  const writeChunk = async (chunk: Buffer) => {
    downloaded += chunk.length
    if (downloaded > opts.capBytes) {
      throw new Error(`Kit download exceeds maximum size (${opts.capBytes} bytes)`)
    }
    hash.update(chunk)
    opts.onProgress?.(downloaded, total && Number.isFinite(total) ? total : null)
    if (!out.write(chunk)) {
      await new Promise<void>((resPromise) => out.once("drain", () => resPromise()))
    }
    if (outError) throw outError
  }

  try {
    if (res.body && typeof (res.body as ReadableStream<Uint8Array>).getReader === "function") {
      const reader = (res.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        throwIfAborted(opts.signal)
        const { done, value } = await reader.read()
        if (done) break
        await writeChunk(Buffer.from(value))
      }
    } else if (typeof res.arrayBuffer === "function") {
      await writeChunk(Buffer.from(await res.arrayBuffer()))
    } else if (typeof res.text === "function") {
      await writeChunk(Buffer.from(await res.text(), "utf8"))
    } else {
      throw new Error("Kit download response has no readable body")
    }
  } finally {
    await new Promise<void>((resPromise) => {
      out.end(() => resPromise())
    })
  }
  if (outError) throw outError
  return hash.digest("hex")
}

function sanitizeDownloadName(name: string): string {
  const base = basename(name.replaceAll("\\", "/")).replace(/[^A-Za-z0-9._-]+/g, "_")
  return base && base !== "." && base !== ".." ? base : "aesir-kit.tar.gz"
}

async function readLocalKitManifest(workspace: string): Promise<KitManifest | null> {
  try {
    const text = await readFile(join(workspace, "kit_manifest.json"), "utf8")
    const parsed = JSON.parse(text) as KitManifest
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

async function localFileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * Ensure the kit is present in `workspace`:
 * fetch `/api/v1/kit/latest`, skip when already up to date, otherwise
 * download the artifact (same-origin pinned, SHA-256 verified, `.part`
 * staging), safely extract it, and write `kit_manifest.json` atomically.
 */
export async function ensureKit(workspace: string, optsInput?: EnsureKitOptions | string): Promise<KitManifest> {
  const opts: EnsureKitOptions = typeof optsInput === "string" ? { baseUrl: optsInput } : (optsInput ?? {})
  const ws = resolve(workspace)
  const onProgress = opts.onProgress
  const baseUrl = resolveCoordinatorBase(opts)
  const fetchFn = resolveFetch(opts)
  const maxDownloadBytes = opts.maxDownloadBytes ?? MAX_KIT_FILE_BYTES

  throwIfAborted(opts.signal)
  await mkdir(ws, { recursive: true })
  emitProgress(onProgress, { percent: 0, stage: "fetching-manifest", message: "Fetching kit manifest…" })

  // 1. Latest manifest (unauthenticated).
  let manifest: KitManifest
  if (opts.client?.fetchKitLatest) {
    try {
      manifest = await opts.client.fetchKitLatest({ signal: opts.signal })
    } catch (e) {
      if (opts.signal?.aborted) throw makeAbortError()
      throw e
    }
  } else {
    const manifestUrl = `${baseUrl.replace(/\/+$/, "")}/api/v1/kit/latest`
    // KIT-02: default total timeout so a header-only/hanging server cannot
    // stall setup forever; signal stays armed through body consumption.
    const manifestFetch = combineSignal(opts.signal, opts.timeoutMs ?? 30_000)
    let manifestRes: Response
    try {
      manifestRes = await fetchPinned(fetchFn, manifestUrl, baseUrl, {
        headers: { accept: "application/json" },
        signal: manifestFetch.signal,
      })
    } catch (e) {
      manifestFetch.cleanup()
      if (opts.signal?.aborted) throw makeAbortError()
      throw e
    }
    if (!manifestRes.ok) {
      manifestFetch.cleanup()
      throw new Error(`Failed to fetch kit manifest (HTTP ${manifestRes.status}): ${manifestUrl}`)
    }
    let manifestText: string
    try {
      manifestText = (await readResponseBytesCapped(manifestRes, MAX_COORD_RESPONSE_BYTES, manifestFetch.signal)).toString(
        "utf8",
      )
    } finally {
      manifestFetch.cleanup()
    }
    try {
      manifest = JSON.parse(manifestText) as KitManifest
    } catch {
      throw new Error("Kit manifest is not valid JSON")
    }
  }
  const latestVersion = manifestVersion(manifest)
  if (!latestVersion) throw new Error("Kit manifest is missing kit_version")
  emitProgress(onProgress, { percent: 5, stage: "fetching-manifest", message: `Latest kit version ${latestVersion}` })

  // 2. Up-to-date shortcut.
  const local = await readLocalKitManifest(ws)
  if (local && manifestVersion(local) === latestVersion) {
    const latestSha = String(manifest.kit_sha256 ?? manifest.sha256 ?? "").toLowerCase()
    const localSha = String(local.kit_sha256 ?? local.sha256 ?? "").toLowerCase()
    // KIT-01 fail closed: a missing SHA on either side is never "up to date".
    // (Older manifests may carry the artifact SHA only in `artifacts[0].sha256`;
    // resolve that too so a legitimately-verified install still shortcuts.)
    const artifactShaOf = (m: { artifacts?: unknown }) =>
      (Array.isArray(m.artifacts)
        ? ((m.artifacts as Array<Record<string, unknown>>)[0]?.sha256 as string | undefined) ?? ""
        : "").toLowerCase()
    const resolvedLatestSha = latestSha || artifactShaOf(manifest)
    const resolvedLocalSha = localSha || artifactShaOf(local)
    const shaOk =
      resolvedLatestSha !== "" && resolvedLocalSha !== "" && resolvedLatestSha === resolvedLocalSha
    const hasScripts =
      (await localFileExists(join(ws, "scripts", "nwn2check.py"))) &&
      (await localFileExists(join(ws, "scripts", "nwn2lint.py")))
    if (shaOk && hasScripts) {
      emitProgress(onProgress, {
        percent: 100,
        stage: "up-to-date",
        message: `Kit ${latestVersion} is already up to date`,
      })
      return manifest
    }
  }

  // 3. Pick artifact + required SHA-256.
  const artifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts : []
  const artifactUrlOf = (a: KitArtifact) => String(a.url ?? a.download_url ?? a.path ?? a.href ?? "")
  const artifactNameOf = (a: KitArtifact) => String(a.name ?? basename(artifactUrlOf(a).split("?")[0] ?? "") ?? "")
  let artifact = artifacts.find((a) => {
    const n = artifactNameOf(a)
    return n.startsWith("aesir-kit") && n.endsWith(".tar.gz")
  })
  if (!artifact) {
    artifact = artifacts.find((a) => artifactNameOf(a).endsWith(".tar.gz") || artifactUrlOf(a).endsWith(".tar.gz"))
  }
  if (!artifact) throw new Error("Kit manifest contains no .tar.gz artifact")
  const wantSha = String(artifact.sha256 ?? manifest.kit_sha256 ?? manifest.sha256 ?? "")
    .trim()
    .toLowerCase()
  if (!wantSha) throw new Error("Kit manifest contains no SHA-256 for the kit artifact; refusing unverified download")

  // 4. Same-origin pinning.
  const downloadUrl = validateKitUrl(artifactUrlOf(artifact), baseUrl)

  // 5. Download to `.part`, verify, atomic rename.
  const downloadName = sanitizeDownloadName(artifactNameOf(artifact) || "aesir-kit.tar.gz")
  const finalName = downloadName.endsWith(".tar.gz") ? downloadName : `${downloadName}.tar.gz`
  const downloadsDir = join(ws, ".downloads")
  await mkdir(downloadsDir, { recursive: true })
  const partPath = join(downloadsDir, `${finalName}.part`)
  const tarPath = join(downloadsDir, finalName)

  emitProgress(onProgress, { percent: 5, stage: "downloading-kit", message: `Downloading kit ${latestVersion}…` })
  // KIT-02: default total timeout; signal stays armed through the streaming
  // body read below (a slow-drip body aborts instead of hanging forever).
  const downloadFetch = combineSignal(opts.signal, opts.timeoutMs ?? 10 * 60_000)
  let downloadRes: Response
  try {
    downloadRes = await fetchPinned(fetchFn, downloadUrl, baseUrl, { signal: downloadFetch.signal })
  } catch (e) {
    downloadFetch.cleanup()
    await rm(partPath, { force: true }).catch(() => undefined)
    if (opts.signal?.aborted) throw makeAbortError()
    throw e
  }
  if (!downloadRes.ok) {
    downloadFetch.cleanup()
    await rm(partPath, { force: true }).catch(() => undefined)
    throw new Error(`Kit download failed (HTTP ${downloadRes.status}): ${downloadUrl}`)
  }

  let gotSha: string
  try {
    gotSha = await streamResponseToFile(downloadRes, partPath, {
      capBytes: maxDownloadBytes,
      signal: downloadFetch.signal,
      onProgress: (downloaded, total) => {
        let percent: number
        if (total && total > 0) percent = 5 + Math.round((downloaded / total) * 70)
        else percent = 10
        emitProgress(onProgress, {
          percent: Math.min(80, Math.max(5, percent)),
          stage: "downloading-kit",
          message: `Downloading kit… ${downloaded} bytes`,
          downloadedBytes: downloaded,
          totalBytes: total ?? undefined,
        })
      },
    })
  } catch (e) {
    downloadFetch.cleanup()
    await rm(partPath, { force: true }).catch(() => undefined)
    throw e
  }
  downloadFetch.cleanup()

  await rename(partPath, tarPath)
  if (gotSha.toLowerCase() !== wantSha) {
    await rm(tarPath, { force: true }).catch(() => undefined)
    throw new Error(`Kit SHA-256 mismatch (expected ${wantSha}, got ${gotSha.toLowerCase()})`)
  }
  emitProgress(onProgress, { percent: 85, stage: "verifying-kit", message: "Kit SHA-256 verified" })

  // 6. Safe (two-pass) extraction into the workspace.
  emitProgress(onProgress, { percent: 90, stage: "extracting-kit", message: "Extracting kit…" })
  await safeExtractTarGz(tarPath, ws, {
    maxMembers: opts.maxMembers,
    maxFileBytes: opts.maxFileBytes,
    maxTotalBytes: opts.maxTotalBytes,
    signal: opts.signal,
  })
  emitProgress(onProgress, { percent: 99, stage: "extracting-kit", message: "Kit extracted" })

  // 7. Atomic local manifest write.
  const toWrite: KitManifest = { ...manifest, kit_sha256: (manifest.kit_sha256 ?? wantSha) as string }
  const manifestTmp = join(ws, `kit_manifest.json.tmp-${process.pid}-${randomUUID()}`)
  await writeFile(manifestTmp, `${JSON.stringify(toWrite, null, 2)}\n`, "utf8")
  await rename(manifestTmp, join(ws, "kit_manifest.json"))

  emitProgress(onProgress, { percent: 100, stage: "done", message: `Kit ${latestVersion} ready` })
  return toWrite
}

// ---------------------------------------------------------------------------
// §3.3 Toolchain + doctor
// ---------------------------------------------------------------------------

export function clExePath(workspace: string): string {
  return join(
    workspace,
    ".tools",
    "msvc8",
    "vc80sp1",
    "Program Files",
    "Microsoft Visual Studio 8",
    "VC",
    "bin",
    "cl.exe",
  )
}

/** First DirectX SDK header that marks the API header set as staged (`d3dx9.h` OR `d3d9.h`). */
export function dxsdkIncludePath(workspace: string): string {
  return join(workspace, ".tools", "dxsdk_apr2006", "sdk", "Include", "d3dx9.h")
}

export async function dxsdkHeaderExists(workspace: string): Promise<boolean> {
  const incDir = join(workspace, ".tools", "dxsdk_apr2006", "sdk", "Include")
  for (const name of ["d3dx9.h", "d3d9.h"]) {
    try {
      if ((await stat(join(incDir, name))).isFile()) return true
    } catch {
      /* keep looking */
    }
  }
  return false
}

function toolchainChunkHandler(
  opts: EnsureToolchainOptions,
  stage: string,
  basePercent: number,
): (chunk: string, stream: "stdout" | "stderr") => void {
  return (chunk, stream) => {
    try {
      opts.onChunk?.(chunk, stream)
    } catch {
      /* ignore */
    }
    try {
      opts.onOutput?.(chunk, stream)
    } catch {
      /* ignore */
    }
    if (stream === "stdout") {
      try {
        opts.onStdout?.(chunk)
      } catch {
        /* ignore */
      }
    }
    const message = chunk.trim()
    if (message) {
      emitProgress(opts.onProgress, { percent: basePercent, stage, message })
    }
  }
}

/**
 * Run `setup_toolchain.py` (unless `cl.exe` is already staged) and then
 * `nwn2check.py --doctor --json`. Returns the parsed doctor JSON.
 */
export async function ensureToolchain(
  workspace: string,
  pythonCmd: PythonInput,
  opts: EnsureToolchainOptions = {},
): Promise<Record<string, unknown>> {
  const ws = resolve(workspace)
  const py = normalizePythonCommand(pythonCmd)
  // Default wall ceiling is 4 h so a throttled (1 h+) Archive.org download is
  // not killed at 30 min as long as bytes keep arriving; the inactivity
  // (stall) timeout below is the real guard. Explicit caller timeouts win.
  const explicitSetupTimeout = opts.setupTimeoutMs ?? opts.timeoutMs
  const setupTimeout = explicitSetupTimeout ?? 4 * 60 * 60_000
  const inactivityTimeoutMs = opts.inactivityTimeoutMs ?? 10 * 60_000
  const doctorTimeout = opts.doctorTimeoutMs ?? opts.timeoutMs ?? 120_000
  const gameDir = opts.gameDir ?? join(ws, "game_data", "bin")

  const runDoctor = async (): Promise<Record<string, unknown>> => {
    emitProgress(opts.onProgress, { percent: 90, stage: "doctor", message: "Running doctor check…" })
    const doctorArgv = [
      ...py.argvPrefix,
      join(ws, "scripts", "nwn2check.py"),
      "--doctor",
      "--game-dir",
      gameDir,
      "--json",
    ]
    const doctor = await runCommand(doctorArgv, {
      cwd: ws,
      env: opts.env,
      signal: opts.signal,
      timeoutMs: doctorTimeout,
      onChunk: toolchainChunkHandler(opts, "doctor", 95),
    })
    try {
      return extractJson<Record<string, unknown>>(doctor.stdout)
    } catch {
      // A zero-exit doctor without JSON still completed; surface its text.
      return { ok: true, raw: doctor.stdout.trim(), verified_toolchains: [] }
    }
  }

  const doctorOk = (d: Record<string, unknown>): boolean =>
    d.ok === true && Array.isArray(d.verified_toolchains) && d.verified_toolchains.length > 0

  const runSetupScript = async (): Promise<void> => {
    emitProgress(opts.onProgress, {
      percent: 35,
      stage: "installing-toolchain",
      message: "Installing toolchain…",
    })
    const setupArgv = [...py.argvPrefix, join(ws, "scripts", "setup_toolchain.py"), "--dest", join(ws, ".tools")]
    // Line-buffer stdout so `[download] <name>: <pct>% ...` lines from
    // setup_toolchain.py become smooth 38..85% progress updates.
    let lineBuffer = ""
    const handleChunk = toolchainChunkHandler(opts, "installing-toolchain", 50)
    await runCommand(setupArgv, {
      cwd: ws,
      env: opts.env,
      signal: opts.signal,
      timeoutMs: setupTimeout,
      inactivityTimeoutMs,
      onChunk: (chunk, stream) => {
        handleChunk(chunk, stream)
        if (stream !== "stdout") return
        lineBuffer += chunk
        let nl = lineBuffer.indexOf("\n")
        while (nl >= 0) {
          const line = lineBuffer.slice(0, nl).trim()
          lineBuffer = lineBuffer.slice(nl + 1)
          const m = line.match(/^\[download\]\s+(.+?):\s+(\d+(?:\.\d+)?)%/i)
          if (m) {
            const pct = Math.min(100, Math.max(0, Number(m[2])))
            emitProgress(opts.onProgress, {
              percent: Math.round(38 + (pct / 100) * (85 - 38)),
              stage: "installing-toolchain",
              message: line,
            })
          }
          nl = lineBuffer.indexOf("\n")
        }
      },
    })
  }

  if (!opts.skipSetup) {
    let hasCl = false
    try {
      hasCl = (await stat(clExePath(ws))).isFile()
    } catch {
      hasCl = false
    }
    if (hasCl && !opts.skipDoctor) {
      // cl.exe present is not proof the toolchain verified (the DirectX SDK
      // or a hash may be missing): ALWAYS doctor-verify before skipping.
      const doctor = await runDoctor()
      if (doctorOk(doctor)) {
        emitProgress(opts.onProgress, {
          percent: 100,
          stage: "done",
          message: "Toolchain verified (cl.exe + doctor); skipping setup",
        })
        return doctor
      }
      emitProgress(opts.onProgress, {
        percent: 35,
        stage: "installing-toolchain",
        message: "Toolchain check failed; (re)installing…",
      })
      await runSetupScript()
    } else if (hasCl) {
      // Callers that explicitly skip the doctor keep the old fast path.
      emitProgress(opts.onProgress, {
        percent: 35,
        stage: "installing-toolchain",
        message: "Toolchain already installed (cl.exe present); skipping setup",
      })
    } else {
      await runSetupScript()
    }
  }

  if (opts.skipDoctor) {
    emitProgress(opts.onProgress, { percent: 100, stage: "done", message: "Toolchain ready (doctor skipped)" })
    return { ok: true, skipped_doctor: true }
  }

  const doctor = await runDoctor()
  if (!doctorOk(doctor)) {
    const problems = Array.isArray(doctor.problems)
      ? (doctor.problems as unknown[]).map((p) => String(p)).join("; ")
      : typeof doctor.message === "string"
        ? doctor.message
        : "doctor reported the toolchain as not ready"
    throw new Error(
      `Toolchain doctor check failed (ok=${String(doctor.ok)}, verified_toolchains=${JSON.stringify(doctor.verified_toolchains ?? [])}): ${problems}`,
    )
  }
  emitProgress(opts.onProgress, { percent: 100, stage: "done", message: "Doctor check complete" })
  return doctor
}

// ---------------------------------------------------------------------------
// §3.4 Capability attestation
// ---------------------------------------------------------------------------

/**
 * Run `nwn2check.py --report-caps`, returning the parsed JSON caps.
 */
export async function runReportCaps(
  workspace: string,
  pythonCmd: PythonInput,
  optsInput: RunReportCapsOptions | string = {},
): Promise<Record<string, unknown>> {
  const ws = resolve(workspace)
  const py = normalizePythonCommand(pythonCmd)
  const opts: RunReportCapsOptions = typeof optsInput === "string" ? { agentId: optsInput } : (optsInput ?? {})

  const agentId = String(
    opts.agentId ?? opts.agent_id ?? opts.identity?.agentId ?? opts.identity?.agent_id ?? opts.id ?? "",
  ).trim()
  if (!agentId) {
    throw new Error("runReportCaps requires an agent-id (opts.agentId)")
  }

  let kitVersion = String(
    opts.kitVersion ??
      opts.kit_version ??
      opts.version ??
      opts.manifest?.kit_version ??
      opts.manifest?.kitVersion ??
      opts.kitManifest?.kit_version ??
      opts.kitManifest?.kitVersion ??
      "",
  ).trim()
  if (!kitVersion) {
    const local = await readLocalKitManifest(ws)
    if (local) kitVersion = manifestVersion(local)
  }

  const gameDir = opts.gameDir ?? opts.game_dir ?? join(ws, "game_data", "bin")
  const argv = [
    ...py.argvPrefix,
    join(ws, "scripts", "nwn2check.py"),
    "--report-caps",
    "--agent-id",
    agentId,
    ...(kitVersion ? ["--kit-version", kitVersion] : []),
    "--game-dir",
    gameDir,
  ]

  emitProgress(opts.onProgress, { percent: 50, stage: "report-caps", message: "Reporting capabilities…" })
  const result = await runCommand(argv, {
    cwd: ws,
    env: opts.env,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? 120_000,
    onChunk: (chunk, stream) => {
      try {
        opts.onChunk?.(chunk, stream)
      } catch {
        /* ignore */
      }
    },
  })
  const caps = extractJson<Record<string, unknown>>(result.stdout)
  emitProgress(opts.onProgress, { percent: 100, stage: "done", message: "Capabilities reported" })
  return caps
}

// ---------------------------------------------------------------------------
// §3.5 Manual toolchain-installer import (Issue 2): pinned downloads
// ---------------------------------------------------------------------------

/** Pinned toolchain installer metadata (must match `scripts/setup_toolchain.py` `FILES`). */
export const TOOLCHAIN_INSTALLERS = [
  {
    name: "VC.iso",
    url: "https://download.microsoft.com/download/A/9/1/A91D6B2B-A798-47DF-9C7E-A97854B7DD18/VC.iso",
    hash_algo: "sha256",
    hash: "5ae700d0285d94ec6df23828c7dc9f5634cd250363bed72e486916af22ff9545",
  },
  {
    name: "VS80sp1-KB926748-X86-INTL.exe",
    url: "https://archive.org/download/vs80sp1-all-langs/SP1/ForExpress/vs80sp1-VC-kb926748-x86-intl_8b9a0172efad64774aa122f29e093ad2043b308d.exe",
    hash_algo: "sha1",
    hash: "8b9a0172efad64774aa122f29e093ad2043b308d",
  },
  {
    name: "dxsdk_apr2006.exe",
    url: "https://archive.org/download/dxsdk_apr2006/dxsdk_apr2006.exe",
    hash_algo: "sha1",
    hash: "67b6a521ad5f4ac1a96a406243c67f877f337bf8",
  },
] as const

export type ToolchainInstallerName = (typeof TOOLCHAIN_INSTALLERS)[number]["name"]

export interface ToolchainInstallerStatus {
  name: string
  url: string
  hash_algo: string
  hash: string
  ready: boolean
  bytes: number
  part_bytes: number
  path?: string
  error?: string
}

function toolchainDownloadsDir(workspace: string): string {
  return join(resolve(workspace), ".tools", "downloads")
}

async function hashFileStream(path: string, algo: string): Promise<string> {
  const hash = createHash(algo)
  const stream = createReadStream(path)
  for await (const chunk of stream) {
    hash.update(chunk as Buffer)
  }
  return hash.digest("hex")
}

/** In-memory cache: `(path,size,mtimeMs)` -> verified hash result, so status polls stay O(1). */
const verifiedHashCache = new Map<string, { size: number; mtimeMs: number; ok: boolean }>()

async function isInstallerReady(path: string, algo: string, expectedHash: string): Promise<boolean> {
  let st
  try {
    st = await stat(path)
  } catch {
    return false
  }
  if (!st.isFile() || st.size <= 0) return false
  const key = `${resolve(path)}:${algo}:${expectedHash}`
  const cached = verifiedHashCache.get(key)
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return cached.ok
  let ok = false
  try {
    ok = (await hashFileStream(path, algo)).toLowerCase() === expectedHash.toLowerCase()
  } catch {
    ok = false
  }
  verifiedHashCache.set(key, { size: st.size, mtimeMs: st.mtimeMs, ok })
  return ok
}

async function statSize(path: string): Promise<number> {
  try {
    const st = await stat(path)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

/**
 * Report `.tools/downloads/` state for the manual-import UI. `ready` means the
 * hash-verified file is present; `part_bytes` is an O(1) stat of `<name>.part`.
 */
export async function getToolchainDownloadsStatus(
  workspace: string,
): Promise<{ downloads_dir: string; installers: ToolchainInstallerStatus[] }> {
  const downloadsDir = toolchainDownloadsDir(workspace)
  const installers: ToolchainInstallerStatus[] = []
  for (const spec of TOOLCHAIN_INSTALLERS) {
    const finalPath = join(downloadsDir, spec.name)
    const partPath = `${finalPath}.part`
    const [ready, bytes, partBytes] = await Promise.all([
      isInstallerReady(finalPath, spec.hash_algo, spec.hash),
      statSize(finalPath),
      statSize(partPath),
    ])
    installers.push({
      name: spec.name,
      url: spec.url,
      hash_algo: spec.hash_algo,
      hash: spec.hash,
      ready,
      bytes,
      part_bytes: partBytes,
      ...(ready ? { path: finalPath } : {}),
    })
  }
  return { downloads_dir: downloadsDir, installers }
}

export type ImportToolchainInstallerInput =
  | { path: string; filename?: string }
  | { filename: string; offset: number; total: number; chunk: Uint8Array; finish?: boolean }

function assertSafeInstallerFilename(filename: string): void {
  if (
    !filename ||
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0") ||
    basename(filename) !== filename
  ) {
    throw new Error(`Invalid toolchain installer filename: ${filename}`)
  }
}

function toolchainSpecForFilename(filename: string): (typeof TOOLCHAIN_INSTALLERS)[number] {
  const spec = TOOLCHAIN_INSTALLERS.find((s) => s.name === filename)
  if (!spec) {
    throw new Error(
      `Unknown toolchain installer filename: ${filename} (expected one of ${TOOLCHAIN_INSTALLERS.map((s) => s.name).join(", ")})`,
    )
  }
  return spec
}

async function verifyAndPromotePart(
  partPath: string,
  finalPath: string,
  spec: (typeof TOOLCHAIN_INSTALLERS)[number],
): Promise<{ name: string; path: string; bytes: number; ready: boolean }> {
  const actual = (await hashFileStream(partPath, spec.hash_algo)).toLowerCase()
  if (actual !== spec.hash.toLowerCase()) {
    await rm(partPath, { force: true }).catch(() => undefined)
    throw new Error(`${spec.hash_algo}_mismatch: ${spec.name} expected ${spec.hash}, got ${actual}`)
  }
  const st = await stat(partPath)
  await rename(partPath, finalPath)
  verifiedHashCache.set(`${resolve(finalPath)}:${spec.hash_algo}:${spec.hash}`, {
    size: st.size,
    mtimeMs: st.mtimeMs,
    ok: true,
  })
  return { name: spec.name, path: finalPath, bytes: st.size, ready: true }
}

/**
 * Import a toolchain installer into `.tools/downloads/`:
 * - local-file form `{ path, filename? }`: validates the basename against the
 *   allowlist, verifies the hash, stages via `.part` + atomic rename;
 * - chunked form `{ filename, offset, total, chunk, finish? }`: writes at
 *   `offset` into `<name>.part` (offset 0 truncates), promotes on finish.
 * Throws `sha1_mismatch`/`sha256_mismatch` (and removes `.part`) on bad hash.
 */
export async function importToolchainInstaller(
  workspace: string,
  input: ImportToolchainInstallerInput,
): Promise<{ name: string; path: string; bytes: number; ready: boolean }> {
  const downloadsDir = toolchainDownloadsDir(workspace)
  await mkdir(downloadsDir, { recursive: true })

  if ("path" in input && typeof input.path === "string") {
    const srcPath = resolve(input.path)
    let st
    try {
      st = await stat(srcPath)
    } catch {
      throw new Error(`Toolchain installer source file not found: ${input.path}`)
    }
    if (!st.isFile()) throw new Error(`Toolchain installer source is not a file: ${input.path}`)
    const wantName = input.filename ?? basename(srcPath)
    assertSafeInstallerFilename(wantName)
    const spec = toolchainSpecForFilename(wantName)
    const partPath = join(downloadsDir, `${spec.name}.part`)
    await copyFile(srcPath, partPath)
    return verifyAndPromotePart(partPath, join(downloadsDir, spec.name), spec)
  }

  const chunked = input as { filename: string; offset: number; total: number; chunk: Uint8Array; finish?: boolean }
  const filename = chunked.filename
  assertSafeInstallerFilename(filename)
  const spec = toolchainSpecForFilename(filename)
  const offset = chunked.offset
  const total = chunked.total
  if (!Number.isFinite(offset) || offset < 0) throw new Error(`Invalid chunk offset: ${offset}`)
  if (!Number.isFinite(total) || total <= 0) throw new Error(`Invalid chunk total: ${total}`)
  if (offset > total) throw new Error(`Invalid chunk offset ${offset} exceeds total ${total}`)
  const chunk = chunked.chunk ?? new Uint8Array(0)
  const partPath = join(downloadsDir, `${spec.name}.part`)
  const finalPath = join(downloadsDir, spec.name)
  const handle = await open(partPath, offset === 0 ? "w" : "r+").catch(async () => {
    if (offset === 0) throw new Error(`Cannot create ${partPath}`)
    return open(partPath, "w")
  })
  try {
    if (offset > 0) {
      const st = await handle.stat()
      if (st.size < offset) {
        throw new Error(`Chunk offset ${offset} beyond partial file size ${st.size} for ${spec.name}`)
      }
    }
    await handle.write(chunk, 0, chunk.length, offset)
  } finally {
    await handle.close()
  }
  const received = await statSize(partPath)
  const isFinish = chunked.finish === true || offset + chunk.length >= total
  if (!isFinish) {
    return { name: spec.name, path: partPath, bytes: received, ready: false }
  }
  if (received !== total) {
    throw new Error(`Incomplete toolchain installer upload for ${spec.name}: received ${received} of ${total} bytes`)
  }
  return verifyAndPromotePart(partPath, finalPath, spec)
}
