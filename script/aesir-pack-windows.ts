#!/usr/bin/env bun
// Stage dist/AesirContributor/ (Windows x64 contributor bundle) and zip it.
//
// Prerequisites (already built by the caller / CI):
//   - packages/cli/dist/cli-windows-x64/bin/opencode.exe
//       (cd packages/cli && OPENCODE_TARGET=windows-x64 bun run build)
//   - aesir-launcher/target/x86_64-pc-windows-msvc/release/AesirContributor.exe
//     (or aesir-launcher/target/release/AesirContributor.exe for a host build)
//       (cargo build --locked --release --target x86_64-pc-windows-msvc \
//          --manifest-path aesir-launcher/Cargo.toml)
//
// Python: pinned to 3.12.10 embeddable AMD64 zip (last 3.12.x python.org
// publishes an embed zip for; SHA-256 pinned below, spec §3.4). The zip
// ships _sqlite3.pyd + sqlite3.dll + python312.zip holding the full stdlib,
// so `import site` stays commented unless the smoke import fails (then it is
// uncommented and retried once). Clean Windows proof for sqlite3:
//   python/python.exe -I -c "import sqlite3; print(sqlite3.sqlite_version)"
//
// Usage:
//   bun run script/aesir-pack-windows.ts [--dry-run] [--skip-smoke]
//       [--skip-download] [--enable-site] [--tools-dir DIR] [--version VER]

import { createHash, randomBytes } from "node:crypto"
import { createReadStream } from "node:fs"
import { copyFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"

const PYTHON_VERSION = "3.12.10"
const PYTHON_SHA256 = "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"
const PYTHON_URL = `https://www.python.org/ftp/python/${PYTHON_VERSION}/python-${PYTHON_VERSION}-embed-amd64.zip`

const rootDir = path.resolve(import.meta.dirname, "..")
const distDir = path.join(rootDir, "dist")
const stageDir = path.join(distDir, "AesirContributor")
const zipPath = path.join(distDir, "AesirContributor-win64.zip")
const shaPath = `${zipPath}.sha256`
const cacheDir = path.join(distDir, ".cache")
const cacheZip = path.join(cacheDir, `python-${PYTHON_VERSION}-embed-amd64.zip`)
// Contributors extract wherever they like (e.g. C:\Users\John Doe\Desktop\...),
// so the bundle is also smoke-tested from a copy whose path contains spaces.
const spacedDir = path.join(distDir, ".smoke", "John Doe", "Aesir Contributor")

const launcherCandidates = [
  "aesir-launcher/target/x86_64-pc-windows-msvc/release/AesirContributor.exe",
  "aesir-launcher/target/release/AesirContributor.exe",
]
const opencodeSrc = "packages/cli/dist/cli-windows-x64/bin/opencode.exe"
const uiFiles = ["index.html", "styles.css", "app.js", "graph.js"]
const assetFiles = ["known_binaries.json", "AesirContributor.ico"]

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const opt = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined
}
const dryRun = flag("--dry-run")
const skipSmoke = flag("--skip-smoke")
const skipDownload = flag("--skip-download")
const toolsDir = opt("--tools-dir")

function log(msg: string) {
  console.log(msg)
}
function fail(msg: string): never {
  console.error(`error: ${msg}`)
  process.exit(1)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const abs = (rel: string) => path.join(rootDir, rel)

async function exists(p: string) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function sha256File(p: string) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(p)) hash.update(chunk as Buffer)
  return hash.digest("hex")
}

function gitSha() {
  const r = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: rootDir })
  if (r.exitCode !== 0) return "unknown"
  return new TextDecoder().decode(r.stdout).trim() || "unknown"
}

async function resolveVersionAsync() {
  const direct = opt("--version") ?? process.env["AESIR_VERSION"] ?? process.env["OPENCODE_VERSION"]
  if (direct) return direct
  try {
    const pkg = JSON.parse(await readFile(abs("package.json"), "utf8")) as { version?: string }
    return pkg.version ?? "0.0.0-dev"
  } catch {
    return "0.0.0-dev"
  }
}

async function firstExisting(candidates: string[]) {
  for (const c of candidates) if (await exists(abs(c))) return c
  return undefined
}

