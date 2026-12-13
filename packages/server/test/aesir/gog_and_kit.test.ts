import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import {
  CORE_VC8_FILES,
  autoDetectGameFolder,
  detectGogFolders,
  loadKnownBinaries,
  parseRegistryQueryOutput,
  stageGameBinaries,
  verifyGameFolder,
} from "../../src/aesir/gog_detect"
import {
  TOOLCHAIN_INSTALLERS,
  ensureKit,
  ensureToolchain,
  getToolchainDownloadsStatus,
  importToolchainInstaller,
  resolvePythonCommand,
  runReportCaps,
  safeExtractTarGz,
} from "../../src/aesir/kit_setup"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop() as () => Promise<void>
    await fn().catch(() => undefined)
  }
})

async function tmpRoot(prefix = "aesir-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

async function writeDeep(path: string, content: string | Buffer): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(path, content)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Custom known-binaries table whose hashes match the fake game files below. */
async function writeCustomKnownBinaries(dir: string, contents: Record<string, string>): Promise<string> {
  const sha256: Record<string, string> = {}
  for (const [rel, content] of Object.entries(contents)) sha256[rel] = sha256Hex(content)
  const path = join(dir, "known_binaries.json")
  await writeFile(path, JSON.stringify({ release: "test fixture", sha256 }, null, 2), "utf8")
  return path
}

// ---------------------------------------------------------------------------
// Minimal ustar writer for kit fixtures (headers + padding + gzip).
// ---------------------------------------------------------------------------

interface TarEntrySpec {
  name: string
  content?: string | Buffer
  typeflag?: string
  linkname?: string
}

function tarHeader(entry: TarEntrySpec, size: number): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(entry.name.slice(0, 100), 0, "utf8")
  header.write("0000777\0", 100, "utf8")
  header.write("0000000\0", 108, "utf8")
  header.write("0000000\0", 116, "utf8")
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "utf8")
  header.write(
    Math.floor(Date.UTC(2024, 0, 1) / 1000)
      .toString(8)
      .padStart(11, "0") + "\0",
    136,
    "utf8",
  )
  header.write("        ", 148, "utf8") // checksum field filled after summing
  header[156] = (entry.typeflag ?? "0").charCodeAt(0)
  if (entry.linkname) header.write(entry.linkname.slice(0, 100), 157, "utf8")
  header.write("ustar\0", 257, "utf8")
  header.write("00", 263, "utf8")
  let sum = 0
  for (const b of header) sum += b
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "utf8")
  return header
}

function buildTarGz(entries: TarEntrySpec[]): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    const isDir = (entry.typeflag ?? "0") === "5"
    const content = entry.content ?? ""
    const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8")
    const size = isDir ? 0 : body.length
    parts.push(tarHeader(entry, size))
    if (size > 0) {
      parts.push(body)
      const padding = (512 - (size % 512)) % 512
      if (padding) parts.push(Buffer.alloc(padding, 0))
    }
  }
  parts.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(parts))
}

interface KitServer {
  origin: string
  manifestHits: number
  downloadHits: number
  stop: () => Promise<void>
}

async function startKitServer(opts: { manifest: unknown; tarGz?: Buffer; tarPath?: string }): Promise<KitServer> {
  const state = { manifestHits: 0, downloadHits: 0 }
  const server: Server = createServer((req, res) => {
    const url = req.url ?? "/"
    if (url.startsWith("/api/v1/kit/latest")) {
      state.manifestHits++
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(opts.manifest))
      return
    }
    if (url.startsWith(opts.tarPath ?? "/kit/")) {
      state.downloadHits++
      if (!opts.tarGz) {
        res.writeHead(404)
        res.end("not found")
        return
      }
      res.writeHead(200, { "content-type": "application/gzip", "content-length": String(opts.tarGz.length) })
      res.end(opts.tarGz)
      return
    }
    res.writeHead(404)
    res.end("not found")
  })
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("test server has no address")
  const kitServer: KitServer = {
    origin: `http://127.0.0.1:${address.port}`,
    get manifestHits() {
      return state.manifestHits
    },
    get downloadHits() {
      return state.downloadHits
    },
    stop: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise())
        // Drop keep-alive sockets so close() does not hang the suite.
        ;(server as Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      }),
  }
  cleanups.push(async () => {
    await kitServer.stop()
  })
  return kitServer
}

// ---------------------------------------------------------------------------
// gog_detect: known binaries
// ---------------------------------------------------------------------------

