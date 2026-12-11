// GoG NWN2 Complete 1.23 detection, SHA-256 verification and BYOB staging.
//
// Clean TypeScript port of the Python `gog_detect.py` behaviour described in
// docs/aesir/03_hybrid_loop_spec.md §2. Original game binaries are only ever
// read / hashed / copied locally into the workspace; they are never uploaded.

import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { readFileSync } from "node:fs"
import { access, copyFile, link, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises"
import { constants } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep, win32 as pathWin32 } from "node:path"
import { fileURLToPath } from "node:url"

/** The 8 `vc8_sp1` core binaries the doctor gates on (spec §2.1). */
export const CORE_VC8_FILES = [
  "nwn2main.exe",
  "nwn2server.exe",
  "nwn2main_amdxp.exe",
  "NWN2RulesLib.dll",
  "NWN2_MemoryMgr.dll",
  "NWN2_MemoryMgr_amdxp.dll",
  "nwn2scriptcompiler.exe",
  "ServerMonitorConsole.exe",
] as const

/**
 * Embedded fallback table (verbatim copy of `aesir-assets/known_binaries.json`
 * at the time of the port). The asset file, when present, overrides these
 * values key-by-key.
 */
export const KNOWN_GOG_123_SHA256: Record<string, string> = {
  "DebugServer.exe": "6a90edf111f6aef20b2cfab8c3f33199eafbc6dd3c00a724f5aa60fff5149fe3",
  "ManagedElectron.dll": "a1aac5926d000fa7fb1d3936dab2bd664e4ee757fdd0e00d2f5f70758e7bb186",
  "ManagedResourceInterface.dll": "1eaa3859cac5c530c8a9c72b695471aa2c5e7bd168eca254d25f02952ff2f193",
  "Miles/mssdsp.flt": "099b42f4e25418e4baf505d6641bd0c93302b883ae4f0a4b0e8174f6c060c4f3",
  "Miles/mssdx7.m3d": "568e7fcd9e58b650ea41b27948d269ad5192093c891411d5a20b6b2800d866f5",
  "Miles/msseax.m3d": "cf8a75167ce825804da64265de8ac8723415e337704128d2eb26f1d9f6a6c812",
  "Miles/mssmp3.asi": "7a56667de3680c14a78abeca815b410dff6be45e3a812effc63dd441727bca46",
  "Miles/mssrsx.m3d": "4d92ffb012a325561273768923878f35612d8638b0f69c18594628425f6bda09",
  "Miles/msssoft.m3d": "f6f328d875e07296eec678400e9e43d215d566a3a1e582e1befd5a58cea0bfa5",
  "Miles/mssvoice.asi": "a00c081e313d9e36038fd48006be325921aea2e61ab57c99f6ae112cd548dd77",
  "NWN2GDF.dll": "c33f6f756718274a66e776afa71417c6f3ff58b7240ec6c4b0a457c540eb617a",
  "NWN2Launcher.exe": "27a031f90c50db57f8e95ac6e2d9b515072c9580aee7bf31a11ea18a228e691a",
  "NWN2RulesLib.dll": "3d92e97dfb2bec437b90bb0f2fa90b03a8f9c79d883eadbb46924116d8c9269d",
  "NWN2ToolsetRenderer.dll": "3cb3895972f0b75595efecb1ba40891685d87a143846857196ef38d2a2ffa2ce",
  "NWN2_MemoryMgr.dll": "31cb59047a2dbd52c7f6a3378d00e6d8288915b8fc544450d60945348fc7342f",
  "NWN2_MemoryMgr_amdxp.dll": "22899b04c80bd12f13445505e563fc287b0c0a64003888a884123b92dde0f3ed",
  "NeverwinterIIGDF.dll": "e76dd07512261fe0ed4c10f493d0d9af5d915253f89ce61215eb2e0706cf3554",
  "SerialTool.exe": "cf044718b51ae8fd65352a5540b54d89f7901c2bf6508ebd1d9c0bbcb74c9e6b",
  "ServerMonitorConsole.exe": "a650d84091dff03cd115ae029896a4404e05df695cf4e1dc9f71ebf5a816566c",
  "binkw32.dll": "d963112ea8545c8aaa6bd48a9d2d229605806ae1bbc03f90b0106db3034466ed",
  "d3dx9d_28.dll": "6195552fee6e27e31f915e410ee8ea51eff32df6d7dfdff13071639ca1a325ed",
  "dbghelp.dll": "72877fb0af03745e2a78414ddaa05f1871703ad4c0d16d43d4ae62971ff52f0b",
  "freetype6.dll": "03bf3e6f1e85af254b1fff83e96b282ab75bd3b891eab67826363b2e2b3b783a",
  "granny2.dll": "44cf73001adb53db3e4e248c12678ce01365cb7d20178dd925fba29fb9e3f5af",
  "granny_inspector2.dll": "4ab6136ed6256cf586d113ca56f0b735d611db693a987077da3e30de6d0f0d26",
  "grn2gr2.dll": "3e2d7847502f64ca0de90e13af62cd3d7cd083394949b9b42587982c8c9882cf",
  "managednwscript.dll": "ed2ec525069fcbdbe329b4c79fe6d10679d4bafcfaf3f37aa4290ba23da107c8",
  "mss32.dll": "f2099aaa3d7a72375f7e6dd8430ebdd3ab11240a28323642a6330d92a9cec28b",
  "nwloader.exe": "0269a7dbbb78a8976b04d4275009caf809a447e933305e93b5ca15b1c5732d7d",
  "nwn2.exe": "23be37ac7b3a6658828885f1b058d4586439a529dd5268c210b58ad4692a8588",
  "nwn2main.exe": "bd599aa8cb680e44516e18a8847f0edd201a331227af94baf20fc5f74ff605ae",
  "nwn2main_amdxp.exe": "3e3ab4156176846984e11f4bb312728c8b9550dfce64174ccaf39c8924ef9ebf",
  "nwn2scriptcompiler.exe": "2a53de8aaea871ccaedb1e0484ff74438ed620b7329d0451c1e13c2bd3f06efb",
  "nwn2server.exe": "e2e601be2f0626b42bb01896b35d428cfe66eb2b223fd39ed2fd1a49e4f12e95",
  "nwn2stub.exe": "2b2c6569f339c679a644ed5a3cb388be777c5fe6063066f1abaf42c29a04da52",
  "nwupdate.exe": "3039ba76b0cd55bdfde3ef5c9460b503bd2b9f9a25223121e261a69802c7c573",
  "patchw32.dll": "b843d4f933f2b4221c8c46c2269c69feba1da2ac51738a233e646ff4168253ee",
  "zlib1.dll": "87ba7862b61b0ee592fb967d38dfd7636d361199788ab8557344251006a134b1",
}