// ---------------------------------------------------------------------------
// Python embeddable download / extract / _pth
// ---------------------------------------------------------------------------

async function downloadPython() {
  await mkdir(cacheDir, { recursive: true })
  if (await exists(cacheZip)) {
    const have = await sha256File(cacheZip)
    if (have === PYTHON_SHA256) {
      log(`python: using cached ${path.basename(cacheZip)} (sha256 verified)`)
      return
    }
    if (skipDownload) fail(`cached python zip sha256 mismatch and --skip-download set: ${cacheZip}`)
    log("python: cached zip sha256 mismatch, re-downloading")
  } else if (skipDownload) {
    fail(`--skip-download set but no cached zip at ${cacheZip}; run once without the flag`)
  }
  log(`python: downloading ${PYTHON_URL}`)
  const res = await fetch(PYTHON_URL)
  if (!res.ok || !res.body) fail(`python download failed: HTTP ${res.status} ${PYTHON_URL}`)
  // Stream to disk (Bun.write(Response) can hang if GC'd mid-download, oven#40278).
  const hash = createHash("sha256")
  const sink = Bun.file(cacheZip).writer()
  for await (const chunk of res.body) {
    hash.update(chunk)
    await sink.write(chunk)
  }
  await sink.end()
  const got = hash.digest("hex")
  if (got !== PYTHON_SHA256) {
    await rm(cacheZip, { force: true })
    fail(`python zip sha256 mismatch: got ${got}, pinned ${PYTHON_SHA256}`)
  }
  log(`python: sha256 verified (${got})`)
}

function powershell(script: string, env: Record<string, string>) {
  return Bun.spawnSync(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
    env: { ...process.env, ...env },
  })
}

async function extractPython(pythonDir: string) {
  await mkdir(pythonDir, { recursive: true })
  const ps = powershell(
    "$ErrorActionPreference='Stop'; Expand-Archive -Path $env:AESIR_PYZIP -DestinationPath $env:AESIR_PYDIR -Force",
    { AESIR_PYZIP: cacheZip, AESIR_PYDIR: pythonDir },
  )
  if (ps.exitCode === 0) return
  log("python: Expand-Archive failed, falling back to tar.exe")
  const tar = Bun.spawnSync(["tar", "-xf", cacheZip, "-C", pythonDir])
  if (tar.exitCode !== 0) fail(`python extract failed (powershell ${ps.exitCode}, tar ${tar.exitCode})`)
}

async function patchPth(pythonDir: string, enableSite: boolean, hasTools: boolean) {
  const pth = path.join(pythonDir, "python312._pth")
  const original = await readFile(pth, "utf8")
  if (!original.includes("python312.zip")) fail(`unexpected python312._pth (no python312.zip line): ${pth}`)
  const lines = ["python312.zip", "."]
  if (hasTools) lines.push("..\\tools")
  lines.push("..\\aesir-assets", "", "# Uncomment to run site.main() automatically")
  lines.push(enableSite ? "import site" : "#import site")
  await writeFile(pth, lines.join("\r\n") + "\r\n", "utf8")
  log(`python: wrote python312._pth (site ${enableSite ? "enabled" : "commented out"})`)
}

// ---------------------------------------------------------------------------
// Windows smoke tests
// ---------------------------------------------------------------------------

const PY_SMOKE =
  "import sqlite3, ssl, urllib.request, ctypes, zipfile, tarfile, hashlib, json, subprocess; print('PY_OK')"
const PY_SMOKE_EXTENDED =
  "import argparse, bisect, collections, concurrent.futures, ctypes, gzip, hashlib, importlib, json, os, platform, queue, re, shlex, shutil, socket, socketserver, sqlite3, struct, subprocess, sys, tempfile, threading, time, types, urllib.request, zipfile, tarfile, zlib, bz2, lzma, pathlib, ssl; print('PY_OK_EXTENDED'); print(sqlite3.sqlite_version)"

function runPy(pyExe: string, code: string) {
  const r = Bun.spawnSync([pyExe, "-I", "-c", code])
  const out = new TextDecoder().decode(r.stdout).trim()
  const err = new TextDecoder().decode(r.stderr).trim()
  if (r.exitCode !== 0) throw new Error(`python smoke exited ${r.exitCode}: ${err || out}`)
  return out
}

