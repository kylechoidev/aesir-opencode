/**
 * Regression tests for the live-Windows-rig bugs (Agent 4A):
 *  1. Real coordinator `list_bands` sends `binary_id` (no `binary`) — the old
 *     `pickOpenBand` filtered 100% of bands and spun on `list_bands` every 1s.
 *  2. Real `_packet` sends `pack.files` as an object map + top-level
 *     `binary`/`unit`/`va`/`unit_facts.size`/`source_path`.
 *  3. `defaultWorkspace()` must be `<dataDir>/workspace`, never `cwd`.
 *  4. Live worker telemetry: slot fields + SSE `progress` events.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { CoordClient, normalizeClaimResponse } from "../../src/aesir/coord_client"
import {
  AesirHybridPool,
  normalizePackFiles,
  stagePackFiles,
  type SessionDriver,
  type SessionRunRequest,
} from "../../src/aesir/hybrid_pool"
import { AesirConfigStore } from "../../src/aesir/config"
import { AesirController, defaultWorkspace, probeDiskSetup } from "../../src/aesir/routes"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.().catch(() => undefined)
})

async function tmpDir(prefix = "aesir-live-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => rm(dir, { recursive: true, force: true }))
  return dir
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

// ---------------------------------------------------------------------------
// Real coordinator wire shapes (api.py tool_list_bands / _packet / list_units)
// ---------------------------------------------------------------------------

const REAL_BAND = {
  binary_id: "nwn2server",
  toolchain_id: "vc8_sp1",
  size_band: "128-255",
  open_funcs: 123,
  open_bytes: 22000,
  unlocked: true,
}

const REAL_PACKET = {
  binary: "nwn2server",
  binary_id: "nwn2server",
  unit: "0x00419c20",
  va: "0x00419c20",
  rva: "0x19c20",
  toolchain_id: "vc8_sp1",
  resumed: false,
  claim: {
    claim_id: 42,
    agent_id: "host-1234abcd-w1",
    model: "meta_ember:muse-ember-1.1",
    cowork_slot: 1,
    created: "2026-12-11T00:00:00Z",
    lease_until: "2026-12-11T01:00:00Z",
  },
  unit_facts: { binary: "nwn2server", addr: "0x00419c20", size: 164 },
  pack: {
    version: "v1",
    dir: "decomp/packs/nwn2server/0x00419c20/",
    files: { "types.h": "// types", "asm.txt": "push ebp", "pack.h": "// pack" },
  },
  source_path: "decomp/nwn2server/0x00419c20.cpp",
}

describe("real coordinator wire-format normalisation", () => {
  test("CoordClient.listBands populates binary from binary_id and preserves metrics", async () => {
    const fetchImpl = (async () => jsonResponse({ verified_toolchains: ["vc8_sp1"], bands: [REAL_BAND] })) as unknown as typeof fetch
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    const bands = await client.listBands("host-1234abcd-w1")
    expect(bands).toHaveLength(1)
    expect(bands[0]!.binary).toBe("nwn2server")
    expect(bands[0]!.binary_id).toBe("nwn2server")
    expect(bands[0]!.size_band).toBe("128-255")
    expect(bands[0]!.toolchain_id).toBe("vc8_sp1")
    expect(bands[0]!.open_funcs).toBe(123)
    expect(bands[0]!.open_bytes).toBe(22000)
    expect(bands[0]!.unlocked).toBe(true)
  })

  test("CoordClient.listUnits normalises addr -> unit and binary_id -> binary", async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        units: [
          { binary: "nwn2server", addr: "0x00419c20", rva: "0x19c20", size: 164, state: "open", toolchain_id: "vc8_sp1" },
        ],
      })) as unknown as typeof fetch
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    const units = await client.listUnits({ binary: "nwn2server", state: "open", format: "full", limit: 80 })
    expect(units).toHaveLength(1)
    expect(units[0]!.unit).toBe("0x00419c20")
    expect(units[0]!.addr).toBe("0x00419c20")
    expect(units[0]!.binary).toBe("nwn2server")
    expect(units[0]!.size).toBe(164)
  })

  test("normalizeClaimResponse handles _packet (binary/unit/va/unit_facts/pack map)", () => {
    const out = normalizeClaimResponse(REAL_PACKET as Record<string, unknown>, { binary: "nwn2server" })
    expect(out.binary).toBe("nwn2server")
    expect(out.binary_id).toBe("nwn2server")
    expect(out.unit).toBe("0x00419c20")
    expect(out.addr).toBe("0x00419c20")
    expect(out.size).toBe(164)
    expect(out.source_path).toBe("decomp/nwn2server/0x00419c20.cpp")
    // pack.files object map preserved verbatim for staging:
    expect((out.pack!.files as Record<string, string>)["types.h"]).toBe("// types")
    expect((out.pack!.files as Record<string, string>)["asm.txt"]).toBe("push ebp")
  })

  test("normalizePackFiles handles BOTH object-map and array pack.files", () => {
    const fromMap = normalizePackFiles({ "types.h": "// t", "asm.txt": "push ebp" })
    expect(fromMap).toContainEqual({ path: "types.h", content: "// t" })
    expect(fromMap).toContainEqual({ path: "asm.txt", content: "push ebp" })

    const fromArray = normalizePackFiles([{ path: "types.h", content: "// t" }])
    expect(fromArray).toEqual([{ path: "types.h", content: "// t" }])

    const staged = stagePackFiles({ files: { "pack.h": "// p" } } as never)
    expect(staged).toEqual([{ path: "pack.h", content: "// p" }])
  })
})

describe("real coordinator list_bands with binary_id claims a unit (no 1s spin)", () => {
  test("pool claims + stages object-map pack when bands use binary_id only", async () => {
    const workspace = await tmpDir()
    const calls = { listBands: 0, claim: [] as Array<Record<string, unknown>>, giveup: [] as Array<Record<string, unknown>> }
    const coord = {
      async startHere(caps: Record<string, unknown>) {
        return { session_caps: caps, verified_binaries: ["nwn2server"], verified_toolchains: ["vc8_sp1"] }
      },
      async status() {
        return { handle: "tester", tier: "new", claims: [], tier_limits: { open_claims: 4 } }
      },
      async listBands() {
        calls.listBands++
        // EXACT real-wire shape: binary_id, NO binary key.
        return [REAL_BAND]
      },
      async listUnits() {
        // Real list_units shape: addr, not unit.
        return [{ binary: "nwn2server", addr: "0x00419c20", size: 164, state: "open", toolchain_id: "vc8_sp1" }]
      },
      async claim(req: Record<string, unknown>) {
        calls.claim.push(req)
        // Real _packet shape (object-map pack.files).
        return REAL_PACKET
      },
      async giveup(req: Record<string, unknown>) {
        calls.giveup.push(req)
        return {}
      },
      async submit() {
        return {}
      },
    }
    let seenPackDir = ""
    const sessions: SessionRunRequest[] = []
    const driver: SessionDriver = {
      async run(req) {
        sessions.push(req)
        seenPackDir = req.packDir
        return { sessionId: "ses_real", outcome: "submitted", submitted: true, matched: true, attempts: 1, apiCalls: 1 }
      },
    }
    const events: Array<Record<string, unknown>> = []
    const pool = new AesirHybridPool({
      coordClient: coord as never,
      sessionDriver: driver,
      workspace,
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      hostName: "TESTBOX-99",
      workerCount: 1,
      maxMatches: 1,
      maxApiCalls: 200,
      startStaggerMs: 0,
      pollDelayMs: 5,
      noOpenBandBackoffMs: 10,
      unitTimeoutMs: 60_000,
      runReportCaps: (async () => ({
        verified_binaries: ["nwn2server"],
        verified_toolchains: ["vc8_sp1"],
      })) as never,
      aesirApiKey: "ak_test",
      onEvent: (e) => events.push(e as unknown as Record<string, unknown>),
    })
    await pool.start()
    await waitFor(() => pool.getState().matches >= 1, "real-wire claim matched")
    await pool.stop()

    expect(calls.claim.length).toBeGreaterThanOrEqual(1)
    expect(sessions.length).toBe(1)
    expect(sessions[0]!.binary).toBe("nwn2server")
    expect(sessions[0]!.unit).toBe("0x00419c20")
    // Object-map pack files staged to disk before the session ran:
    expect(seenPackDir.length).toBeGreaterThan(0)
    expect(await readFile(join(seenPackDir, "types.h"), "utf8")).toBe("// types")
    expect(await readFile(join(seenPackDir, "asm.txt"), "utf8")).toBe("push ebp")
    expect(await readFile(join(seenPackDir, "pack.h"), "utf8")).toBe("// pack")
    // No spinning: list_bands was not hammered (a handful of calls max:
    // start + stale-recovery status path + claim loop).
    expect(calls.listBands).toBeLessThanOrEqual(5)
  })

  test("no matching band emits a clear info message and backs off (does not spin)", async () => {
    const workspace = await tmpDir()
    let bandsCalls = 0
    const coord = {
      async startHere(caps: Record<string, unknown>) {
        return { session_caps: caps }
      },
      async status() {
        return { handle: "tester", tier: "new", claims: [], tier_limits: { open_claims: 4 } }
      },
      async listBands() {
        bandsCalls++
        return [] as Array<Record<string, unknown>>
      },
      async listUnits() {
        return []
      },
      async claim() {
        throw new Error("must not be called")
      },
      async giveup() {
        return {}
      },
    }
    const driver: SessionDriver = { async run() { return { outcome: "completed" } } }
    const events: Array<Record<string, unknown>> = []
    const pool = new AesirHybridPool({
      coordClient: coord as never,
      sessionDriver: driver,
      workspace,
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      hostName: "TESTBOX-99",
      workerCount: 1,
      startStaggerMs: 0,
      pollDelayMs: 5,
      noOpenBandBackoffMs: 50,
      unitTimeoutMs: 60_000,
      runReportCaps: (async () => ({})) as never,
      aesirApiKey: "ak_test",
      onEvent: (e) => events.push(e as unknown as Record<string, unknown>),
    })
    await pool.start()
    await new Promise((r) => setTimeout(r, 200))
    await pool.stop()
    expect(
      events.some(
        (e) => e.kind === "info" && String(e.message).includes("No open functions matched"),
      ),
    ).toBe(true)
    // Backoff proof: with a 50ms backoff this stays small (a 1s/pollDelay
    // spin would keep calling at pollDelayMs; the key regression was an
    // unthrottled loop — here we assert calls are bounded by the backoff
    // window, not by pollDelay).
    expect(bandsCalls).toBeLessThanOrEqual(10)
  })
})

describe("defaultWorkspace uses <dataDir>/workspace (never cwd)", () => {
  test("defaultWorkspace(dataDir) joins workspace under the data dir", async () => {
    const dataDir = await tmpDir()
    const ws = defaultWorkspace(dataDir)
    expect(ws).toBe(join(dataDir, "workspace"))
    expect(ws).not.toBe(process.cwd())
  })

  test("controller without workspace lands under <dataDir>/workspace", async () => {
    const dataDir = await tmpDir()
    const controller = new AesirController({
      configStore: new AesirConfigStore({ dir: dataDir }),
      dataDir,
      coordClient: null,
      uiDir: join(dataDir, "ui"),
    })
    expect(controller.workspace).toBe(join(dataDir, "workspace"))
    expect(controller.workspace).not.toBe(process.cwd())
  })

  test("probeDiskSetup recognises a ready on-disk install", async () => {
    const ws = await tmpDir()
    await mkdir(join(ws, "scripts"), { recursive: true })
    // Real clExePath layout (setup_toolchain.py's VC80SP1 tree), NOT the old
    // wrong `.tools/msvc8/vc80sp1/cl.exe` shortcut path.
    const clDir = join(
      ws,
      ".tools",
      "msvc8",
      "vc80sp1",
      "Program Files",
      "Microsoft Visual Studio 8",
      "VC",
      "bin",
    )
    await mkdir(clDir, { recursive: true })
    await mkdir(join(ws, ".tools", "dxsdk_apr2006", "sdk", "Include"), { recursive: true })
    await writeFile(join(ws, "kit_manifest.json"), JSON.stringify({ kit_version: "2026-12-05.1" }), "utf8")
    await writeFile(join(ws, "scripts", "nwn2check.py"), "# checker\n", "utf8")
    await writeFile(join(clDir, "cl.exe"), "fake-cl", "utf8")
    // DirectX SDK header set staged alongside the compiler (both required).
    await writeFile(join(ws, ".tools", "dxsdk_apr2006", "sdk", "Include", "d3dx9.h"), "// d3dx9\n", "utf8")
    const probe = await probeDiskSetup(ws)
    expect(probe.kitReady).toBe(true)
    expect(probe.toolchainReady).toBe(true)
    expect(probe.clReady).toBe(true)
    expect(probe.dxsdkReady).toBe(true)
    expect(probe.checkerReady).toBe(true)
    expect(probe.kitVersion).toBe("2026-12-05.1")

    const controller = new AesirController({
      configStore: new AesirConfigStore({ dir: join(ws, "data") }),
      dataDir: join(ws, "data"),
      workspace: ws,
      coordClient: null,
      uiDir: join(ws, "ui"),
    })
    await controller.refreshDiskSetup()
    const status = controller.getSetupStatus()
    // Kit + real toolchain on disk flips the runtime to done (green badges).
    expect(controller.getSetupRuntime().stage).toBe("done")
    expect(controller.getSetupRuntime().toolchainOk).toBe(true)
    expect(status.toolchain_ok).toBe(true)
  })

  test("probeDiskSetup: kit alone or wrong cl path is NOT toolchain-ready; failed setup never flips green; real cl.exe without dxsdk IS ready", async () => {
    const ws = await tmpDir()
    await mkdir(join(ws, "scripts"), { recursive: true })
    await mkdir(join(ws, ".tools", "msvc8", "vc80sp1"), { recursive: true })
    await writeFile(join(ws, "kit_manifest.json"), JSON.stringify({ kit_version: "2026-12-05.1" }), "utf8")
    await writeFile(join(ws, "scripts", "nwn2check.py"), "# checker\n", "utf8")
    // Old WRONG shortcut path only — must not count as a staged compiler.
    await writeFile(join(ws, ".tools", "msvc8", "vc80sp1", "cl.exe"), "fake-cl-wrong-path", "utf8")

    const wrongPathProbe = await probeDiskSetup(ws)
    expect(wrongPathProbe.kitReady).toBe(true)
    expect(wrongPathProbe.checkerReady).toBe(true)
    expect(wrongPathProbe.clReady).toBe(false)
    expect(wrongPathProbe.dxsdkReady).toBe(false)
    expect(wrongPathProbe.toolchainReady).toBe(false)

    const controller = new AesirController({
      configStore: new AesirConfigStore({ dir: join(ws, "data") }),
      dataDir: join(ws, "data"),
      workspace: ws,
      coordClient: null,
      uiDir: join(ws, "ui"),
      runSetupFn: async () => {
        throw new Error("toolchain install exploded (fake)")
      },
    })
    await controller.refreshDiskSetup()
    expect(controller.getSetupRuntime().toolchainOk).toBe(false)
    expect(controller.getSetupRuntime().stage).not.toBe("done")
    expect(controller.getSetupStatus().toolchain_ok).toBe(false)

    // A failed setup must be preserved: a status poll / disk refresh whose
    // probe is still incomplete must never overwrite `failed` with `done`.
    await controller.runSetup()
    await waitFor(() => controller.getSetupRuntime().stage === "failed", "setup failed")
    await controller.refreshDiskSetup()
    const status = controller.getSetupStatus()
    expect(controller.getSetupRuntime().stage).toBe("failed")
    expect(controller.getSetupRuntime().toolchainOk).toBe(false)
    expect(status.stage).toBe("failed")
    expect(status.toolchain_ok).toBe(false)
    expect(controller.getStatus().setup.stage).toBe("failed")
    expect(controller.getStatus().setup.toolchain_ok).toBe(false)

    // Once the REAL cl.exe is installed (even without optional DirectX SDK
    // headers, matching `nwn2check.py --doctor` on VC8 rigs), the toolchain
    // probe flips ready and clears the prior failure cleanly.
    const clDir = join(
      ws,
      ".tools",
      "msvc8",
      "vc80sp1",
      "Program Files",
      "Microsoft Visual Studio 8",
      "VC",
      "bin",
    )
    await mkdir(clDir, { recursive: true })
    await writeFile(join(clDir, "cl.exe"), "fake-cl", "utf8")
    const clOnlyProbe = await probeDiskSetup(ws)
    expect(clOnlyProbe.kitReady).toBe(true)
    expect(clOnlyProbe.clReady).toBe(true)
    expect(clOnlyProbe.dxsdkReady).toBe(false)
    expect(clOnlyProbe.toolchainReady).toBe(true)
    await controller.refreshDiskSetup()
    expect(controller.getSetupRuntime().stage).toBe("done")
    expect(controller.getSetupRuntime().toolchainOk).toBe(true)
  })
})

describe("live worker activity telemetry", () => {
  test("SSE tool/check events update slot current_action/steps/checks and emit progress + snapshot", async () => {
    const workspace = await tmpDir()
    const coord = {
      async startHere(caps: Record<string, unknown>) {
        return { session_caps: caps }
      },
      async status() {
        return { handle: "tester", tier: "new", claims: [], tier_limits: { open_claims: 4 } }
      },
      async listBands() {
        return [{ binary: "nwn2server.exe", size_band: "128-255", open_funcs: 5, unlocked: true }]
      },
      async listUnits() {
        return [{ unit: "0x00419c20", binary: "nwn2server.exe", size: 164, state: "open", toolchain_id: "vc8_sp1" }]
      },
      async claim(req: Record<string, unknown>) {
        return {
          binary: String(req.binary ?? "nwn2server.exe"),
          unit: String(req.unit ?? "0x00419c20"),
          pack: { files: [{ path: "types.h", content: "// t" }] },
        }
      },
      async giveup() {
        return {}
      },
      async submit() {
        return {}
      },
    }
    let resolveRelease: (() => void) | null = null
    const gate = new Promise<void>((r) => {
      resolveRelease = r
    })
    const driver: SessionDriver = {
      async run(req) {
        // Simulate OpenCode SSE: tool call, checker run with a match %, edit.
        req.onActivity?.({
          kind: "tool",
          type: "session.tool.called",
          name: "read",
          sessionId: "ses_live",
          steps: 1,
          current_action: "AI reading assembly & writing C++…",
        })
        req.onActivity?.({
          kind: "tool",
          type: "session.tool.called",
          name: "nwn2check",
          sessionId: "ses_live",
          steps: 2,
          checks: 1,
          current_action: "Compiling with VC++ 2005 (nwn2check.py)…",
          bestPct: 42,
          matchPct: 42,
        })
        req.onActivity?.({
          kind: "thinking",
          type: "message.updated",
          sessionId: "ses_live",
          steps: 3,
        })
        await gate
        return { sessionId: "ses_live", outcome: "submitted", submitted: true, matched: true, attempts: 1, apiCalls: 3 }
      },
    }
    const events: Array<Record<string, unknown>> = []
    const pool = new AesirHybridPool({
      coordClient: coord as never,
      sessionDriver: driver,
      workspace,
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      hostName: "TESTBOX-99",
      workerCount: 1,
      maxMatches: 1,
      startStaggerMs: 0,
      pollDelayMs: 5,
      heartbeatMs: 10_000, // heartbeat disabled here; activity events drive it
      unitTimeoutMs: 60_000,
      runReportCaps: (async () => ({})) as never,
      aesirApiKey: "ak_test",
      onEvent: (e) => events.push(e as unknown as Record<string, unknown>),
    })
    await pool.start()
    // Slot telemetry reflects the simulated SSE activity while solving.
    await waitFor(() => {
      const w = pool.getState().workers[0] as unknown as Record<string, unknown>
      return Boolean(w && w.unit === "0x00419c20" && (w.checks as number) >= 1)
    }, "live checks on slot")
    const slot = pool.getState().workers[0] as unknown as Record<string, unknown>
    expect(slot.phase).toBeDefined()
    expect(slot.binary).toBe("nwn2server.exe")
    expect(slot.unit).toBe("0x00419c20")
    expect(slot.unit_size).toBe(164)
    expect(typeof slot.current_action).toBe("string")
    expect(slot.current_action as string).toContain("AI reading assembly")
    expect(slot.steps as number).toBeGreaterThanOrEqual(3)
    expect(slot.checks as number).toBeGreaterThanOrEqual(1)
    expect(slot.best_pct as number).toBeGreaterThanOrEqual(42)
    expect(slot.started_at).toBeTypeOf("number")

    const progressEvents = events.filter((e) => e.kind === "progress") as Array<Record<string, unknown>>
    expect(progressEvents.length).toBeGreaterThanOrEqual(3)
    const withTelemetry = progressEvents.filter(
      (e) => e.phase !== undefined && e.current_action !== undefined && e.unit === "0x00419c20",
    )
    expect(withTelemetry.length).toBeGreaterThanOrEqual(1)
    expect(withTelemetry.some((e) => e.current_action === "Claimed nwn2server.exe 0x00419c20 (164 B)")).toBe(true)
    expect(events.some((e) => e.kind === "snapshot")).toBe(true)
    // Series grew (activity points appended, never a flat line).
    expect(pool.getState().series.length).toBeGreaterThanOrEqual(3)

    resolveRelease!()
    await waitFor(() => pool.getState().matches >= 1, "telemetry match")
    await pool.stop()
  })

  test("controller forwards rich progress telemetry over the hub (scrubbed)", async () => {
    const root = await tmpDir()
    const dataDir = join(root, "data")
    const workspace = join(root, "workspace")
    await mkdir(workspace, { recursive: true })
    const controller = new AesirController({
      configStore: new AesirConfigStore({ dir: dataDir }),
      dataDir,
      workspace,
      coordClient: null,
      uiDir: join(root, "ui"),
    })
    const seen: Array<Record<string, unknown>> = []
    const unsub = controller.hub.subscribe((e) => seen.push(e as unknown as Record<string, unknown>))
    controller.hub.publish({
      kind: "progress",
      message: "Compiling with VC++ 2005 (nwn2check.py)…",
      worker: 0,
      attempt: 1,
      api_calls: 3,
      attempts: 1,
      phase: "compiling",
      binary: "nwn2server.exe",
      unit: "0x00419c20",
      unit_size: 164,
      current_action: "Compiling with VC++ 2005 (nwn2check.py)…",
      steps: 2,
      checks: 1,
      best_pct: 42,
      matches: 0,
      bytes_matched: 0,
      assists: 0,
    } as never)
    unsub()
    const evt = seen.find((e) => e.kind === "progress")
    expect(evt).toBeDefined()
    expect(evt!.phase).toBe("compiling")
    expect(evt!.current_action).toBe("Compiling with VC++ 2005 (nwn2check.py)…")
    expect(evt!.steps).toBe(2)
    expect(evt!.checks).toBe(1)
    expect(evt!.best_pct).toBe(42)
  })

  test("executeSetup stages verified binaries into <workspace>/game_data/bin", async () => {
    const root = await tmpDir()
    const gameDir = join(root, "game")
    await mkdir(gameDir, { recursive: true })
    const content = "fake-nwn2main-binary-content"
    await writeFile(join(gameDir, "nwn2main.exe"), content, "utf8")
    const hash = createHash("sha256").update(content).digest("hex")
    const knownPath = join(root, "known_binaries.json")
    await writeFile(knownPath, JSON.stringify({ release: "test", sha256: { "nwn2main.exe": hash } }), "utf8")
    const { verifyGameFolder } = await import("../../src/aesir/gog_detect")

    const dataDir = join(root, "data")
    const workspace = join(root, "workspace")
    await mkdir(workspace, { recursive: true })
    const controller = new AesirController({
      configStore: new AesirConfigStore({ dir: dataDir }),
      dataDir,
      workspace,
      coordClient: null,
      uiDir: join(root, "ui"),
      verifyFn: async (folder: string) => verifyGameFolder(folder, knownPath),
      runSetupFn: async () => undefined,
    })
    await controller.runSetup(gameDir)
    await waitFor(() => controller.getSetupRuntime().stage === "done", "setup done")
    expect(controller.getSetupRuntime().game?.ok).toBe(true)
    const staged = await readFile(join(workspace, "game_data", "bin", "nwn2main.exe"), "utf8")
    expect(staged).toBe(content)
  })
})