export const EMBEDDED_KNOWN_BINARIES = KNOWN_GOG_123_SHA256
export const EMBEDDED_KNOWN_BINARIES_RELEASE =
  "Neverwinter Nights 2 Complete, GoG, patch 1.23 (setup_neverwinter_nights_2_complete_1.23_gog_v2_(83148))"

/** File names that betray an Aspyr Enhanced Edition install (spec §2.3). */
export const ENHANCED_EDITION_HINT_FILES = ["NWN2_EE.exe", "nwn2main_x64.exe", "NWN2EnhancedEdition.exe"] as const

export interface KnownBinaries {
  release: string
  /** Canonical relPath (with `/` separators) -> lowercase hex SHA-256. */
  sha256: Record<string, string>
  /** Alias for {@link KnownBinaries.sha256}. */
  binaries: Record<string, string>
  [key: string]: unknown
}

export interface VerifyResult {
  ok: boolean
  folder: string
  verified_files: Record<string, string>
  verifiedFiles: Record<string, string>
  mismatched_files: string[]
  mismatchedFiles: string[]
  core_count: number
  coreCount: number
  is_wrong_version: boolean
  isWrongVersion: boolean
  message: string
  locked_files: string[]
  lockedFiles: string[]
  /** True when an Aspyr Enhanced Edition executable was spotted. */
  ee_hint?: boolean
  is_enhanced_edition?: boolean
  warning?: string
}

export interface VerifyGameFolderOptions {
  knownBinariesPath?: string
  jsonPath?: string
  path?: string
  knownBinaries?: KnownBinaries | Record<string, string>
  sha256?: Record<string, string>
}

export interface DetectGogFoldersOptions {
  extraDirs?: string[]
  additionalDirs?: string[]
  dirs?: string[]
  cwd?: string
  workspace?: string
  homeDir?: string
  platform?: string
  env?: NodeJS.ProcessEnv
  /** When true, only folders that pass SHA-256 verification are returned. */
  verifiedOnly?: boolean
  knownBinariesPath?: string
}