function smokePython(pyExe: string) {
  const out = runPy(pyExe, PY_SMOKE)
  if (!out.includes("PY_OK")) throw new Error(`python smoke did not print PY_OK (got: ${out})`)
  log(`smoke: python imports PY_OK`)
  const ext = runPy(pyExe, PY_SMOKE_EXTENDED)
  if (!ext.includes("PY_OK_EXTENDED")) throw new Error(`extended python smoke failed (got: ${ext})`)
  log(`smoke: extended stdlib audit PY_OK_EXTENDED (sqlite ${ext.split("\n").pop()})`)
}

function smokeVersion(opencodeExe: string) {
  const r = Bun.spawnSync([opencodeExe, "--version"])
  const out = new TextDecoder().decode(r.stdout).trim()
  if (r.exitCode !== 0) fail(`smoke: opencode.exe --version exited ${r.exitCode}`)
  if (!out.includes(" v")) fail(`smoke: unexpected --version output: ${out}`)
  log(`smoke: opencode.exe --version -> ${out}`)
}

async function smokeServer(opencodeExe: string, cwd: string) {
  const password = randomBytes(32).toString("hex")
  const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const proc = Bun.spawn([opencodeExe, "aesir", "--port", "0"], {
    cwd,
    env: {
      ...process.env,
      AESIR_LAUNCHER_TOKEN: password,
      OPENCODE_PASSWORD: password,
      OPENCODE_CLIENT: "AesirContributor",
      AESIR_LAUNCHER: "1",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  let errTail = ""
  void (async () => {
    const reader = proc.stderr.getReader()
    const dec = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) errTail = (errTail + dec.decode(value)).slice(-8192)
    }
  })()
  try {
    // Wait for the AESIR_READY line (30s: first-run AV scans a ~200MB exe).
    let origin: string | undefined
    let buf = ""
    const deadline = Date.now() + 30_000
    const reader = proc.stdout.getReader()
    const dec = new TextDecoder()
    while (!origin && Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        sleep(Math.max(0, deadline - Date.now())).then(() => null),
      ])
      if (next === null) break
      if (next.done) break
      buf += dec.decode(next.value)
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ""
      for (const line of lines) {
        const m = line.match(/AESIR_READY\s+(https?:\/\/127\.0\.0\.1:\d+)|((?:https?:\/\/)(?:127\.0\.0\.1|localhost):\d+)/)
        if (m) {
          origin = (m[1] ?? m[2]).replace(/\/$/, "")
          break
        }
      }
    }
    if (!origin) throw new Error(`no AESIR_READY line within 30s. stderr tail:\n${errTail}`)
    log(`smoke: AESIR_READY ${origin}`)

    let healthy = false
    let last = ""
    for (let i = 0; i < 60 && !healthy; i++) {
      try {
        const r = await fetch(`${origin}/aesir/health`, {
          headers: { Authorization: basic },
          signal: AbortSignal.timeout(5000),
        })
        if (r.ok) healthy = true
        else last = `HTTP ${r.status}`
      } catch (e) {
        last = String(e)
      }
      if (!healthy) await sleep(500)
    }
    if (!healthy) throw new Error(`GET /aesir/health never returned 200 (${last})`)
    log("smoke: GET /aesir/health 200")

    const shut = await fetch(`${origin}/aesir/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${password}`, Connection: "close" },
      signal: AbortSignal.timeout(6000),
    })
    if (shut.status < 200 || shut.status >= 300) throw new Error(`POST /aesir/shutdown returned HTTP ${shut.status}`)
    log(`smoke: POST /aesir/shutdown HTTP ${shut.status}`)
    try {
      proc.stdin.end()
    } catch {}

    const exit = await Promise.race([proc.exited, sleep(6000).then(() => null)])
    if (exit === null) throw new Error("server did not exit within 6s of POST /aesir/shutdown")
    log(`smoke: server exited cleanly (code ${exit})`)
  } catch (e) {
    try {
      proc.kill()
    } catch {}
    throw new Error(`${e instanceof Error ? e.message : String(e)}\nstderr tail:\n${errTail}`)
  }
}

