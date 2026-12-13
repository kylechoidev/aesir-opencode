#!/usr/bin/env bun
// Stage dist/aesir-colab-linux-x64/ (headless Linux x64 bundle for Google Colab / Ubuntu VMs)
// and optionally emit a .tar.gz + .sha256 archive.
//
// No Windows launcher, no WebView/UI assets, no embeddable Python (Linux/Colab
// ships Python 3.10+ on PATH). Just the standalone compiled `opencode` Linux
// x64 binary, `aesir-assets/known_binaries.json`, and `BUILD_ID.txt`.
//
// Usage:
//   bun run script/aesir-pack-linux.ts [--build] [--no-build] [--dry-run]
//       [--skip-smoke] [--tar] [--baseline] [--outdir DIR] [--version VER]

import { createHash, randomBytes } from "node:crypto"
import { createReadStream } from "node:fs"
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const rootDir = path.resolve(import.meta.dirname, "..")
const distDir = path.join(rootDir, "dist")

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const opt = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined
}

const dryRun = flag("--dry-run")
const forceBuild = flag("--build")
const noBuild = flag("--no-build")
const skipSmoke = flag("--skip-smoke")
const makeTar = flag("--tar")
const baseline = flag("--baseline")

const target = baseline ? "linux-x64-baseline" : "linux-x64"
const cliDistName = baseline ? "cli-linux-x64-baseline" : "cli-linux-x64"
const opencodeSrc = path.join("packages", "cli", "dist", cliDistName, "bin", "opencode")
const stageDir = path.resolve(rootDir, opt("--outdir") ?? path.join("dist", "aesir-colab-linux-x64"))
const tarPath = `${stageDir}.tar.gz`
const shaPath = `${tarPath}.sha256`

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