export interface StageGameBinariesOptions {
  destBin?: string
  destination?: string
  destDir?: string
  workspace?: string
  signal?: AbortSignal
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function cleanFolderPath(raw: string): string {
  let s = String(raw ?? "").trim()
  // Repeatedly strip matching/run of outer quotes (gog_detect.py:86-89).
  for (;;) {
    const next = s
      .replace(/^["']+/, "")
      .replace(/["']+$/, "")
      .trim()
    if (next === s) return s
    s = next
  }
}

/** Streaming SHA-256 (1 MiB chunks — never slurp a large exe into RAM). */
export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256")
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    h.update(chunk as Buffer)
  }
  return h.digest("hex")
}

function moduleDir(): string {
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    return process.cwd()
  }
}

function candidateKnownBinariesPaths(): string[] {
  // GOG-01: the SHA table decides what "verified GoG 1.23" means, so it must
  // never be silently overridden by an unsigned file planted in a writable
  // cwd. Auto-discovered overrides are restricted to the install bundle dir
  // (module-relative `aesir-assets/`) beside the shipped code; the explicit
  // env override (`AESIR_KNOWN_BINARIES_JSON`, set by the host/installer —
  // never by the workspace) is the other sanctioned source. The bare
  // `<cwd>/known_binaries.json` cwd lookup is gone entirely.
  const out: string[] = []
  const envPath = process.env.AESIR_KNOWN_BINARIES_JSON || process.env.AESIR_KNOWN_BINARIES
  if (envPath) out.push(envPath)
  // packages/server/src/aesir -> repo root is four levels up.
  out.push(join(moduleDir(), "..", "..", "..", "..", "aesir-assets", "known_binaries.json"))
  return out
}

function mergeShaMaps(base: Record<string, string>, overlay: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...base }
  const byLower = new Map(Object.keys(out).map((k) => [k.toLowerCase(), k]))
  for (const [key, value] of Object.entries(overlay)) {
    if (typeof value !== "string" || value.trim() === "") continue
    const lower = key.toLowerCase()
    const existing = byLower.get(lower)
    if (existing && existing !== key) delete out[existing]
    out[key] = value.trim().toLowerCase()
    byLower.set(lower, key)
  }
  return out
}

function parseKnownBinariesJson(text: string): { release?: string; sha256: Record<string, string> } {
  const parsed = JSON.parse(text) as Record<string, unknown>
  let sha256: Record<string, string> = {}
  if (parsed && typeof parsed === "object" && parsed.sha256 && typeof parsed.sha256 === "object") {
    sha256 = parsed.sha256 as Record<string, string>
  } else if (parsed && typeof parsed === "object") {
    // Tolerate a bare map: { "nwn2main.exe": "<hash>", ... }
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && /^[0-9a-fA-F]{64}$/.test(v.trim())) sha256[k] = v
    }
  }
  const release = typeof parsed.release === "string" ? parsed.release : undefined
  return { release, sha256 }
}

function loadKnownBinariesFromPath(path: string): { release?: string; sha256: Record<string, string> } | null {
  try {
    const text = readFileSync(path, "utf8")
    return parseKnownBinariesJson(text)
  } catch {
    return null
  }
}

/**
 * Load the authoritative known-binary table.
 *
 * Searches (in order) an explicit path, `$AESIR_KNOWN_BINARIES_JSON`, and the
 * module-relative install bundle `<repo>/aesir-assets/known_binaries.json`
 * (GOG-01: never a cwd-relative override). The asset file overrides the
 * embedded table key-by-key; when no asset is found the embedded table is
 * returned. A missing/unreadable explicit path also falls back to embedded.
 *
 * The returned object exposes the map as `.sha256` (asset shape) and also as
 * top-level keys for callers that treat the result as a bare map.
 */
export function loadKnownBinaries(
  input?: string | { path?: string; jsonPath?: string; knownBinariesPath?: string } | null,
): KnownBinaries {
  let release = EMBEDDED_KNOWN_BINARIES_RELEASE
  let merged: Record<string, string> = { ...KNOWN_GOG_123_SHA256 }

  const explicit = typeof input === "string" ? input : (input?.knownBinariesPath ?? input?.jsonPath ?? input?.path)

  const paths = explicit ? [explicit] : candidateKnownBinariesPaths()
  for (const p of paths) {
    const loaded = loadKnownBinariesFromPath(String(p))
    if (loaded) {
      if (loaded.release) release = loaded.release
      merged = mergeShaMaps(merged, loaded.sha256)
      break
    }
    if (explicit) break // explicit but missing -> embedded only
  }

  const result = {
    release,
    sha256: merged,
    binaries: merged,
  } as KnownBinaries
  for (const [k, v] of Object.entries(merged)) result[k] = v
  return result
}