// Re-run the Python and server smokes from a copy of the bundle under a path
// with spaces: catches any argv/cwd/_pth handling that only works spaceless.
// This does not cover the AI shell tool's PowerShell command strings.
async function smokeSpacedPath() {
  await rm(path.join(distDir, ".smoke"), { recursive: true, force: true })
  await cp(stageDir, spacedDir, { recursive: true })
  log(`smoke: spaced-path copy at ${spacedDir}`)
  smokePython(path.join(spacedDir, "python", "python.exe"))
  await smokeServer(path.join(spacedDir, "opencode.exe"), spacedDir)
  await rm(path.join(distDir, ".smoke"), { recursive: true, force: true })
  log("smoke: spaced install path OK")
}

// ---------------------------------------------------------------------------
// Zip
// ---------------------------------------------------------------------------

async function makeZip() {
  await rm(zipPath, { force: true })
  const ps = powershell(
    "$ErrorActionPreference='Stop'; Compress-Archive -Path (Join-Path $env:AESIR_STAGE '*') -DestinationPath $env:AESIR_ZIP -Force",
    { AESIR_STAGE: stageDir, AESIR_ZIP: zipPath },
  )
  if (ps.exitCode !== 0) {
    log("zip: Compress-Archive failed, falling back to tar.exe")
    const tar = Bun.spawnSync(["tar", "-a", "-cf", zipPath, "-C", stageDir, "."])
    if (tar.exitCode !== 0) fail(`zip failed (powershell ${ps.exitCode}, tar ${tar.exitCode})`)
  }
  const hash = await sha256File(zipPath)
  await writeFile(shaPath, `${hash}  AesirContributor-win64.zip\n`, "utf8")
  const size = (await stat(zipPath)).size
  log(`zip: ${zipPath} (${size} bytes) sha256=${hash}`)
  log(`zip: ${shaPath}`)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function preflight() {
  const missing: string[] = []
  const launcher = await firstExisting(launcherCandidates)
  if (!launcher)
    missing.push(`AesirContributor.exe (looked in: ${launcherCandidates.join(", ")})`)
  if (!(await exists(abs(opencodeSrc)))) missing.push(`opencode.exe (${opencodeSrc})`)
  for (const f of uiFiles) if (!(await exists(abs(`packages/aesir-ui/${f}`)))) missing.push(`aesir-ui/${f}`)
  for (const f of assetFiles) if (!(await exists(abs(`aesir-assets/${f}`)))) missing.push(`aesir-assets/${f}`)
  if (toolsDir && !(await exists(abs(toolsDir)))) missing.push(`--tools-dir ${toolsDir}`)
  return { missing, launcher }
}

async function main() {
  if (flag("--help") || flag("-h")) {
    log(
      [
        "Usage: bun run script/aesir-pack-windows.ts [options]",
        "  --dry-run        print the staging/smoke plan only (safe on Linux, no writes)",
        "  --skip-smoke     stage + zip without running Windows smoke tests (dev only)",
        "  --skip-download  reuse the cached python embed zip in dist/.cache (hash still verified)",
        "  --enable-site    uncomment `import site` in python312._pth (default: auto-retry if smoke fails)",
        "  --tools-dir DIR  also stage top-level *.py from DIR into dist/.../tools/",
        "  --version VER    version stamped into BUILD_ID.txt (default: env or root package.json)",
      ].join("\n"),
    )
    return
  }

  const version = await resolveVersionAsync()
  const { missing, launcher } = await preflight()
  const pythonDir = path.join(stageDir, "python")

  if (dryRun) {
    log(`aesir-pack-windows --dry-run (platform=${process.platform}, version=${version})`)
    log(`  launcher : ${launcher ?? `MISSING (tried ${launcherCandidates.join(", ")})`}`)
    log(`  opencode : ${opencodeSrc}`)
    for (const f of uiFiles) log(`  aesir-ui/${f} <- packages/aesir-ui/${f}`)
    for (const f of assetFiles) log(`  aesir-assets/${f} <- aesir-assets/${f}`)
    log(`  tools    : ${toolsDir ? `${toolsDir}/*.py -> tools/` : "(none; pass --tools-dir DIR to stage Python tools)"}`)
    log(`  python   : ${PYTHON_URL} (pinned sha256 ${PYTHON_SHA256}) -> python/`)
    log(`  _pth     : python312.zip, ., ..\\aesir-assets${toolsDir ? ", ..\\tools" : ""}, import site ${flag("--enable-site") ? "enabled" : "commented (auto-retry if smoke fails)"}`)
    log(`  BUILD_ID : git=${gitSha()} version=${version} timestamp=${new Date().toISOString()}`)
    log(`  smokes   : opencode.exe --version; python -I imports (PY_OK + extended audit);`)
    log(`             opencode.exe aesir --port 0 -> AESIR_READY + GET /aesir/health + POST /aesir/shutdown;`)
    log(`             python + server smokes again from a spaced-path copy (${spacedDir})`)
    log(`  outputs  : ${zipPath} + ${shaPath}`)
    if (missing.length) log(`  MISSING inputs (${missing.length}): ${missing.join("; ")}`)
    else log("  all local inputs present")
    log("dry-run: no files written")
    return
  }

  if (process.platform !== "win32")
    fail("Windows host required for a real pack (use --dry-run on Linux/macOS)")
  if (missing.length) {
    fail(
      `missing inputs:\n  - ${missing.join("\n  - ")}\n` +
        `build them first:\n  bun install --frozen-lockfile\n` +
        `  cd packages/cli && OPENCODE_TARGET=windows-x64 bun run build\n` +
        `  cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path aesir-launcher/Cargo.toml`,
    )
  }
  if (!launcher) fail("launcher exe vanished during preflight")

  await rm(stageDir, { recursive: true, force: true })
  for (const d of ["", "aesir-ui", "aesir-assets", "python"]) await mkdir(path.join(stageDir, d), { recursive: true })

  await copyFile(abs(launcher), path.join(stageDir, "AesirContributor.exe"))
  await copyFile(abs(opencodeSrc), path.join(stageDir, "opencode.exe"))
  for (const f of uiFiles) await copyFile(abs(`packages/aesir-ui/${f}`), path.join(stageDir, "aesir-ui", f))
  for (const f of assetFiles) await copyFile(abs(`aesir-assets/${f}`), path.join(stageDir, "aesir-assets", f))

  let hasTools = false
  if (toolsDir) {
    const src = abs(toolsDir)
    const pys = (await readdir(src)).filter((f) => f.endsWith(".py"))
    if (!pys.length) fail(`--tools-dir ${toolsDir} contains no *.py files`)
    await mkdir(path.join(stageDir, "tools"), { recursive: true })
    for (const f of pys) await copyFile(path.join(src, f), path.join(stageDir, "tools", f))
    hasTools = true
    log(`tools: staged ${pys.length} .py file(s) from ${toolsDir}`)
  } else {
    log("tools: none staged (pass --tools-dir DIR; tool sources live outside this repo)")
  }

  await writeFile(
    path.join(stageDir, "BUILD_ID.txt"),
    [
      `AesirContributor ${version}`,
      `git: ${gitSha()}`,
      `built: ${new Date().toISOString()}`,
      `python: ${PYTHON_VERSION} embed-amd64 sha256=${PYTHON_SHA256}`,
      "opencode: windows-x64 single build",
      "",
    ].join("\n"),
    "utf8",
  )

  await downloadPython()
  await extractPython(pythonDir)
  await patchPth(pythonDir, flag("--enable-site"), hasTools)
  for (const f of ["python.exe", "python312.zip", "_sqlite3.pyd", "sqlite3.dll"]) {
    if (!(await exists(path.join(pythonDir, f))))
      fail(`python extract missing ${f} (embed pin changed contents? see spec 3.4)`)
  }

  if (skipSmoke) {
    log("warning: --skip-smoke set, Windows smoke tests SKIPPED")
  } else {
    smokeVersion(path.join(stageDir, "opencode.exe"))
    const pyExe = path.join(pythonDir, "python.exe")
    try {
      smokePython(pyExe)
    } catch (e) {
      if (flag("--enable-site")) throw e
      log(
        `python smoke failed (${e instanceof Error ? e.message.split("\n")[0] : e}); uncommenting import site and retrying`,
      )
      await patchPth(pythonDir, true, hasTools)
      smokePython(pyExe)
    }
    await smokeServer(path.join(stageDir, "opencode.exe"), stageDir)
    await smokeSpacedPath()
  }

  await makeZip()
  log(`done: ${zipPath}`)
}

await main()