async function assertNoSymlinks(dir: string): Promise<void> {
  const symlinks: string[] = []
  async function walk(cur: string): Promise<void> {
    const st = await lstat(cur)
    if (st.isSymbolicLink()) {
      symlinks.push(cur)
      return
    }
    if (!st.isDirectory()) return
    const entries = await readdir(cur, { withFileTypes: true })
    for (const ent of entries) {
      const child = path.join(cur, ent.name)
      const cst = await lstat(child)
      if (cst.isSymbolicLink()) {
        symlinks.push(child)
      } else if (cst.isDirectory()) {
        await walk(child)
      }
    }
  }
  await walk(dir)
  if (symlinks.length > 0) {
    fail(
      `NO-SYMLINKS invariant violated in ${dir}: found ${symlinks.length} symlink(s): ${symlinks.slice(0, 10).join(", ")}`,
    )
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

function buildLinuxCli() {
  log(`build: compiling standalone opencode binary (OPENCODE_TARGET=${target}, --skip-install --skip-web-ui)`)
  const r = Bun.spawnSync(["bun", "run", "script/build.ts", "--skip-install", "--skip-web-ui"], {
    cwd: abs("packages/cli"),
    env: {
      ...process.env,
      OPENCODE_TARGET: target,
    },
    stdout: "inherit",
    stderr: "inherit",
  })
  if (r.exitCode !== 0) {
    fail(`packages/cli build failed with exit code ${r.exitCode}`)
  }
}

function smokeVersion(opencodeBin: string) {
  const r = Bun.spawnSync([opencodeBin, "--version"])
  const out = new TextDecoder().decode(r.stdout).trim()
  const err = new TextDecoder().decode(r.stderr).trim()
  if (r.exitCode !== 0) fail(`smoke: opencode --version exited ${r.exitCode}: ${err || out}`)
  if (!out) fail("smoke: opencode --version printed empty output")
  log(`smoke: opencode --version -> ${out}`)
}

async function smokeHeadlessServer(opencodeBin: string) {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "aesir-linux-smoke-"))
  const dataDir = path.join(tmpRoot, "data")
  const configDir = path.join(tmpRoot, "opencode-config")
  await mkdir(dataDir, { recursive: true })
  await mkdir(configDir, { recursive: true })

  const token = randomBytes(32).toString("hex")
  const authHeader = `Bearer ${token}`
  // Headless smoke: stdin is ignored (/dev/null) — verifies the server stays up
  // without a desktop launcher stdin pipe until POST /aesir/shutdown.
  const proc = Bun.spawn([opencodeBin, "aesir", "--port", "0"], {
    cwd: path.dirname(opencodeBin),
    env: {
      ...process.env,
      AESIR_DATA_DIR: dataDir,
      OPENCODE_CONFIG_DIR: configDir,
      AESIR_LAUNCHER_TOKEN: token,
      OPENCODE_PASSWORD: token,
      AESIR_MAX_WORKERS: "32",
      AESIR_INSTANCE_ID: "colab-smoke1",
      AESIR_CONTINUOUS: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
    },
    stdin: "ignore",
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
      if (next === null || next.done) break
      buf += dec.decode(next.value)
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ""
      for (const line of lines) {
        const m = line.match(/AESIR_READY\s+(https?:\/\/127\.0\.0\.1:\d+)/)
        if (m) {
          origin = m[1]!.replace(/\/$/, "")
          break
        }
      }
    }
    if (!origin) throw new Error(`no AESIR_READY line within 30s. stderr tail:\n${errTail}`)
    log(`smoke: AESIR_READY ${origin}`)

    const health = await fetch(`${origin}/aesir/health`, { signal: AbortSignal.timeout(5000) })
    if (!health.ok) throw new Error(`GET /aesir/health returned HTTP ${health.status}`)
    log(`smoke: GET /aesir/health 200`)

    const status = await fetch(`${origin}/aesir/status`, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(5000),
    })
    if (!status.ok) throw new Error(`GET /aesir/status returned HTTP ${status.status}`)
    const statusBody = (await status.json()) as Record<string, unknown>
    if (!statusBody.setup || !statusBody.pool) throw new Error("GET /aesir/status missing setup/pool")
    log(`smoke: GET /aesir/status 200`)

    // Verify AESIR_MAX_WORKERS=32, uncapped 0 caps, reasoningEffort, and instanceId via HTTP.
    const cfgRes = await fetch(`${origin}/aesir/config`, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        model: "muse-ember-1.1",
        customBaseUrl: "https://www.freeai.com/api/v1",
        workerCount: 24,
        max_api_calls_session: 0,
        max_matches_session: 0,
        reasoningEffort: "high",
        instanceId: "colab-smoke1",
      }),
      signal: AbortSignal.timeout(5000),
    })
    if (!cfgRes.ok) throw new Error(`POST /aesir/config returned HTTP ${cfgRes.status}`)
    const cfg = (await cfgRes.json()) as Record<string, unknown>
    if (cfg.workerCount !== 24 || cfg.maxWorkers !== 32) {
      throw new Error(`unexpected worker scaling in /aesir/config: workerCount=${cfg.workerCount} maxWorkers=${cfg.maxWorkers}`)
    }
    if (cfg.maxApiCalls !== 0 || cfg.maxMatches !== 0) {
      throw new Error(`unexpected uncapped caps: maxApiCalls=${cfg.maxApiCalls} maxMatches=${cfg.maxMatches}`)
    }
    if (cfg.reasoningEffort !== "high" || cfg.instanceId !== "colab-smoke1") {
      throw new Error(`unexpected config fields: reasoningEffort=${cfg.reasoningEffort} instanceId=${cfg.instanceId}`)
    }
    log(`smoke: POST /aesir/config 200 (workers=24/32, caps=0/0, reasoningEffort=high, instanceId=colab-smoke1)`)

    const shut = await fetch(`${origin}/aesir/shutdown`, {
      method: "POST",
      headers: { Authorization: authHeader, Connection: "close" },
      signal: AbortSignal.timeout(6000),
    })
    if (shut.status < 200 || shut.status >= 300) throw new Error(`POST /aesir/shutdown returned HTTP ${shut.status}`)
    log(`smoke: POST /aesir/shutdown HTTP ${shut.status}`)

    const exitCode = await Promise.race([proc.exited, sleep(6000).then(() => null)])
    if (exitCode === null) throw new Error("server did not exit within 6s of POST /aesir/shutdown")
    log(`smoke: server exited cleanly (code ${exitCode})`)
  } catch (e) {
    try {
      proc.kill()
    } catch {}
    throw new Error(`${e instanceof Error ? e.message : String(e)}\nstderr tail:\n${errTail}`)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function main() {
  if (flag("--help") || flag("-h")) {
    log(
      [
        "Usage: bun run script/aesir-pack-linux.ts [options]",
        "  --build        (re)build packages/cli for linux-x64 before staging",
        "  --no-build     never invoke packages/cli build (fail if binary is missing)",
        "  --baseline     build/stage linux-x64-baseline (no AVX2)",
        "  --dry-run      print the build/staging/smoke plan only (no writes)",
        "  --skip-smoke   stage without running headless Linux smoke tests",
        "  --tar          also produce <outdir>.tar.gz + .sha256",
        "  --outdir DIR   staging directory (default: dist/aesir-colab-linux-x64)",
        "  --version VER  version stamped into BUILD_ID.txt",
      ].join("\n"),
    )
    return
  }

  const version = await resolveVersionAsync()
  const hasBinary = await exists(abs(opencodeSrc))
  const knownBinariesSrc = abs(path.join("aesir-assets", "known_binaries.json"))
  const hasKnownBinaries = await exists(knownBinariesSrc)

  if (dryRun) {
    log(`aesir-pack-linux --dry-run (platform=${process.platform}, target=${target}, version=${version})`)
    log(`  opencode : ${opencodeSrc} (${hasBinary ? "present" : "will build"})`)
    log(`  assets   : aesir-assets/known_binaries.json (${hasKnownBinaries ? "present" : "MISSING"})`)
    log(`  stageDir : ${stageDir}`)
    log(`  tarball  : ${makeTar ? `${tarPath} + ${shaPath}` : "(skipped; pass --tar to archive)"}`)
    log(`  smokes   : ${skipSmoke ? "SKIPPED" : "opencode --version; headless opencode aesir --port 0 -> AESIR_READY + /aesir/health + /aesir/status + /aesir/config + /aesir/shutdown"}`)
    log("dry-run: no files written")
    return
  }

  if (process.platform !== "linux") {
    fail("Linux host required for staging/smoking the Linux x64 Colab bundle (use --dry-run elsewhere)")
  }
  if (!hasKnownBinaries) {
    fail(`missing required asset: ${knownBinariesSrc}`)
  }

  if (forceBuild || (!hasBinary && !noBuild)) {
    buildLinuxCli()
  }
  if (!(await exists(abs(opencodeSrc)))) {
    fail(`missing Linux opencode binary at ${abs(opencodeSrc)} (run with --build)`)
  }

  await rm(stageDir, { recursive: true, force: true })
  await mkdir(path.join(stageDir, "aesir-assets"), { recursive: true })

  const opencodeDst = path.join(stageDir, "opencode")
  await copyFile(abs(opencodeSrc), opencodeDst)
  await chmod(opencodeDst, 0o755)
  await copyFile(knownBinariesSrc, path.join(stageDir, "aesir-assets", "known_binaries.json"))

  const binSize = (await stat(opencodeDst)).size
  const binSha = await sha256File(opencodeDst)

  await writeFile(
    path.join(stageDir, "BUILD_ID.txt"),
    [
      `AesirColabLinux ${version}`,
      `target: ${target}`,
      `git: ${gitSha()}`,
      `built: ${new Date().toISOString()}`,
      `opencode: ${binSize} bytes sha256=${binSha}`,
      "",
    ].join("\n"),
    "utf8",
  )

  log(`staged: ${opencodeDst} (${binSize} bytes, sha256=${binSha})`)

  if (skipSmoke) {
    log("warning: --skip-smoke set, Linux smoke tests SKIPPED")
  } else {
    smokeVersion(opencodeDst)
    await smokeHeadlessServer(opencodeDst)
  }

  if (makeTar) {
    await assertNoSymlinks(stageDir)
    await mkdir(distDir, { recursive: true })
    await rm(tarPath, { force: true })
    const parent = path.dirname(stageDir)
    const base = path.basename(stageDir)
    const tar = Bun.spawnSync(["tar", "--dereference", "-czf", tarPath, "-C", parent, base])
    if (tar.exitCode !== 0) fail(`tar failed with exit code ${tar.exitCode}`)
    const tarSha = await sha256File(tarPath)
    const tarSize = (await stat(tarPath)).size
    await writeFile(shaPath, `${tarSha}  ${path.basename(tarPath)}\n`, "utf8")
    log(`tarball: ${tarPath} (${tarSize} bytes) sha256=${tarSha}`)
    log(`sha256 : ${shaPath}`)
  }

  await assertNoSymlinks(stageDir)
  log(`verify: zero symlinks in ${stageDir}`)
  log(`done: ${stageDir}`)
}

await main()