function resolveKnownTable(
  arg?: string | KnownBinaries | Record<string, string> | VerifyGameFolderOptions | null,
): Record<string, string> {
  const embedded = { ...KNOWN_GOG_123_SHA256 }
  if (arg == null) return loadKnownBinaries().sha256
  if (typeof arg === "string") return loadKnownBinaries(arg).sha256
  if (typeof arg === "object") {
    const obj = arg as VerifyGameFolderOptions & Record<string, unknown>
    const explicitPath = obj.knownBinariesPath ?? obj.jsonPath ?? obj.path
    if (typeof explicitPath === "string") return loadKnownBinaries(explicitPath).sha256
    if (obj.sha256 && typeof obj.sha256 === "object") return mergeShaMaps(embedded, obj.sha256)
    if (obj.knownBinaries && typeof obj.knownBinaries === "object") {
      const kb = obj.knownBinaries as KnownBinaries | Record<string, string>
      const map =
        (kb as KnownBinaries).sha256 && typeof (kb as KnownBinaries).sha256 === "object"
          ? (kb as KnownBinaries).sha256
          : (kb as Record<string, string>)
      return mergeShaMaps(embedded, map)
    }
    // Bare map relPath -> hash.
    const bare: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && /^[0-9a-fA-F]{64}$/.test(v.trim())) bare[k] = v
    }
    if (Object.keys(bare).length > 0) return mergeShaMaps(embedded, bare)
    // A KnownBinaries-shaped object (spreading loadKnownBinaries() output).
    if ((obj as KnownBinaries).sha256) return mergeShaMaps(embedded, (obj as KnownBinaries).sha256)
  }
  return embedded
}

/**
 * Resolve `Miles/mssdsp.flt` case-insensitively under `baseDir`;
 * null if any component is absent.
 */
export async function findCaseInsensitive(baseDir: string, relPath: string): Promise<string | null> {
  let cur = baseDir
  const parts = relPath.replaceAll("\\", "/").split("/").filter(Boolean)
  for (const part of parts) {
    try {
      if (!(await stat(cur)).isDirectory()) return null
    } catch {
      return null
    }
    const direct = join(cur, part)
    try {
      await access(direct)
      cur = direct
      continue
    } catch {
      /* fall through to scan */
    }
    let entries: string[]
    try {
      entries = await readdir(cur)
    } catch {
      return null
    }
    const hit = entries.find((e) => e.toLowerCase() === part.toLowerCase())
    if (!hit) return null
    cur = join(cur, hit)
  }
  try {
    return (await stat(cur)).isFile() ? cur : null
  } catch {
    return null
  }
}

function makeVerifyResult(partial: {
  ok: boolean
  folder: string
  verified_files?: Record<string, string>
  mismatched_files?: string[]
  core_count?: number
  is_wrong_version?: boolean
  message: string
  locked_files?: string[]
  ee_hint?: boolean
  warning?: string
}): VerifyResult {
  const verified = partial.verified_files ?? {}
  const mismatched = partial.mismatched_files ?? []
  const locked = partial.locked_files ?? []
  const core = partial.core_count ?? 0
  const wrong = partial.is_wrong_version ?? false
  return {
    ok: partial.ok,
    folder: partial.folder,
    verified_files: verified,
    verifiedFiles: verified,
    mismatched_files: mismatched,
    mismatchedFiles: mismatched,
    core_count: core,
    coreCount: core,
    is_wrong_version: wrong,
    isWrongVersion: wrong,
    message: partial.message,
    locked_files: locked,
    lockedFiles: locked,
    ee_hint: partial.ee_hint ?? false,
    is_enhanced_edition: partial.ee_hint ?? false,
    warning: partial.warning,
  }
}

interface ScanOutcome {
  kind: "ok" | "locked" | "wrong_version" | "none"
  result: VerifyResult
}