describe("loadKnownBinaries", () => {
  test("loads the shipped GoG 1.23 table including core and Miles files", () => {
    const kb = loadKnownBinaries()
    expect(kb.release).toContain("Neverwinter Nights 2 Complete")
    expect(kb.sha256["nwn2main.exe"]).toBe("bd599aa8cb680e44516e18a8847f0edd201a331227af94baf20fc5f74ff605ae")
    expect(kb.sha256["NWN2RulesLib.dll"]).toBe("3d92e97dfb2bec437b90bb0f2fa90b03a8f9c79d883eadbb46924116d8c9269d")
    expect(kb.sha256["Miles/mssdsp.flt"]).toBe("099b42f4e25418e4baf505d6641bd0c93302b883ae4f0a4b0e8174f6c060c4f3")
    expect(kb.sha256["nwn2server.exe"]).toBe("e2e601be2f0626b42bb01896b35d428cfe66eb2b223fd39ed2fd1a49e4f12e95")
    for (const core of CORE_VC8_FILES) {
      expect(kb.sha256[core]).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  test("asset file overrides embedded entries key-by-key, others preserved", async () => {
    const dir = await tmpRoot()
    const customHash = sha256Hex("custom nwn2main")
    const path = join(dir, "known_binaries.json")
    await writeFile(path, JSON.stringify({ release: "custom", sha256: { "nwn2main.exe": customHash } }), "utf8")
    const kb = loadKnownBinaries(path)
    expect(kb.sha256["nwn2main.exe"]).toBe(customHash)
    expect(kb.sha256["nwn2server.exe"]).toBe("e2e601be2f0626b42bb01896b35d428cfe66eb2b223fd39ed2fd1a49e4f12e95")
  })

  test("missing explicit path falls back to the embedded table", async () => {
    const dir = await tmpRoot()
    const kb = loadKnownBinaries(join(dir, "nope.json"))
    expect(kb.sha256["nwn2main.exe"]).toBe("bd599aa8cb680e44516e18a8847f0edd201a331227af94baf20fc5f74ff605ae")
  })
})

// ---------------------------------------------------------------------------
// gog_detect: verifyGameFolder
// ---------------------------------------------------------------------------

describe("verifyGameFolder", () => {
  const contents: Record<string, string> = {
    "nwn2main.exe": "fake nwn2main 1.23",
    "NWN2RulesLib.dll": "fake rules lib",
    "Miles/mssdsp.flt": "fake miles driver",
  }

  async function fakeGameDir(): Promise<{
    dir: string
    knownPath: string
    gameDir: string
  }> {
    const dir = await tmpRoot()
    const knownPath = await writeCustomKnownBinaries(dir, contents)
    const gameDir = join(dir, "game")
    for (const [rel, content] of Object.entries(contents)) {
      await writeDeep(join(gameDir, ...rel.split("/")), content)
    }
    return { dir, knownPath, gameDir }
  }

  test("valid install verifies with core count and verified_files", async () => {
    const { gameDir, knownPath } = await fakeGameDir()
    const result = await verifyGameFolder(gameDir, knownPath)
    expect(result.ok).toBe(true)
    expect(result.core_count).toBe(2)
    expect(result.is_wrong_version).toBe(false)
    expect(Object.keys(result.verified_files).sort()).toEqual(
      ["Miles/mssdsp.flt", "NWN2RulesLib.dll", "nwn2main.exe"].sort(),
    )
    expect(result.verified_files["nwn2main.exe"]).toBe(join(gameDir, "nwn2main.exe"))
    expect(result.message).toContain("Verified GoG 1.23")
    expect(result.message).toContain("2/8")
  })

  test("SHA-256 mismatch is rejected as wrong version and never verifies", async () => {
    const dir = await tmpRoot()
    const knownPath = await writeCustomKnownBinaries(dir, contents)
    const gameDir = join(dir, "game")
    await writeDeep(join(gameDir, "nwn2main.exe"), "tampered bytes")
    const result = await verifyGameFolder(gameDir, knownPath)
    expect(result.ok).toBe(false)
    expect(result.core_count).toBe(0)
    expect(result.is_wrong_version).toBe(true)
    expect(result.mismatched_files).toContain("nwn2main.exe")
    expect(result.message).toContain("do not match GoG Complete 1.23")
  })

  test("missing folder and folder without the game give clean messages", async () => {
    const dir = await tmpRoot()
    const knownPath = await writeCustomKnownBinaries(dir, contents)

    const missing = await verifyGameFolder(join(dir, "does-not-exist"), knownPath)
    expect(missing.ok).toBe(false)
    expect(missing.message).toContain("Folder does not exist")

    const emptyDir = join(dir, "empty")
    await mkdir(emptyDir, { recursive: true })
    const empty = await verifyGameFolder(emptyDir, knownPath)
    expect(empty.ok).toBe(false)
    expect(empty.message).toContain("Could not find nwn2main.exe")
  })

  test("probes subfolders when a parent folder is picked", async () => {
    const { dir, knownPath, gameDir } = await fakeGameDir()
    void gameDir
    const parent = join(dir, "GOG Games")
    const nested = join(parent, "Neverwinter Nights 2 Complete")
    await mkdir(nested, { recursive: true })
    for (const [rel, content] of Object.entries(contents)) {
      await writeDeep(join(nested, ...rel.split("/")), content)
    }
    const result = await verifyGameFolder(parent, knownPath)
    expect(result.ok).toBe(true)
    expect(result.folder).toBe(nested)
  })

  test("detects Aspyr Enhanced Edition and warns cleanly", async () => {
    const dir = await tmpRoot()
    const knownPath = await writeCustomKnownBinaries(dir, contents)
    const gameDir = join(dir, "ee")
    await writeDeep(join(gameDir, "NWN2_EE.exe"), "aspyr enhanced edition launcher")
    await writeDeep(join(gameDir, "nwn2main.exe"), "different patch bytes")
    const result = await verifyGameFolder(gameDir, knownPath)
    expect(result.ok).toBe(false)
    expect(result.is_wrong_version).toBe(true)
    expect(result.ee_hint).toBe(true)
    expect(result.message).toContain("Aspyr Enhanced Edition")
  })

  test("lookup is case-insensitive (upper-case file names still verify)", async () => {
    const dir = await tmpRoot()
    const knownPath = await writeCustomKnownBinaries(dir, contents)
    const gameDir = join(dir, "game")
    await writeDeep(join(gameDir, "NWN2MAIN.EXE"), contents["nwn2main.exe"] as string)
    await writeDeep(join(gameDir, "MILES", "MSSDSP.FLT"), contents["Miles/mssdsp.flt"] as string)
    const result = await verifyGameFolder(gameDir, knownPath)
    expect(result.ok).toBe(true)
    expect(result.core_count).toBe(1)
    expect(result.verified_files["Miles/mssdsp.flt"]).toContain("MSSDSP.FLT")
  })
})

// ---------------------------------------------------------------------------
// gog_detect: staging + detection
// ---------------------------------------------------------------------------

describe("stageGameBinaries", () => {
  test("stages verified binaries into <workspace>/game_data/bin (hardlink/copy)", async () => {
    const dir = await tmpRoot()
    const contents: Record<string, string> = {
      "nwn2main.exe": "stage me main",
      "NWN2RulesLib.dll": "stage me rules",
      "Miles/mssdsp.flt": "stage me miles",
    }
    const knownPath = await writeCustomKnownBinaries(dir, contents)
    const gameDir = join(dir, "game")
    for (const [rel, content] of Object.entries(contents)) {
      await writeDeep(join(gameDir, ...rel.split("/")), content)
    }
    const verify = await verifyGameFolder(gameDir, knownPath)
    expect(verify.ok).toBe(true)

    const workspace = join(dir, "ws")
    const destBin = join(workspace, "game_data", "bin")
    const staged = await stageGameBinaries(verify.verified_files, destBin)
    expect(staged).toBe(3)
    expect(await readFile(join(destBin, "nwn2main.exe"), "utf8")).toBe("stage me main")
    expect(await readFile(join(destBin, "Miles", "mssdsp.flt"), "utf8")).toBe("stage me miles")

    // Idempotent: staging again succeeds and reports the same count.
    const again = await stageGameBinaries(verify, destBin)
    expect(again).toBe(3)
  })

  test("mismatched (unverified) files are never staged", async () => {
    const dir = await tmpRoot()
    const contents: Record<string, string> = { "nwn2main.exe": "expected bytes" }
    const knownPath = await writeCustomKnownBinaries(dir, contents)
    const gameDir = join(dir, "game")
    await writeDeep(join(gameDir, "nwn2main.exe"), "wrong bytes")
    const verify = await verifyGameFolder(gameDir, knownPath)
    expect(verify.ok).toBe(false)

    const destBin = join(dir, "ws", "game_data", "bin")
    const staged = await stageGameBinaries(verify.verified_files, destBin)
    expect(staged).toBe(0)
    expect(await exists(join(destBin, "nwn2main.exe"))).toBe(false)
  })
})

describe("detectGogFolders", () => {
  test("returns [] gracefully on a machine with no install (empty home/ws)", async () => {
    const dir = await tmpRoot()
    const home = join(dir, "home")
    const ws = join(dir, "ws")
    await mkdir(home, { recursive: true })
    await mkdir(ws, { recursive: true })
    const candidates = await detectGogFolders({ homeDir: home, cwd: ws, extraDirs: [] })
    expect(candidates).toEqual([])
    expect(await autoDetectGameFolder({ homeDir: home, cwd: ws })).toBeNull()
  })

  test("finds standard home locations and de-duplicates extra dirs", async () => {
    const dir = await tmpRoot()
    const home = join(dir, "home")
    const standard = join(home, "GOG Games", "Neverwinter Nights 2 Complete")
    await mkdir(standard, { recursive: true })
    const candidates = await detectGogFolders({
      homeDir: home,
      cwd: join(dir, "ws"),
      extraDirs: [standard, standard, join(dir, "missing")],
    })
    expect(candidates).toEqual([standard])
  })

  test("registry parser extracts NWN2 installs from canned reg output", () => {
    const output = [
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\1207664643",
      "    gameName    REG_SZ    Neverwinter Nights 2 Complete",
      "    path    REG_SZ    D:\\GOG Games\\Neverwinter Nights 2 Complete",
      "    workingDir    REG_SZ    D:\\GOG Games\\Neverwinter Nights 2 Complete",
      "",
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\999",
      "    gameName    REG_SZ    Some Other Game",
      "    path    REG_SZ    D:\\GOG Games\\Some Other Game",
      "",
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NWN2",
      "    DisplayName    REG_SZ    Neverwinter Nights 2 Complete",
      "    InstallLocation    REG_SZ    E:\\Games\\Neverwinter Nights 2 Complete\\",
    ].join("\r\n")
    const found = parseRegistryQueryOutput(output)
    expect(found).toEqual([
      "D:\\GOG Games\\Neverwinter Nights 2 Complete",
      "E:\\Games\\Neverwinter Nights 2 Complete\\",
    ])
  })
})

// ---------------------------------------------------------------------------
// kit_setup: python resolution
// ---------------------------------------------------------------------------

describe("resolvePythonCommand", () => {
  async function fakePython(dir: string, body: string): Promise<string> {
    await mkdir(join(dir, "python"), { recursive: true })
    const exe = join(dir, "python", "python.exe")
    await writeFile(exe, `#!/bin/sh\n${body}\n`, "utf8")
    await chmod(exe, 0o755)
    return exe
  }

  test("prefers bundled <appDir>/python/python.exe and verifies it works", async () => {
    const dir = await tmpRoot()
    const exe = await fakePython(dir, 'echo "Python 3.12.4"')
    const cmd = resolvePythonCommand(dir)
    expect(cmd).not.toBeNull()
    expect(cmd?.kind).toBe("bundled")
    expect(cmd?.argvPrefix[0]).toBe(exe)
    expect(cmd?.argvPrefix).toContain("-I")
  })

  test("falls back to system python3/python when no bundle exists", async () => {
    const dir = await tmpRoot()
    const cmd = resolvePythonCommand(dir)
    expect(cmd).not.toBeNull()
    expect(cmd?.kind).toBe("system")
    expect(cmd?.argvPrefix[0]).toContain("python")
    expect(cmd?.argvPrefix).toContain("-I")
  })

  test("a broken bundled python.exe is skipped in favour of the system one", async () => {
    const dir = await tmpRoot()
    await fakePython(dir, "exit 1")
    const cmd = resolvePythonCommand(dir)
    expect(cmd).not.toBeNull()
    expect(cmd?.kind).toBe("system")
  })

  test("returns null when no python can be found anywhere", async () => {
    const dir = await tmpRoot()
    const cmd = resolvePythonCommand({
      appDir: dir,
      cwd: dir,
      env: { PATH: "" },
    })
    expect(cmd).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// kit_setup: ensureKit
// ---------------------------------------------------------------------------

describe("ensureKit", () => {
  function goodTar(): Buffer {
    return buildTarGz([
      { name: "scripts/nwn2check.py", content: "# fake nwn2check\n" },
      { name: "scripts/nwn2lint.py", content: "# fake nwn2lint\n" },
      { name: "config/standards.json", content: "{}\n" },
    ])
  }

  test("downloads, verifies SHA-256, extracts and writes kit_manifest.json", async () => {
    const tarGz = goodTar()
    const ws = join(await tmpRoot(), "ws")
    const manifest = {
      kit_version: "1.2.3",
      standards_version: "1",
      artifacts: [
        {
          name: "aesir-kit-1.2.3.tar.gz",
          // Relative URL: must resolve against the coordinator origin.
          url: "/kit/aesir-kit-1.2.3.tar.gz",
          sha256: sha256Hex(tarGz),
        },
      ],
    }
    const wsServer = await startKitServer({ manifest, tarGz })

    const percents: number[] = []
    const result = await ensureKit(ws, {
      baseUrl: wsServer.origin,
      onProgress: (info) => percents.push(info.percent),
    })

    expect(result.kit_version).toBe("1.2.3")
    expect(await readFile(join(ws, "scripts", "nwn2check.py"), "utf8")).toContain("fake nwn2check")
    expect(await readFile(join(ws, "config", "standards.json"), "utf8")).toContain("{}")
    const localManifest = JSON.parse(await readFile(join(ws, "kit_manifest.json"), "utf8")) as {
      kit_version: string
    }
    expect(localManifest.kit_version).toBe("1.2.3")
    expect(await exists(join(ws, ".downloads", "aesir-kit-1.2.3.tar.gz"))).toBe(true)
    expect(await exists(join(ws, ".downloads", "aesir-kit-1.2.3.tar.gz.part"))).toBe(false)
    expect(percents.length).toBeGreaterThan(0)
    expect(percents[percents.length - 1]).toBe(100)
    expect(wsServer.downloadHits).toBe(1)

    // Up-to-date shortcut: a second call must not re-download the artifact.
    const again = await ensureKit(ws, { baseUrl: wsServer.origin })
    expect(again.kit_version).toBe("1.2.3")
    expect(wsServer.downloadHits).toBe(1)
  })

  test("rejects an untrusted kit download host (must be coordinator origin)", async () => {
    const tarGz = goodTar()
    const evilManifest = {
      kit_version: "9.9.9",
      artifacts: [
        {
          name: "aesir-kit-9.9.9.tar.gz",
          url: "https://evil.example/aesir-kit-9.9.9.tar.gz",
          sha256: sha256Hex(tarGz),
        },
      ],
    }
    const ws = join(await tmpRoot(), "ws")
    const goodServer = await startKitServer({ manifest: evilManifest, tarGz })
    await expect(ensureKit(ws, { baseUrl: goodServer.origin })).rejects.toThrow(/same origin|Untrusted/i)
    expect(await exists(join(ws, "scripts", "nwn2check.py"))).toBe(false)
    expect(goodServer.downloadHits).toBe(0)
  })

  test("rejects a SHA-256 mismatch and removes the tarball", async () => {
    const tarGz = goodTar()
    const manifest = {
      kit_version: "1.0.0",
      artifacts: [
        {
          name: "aesir-kit-1.0.0.tar.gz",
          url: "/kit/aesir-kit-1.0.0.tar.gz",
          sha256: "0".repeat(64),
        },
      ],
    }
    const ws = join(await tmpRoot(), "ws")
    const server = await startKitServer({ manifest, tarGz })
    await expect(ensureKit(ws, { baseUrl: server.origin })).rejects.toThrow(/SHA-256 mismatch/)
    expect(await exists(join(ws, "scripts", "nwn2check.py"))).toBe(false)
    expect(await exists(join(ws, "kit_manifest.json"))).toBe(false)
    expect(await exists(join(ws, ".downloads", "aesir-kit-1.0.0.tar.gz"))).toBe(false)
    expect(await exists(join(ws, ".downloads", "aesir-kit-1.0.0.tar.gz.part"))).toBe(false)
  })

  test("rejects path-traversal members before writing anything", async () => {
    const tarGz = buildTarGz([
      { name: "scripts/nwn2check.py", content: "# ok\n" },
      { name: "../evil.txt", content: "pwned\n" },
    ])
    const manifest = {
      kit_version: "1.0.0",
      artifacts: [{ name: "aesir-kit-1.0.0.tar.gz", url: "/kit/kit.tar.gz", sha256: sha256Hex(tarGz) }],
    }
    const root = await tmpRoot()
    const ws = join(root, "ws")
    const server = await startKitServer({ manifest, tarGz })
    await expect(ensureKit(ws, { baseUrl: server.origin })).rejects.toThrow(/traversal|Unsafe/i)
    expect(await exists(join(root, "evil.txt"))).toBe(false)
    expect(await exists(join(ws, "evil.txt"))).toBe(false)
    // Two-pass validation: even the innocent first member was not written.
    expect(await exists(join(ws, "scripts", "nwn2check.py"))).toBe(false)
  })

  test("rejects symlink members and absolute paths", async () => {
    const root = await tmpRoot()

    const symlinkTar = buildTarGz([
      { name: "scripts/nwn2check.py", content: "# ok\n" },
      { name: "scripts/link", typeflag: "2", linkname: "/etc/passwd" },
    ])
    const linkArchive = join(root, "link.tar.gz")
    await writeFile(linkArchive, symlinkTar)
    const linkDest = join(root, "link-out")
    await expect(safeExtractTarGz(linkArchive, linkDest)).rejects.toThrow(/symlink|Unsafe/i)
    expect(await exists(join(linkDest, "scripts", "nwn2check.py"))).toBe(false)

    const absTar = buildTarGz([{ name: "/tmp/abs-evil.txt", content: "x\n" }])
    const absArchive = join(root, "abs.tar.gz")
    await writeFile(absArchive, absTar)
    await expect(safeExtractTarGz(absArchive, join(root, "abs-out"))).rejects.toThrow(/traversal|Unsafe|absolute/i)
  })
})

// ---------------------------------------------------------------------------
// kit_setup: toolchain + report-caps (against fake kit scripts)
// ---------------------------------------------------------------------------

describe("ensureToolchain and runReportCaps", () => {
  async function fakeWorkspace(): Promise<string> {
    const ws = join(await tmpRoot(), "ws")
    await writeDeep(
      join(ws, "scripts", "setup_toolchain.py"),
      [
        "import sys, pathlib",
        "dest = sys.argv[sys.argv.index('--dest') + 1]",
        "p = pathlib.Path(dest)",
        "p.mkdir(parents=True, exist_ok=True)",
        "(p / 'marker.txt').write_text('toolchain-installed')",
        "print('setup_toolchain ok')",
        "",
      ].join("\n"),
    )
    await writeDeep(
      join(ws, "scripts", "nwn2check.py"),
      [
        "import sys, json",
        "argv = sys.argv[1:]",
        "if '--doctor' in argv:",
        "    print(json.dumps({'ok': True, 'verified_toolchains': ['vc8_sp1'], 'verified_binaries': ['nwn2main.exe']}))",
        "elif '--report-caps' in argv:",
        "    agent = argv[argv.index('--agent-id') + 1] if '--agent-id' in argv else ''",
        "    ver = argv[argv.index('--kit-version') + 1] if '--kit-version' in argv else ''",
        "    print(json.dumps({'agent_id': agent, 'kit_version': ver, 'verified_binaries': ['nwn2main.exe'], 'verified_toolchains': ['vc8_sp1']}))",
        "else:",
        "    print(json.dumps({'ok': False}))",
        "",
      ].join("\n"),
    )
    return ws
  }

  test("runs setup_toolchain then doctor --json with streaming output", async () => {
    const ws = await fakeWorkspace()
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    expect(py).not.toBeNull()

    const chunks: string[] = []
    const stages: string[] = []
    const doctor = await ensureToolchain(ws, py, {
      onChunk: (chunk) => chunks.push(chunk),
      onProgress: (info) => stages.push(info.stage),
    })

    expect(doctor.ok).toBe(true)
    expect(doctor.verified_toolchains).toEqual(["vc8_sp1"])
    expect(await readFile(join(ws, ".tools", "marker.txt"), "utf8")).toBe("toolchain-installed")
    expect(chunks.join("")).toContain("setup_toolchain ok")
    expect(stages).toContain("installing-toolchain")
    expect(stages[stages.length - 1]).toBe("done")
  })

  test("skips setup_toolchain when cl.exe is already present", async () => {
    const ws = await fakeWorkspace()
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    const clPath = join(
      ws,
      ".tools",
      "msvc8",
      "vc80sp1",
      "Program Files",
      "Microsoft Visual Studio 8",
      "VC",
      "bin",
      "cl.exe",
    )
    await writeDeep(clPath, "fake cl.exe")

    const doctor = await ensureToolchain(ws, py)
    expect(doctor.ok).toBe(true)
    expect(await exists(join(ws, ".tools", "marker.txt"))).toBe(false)
  })

  test("honours an already-aborted signal", async () => {
    const ws = await fakeWorkspace()
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    const controller = new AbortController()
    controller.abort()
    await expect(ensureToolchain(ws, py, { signal: controller.signal })).rejects.toThrow(/abort/i)
  })

  /**
   * Doctor state machine in `nwn2check.py`: first call reports the toolchain
   * unverified (cl.exe on disk but e.g. DirectX SDK missing), setup repairs
   * it, and the post-setup doctor passes. `setup_toolchain.py` stamps the
   * marker the doctor inspects, exactly like the real scripts.
   */
  async function fakeWorkspaceDoctorFixAfterSetup(): Promise<string> {
    const ws = join(await tmpRoot(), "ws")
    await writeDeep(
      join(ws, "scripts", "setup_toolchain.py"),
      [
        "import sys, pathlib",
        "dest = sys.argv[sys.argv.index('--dest') + 1]",
        "p = pathlib.Path(dest)",
        "p.mkdir(parents=True, exist_ok=True)",
        "(p / 'marker.txt').write_text('toolchain-installed')",
        "print('setup_toolchain ok')",
        "",
      ].join("\n"),
    )
    await writeDeep(
      join(ws, "scripts", "nwn2check.py"),
      [
        "import sys, json, pathlib",
        "argv = sys.argv[1:]",
        "if '--doctor' in argv:",
        // cl.exe exists on disk, but the DirectX SDK has not been staged yet:
        // the marker only appears once setup_toolchain.py has run, so the
        // first doctor verdict is NOT verified.
        "    ws = pathlib.Path(__file__).resolve().parent.parent",
        "    fixed = (ws / '.tools' / 'marker.txt').exists()",
        "    ok = fixed",
        "    verified = ['vc8_sp1'] if fixed else []",
        "    problems = [] if fixed else ['DirectX SDK April 2006 headers are missing (dxsdk_apr2006/sdk/Include/d3dx9.h)']",
        "    print(json.dumps({'ok': ok, 'verified_toolchains': verified, 'problems': problems}))",
        "elif '--report-caps' in argv:",
        "    agent = argv[argv.index('--agent-id') + 1] if '--agent-id' in argv else ''",
        "    print(json.dumps({'agent_id': agent, 'verified_binaries': ['nwn2main.exe'], 'verified_toolchains': ['vc8_sp1']}))",
        "else:",
        "    print(json.dumps({'ok': False}))",
        "",
      ].join("\n"),
    )
    return ws
  }

  test("runs setup_toolchain when cl.exe exists but doctor reports unverified, then succeeds once post-setup doctor passes", async () => {
    const ws = await fakeWorkspaceDoctorFixAfterSetup()
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    expect(py).not.toBeNull()
    const clPath = join(
      ws,
      ".tools",
      "msvc8",
      "vc80sp1",
      "Program Files",
      "Microsoft Visual Studio 8",
      "VC",
      "bin",
      "cl.exe",
    )
    await writeDeep(clPath, "fake cl.exe")

    const doctor = await ensureToolchain(ws, py)
    expect(doctor.ok).toBe(true)
    expect(doctor.verified_toolchains).toEqual(["vc8_sp1"])
    // Proof setup ran even though cl.exe pre-existed (old code wrongly
    // skipped setup on cl.exe-presence alone, leaving dxsdk unstaged).
    expect(await readFile(join(ws, ".tools", "marker.txt"), "utf8")).toBe("toolchain-installed")
  })

  async function fakeWorkspaceDoctorAlwaysFails(failBody: string): Promise<string> {
    const ws = join(await tmpRoot(), "ws")
    await writeDeep(
      join(ws, "scripts", "setup_toolchain.py"),
      [
        "import sys, pathlib",
        "dest = sys.argv[sys.argv.index('--dest') + 1]",
        "p = pathlib.Path(dest)",
        "p.mkdir(parents=True, exist_ok=True)",
        "(p / 'marker.txt').write_text('toolchain-installed')",
        "print('setup_toolchain ok')",
        "",
      ].join("\n"),
    )
    await writeDeep(
      join(ws, "scripts", "nwn2check.py"),
      [
        "import sys, json, pathlib",
        "argv = sys.argv[1:]",
        "if '--doctor' in argv:",
        failBody,
        "else:",
        "    print(json.dumps({'ok': False}))",
        "",
      ].join("\n"),
    )
    return ws
  }

  test("throws an Error containing doctor.problems when post-setup doctor still fails", async () => {
    const ws = await fakeWorkspaceDoctorAlwaysFails(
      [
        "    print(json.dumps({'ok': False, 'verified_toolchains': [], 'problems': ['DirectX SDK April 2006 headers are missing', 'cl.exe hash mismatch at .tools/msvc8/vc80sp1']}))",
      ].join("\n"),
    )
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    await expect(ensureToolchain(ws, py)).rejects.toThrow(/DirectX SDK April 2006 headers are missing/)
    await expect(ensureToolchain(ws, py)).rejects.toThrow(/cl\.exe hash mismatch/)
    await expect(ensureToolchain(ws, py)).rejects.toThrow(/ok=false/)
    await expect(ensureToolchain(ws, py)).rejects.toThrow(/verified_toolchains=\[\]/)
  })

  test("throws when post-setup doctor reports verified_toolchains: [] even with ok: true", async () => {
    const ws = await fakeWorkspaceDoctorAlwaysFails(
      [
        "    print(json.dumps({'ok': True, 'verified_toolchains': [], 'problems': ['vc8_sp1 did not verify against pinned hashes']}))",
      ].join("\n"),
    )
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    await expect(ensureToolchain(ws, py)).rejects.toThrow(/vc8_sp1 did not verify against pinned hashes/)
    await expect(ensureToolchain(ws, py)).rejects.toThrow(/ok=true/)
    await expect(ensureToolchain(ws, py)).rejects.toThrow(/verified_toolchains=\[\]/)
  })

  test("parses [download] lines into interpolated onProgress and resets the inactivity timer as output arrives", async () => {
    const ws = join(await tmpRoot(), "ws")
    await writeDeep(
      join(ws, "scripts", "setup_toolchain.py"),
      [
        "import sys, time, pathlib",
        "dest = sys.argv[sys.argv.index('--dest') + 1]",
        "p = pathlib.Path(dest)",
        "p.mkdir(parents=True, exist_ok=True)",
        "(p / 'marker.txt').write_text('toolchain-installed')",
        // Real `setup_toolchain.py` download cadence: an initial line, then
        // steady [download] lines well beyond one inactivity window apart.
        // With inactivityTimeoutMs un-reset this process would be killed
        // mid-download; output arriving must keep re-arming the stall timer.
        "print('[download] VC.iso: 12.5% (50.0 / 400.0 MB) @ 200 KB/s', flush=True)",
        "time.sleep(0.6)",
        "print('[download] dxsdk_apr2006.exe: 50.0% (204.6 / 409.1 MB) @ 180 KB/s', flush=True)",
        "time.sleep(0.6)",
        "print('[download] dxsdk_apr2006.exe: 99.0% (405.0 / 409.1 MB) @ 180 KB/s', flush=True)",
        "print('setup_toolchain ok')",
        "",
      ].join("\n"),
    )
    await writeDeep(
      join(ws, "scripts", "nwn2check.py"),
      [
        "import sys, json",
        "argv = sys.argv[1:]",
        "if '--doctor' in argv:",
        "    print(json.dumps({'ok': True, 'verified_toolchains': ['vc8_sp1'], 'problems': []}))",
        "elif '--report-caps' in argv:",
        "    print(json.dumps({'verified_binaries': ['nwn2main.exe'], 'verified_toolchains': ['vc8_sp1']}))",
        "else:",
        "    print(json.dumps({'ok': False}))",
        "",
      ].join("\n"),
    )
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    expect(py).not.toBeNull()

    const progress: Array<{ percent: number; stage: string; message: string }> = []
    const doctor = await ensureToolchain(ws, py, {
      // 900 ms: each idle gap (600 ms) is well inside the window, and the
      // process runs >900 ms in total — survival proves every chunk reset
      // the inactivity timer (a fixed start-armed timer would stall-kill).
      inactivityTimeoutMs: 900,
      onProgress: (info) => progress.push(info),
    })
    expect(doctor.ok).toBe(true)
    expect(doctor.verified_toolchains).toEqual(["vc8_sp1"])

    const dl = progress.filter((p) => String(p.message).includes("[download]"))
    expect(dl.length).toBeGreaterThanOrEqual(3)
    for (const entry of dl) expect(entry.stage).toBe("installing-toolchain")
    // Every [download] progress emission stays inside the 38..85 band.
    for (const entry of dl) {
      expect(entry.percent).toBeGreaterThanOrEqual(38)
      expect(entry.percent).toBeLessThanOrEqual(85)
    }
    // The parsed-line interpolation for the 50.0% line:
    // 38 + 0.50 * (85 - 38) = 61.5 -> 62 (the raw-chunk forwarder also emits
    // the same line at its 50 base percent; the interpolated value must be
    // present alongside it, strictly between 38 and 85).
    const mid = dl.filter((p) => String(p.message).includes("dxsdk_apr2006.exe: 50.0%"))
    expect(mid.length).toBeGreaterThanOrEqual(1)
    expect(mid.some((p) => p.percent === 62)).toBe(true)
    const first = dl.filter((p) => String(p.message).includes("VC.iso: 12.5%"))
    expect(first.some((p) => p.percent === 44)).toBe(true)
    // Interpolated percents (per-line max) climb monotonically with the lines.
    const lineMax = [
      Math.max(...first.map((p) => p.percent)),
      Math.max(...mid.map((p) => p.percent)),
      Math.max(
        ...dl
          .filter((p) => String(p.message).includes("dxsdk_apr2006.exe: 99.0%"))
          .map((p) => p.percent),
      ),
    ]
    expect(lineMax).toEqual([...lineMax].sort((a, b) => a - b))
    expect(progress.some((p) => p.stage === "installing-toolchain")).toBe(true)
  })

  test("kills a silently stalled setup process after inactivityTimeoutMs", async () => {
    const ws = join(await tmpRoot(), "ws")
    await writeDeep(
      join(ws, "scripts", "setup_toolchain.py"),
      [
        "import time",
        "print('[download] VC.iso: 1.0% (0 / 400 MB)', flush=True)",
        "time.sleep(30)",
        "print('should never print')",
        "",
      ].join("\n"),
    )
    await writeDeep(
      join(ws, "scripts", "nwn2check.py"),
      [
        "import sys, json",
        "argv = sys.argv[1:]",
        "if '--doctor' in argv:",
        "    print(json.dumps({'ok': True, 'verified_toolchains': ['vc8_sp1']}))",
        "else:",
        "    print(json.dumps({'ok': False}))",
        "",
      ].join("\n"),
    )
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    const t0 = Date.now()
    await expect(
      ensureToolchain(ws, py, { inactivityTimeoutMs: 300, timeoutMs: 60_000 }),
    ).rejects.toThrow(/stalled|no output/i)
    expect(Date.now() - t0).toBeLessThan(15_000)
  })

  test("runReportCaps passes agent-id and kit-version and parses JSON caps", async () => {
    const ws = await fakeWorkspace()
    const py = resolvePythonCommand(join(ws, "no-such-app-dir"))
    const caps = await runReportCaps(ws, py, { agentId: "host-abcd1234-w1", kitVersion: "9.9.9" })
    expect(caps.agent_id).toBe("host-abcd1234-w1")
    expect(caps.kit_version).toBe("9.9.9")
    expect(caps.verified_binaries).toEqual(["nwn2main.exe"])
  })
})

// ---------------------------------------------------------------------------
// kit_setup: manual toolchain-installer import (§3.5 downloads)
// ---------------------------------------------------------------------------

describe("getToolchainDownloadsStatus + importToolchainInstaller", () => {
  function downloadsDirOf(ws: string): string {
    return join(ws, ".tools", "downloads")
  }

  test("reports downloads_dir, .part byte counts, and cached verified status", async () => {
    const ws = join(await tmpRoot(), "ws")
    await mkdir(downloadsDirOf(ws), { recursive: true })
    // A partial upload in flight and a corrupt/stale final file on disk.
    await writeFile(join(downloadsDirOf(ws), "VC.iso.part"), "partial-bytes-here", "utf8")
    await writeFile(join(downloadsDirOf(ws), "dxsdk_apr2006.exe"), "corrupt-final-not-pinned", "utf8")

    const status = await getToolchainDownloadsStatus(ws)
    expect(status.downloads_dir).toBe(downloadsDirOf(ws))
    expect(status.installers.map((i) => i.name)).toEqual([
      "VC.iso",
      "VS80sp1-KB926748-X86-INTL.exe",
      "dxsdk_apr2006.exe",
    ])
    const vc = status.installers.find((i) => i.name === "VC.iso")!
    expect(vc.ready).toBe(false)
    expect(vc.bytes).toBe(0)
    expect(vc.part_bytes).toBe(Buffer.byteLength("partial-bytes-here"))
    expect(vc.hash_algo).toBe("sha256")
    expect(vc.hash).toBe(TOOLCHAIN_INSTALLERS.find((s) => s.name === "VC.iso")!.hash)
    const sp1 = status.installers.find((i) => i.name === "VS80sp1-KB926748-X86-INTL.exe")!
    expect(sp1.hash_algo).toBe("sha1")
    expect(sp1.ready).toBe(false)
    expect(sp1.part_bytes).toBe(0)
    const dx = status.installers.find((i) => i.name === "dxsdk_apr2006.exe")!
    expect(dx.hash_algo).toBe("sha1")
    expect(dx.ready).toBe(false)
    expect(dx.bytes).toBe(Buffer.byteLength("corrupt-final-not-pinned"))

    // Second poll hits the (path,size,mtime) verified-hash cache — same
    // verdict, no crash, and the .part size is a fresh O(1) stat.
    await writeFile(join(downloadsDirOf(ws), "VC.iso.part"), "partial-bytes-here-plus-more", "utf8")
    const again = await getToolchainDownloadsStatus(ws)
    expect(again.installers.find((i) => i.name === "VC.iso")!.part_bytes).toBe(
      Buffer.byteLength("partial-bytes-here-plus-more"),
    )
  })

  test("rejects path traversal and unknown filenames (local + chunked)", async () => {
    const ws = join(await tmpRoot(), "ws")
    const src = join(await tmpRoot(), "VC.iso")
    await writeFile(src, "fake iso bytes", "utf8")

    await expect(importToolchainInstaller(ws, { path: src, filename: "../VC.iso" })).rejects.toThrow(
      /Invalid toolchain installer filename|Unknown toolchain installer filename/,
    )
    await expect(importToolchainInstaller(ws, { path: src, filename: "foo/bar.exe" })).rejects.toThrow(
      /Invalid toolchain installer filename|Unknown toolchain installer filename/,
    )
    await expect(importToolchainInstaller(ws, { path: src, filename: "evil.exe" })).rejects.toThrow(
      /Unknown toolchain installer filename/,
    )
    // Chunked form carries the same validation.
    await expect(
      importToolchainInstaller(ws, {
        filename: "../VC.iso",
        offset: 0,
        total: 4,
        chunk: new Uint8Array([1, 2, 3, 4]),
        finish: false,
      }),
    ).rejects.toThrow(/Invalid toolchain installer filename|Unknown toolchain installer filename/)
    await expect(
      importToolchainInstaller(ws, {
        filename: "foo/bar.exe",
        offset: 0,
        total: 4,
        chunk: new Uint8Array([1, 2, 3, 4]),
        finish: false,
      }),
    ).rejects.toThrow(/Invalid toolchain installer filename|Unknown toolchain installer filename/)
    await expect(
      importToolchainInstaller(ws, {
        filename: "not-a-pinned-installer.exe",
        offset: 0,
        total: 4,
        chunk: new Uint8Array([1, 2, 3, 4]),
        finish: false,
      }),
    ).rejects.toThrow(/Unknown toolchain installer filename/)
    // Nothing escaped the single downloads dir, and no stray .part was made.
    expect(await exists(join(ws, "VC.iso"))).toBe(false)
    expect(await exists(join(downloadsDirOf(ws), "evil.exe.part"))).toBe(false)
  })

  test("rejects SHA-256 mismatch on a local copy and deletes the corrupt .part", async () => {
    const ws = join(await tmpRoot(), "ws")
    const src = join(await tmpRoot(), "VC.iso")
    await writeFile(src, "not the pinned VC.iso bytes", "utf8")

    await expect(importToolchainInstaller(ws, { path: src })).rejects.toThrow(/sha256_mismatch/)
    await expect(importToolchainInstaller(ws, { path: src })).rejects.toThrow(/VC\.iso/)
    expect(await exists(join(downloadsDirOf(ws), "VC.iso.part"))).toBe(false)
    expect(await exists(join(downloadsDirOf(ws), "VC.iso"))).toBe(false)
  })

  test("rejects SHA-1 mismatch on a local copy (VS80sp1 + dxsdk) and deletes corrupt .part files", async () => {
    const ws = join(await tmpRoot(), "ws")
    for (const name of ["VS80sp1-KB926748-X86-INTL.exe", "dxsdk_apr2006.exe"]) {
      const src = join(await tmpRoot(), name)
      await writeFile(src, "definitely not the pinned bytes", "utf8")
      await expect(importToolchainInstaller(ws, { path: src })).rejects.toThrow(/sha1_mismatch/)
      expect(await exists(join(downloadsDirOf(ws), `${name}.part`))).toBe(false)
      expect(await exists(join(downloadsDirOf(ws), name))).toBe(false)
    }
  })

  test("chunked upload: partial writes report progress before finish, mismatch on finish deletes .part", async () => {
    const ws = join(await tmpRoot(), "ws")
    const total = 64
    // First chunk: not finished — .part holds exactly the received bytes.
    const first = await importToolchainInstaller(ws, {
      filename: "dxsdk_apr2006.exe",
      offset: 0,
      total,
      chunk: new Uint8Array(Buffer.alloc(32, 0x41)),
      finish: false,
    })
    expect(first.ready).toBe(false)
    expect(first.bytes).toBe(32)
    expect(first.path.endsWith("dxsdk_apr2006.exe.part")).toBe(true)
    expect((await readFile(join(downloadsDirOf(ws), "dxsdk_apr2006.exe.part"))).length).toBe(32)

    // Second chunk at the correct offset, but the assembled bytes do not
    // match the pinned SHA-1: finish must reject AND remove the .part.
    await expect(
      importToolchainInstaller(ws, {
        filename: "dxsdk_apr2006.exe",
        offset: 32,
        total,
        chunk: new Uint8Array(Buffer.alloc(32, 0x42)),
        finish: true,
      }),
    ).rejects.toThrow(/sha1_mismatch/)
    expect(await exists(join(downloadsDirOf(ws), "dxsdk_apr2006.exe.part"))).toBe(false)
    expect(await exists(join(downloadsDirOf(ws), "dxsdk_apr2006.exe"))).toBe(false)
    const status = await getToolchainDownloadsStatus(ws)
    const dx = status.installers.find((i) => i.name === "dxsdk_apr2006.exe")!
    expect(dx.ready).toBe(false)
    expect(dx.part_bytes).toBe(0)
  })

  test("chunked upload: SHA-256 mismatch on finish deletes the corrupt .part (VC.iso)", async () => {
    const ws = join(await tmpRoot(), "ws")
    const first = await importToolchainInstaller(ws, {
      filename: "VC.iso",
      offset: 0,
      total: 8,
      chunk: new Uint8Array([1, 2, 3, 4]),
      finish: false,
    })
    expect(first.ready).toBe(false)
    expect(first.bytes).toBe(4)
    await expect(
      importToolchainInstaller(ws, {
        filename: "VC.iso",
        offset: 4,
        total: 8,
        chunk: new Uint8Array([5, 6, 7, 8]),
        finish: true,
      }),
    ).rejects.toThrow(/sha256_mismatch/)
    expect(await exists(join(downloadsDirOf(ws), "VC.iso.part"))).toBe(false)
    expect(await exists(join(downloadsDirOf(ws), "VC.iso"))).toBe(false)
  })

  test("local copy of a missing source file is rejected cleanly", async () => {
    const ws = join(await tmpRoot(), "ws")
    await expect(
      importToolchainInstaller(ws, { path: join(await tmpRoot(), "no-such-VC.iso"), filename: "VC.iso" }),
    ).rejects.toThrow(/not found/)
    expect(await exists(join(downloadsDirOf(ws), "VC.iso.part"))).toBe(false)
  })
})