async function scanFolder(dir: string, table: Record<string, string>): Promise<ScanOutcome> {
  const verified: Record<string, string> = {}
  const mismatched: string[] = []
  const locked: string[] = []

  for (const [rel, expectedRaw] of Object.entries(table)) {
    const expected = String(expectedRaw).trim().toLowerCase()
    if (!expected) continue
    const found = await findCaseInsensitive(dir, rel)
    if (!found) continue
    let actual: string
    try {
      actual = await sha256File(found)
    } catch {
      locked.push(rel)
      continue
    }
    if (actual.toLowerCase() === expected) verified[rel] = found
    else mismatched.push(rel)
  }

  const verifiedLower = new Set(Object.keys(verified).map((k) => k.toLowerCase()))
  const coreHits = CORE_VC8_FILES.filter((f) => verifiedLower.has(f.toLowerCase()))
  const coreCount = coreHits.length

  let eeHint = false
  for (const hint of ENHANCED_EDITION_HINT_FILES) {
    // Only checks presence (no hashing); hints may live next to the binaries.
    try {
      if (await findCaseInsensitive(dir, hint)) {
        eeHint = true
        break
      }
    } catch {
      /* ignore */
    }
  }

  if (coreCount >= 1) {
    const warning = eeHint
      ? "An Aspyr Enhanced Edition executable was also detected in this folder; the verified GoG 1.23 files will be used."
      : undefined
    return {
      kind: "ok",
      result: makeVerifyResult({
        ok: true,
        folder: dir,
        verified_files: verified,
        mismatched_files: mismatched,
        locked_files: locked,
        core_count: coreCount,
        is_wrong_version: false,
        ee_hint: eeHint,
        warning,
        message: `Verified GoG 1.23 install (${Object.keys(verified).length} game files matched, ${coreCount}/8 core binaries ready).`,
      }),
    }
  }

  if (locked.length > 0 && mismatched.length === 0) {
    return {
      kind: "locked",
      result: makeVerifyResult({
        ok: false,
        folder: dir,
        verified_files: verified,
        mismatched_files: mismatched,
        locked_files: locked,
        core_count: coreCount,
        is_wrong_version: false,
        ee_hint: eeHint,
        warning: eeHint ? enhancedEditionWarning() : undefined,
        message:
          "Some game files could not be read (they may be locked). Close Neverwinter Nights 2 (or pause antivirus/OneDrive) and try again.",
      }),
    }
  }

  if (eeHint || mismatched.length > 0) {
    return {
      kind: "wrong_version",
      result: makeVerifyResult({
        ok: false,
        folder: dir,
        verified_files: verified,
        mismatched_files: mismatched,
        locked_files: locked,
        core_count: coreCount,
        is_wrong_version: true,
        ee_hint: eeHint,
        warning: eeHint ? enhancedEditionWarning() : undefined,
        message:
          "Found game files but they do not match GoG Complete 1.23 (Aspyr Enhanced Edition or a different patch). This tool needs the GoG NWN2 Complete 1.23 install.",
      }),
    }
  }

  return {
    kind: "none",
    result: makeVerifyResult({
      ok: false,
      folder: dir,
      verified_files: verified,
      mismatched_files: mismatched,
      locked_files: locked,
      core_count: coreCount,
      is_wrong_version: false,
      ee_hint: eeHint,
      message: "Could not find nwn2main.exe in this folder. Pick the folder containing nwn2main.exe.",
    }),
  }
}

function enhancedEditionWarning(): string {
  return "This looks like the Aspyr Enhanced Edition, which is not supported. Please use the GoG Neverwinter Nights 2 Complete 1.23 install."
}

const SUBFOLDER_PROBES = [
  join("game_data", "bin"),
  join("game_data", "install"),
  "bin",
  "Neverwinter Nights 2 Complete",
  "Neverwinter Nights 2",
  "NWN2 Complete",
] as const

/**
 * Verify a candidate game folder against the known GoG 1.23 SHA-256 table.
 * Never mutates the source folder and never uploads anything.
 */
export async function verifyGameFolder(
  folder: string,
  knownArg?: string | KnownBinaries | Record<string, string> | VerifyGameFolderOptions | null,
): Promise<VerifyResult> {
  const cleaned = cleanFolderPath(folder ?? "")
  const table = resolveKnownTable(knownArg ?? undefined)

  if (!cleaned) {
    return makeVerifyResult({ ok: false, folder: cleaned, message: "Folder does not exist." })
  }

  let isDir = false
  try {
    isDir = (await stat(cleaned)).isDirectory()
  } catch {
    return makeVerifyResult({
      ok: false,
      folder: cleaned,
      message: "Folder does not exist.",
    })
  }
  if (!isDir) {
    return makeVerifyResult({
      ok: false,
      folder: cleaned,
      message: "Folder does not exist.",
    })
  }

  const outcomes: ScanOutcome[] = []
  const top = await scanFolder(cleaned, table)
  outcomes.push(top)
  if (top.kind === "ok") return top.result

  // The user may have picked a parent folder (e.g. `C:\GOG Games`).
  for (const rel of SUBFOLDER_PROBES) {
    const sub = join(cleaned, rel)
    try {
      if (!(await stat(sub)).isDirectory()) continue
    } catch {
      continue
    }
    const outcome = await scanFolder(sub, table)
    outcomes.push(outcome)
    if (outcome.kind === "ok") return outcome.result
  }

  const firstWrong = outcomes.find((o) => o.kind === "wrong_version")
  if (firstWrong) return firstWrong.result
  const firstLocked = outcomes.find((o) => o.kind === "locked")
  if (firstLocked) return firstLocked.result

  return makeVerifyResult({
    ok: false,
    folder: cleaned,
    message: "Could not find nwn2main.exe in this folder. Pick the folder containing nwn2main.exe.",
  })
}

// ---------------------------------------------------------------------------
// Windows registry discovery (`reg query` — Node/Bun has no winreg)
// ---------------------------------------------------------------------------

export const REG_GOG_ROOTS = [
  ["HKLM", "SOFTWARE\\WOW6432Node\\GOG.com\\Games"],
  ["HKLM", "SOFTWARE\\GOG.com\\Games"],
  ["HKCU", "SOFTWARE\\GOG.com\\Games"],
] as const

export const REG_UNINSTALL_ROOTS = [
  ["HKLM", "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"],
  ["HKLM", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"],
  ["HKCU", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"],
] as const

/**
 * Parse canned/live `reg query /s` output into candidate install paths.
 * Exported for unit tests so the real registry is never touched in CI.
 */
export function parseRegistryQueryOutput(output: string): string[] {
  const results: string[] = []
  let current: Record<string, string> | null = null

  const flush = () => {
    if (!current) return
    const values = current
    current = null
    const pathValue =
      values["path"] || values["workingdir"] || values["installlocation"] || values["inno setup: app path"] || ""
    const gameName = values["gamename"] || values["displayname"] || ""
    const lowerName = gameName.toLowerCase()
    const lowerPath = pathValue.toLowerCase()
    const keep =
      lowerName.includes("neverwinter") ||
      lowerName.includes("neverwinter nights 2") ||
      lowerPath.includes("nwn2") ||
      lowerPath.includes("neverwinter")
    // DisplayName-only uninstall blocks also qualify via the name check above.
    if (keep && pathValue.trim()) results.push(cleanFolderPath(pathValue))
  }

  for (const rawLine of String(output ?? "").split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^(HKEY_|HKLM\\|HKCU\\|HKCR\\|HKU\\)/i.test(trimmed) && !/REG_(SZ|EXPAND_SZ|MULTI_SZ)/.test(trimmed)) {
      flush()
      current = {}
      continue
    }
    const m = trimmed.match(/^(.+?)\s+REG_(?:SZ|EXPAND_SZ|MULTI_SZ)\s+(.*)$/)
    if (m && current) {
      const valueName = (m[1] ?? "").trim().toLowerCase()
      const data = (m[2] ?? "").trim()
      current[valueName] = data
    }
  }
  flush()
  return results
}

function runRegQuery(args: string[]): Promise<string> {
  return new Promise((resolvePromise) => {
    execFile("reg", args, { timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (stdout) resolvePromise(stdout)
      else if (!err) resolvePromise("")
      else resolvePromise("") // best-effort: missing keys etc. -> no candidates
      void stderr
    })
  })
}

/** Registry candidates on Windows; `[]` on every other platform. */
export async function registryCandidates(opts?: { platform?: string } | string): Promise<string[]> {
  const platform = typeof opts === "string" ? opts : (opts?.platform ?? process.platform)
  if (platform !== "win32") return []
  const out: string[] = []
  const roots = [...REG_GOG_ROOTS, ...REG_UNINSTALL_ROOTS]
  for (const [hive, sub] of roots) {
    try {
      const output = await runRegQuery(["query", `${hive}\\${sub}`, "/s"])
      for (const p of parseRegistryQueryOutput(output)) out.push(p)
    } catch {
      /* best effort */
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Candidate discovery
// ---------------------------------------------------------------------------

function normalizeDetectArgs(arg?: string | string[] | DetectGogFoldersOptions | null): DetectGogFoldersOptions {
  if (!arg) return {}
  if (typeof arg === "string") return { extraDirs: [arg] }
  if (Array.isArray(arg)) return { extraDirs: arg }
  return arg
}

function windowsCandidatePaths(): string[] {
  const names = ["Neverwinter Nights 2 Complete", "Neverwinter Nights 2", "NWN2 Complete", "NWN2"]
  const out: string[] = []
  for (const drive of ["C", "D", "E", "F", "G", "H"]) {
    const root = `${drive}:\\`
    const bases = [
      root,
      pathWin32.join(root, "GOG Games"),
      pathWin32.join(root, "GOG"),
      pathWin32.join(root, "Program Files (x86)", "GOG Galaxy", "Games"),
      pathWin32.join(root, "Program Files (x86)", "GOG Games"),
      pathWin32.join(root, "Program Files", "GOG Galaxy", "Games"),
      pathWin32.join(root, "Games"),
    ]
    for (const base of bases) {
      for (const name of names) out.push(pathWin32.join(base, name))
    }
  }
  return out
}

function homeCandidatePaths(home: string): string[] {
  return [
    join(home, "GOG Games", "Neverwinter Nights 2 Complete"),
    join(home, "GOG Games", "Neverwinter Nights 2"),
    join(home, "Games", "neverwinter-nights-2-complete"),
    join(home, "Games", "Neverwinter Nights 2 Complete"),
    join(home, ".wine", "drive_c", "GOG Games", "Neverwinter Nights 2 Complete"),
    join(home, ".wine", "drive_c", "GOG Games", "Neverwinter Nights 2"),
  ]
}

/**
 * Ordered, de-duplicated candidate game folders that actually exist.
 *
 * 1. `extraDirs` (user-browsed / persisted config)
 * 2. `<cwd|workspace>/game_data/bin` and `.../game_data/install` (previous staging)
 * 3. Windows registry (`reg query`, win32 only)
 * 4. Standard install paths (Windows drives / Linux & macOS home locations)
 *
 * On Linux with nothing installed this gracefully returns `[]`.
 */
export async function detectGogFolders(arg?: string | string[] | DetectGogFoldersOptions | null): Promise<string[]> {
  const opts = normalizeDetectArgs(arg)
  const platform = opts.platform ?? process.platform
  const cwd = resolve(opts.cwd ?? opts.workspace ?? process.cwd())
  const home = opts.homeDir ?? homedir()

  const ordered: string[] = []
  const extras = [...(opts.extraDirs ?? []), ...(opts.additionalDirs ?? []), ...(opts.dirs ?? [])]
  for (const extra of extras) {
    if (typeof extra !== "string" || !extra.trim()) continue
    const cleaned = cleanFolderPath(extra)
    ordered.push(resolve(cwd, cleaned))
  }

  ordered.push(join(cwd, "game_data", "bin"))
  ordered.push(join(cwd, "game_data", "install"))

  if (platform === "win32") {
    try {
      const fromRegistry = await registryCandidates({ platform })
      for (const p of fromRegistry) ordered.push(cleanFolderPath(p))
    } catch {
      /* registry is best-effort */
    }
    for (const p of windowsCandidatePaths()) ordered.push(p)
  } else {
    for (const p of homeCandidatePaths(home)) ordered.push(p)
  }

  const seen = new Set<string>()
  const existing: string[] = []
  for (const candidate of ordered) {
    const key = platform === "win32" ? candidate.toLowerCase() : resolve(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    try {
      if ((await stat(candidate)).isDirectory()) existing.push(candidate)
    } catch {
      /* absent candidates are skipped */
    }
  }

  if (opts.verifiedOnly) {
    const verified: string[] = []
    for (const dir of existing) {
      const result = await verifyGameFolder(dir, opts.knownBinariesPath)
      if (result.ok) verified.push(result.folder)
    }
    return verified
  }

  return existing
}

/** Alias matching the spec §2.4 name. */
export const candidateGameFolders = detectGogFolders

/**
 * First candidate whose `verifyGameFolder().ok` is true, else `null`.
 */
export async function autoDetectGameFolder(
  arg?: string | string[] | DetectGogFoldersOptions | null,
): Promise<string | null> {
  const opts = normalizeDetectArgs(arg)
  const candidates = await detectGogFolders({ ...opts, verifiedOnly: false })
  for (const dir of candidates) {
    const result = await verifyGameFolder(dir, opts.knownBinariesPath)
    if (result.ok) return result.folder
  }
  return null
}

export const detectVerifiedGameFolder = autoDetectGameFolder

// ---------------------------------------------------------------------------
// Staging (BYOB): hardlink with copy fallback into <workspace>/game_data/bin
// ---------------------------------------------------------------------------

type VerifiedInput =
  | Record<string, string>
  | VerifyResult
  | { verified_files?: Record<string, string>; verifiedFiles?: Record<string, string> }
  | null
  | undefined

function extractVerifiedMap(input: VerifiedInput): Record<string, string> {
  if (!input || typeof input !== "object") return {}
  const maybe = input as { verified_files?: unknown; verifiedFiles?: unknown }
  if (maybe.verified_files && typeof maybe.verified_files === "object") {
    return maybe.verified_files as Record<string, string>
  }
  if (maybe.verifiedFiles && typeof maybe.verifiedFiles === "object") {
    return maybe.verifiedFiles as Record<string, string>
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

function resolveStageDest(
  destArg: string | StageGameBinariesOptions | null | undefined,
  opts?: StageGameBinariesOptions,
): string {
  const fromOpts =
    opts?.destBin ??
    opts?.destination ??
    opts?.destDir ??
    (opts?.workspace ? join(opts.workspace, "game_data", "bin") : undefined)
  if (fromOpts) return fromOpts
  if (typeof destArg === "string" && destArg.trim()) return destArg
  if (destArg && typeof destArg === "object") {
    const o = destArg as StageGameBinariesOptions
    if (o.destBin ?? o.destination ?? o.destDir) return (o.destBin ?? o.destination ?? o.destDir) as string
    if (o.workspace) return join(o.workspace, "game_data", "bin")
  }
  return join(process.cwd(), "game_data", "bin")
}

/**
 * Stage verified binaries into `destBin` (callers pass
 * `<workspace>/game_data/bin`). Hardlinks first (zero-copy, same volume),
 * reflink/copy fallback otherwise, atomic tmp+rename, idempotent skip when
 * the destination is already byte-identical, and a post-stage re-hash of the
 * core files. Returns the number of files staged.
 */
export async function stageGameBinaries(
  verified: VerifiedInput,
  destArg?: string | StageGameBinariesOptions | null,
  opts?: StageGameBinariesOptions,
): Promise<number> {
  const map = extractVerifiedMap(verified)
  const destBin = resolveStageDest(destArg, opts)
  const destResolved = resolve(destBin)
  await mkdir(destResolved, { recursive: true })

  const coreLower = new Set(CORE_VC8_FILES.map((f) => f.toLowerCase()))
  let staged = 0

  for (const [relRaw, src] of Object.entries(map)) {
    if (opts?.signal?.aborted) {
      throw new DOMException("Aborted while staging game binaries", "AbortError")
    }
    const rel = relRaw.replaceAll("\\", "/")
    const parts = rel.split("/").filter((p) => p !== "" && p !== ".")
    if (parts.length === 0 || parts.includes("..")) {
      throw new Error(`Unsafe staged binary path: ${relRaw}`)
    }
    const dst = join(destResolved, ...parts)
    const dstResolved = resolve(dst)
    if (dstResolved !== destResolved && !dstResolved.startsWith(destResolved + sep)) {
      throw new Error(`Unsafe staged binary path: ${relRaw}`)
    }
    await mkdir(dirname(dstResolved), { recursive: true })

    // Idempotent skip: destination already byte-identical to the source.
    try {
      if ((await sha256File(dstResolved)) === (await sha256File(src))) {
        staged++
        continue
      }
    } catch {
      /* restage */
    }

    const tmp = `${dstResolved}.staging-${process.pid}-${randomUUID()}`
    let done = false
    let lastErr: unknown
    for (let attempt = 0; attempt < 5 && !done; attempt++) {
      try {
        try {
          await link(src, tmp) // hardlink: zero-copy, same volume
        } catch {
          try {
            await copyFile(src, tmp, constants.COPYFILE_FICLONE) // reflink
          } catch {
            await copyFile(src, tmp) // plain copy fallback (incl. EXDEV)
          }
        }
        try {
          await rename(tmp, dstResolved) // atomic (same directory)
        } catch {
          await rm(dstResolved, { force: true })
          await rename(tmp, dstResolved)
        }
        done = true
      } catch (e) {
        lastErr = e
        await rm(tmp, { force: true }).catch(() => undefined)
        if (attempt < 4) await sleep(400 * (attempt + 1)) // locked-file backoff (AV/game)
      }
    }
    if (!done) {
      throw new Error(`Could not stage ${relRaw} (file may be locked by NWN2 or antivirus): ${String(lastErr)}`)
    }

    // Preserve timestamps so `nwn2check --doctor` mtime heuristics stay stable.
    try {
      const st = await stat(src)
      await utimes(dstResolved, st.atime, st.mtime)
    } catch {
      /* best effort */
    }
    staged++
  }

  // Post-stage re-hash the core files; refuse on mismatch (racing AV etc.).
  for (const [relRaw, src] of Object.entries(map)) {
    const rel = relRaw.replaceAll("\\", "/")
    const baseName = basename(rel).toLowerCase()
    if (!coreLower.has(baseName)) continue
    const dst = join(destResolved, ...rel.split("/").filter((p) => p !== "" && p !== "."))
    try {
      const [dstHash, srcHash] = await Promise.all([sha256File(dst), sha256File(src)])
      if (dstHash !== srcHash) {
        throw new Error(`Staged file failed post-stage verification: ${relRaw}`)
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes("post-stage")) throw e
      throw new Error(`Staged file failed post-stage verification: ${relRaw}: ${String(e)}`)
    }
  }

  return staged
}

/** Alias matching the spec §2.7 name. */
export const stageVerifiedBinaries = stageGameBinaries
