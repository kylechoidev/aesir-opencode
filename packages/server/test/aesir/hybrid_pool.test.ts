import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { deriveWorkerAgentId } from "../../src/aesir/agent_id"
import { CoordError } from "../../src/aesir/coord_client"
import {
  AesirHybridPool,
  OpenCodeSessionDriver,
  autoWorkerCount,
  type SessionDriver,
  type SessionRunRequest,
  type SessionRunResult,
} from "../../src/aesir/hybrid_pool"
import { getAesirProvider } from "../../src/aesir/providers"

const STRICT_RE = /^[A-Za-z0-9._-]{1,32}$/
const HOST = "TESTBOX-99"

async function waitFor(cond: () => boolean, label = "condition", timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

interface RecordedClaim {
  req: Record<string, unknown>
}

function makeCoord(overrides: Record<string, unknown> = {}) {
  const calls = {
    startHere: [] as Record<string, unknown>[],
    status: 0,
    listBands: 0,
    listUnits: [] as Record<string, unknown>[],
    claim: [] as RecordedClaim[],
    giveup: [] as Record<string, unknown>[],
    submit: [] as Record<string, unknown>[],
  }
  const state = {
    bandsCalls: 0,
    claimHandler: null as ((req: Record<string, unknown>) => unknown) | null,
    statusHandler: null as (() => unknown) | null,
    bandsHandler: null as (() => unknown) | null,
    units: [
      { unit: "0x00010000", binary: "nwn2main.exe", fn_name: "FUN_00010000", size: 128, failed_attempts: 0, state: "open", toolchain_id: "vc8_sp1" },
      { unit: "0x00020000", binary: "nwn2main.exe", fn_name: "FUN_00020000", size: 64, failed_attempts: 0, state: "open", toolchain_id: "vc8_sp1" },
    ] as Record<string, unknown>[],
  }
  const coord = {
    calls,
    state,
    async startHere(caps: Record<string, unknown>): Promise<Record<string, unknown>> {
      calls.startHere.push(caps)
      return { session_caps: caps, verified_binaries: ["nwn2main.exe"], verified_toolchains: ["vc8_sp1"] }
    },
    async status() {
      calls.status++
      if (state.statusHandler) return state.statusHandler()
      return { handle: "tester", tier: "new", claims: [], tier_limits: { open_claims: 4 } }
    },
    async listBands() {
      calls.listBands++
      state.bandsCalls++
      if (state.bandsHandler) return state.bandsHandler()
      return [{ binary: "nwn2main.exe", size_band: "128-255", open_funcs: 10, unlocked: true }]
    },
    async listUnits(req: Record<string, unknown>) {
      calls.listUnits.push(req)
      return state.units
    },
    async claim(req: Record<string, unknown>) {
      calls.claim.push({ req })
      if (state.claimHandler) return state.claimHandler(req)
      const unit = String(req.unit ?? state.units[0]!.unit)
      return {
        binary: String(req.binary ?? "nwn2main.exe"),
        unit,
        pack: {
          files: [
            { path: "types.h", content: "// types for unit" },
            { path: "target.cpp", content: "// starter\n" },
          ],
          source_path: undefined,
        },
      }
    },
    async giveup(req: Record<string, unknown>) {
      calls.giveup.push(req)
      return {}
    },
    async submit(req: Record<string, unknown>) {
      calls.submit.push(req)
      return {}
    },
    ...overrides,
  }
  return coord
}

function fakeCaps() {
  return async (
    _ws: string,
    _py: unknown,
    opts: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => ({
    agent_id: String(opts.agentId ?? opts.agent_id ?? ""),
    verified_binaries: ["nwn2main.exe"],
    verified_toolchains: ["vc8_sp1"],
  })
}

async function makePool(opts: {
  coord: ReturnType<typeof makeCoord>
  driver: SessionDriver
  providerId?: string
  model?: string
  workerCount?: number
  maxMatches?: number
  maxApiCalls?: number
  events?: unknown[]
  extra?: Record<string, unknown>
}) {
  const workspace = await mkdtemp(join(tmpdir(), "aesir-hybrid-"))
  const pool = new AesirHybridPool({
    coordClient: opts.coord as never,
    sessionDriver: opts.driver,
    workspace,
    providerId: opts.providerId ?? "meta_ember",
    model: opts.model ?? "muse-ember-1.1",
    hostName: HOST,
    workerCount: opts.workerCount ?? 1,
    maxMatches: opts.maxMatches ?? 50,
    maxApiCalls: opts.maxApiCalls ?? 200,
    startStaggerMs: 0,
    pollDelayMs: 5,
    unitTimeoutMs: 60_000,
    runReportCaps: fakeCaps() as never,
    aesirApiKey: "ak_test_key_1234",
    onEvent: (e) => (opts.events as unknown[])?.push(e),
    ...(opts.extra ?? {}),
  })
  return { pool, workspace }
}

describe("autoWorkerCount", () => {
  test("max(1, min(cores, tier, 12)) grid", () => {
    expect(autoWorkerCount(8, 4)).toBe(4)
    expect(autoWorkerCount(20, 4)).toBe(4)
    expect(autoWorkerCount(2, 16)).toBe(2)
    expect(autoWorkerCount(100, 16, 12)).toBe(12)
    expect(autoWorkerCount(0, 4)).toBe(1)
    expect(autoWorkerCount(undefined, 3)).toBe(3)
    expect(autoWorkerCount(null, 2)).toBe(2)
    expect(autoWorkerCount(5, 0)).toBeGreaterThanOrEqual(1)
  })
})

describe("model-scoped agent_id across provider switches", () => {
  test("Meta Ember -> Gemini -> Anthropic identities are distinct, <=32, and never collide", async () => {
    const coord = makeCoord()
    const driver: SessionDriver = { async run() { return { outcome: "completed" } } }
    const meta = await makePool({ coord, driver, providerId: "meta_ember", model: "muse-ember-1.1" })
    const gemini = await makePool({ coord, driver, providerId: "gemini", model: "gemini-2.5-flash" })
    const anthropic = await makePool({ coord, driver, providerId: "anthropic", model: "claude-sonnet-4-5" })

    const ids = [meta.pool, gemini.pool, anthropic.pool].map((p) => p.identityForWorker(0))
    const agentIds = ids.map((i) => i.agentId)
    expect(new Set(agentIds).size).toBe(3)
    for (const id of agentIds) {
      expect(id).toMatch(STRICT_RE)
      expect(id.length).toBeLessThanOrEqual(32)
      expect(id.endsWith("-w1")).toBe(true)
      expect(id.startsWith("testbox-99-")).toBe(true)
    }
    const claimModels = ids.map((i) => i.claimModel)
    expect(new Set(claimModels).size).toBe(3)
    expect(claimModels[0]).toBe("meta_ember:muse-ember-1.1")
    expect(claimModels[1]).toBe("gemini:gemini-2.5-flash")
    expect(claimModels[2]).toBe("anthropic:claude-sonnet-4-5")
    // Worker slots also distinct within a provider.
    expect(meta.pool.identityForWorker(1).agentId).not.toBe(meta.pool.identityForWorker(0).agentId)
    expect(meta.pool.identityForWorker(1).agentId.endsWith("-w2")).toBe(true)
    // Cross-check against the canonical derivation.
    expect(
      deriveWorkerAgentId({ providerId: "meta_ember", modelId: "muse-ember-1.1", workerIndex: 1, hostName: HOST }).agentId,
    ).toBe(agentIds[0])
  })

  test("Meta Ember has zero restrictions (no cutoff / auto-stop)", () => {
    const preset = getAesirProvider("meta_ember")!
    expect(preset.cutoffDate).toBeNull()
    expect(preset.autoStop).toBe(false)
    expect(preset.warningModal).toBe(false)
    expect(preset.restrictions).toEqual([])
    expect(preset.promotion).toBeNull()
  })
})

describe("stale claim recovery", () => {
  test("worker 0 releases sibling claims with each claim's OWN agent_id, ignoring foreign machines", async () => {
    const coord = makeCoord()
    const driver: SessionDriver = { async run() { return { outcome: "completed" } } }
    const { pool } = await makePool({ coord, driver, workerCount: 2 })
    coord.state.bandsHandler = () => []
    const baseId = pool.identityForWorker(0).baseId
    const ownW1 = pool.identityForWorker(0).agentId
    const ownW2 = pool.identityForWorker(1).agentId
    coord.state.statusHandler = () => ({
      handle: "tester",
      tier: "new",
      tier_limits: { open_claims: 4 },
      claims: [
        { agent_id: ownW1, binary: "nwn2main.exe", unit: "0x00010000" },
        { agent_id: ownW2, binary: "nwn2main.exe", unit: "0x00020000" },
        { agent_id: "otherhost-abcd1234-w1", binary: "nwn2main.exe", unit: "0x00030000" },
        { agent_id: `${baseId}-w9`, binary: "nwn2server.exe", unit: "0x00040000" },
      ],
    })

    const started = await pool.start()
    expect(started.pool_size).toBe(2)
    expect(started.agent_ids).toEqual([ownW1, ownW2])

    await waitFor(() => coord.calls.giveup.length >= 3, "stale giveups")
    const released = coord.calls.giveup.filter((g) => g.reason === "recovered_stale_client_claim")
    expect(released.length).toBe(3)
    // Each stale claim released with its OWN id — w2's claim must not be
    // released under w1's id (the Python bug this fixes).
    expect(released).toContainEqual(expect.objectContaining({ agentId: ownW1, unit: "0x00010000" }))
    expect(released).toContainEqual(expect.objectContaining({ agentId: ownW2, unit: "0x00020000" }))
    expect(released).toContainEqual(expect.objectContaining({ agentId: `${baseId}-w9`, unit: "0x00040000" }))
    expect(released.some((g) => String(g.agentId).startsWith("otherhost"))).toBe(false)
    // start_here ran per worker with that worker's model-scoped id.
    expect(coord.calls.startHere.length).toBe(2)
    expect(coord.calls.startHere.map((c) => c.agent_id).sort()).toEqual([ownW1, ownW2].sort())

    await pool.stop()
  })
})

describe("1 unit = 1 fresh session lifecycle", () => {
  test("claim -> fresh session per unit -> match increments counters & graph series; pack staged before session", async () => {
    const coord = makeCoord()
    const sessions: SessionRunRequest[] = []
    const packChecks: boolean[] = []
    let counter = 0
    const driver: SessionDriver = {
      async run(req: SessionRunRequest): Promise<SessionRunResult> {
        counter++
        sessions.push(req)
        // Pack + work dirs must already be staged when the session starts.
        const types = await readFile(join(req.packDir, "types.h"), "utf8").catch(() => "")
        const srcStat = await stat(req.sourcePath).catch(() => null)
        packChecks.push(types.includes("types for unit") && srcStat !== null)
        expect(req.prompt).toContain(req.unit)
        expect(req.permissions.some((p) => p.action === "shell" && p.effect === "deny")).toBe(true)
        expect(req.mcp.headers.Authorization).toBe("Bearer ak_test_key_1234")
        expect(req.mcp.url).toBe("https://nwn2.dnd35tools.top/mcp")
        return {
          sessionId: `ses_fresh_${counter}`,
          outcome: "submitted",
          submitted: true,
          matched: true,
          attempts: 2,
          apiCalls: 3,
        }
      },
    }
    const events: Record<string, unknown>[] = []
    const { pool, workspace } = await makePool({ coord, driver, maxMatches: 2, events: events as never })
    const started = await pool.start()
    const expectedId = pool.identityForWorker(0).agentId
    expect(started.agent_ids).toEqual([expectedId])

    await waitFor(() => pool.getState().matches >= 2, "two matches")
    await pool.stop()

    expect(sessions.length).toBe(2)
    // Fresh session per unit: distinct session ids, units, titles, controllers.
    expect(sessions[0]!.unit).not.toBe(sessions[1]!.unit)
    expect(sessions[0]!.title).not.toBe(sessions[1]!.title)
    expect(sessions[0]!.signal).not.toBe(sessions[1]!.signal)
    expect(packChecks).toEqual([true, true])
    // Claim used model-scoped id + colon model.
    expect(coord.calls.claim.length).toBeGreaterThanOrEqual(2)
    for (const c of coord.calls.claim) {
      expect(c.req.agentId).toBe(expectedId)
      expect(c.req.model).toBe("meta_ember:muse-ember-1.1")
    }
    const state = pool.getState()
    expect(state.matches).toBe(2)
    expect(state.bytes).toBeGreaterThan(0)
    expect(state.apiCalls).toBeGreaterThanOrEqual(2)
    expect(state.series.length).toBeGreaterThanOrEqual(2)
    expect(state.graphSeries.length).toBe(state.series.length)
    expect(state.series[state.series.length - 1]).toMatchObject({ matches: 2 })
    // Submitted units are NOT given up.
    expect(coord.calls.giveup).toEqual([])
    // SSE-ish events emitted.
    expect(events.some((e) => e.kind === "match")).toBe(true)
    expect(events.some((e) => e.kind === "account")).toBe(true)
    expect(events.some((e) => e.kind === "snapshot")).toBe(true)
    // Work dirs exist on disk, AND P0-B canonical decomp/ layout is used:
    // packDir = decomp/packs/<bin>/<canonicalUnit>, sourcePath = decomp/<bin>/<canonicalUnit>.cpp
    expect((await stat(join(workspace, "work"))).isDirectory()).toBe(true)
    expect(sessions[0]!.packDir).toBe(join(workspace, "decomp", "packs", "nwn2main.exe", "0x10000"))
    expect(sessions[0]!.sourcePath).toBe(join(workspace, "decomp", "nwn2main.exe", "0x10000.cpp"))
    // Session permissions allow editing the exact claimed decomp/*.cpp file but NOT decomp/packs/ or other units
    const perms0 = sessions[0]!.permissions
    expect(perms0.some((p) => p.action === "edit" && p.resource === "decomp/nwn2main.exe/0x10000.cpp" && p.effect === "allow")).toBe(true)
    expect(perms0.some((p) => p.action === "edit" && p.resource.includes("decomp/packs") && p.effect === "allow")).toBe(false)
  })

  test("unsubmitted session triggers clean giveup (zero penalty), no match counted", async () => {
    const coord = makeCoord()
    coord.state.bandsHandler = () => {
      // Idle after the first band so the loop cannot re-claim in a spin.
      return coord.state.bandsCalls <= 1
        ? [{ binary: "nwn2main.exe", size_band: "128-255", open_funcs: 5, unlocked: true }]
        : []
    }
    const driver: SessionDriver = {
      async run(req: SessionRunRequest): Promise<SessionRunResult> {
        req.onEvent?.({ kind: "tool", name: "nwn2check", sessionId: "ses_x" })
        return { sessionId: "ses_x", outcome: "completed", submitted: false, matched: false, attempts: 1 }
      },
    }
    const { pool } = await makePool({ coord, driver, maxMatches: 5, maxApiCalls: 1 })
    await pool.start()
    await waitFor(() => coord.calls.giveup.length >= 1, "giveup")
    await pool.stop()

    expect(pool.getState().matches).toBe(0)
    const giveups = coord.calls.giveup.filter((g) => g.unit === "0x00010000")
    expect(giveups.length).toBe(1)
    expect(giveups[0]).toMatchObject({
      binary: "nwn2main.exe",
      agentId: pool.identityForWorker(0).agentId,
    })
    expect(String(giveups[0]!.reason)).toMatch(/^[a-z0-9_]+$/i)
  })

  test("409 claim race on first candidate falls through to the next candidate", async () => {
    const coord = makeCoord()
    let claimTries = 0
    coord.state.claimHandler = (req) => {
      claimTries++
      if (String(req.unit) === "0x00010000") {
        throw new CoordError({ status: 409, code: "already_claimed", message: "race lost" })
      }
      return {
        binary: "nwn2main.exe",
        unit: String(req.unit),
        pack: { files: [{ path: "types.h", content: "// t" }] },
      }
    }
    const seenUnits: string[] = []
    const driver: SessionDriver = {
      async run(req) {
        seenUnits.push(req.unit)
        return { outcome: "submitted", submitted: true, sessionId: "ses_race" }
      },
    }
    const { pool } = await makePool({ coord, driver, maxMatches: 1 })
    await pool.start()
    await waitFor(() => pool.getState().matches >= 1, "match after race")
    await pool.stop()
    expect(claimTries).toBeGreaterThanOrEqual(2)
    expect(seenUnits).toEqual(["0x00020000"])
  })
})

describe("stop()", () => {
  test("aborts the in-flight session and releases the active claim cleanly (exactly once)", async () => {
    const coord = makeCoord()
    let startedSession: Promise<void>
    let resolveStarted!: () => void
    startedSession = new Promise<void>((r) => { resolveStarted = r })
    let sawAbort = false
    let driverAbortCalled = false
    const driver: SessionDriver = {
      async run(req: SessionRunRequest): Promise<SessionRunResult> {
        resolveStarted()
        return await new Promise<SessionRunResult>((resolvePromise) => {
          req.signal.addEventListener("abort", () => {
            sawAbort = true
            resolvePromise({ outcome: "aborted", sessionId: "ses_stop" })
          }, { once: true })
          // Safety net so a broken abort cannot hang the suite forever.
          setTimeout(() => resolvePromise({ outcome: "aborted", sessionId: "ses_stop" }), 4000)
        })
      },
      async abort() {
        driverAbortCalled = true
      },
    }
    const { pool } = await makePool({ coord, driver })
    await pool.start()
    await startedSession
    await waitFor(() => pool.getState().workers[0]?.current?.unit === "0x00010000", "active claim")

    const t0 = Date.now()
    await pool.stop()
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(5000)
    expect(sawAbort).toBe(true)
    expect(driverAbortCalled).toBe(true)

    const giveups = coord.calls.giveup.filter((g) => g.unit === "0x00010000")
    expect(giveups.length).toBe(1)
    expect(giveups[0]).toMatchObject({ agentId: pool.identityForWorker(0).agentId, reason: "user_paused" })
    expect(pool.getState().phase).toBe("paused")
    expect(pool.getState().running).toBe(false)
    // Idempotent second stop.
    await pool.stop()
  })
})

describe("agent_model fails fast", () => {
  test("409 agent_model does not spin as a claim race: one claim, pool stops, driver never runs", async () => {
    const coord = makeCoord()
    coord.state.claimHandler = () => {
      throw new CoordError({ status: 409, code: "agent_model", message: "agent keeps its model" })
    }
    let driverRuns = 0
    const driver: SessionDriver = {
      async run() {
        driverRuns++
        return { outcome: "completed" }
      },
    }
    const events: Record<string, unknown>[] = []
    const { pool } = await makePool({ coord, driver, events: events as never })
    await pool.start()
    await waitFor(() => pool.getState().phase === "paused" || pool.fatal !== null, "pool fatal/paused")
    // Give a spinning implementation a chance to betray itself.
    await new Promise((r) => setTimeout(r, 120))
    expect(coord.calls.claim.length).toBe(1)
    expect(driverRuns).toBe(0)
    expect(events.some((e) => e.kind === "error" && /agent_model/.test(String(e.message)))).toBe(true)
    await pool.stop()
    expect(coord.calls.claim.length).toBe(1)
  })
})

describe("explicit empty attestation fails fast (no 10s listBands loop)", () => {
  async function expectExplicitEmptyAttestationFailsFast(
    sessionCaps: Record<string, unknown>,
    messageRe: RegExp,
  ): Promise<void> {
    const coord = makeCoord()
    // Override startHere entirely: the coordinator verified NOTHING, and it
    // says so explicitly with empty arrays on `session_caps`.
    coord.startHere = async (caps: Record<string, unknown>) => {
      coord.calls.startHere.push(caps)
      return { session_caps: { ...sessionCaps } }
    }
    let driverRuns = 0
    const driver: SessionDriver = {
      async run() {
        driverRuns++
        return { outcome: "completed" }
      },
    }
    const events: Record<string, unknown>[] = []
    const { pool } = await makePool({ coord, driver, events: events as never })
    await pool.start()
    await waitFor(() => pool.fatal !== null, "fatal attestation error")
    await new Promise((r) => setTimeout(r, 150))
    expect(pool.fatal).toMatch(messageRe)
    expect(pool.fatal).toMatch(/setup|toolchain/i)
    expect(
      events.some(
        (e) =>
          e.kind === "error" &&
          messageRe.test(String(e.message)) &&
          (e as { fatal?: unknown }).fatal === true,
      ),
    ).toBe(true)
    expect(pool.getState().running).toBe(false)
    expect(coord.calls.listBands).toBe(0)
    expect(coord.state.bandsCalls).toBe(0)
    expect(coord.calls.claim.length).toBe(0)
    expect(driverRuns).toBe(0)
    await pool.stop()
    expect(coord.calls.listBands).toBe(0)
  }

  test("verified_toolchains: [] -> fatal setup/toolchain error, zero listBands calls", async () => {
    await expectExplicitEmptyAttestationFailsFast(
      {
        verified_toolchains: [],
        verified_binaries: ["nwn2main"],
        rejected_hashes: ["toolchain:vc8_sp1:missing"],
      },
      /Attestation failed|verified 0 toolchain/i,
    )
  })

  test("verified_binaries: [] -> fatal, zero listBands calls", async () => {
    await expectExplicitEmptyAttestationFailsFast(
      {
        verified_toolchains: ["vc8_sp1"],
        verified_binaries: [],
        rejected_hashes: ["binary:nwn2main:missing"],
      },
      /Attestation failed|verified 0 toolchain/i,
    )
  })
})

describe("bounded exhaustedSlots cooldown recovers after expiry", () => {
  test("404 nothing_open cooldown (slotCooldownMs) expires and the same band claims a newly opened unit", async () => {
    const coord = makeCoord()
    let claimTries = 0
    const seenUnits: string[] = []
    coord.state.claimHandler = (req) => {
      claimTries++
      if (claimTries === 1) {
        // First claim in the band: nothing open (yet). This puts
        // `nwn2main.exe|128-255` on the short local cooldown.
        throw new CoordError({ status: 404, code: "nothing_open", message: "nothing open" })
      }
      return {
        binary: "nwn2main.exe",
        unit: String(req.unit ?? "0x00010000"),
        pack: { files: [{ path: "types.h", content: "// t" }] },
      }
    }
    const driver: SessionDriver = {
      async run(req) {
        seenUnits.push(req.unit)
        return { outcome: "submitted", submitted: true, sessionId: "ses_cooldown" }
      },
    }
    const events: Record<string, unknown>[] = []
    const { pool } = await makePool({
      coord,
      driver,
      maxMatches: 1,
      events: events as never,
      extra: {
        // Short bounded cooldown + short no-band backoff so the test runs in
        // well under a second while still exercising expiry (not the 2-min
        // default TTL, and not a permanent blacklist).
        slotCooldownMs: 30,
        noOpenBandBackoffMs: 40,
        pollDelayMs: 5,
      },
    })
    await pool.start()
    // The worker must survive the cooldown and eventually claim in the SAME
    // band instead of looping forever with the slot blacklisted.
    await waitFor(() => pool.getState().matches >= 1, "match after cooldown expiry", 6000)
    await pool.stop()

    expect(claimTries).toBeGreaterThanOrEqual(2)
    expect(seenUnits).toEqual(["0x00010000"])
    expect(pool.fatal).toBeNull()
    expect(coord.calls.listBands).toBeGreaterThanOrEqual(2)
  })
})

describe("gemini preset", () => {
  test("gemini models include gemini-3.8-flash while defaultModel stays gemini-2.5-flash", () => {
    const preset = getAesirProvider("gemini")!
    expect(preset).toBeDefined()
    expect(preset.models).toContain("gemini-3.8-flash")
    expect(preset.models).toContain("gemini-2.5-flash")
    expect(preset.defaultModel).toBe("gemini-2.5-flash")
  })
})

describe("injected prompt builder", () => {
  test("opts.buildUnitSolvePrompt receives the unit context and its prompt reaches the driver", async () => {
    const coord = makeCoord()
    let capturedPrompt = ""
    let capturedPerms: unknown = null
    const driver: SessionDriver = {
      async run(req) {
        capturedPrompt = req.prompt
        capturedPerms = req.permissions
        return { outcome: "submitted", submitted: true, sessionId: "ses_inj" }
      },
    }
    const { pool } = await makePool({
      coord,
      driver,
      maxMatches: 1,
      extra: {
        buildUnitSolvePrompt: (input: Record<string, unknown>) => {
          expect(input.binary).toBe("nwn2main.exe")
          expect(input.claimModel).toBe("meta_ember:muse-ember-1.1")
          return `custom prompt for ${String(input.unit)}`
        },
        // PERM-02: an injected ruleset that lacks the mandatory lockdown
        // denies (webfetch/task/execute/external_directory) must be
        // REJECTED and replaced with the validated fallback builder — the
        // pool must never accept a host/test ruleset verbatim.
        buildAesirSessionPermissions: () => [{ action: "shell", resource: "*", effect: "deny" }],
      },
    })
    await pool.start()
    await waitFor(() => pool.getState().matches >= 1, "injected-builder match")
    await pool.stop()
    expect(capturedPrompt).toContain("custom prompt for")
    // The unvalidated injected ruleset must have been replaced by the
    // fallback lockdown rules (mandatory denies present).
    const perms = capturedPerms as Array<{ action: string; resource: string; effect: string }>
    expect(Array.isArray(perms)).toBe(true)
    expect(perms.some((r) => r.action === "webfetch" && r.resource === "*" && r.effect === "deny")).toBe(true)
    expect(perms.some((r) => r.action === "task" && r.resource === "*" && r.effect === "deny")).toBe(true)
    expect(perms.some((r) => r.action === "execute" && r.resource === "*" && r.effect === "deny")).toBe(true)
    expect(perms.some((r) => (r.action === "bash" || r.action === "shell") && r.effect === "allow" && r.resource.startsWith("*"))).toBe(false)
  })
})

describe("safety-net submit (matched but not MCP-submitted)", () => {
  const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

  test("sends the disk source + captured MATCH-BYTES verdict; hash mismatch falls back to giveup", async () => {
    const coord = makeCoord()
    const driverSource = "// driver-returned copy (never verified)\nvoid driver_copy() {}\n"
    const driver: SessionDriver = {
      async run(req: SessionRunRequest): Promise<SessionRunResult> {
        // The session leaves its matched source on disk; the driver hands
        // back an unverified copy whose hash does NOT match the verdict.
        const onDisk = `// matched source for ${req.unit}\nvoid matched() {}\n`
        await writeFile(req.sourcePath, onDisk, "utf8")
        return {
          sessionId: "ses_safety",
          outcome: "completed",
          matched: true,
          submitted: false,
          source: driverSource,
          verdict: {
            verdict: "MATCH-BYTES",
            binary: req.binary,
            unit: req.unit,
            src_sha256: sha256(onDisk),
            diff_bytes: 0,
          },
          attempts: 1,
          apiCalls: 1,
        }
      },
    }
    const { pool } = await makePool({ coord, driver, maxMatches: 1 })
    await pool.start()
    await waitFor(() => coord.calls.submit.length >= 1, "safety-net submit")
    await pool.stop()

    expect(coord.calls.submit.length).toBe(1)
    const sent = coord.calls.submit[0]!
    expect(sent.binary).toBe("nwn2main.exe")
    expect(sent.unit).toBe("0x00010000")
    // The exact on-disk bytes the checker verified — not the driver's copy.
    expect(String(sent.source)).toContain("matched source for 0x00010000")
    expect(String(sent.source)).not.toContain("driver-returned copy")
    expect(sent.sourceCode).toBe(sent.source)
    expect(sent.verdict).toMatchObject({ verdict: "MATCH-BYTES", binary: "nwn2main.exe", unit: "0x00010000" })
    expect(sha256(String(sent.source))).toBe((sent.verdict as { src_sha256: string }).src_sha256)
    // Accepted submit: no giveup for the matched unit.
    expect(coord.calls.giveup.some((g) => g.unit === "0x00010000")).toBe(false)
  })

  test("no verdict matching the on-disk source -> never submits; clean giveup instead", async () => {
    const coord = makeCoord()
    const driver: SessionDriver = {
      async run(req: SessionRunRequest): Promise<SessionRunResult> {
        await writeFile(req.sourcePath, "// changed after the matching run\n", "utf8")
        return {
          sessionId: "ses_stale",
          outcome: "completed",
          matched: true,
          submitted: false,
          source: "// changed after the matching run\n",
          verdict: {
            verdict: "MATCH-BYTES",
            binary: req.binary,
            unit: req.unit,
            src_sha256: sha256("// the bytes the checker actually verified\n"),
            diff_bytes: 0,
          },
          attempts: 1,
          apiCalls: 1,
        }
      },
    }
    const { pool } = await makePool({ coord, driver, maxMatches: 5, maxApiCalls: 1 })
    await pool.start()
    await waitFor(() => coord.calls.giveup.length >= 1, "safety-net giveup")
    await pool.stop()

    // A submit whose sha256(source) != verdict.src_sha256 is a guaranteed
    // 400 live; the pool must not send it, and must not strand the claim.
    expect(coord.calls.submit).toEqual([])
    const giveups = coord.calls.giveup.filter((g) => g.unit === "0x00010000")
    expect(giveups.length).toBe(1)
    expect(giveups[0]).toMatchObject({ binary: "nwn2main.exe", reason: "unit_not_submitted" })
  })
})

describe("OpenCodeSessionDriver (mock fetch)", () => {
  test("attaches MCP with Bearer, creates session with model+permissions, prompts, waits, reports submitted", async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = []
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET"
      const body = init.body ? JSON.parse(String(init.body)) : undefined
      requests.push({ method, url: String(url), body })
      const u = String(url)
      if (u.includes("/api/event")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder()
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e1", type: "server.connected", created: 1, data: { stream: "s1" } })}\n\n`))
            // Canonical V2 tool lifecycle (schema session-event Tool.*): the
            // name rides input.started, the MCP submit arguments ride
            // tool.called, and `submitted` is only credited on the
            // tool.success result — correlating all three by call `id`.
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e2", type: "session.tool.input.started", created: 2, data: { sessionID: "ses_drv", assistantMessageID: "msg_1", id: "call_submit", name: "nwn2_submit" } })}\n\n`))
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e2b", type: "session.tool.called", created: 2, data: { sessionID: "ses_drv", assistantMessageID: "msg_1", id: "call_submit", input: {}, executed: false } })}\n\n`))
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e2c", type: "session.tool.success", created: 3, data: { sessionID: "ses_drv", assistantMessageID: "msg_1", id: "call_submit", content: [{ type: "text", text: "submitted" }], executed: true } })}\n\n`))
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e3", type: "session.execution.succeeded", created: 4, data: { sessionID: "ses_drv" } })}\n\n`))
            controller.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (u.includes("/api/experimental/mcp/")) {
        return Response.json({ ok: true })
      }
      if (u.includes("/api/mcp")) {
        return Response.json({ data: [{ name: "nwn2", status: { status: "connected" } }] })
      }
      if (u.includes("/api/model")) {
        return Response.json({ data: [{ providerID: "meta_ember", id: "muse-ember-1.1" }] })
      }
      if (u.endsWith("/api/session")) {
        return Response.json({ data: { id: "ses_drv", model: body?.model } })
      }
      if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
      if (u.includes("/wait")) {
        await new Promise((r) => setTimeout(r, 60))
        return Response.json({ data: {} })
      }
      if (u.includes("/message")) {
        return Response.json({ data: [{ text: "MATCH-BYTES submitted" }] })
      }
      return Response.json({}, { status: 404 })
    }) as typeof fetch

    const driver = new OpenCodeSessionDriver({
      baseUrl: "http://127.0.0.1:40999",
      password: "testpw",
      fetchImpl,
      pollIntervalMs: 5,
    })
    const result = await driver.run({
      workerIndex: 0,
      workerNumber: 1,
      worker: 0,
      agentId: "testbox-99-abcd1234-w1",
      agent_id: "testbox-99-abcd1234-w1",
      title: "aesir:nwn2main.exe:0x00010000",
      providerId: "meta_ember",
      providerID: "meta_ember",
      opencodeProviderId: "meta_ember",
      model: "muse-ember-1.1",
      modelId: "muse-ember-1.1",
      modelID: "muse-ember-1.1",
      normalizedModel: "muse-ember-1.1",
      claimModel: "meta_ember:muse-ember-1.1",
      binary: "nwn2main.exe",
      unit: "0x00010000",
      workspace: "/tmp/aesir-drv-test",
      cwd: "/tmp/aesir-drv-test/work",
      packDir: "/tmp/aesir-drv-test/packs",
      pack_dir: "/tmp/aesir-drv-test/packs",
      workDir: "/tmp/aesir-drv-test/work",
      outputDir: "/tmp/aesir-drv-test/work",
      work_dir: "/tmp/aesir-drv-test/work",
      sourcePath: "/tmp/aesir-drv-test/work/x.cpp",
      source_path: "/tmp/aesir-drv-test/work/x.cpp",
      prompt: "solve the unit",
      permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      permission: [{ action: "shell", resource: "*", effect: "deny" }],
      mcp: {
        serverName: "nwn2",
        name: "nwn2",
        type: "remote",
        url: "https://nwn2.dnd35tools.top/mcp",
        headers: { Authorization: "Bearer ak_secret_9999" },
        oauth: false,
        protocol: "auto",
      },
      mcpServer: {
        serverName: "nwn2",
        name: "nwn2",
        type: "remote",
        url: "https://nwn2.dnd35tools.top/mcp",
        headers: { Authorization: "Bearer ak_secret_9999" },
        oauth: false,
        protocol: "auto",
      },
      mcpServers: ["nwn2"],
      packFiles: [],
      signal: new AbortController().signal,
    })

    expect(result.sessionId).toBe("ses_drv")
    expect(result.submitted).toBe(true)
    const put = requests.find((r) => r.method === "PUT" && r.url.includes("/api/experimental/mcp/nwn2"))
    expect(put).toBeTruthy()
    expect((put!.body as Record<string, unknown>).config).toMatchObject({
      type: "remote",
      url: "https://nwn2.dnd35tools.top/mcp",
      headers: { Authorization: "Bearer ak_secret_9999" },
      oauth: false,
    })
    const create = requests.find((r) => r.method === "POST" && r.url.endsWith("/api/session"))
    expect(create).toBeTruthy()
    expect((create!.body as Record<string, unknown>).model).toEqual({ providerID: "meta_ember", id: "muse-ember-1.1" })
    expect((create!.body as Record<string, unknown>).permissions).toEqual([
      { action: "shell", resource: "*", effect: "deny" },
    ])
    expect(requests.some((r) => r.url.includes("/prompt"))).toBe(true)
    expect(requests.some((r) => r.url.includes("/wait"))).toBe(true)
  })

  test("dropped/rejected /wait (ECONNRESET + 408) retries instead of exiting early and completes when session submits", async () => {
    const requests: Array<{ method: string; url: string }> = []
    let waitCalls = 0
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
    const enc = new TextEncoder()

    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET"
      const u = String(url)
      requests.push({ method, url: u })
      if (u.includes("/api/event")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseController = controller
            controller.enqueue(
              enc.encode(`data: ${JSON.stringify({ id: "e1", type: "server.connected", created: 1, data: { stream: "s1" } })}\n\n`),
            )
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (u.includes("/api/experimental/mcp/")) return Response.json({ ok: true })
      if (u.includes("/api/mcp")) return Response.json({ data: [{ name: "nwn2", status: { status: "connected" } }] })
      if (u.includes("/api/model")) return Response.json({ data: [{ providerID: "meta_ember", id: "muse-ember-1.1" }] })
      if (u.endsWith("/api/session")) return Response.json({ data: { id: "ses_resilient" } })
      if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
      if (u.includes("/wait")) {
        waitCalls++
        if (waitCalls === 1) {
          const err = new Error("socket hang up") as Error & { code?: string }
          err.code = "ECONNRESET"
          throw err
        }
        if (waitCalls === 2) {
          return Response.json({ error: "request timeout" }, { status: 408 })
        }
        // 3rd /wait: emit nwn2_submit + session.execution.succeeded on SSE, then return 200.
        sseController?.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ id: "e2", type: "session.tool.input.started", created: 2, data: { sessionID: "ses_resilient", assistantMessageID: "msg_1", id: "call_sub", name: "nwn2_submit" } })}\n\n`,
          ),
        )
        sseController?.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ id: "e3", type: "session.tool.called", created: 3, data: { sessionID: "ses_resilient", assistantMessageID: "msg_1", id: "call_sub", input: {}, executed: false } })}\n\n`,
          ),
        )
        sseController?.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ id: "e4", type: "session.tool.success", created: 4, data: { sessionID: "ses_resilient", assistantMessageID: "msg_1", id: "call_sub", content: [{ type: "text", text: '{"ok":true}' }], executed: true } })}\n\n`,
          ),
        )
        sseController?.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ id: "e5", type: "session.execution.succeeded", created: 5, data: { sessionID: "ses_resilient" } })}\n\n`,
          ),
        )
        sseController?.close()
        return Response.json({ data: {} })
      }
      if (u.includes("/interrupt")) return Response.json({ ok: true })
      if (u.includes("/message")) return Response.json({ data: [{ text: "MATCH-BYTES submitted" }] })
      return Response.json({}, { status: 404 })
    }) as typeof fetch

    const driver = new OpenCodeSessionDriver({
      baseUrl: "http://127.0.0.1:40999",
      password: "testpw",
      fetchImpl,
      pollIntervalMs: 5,
      waitRetryDelayMs: 10,
    })
    const result = await driver.run({
      workerIndex: 0,
      workerNumber: 1,
      worker: 0,
      agentId: "testbox-99-abcd1234-w1",
      agent_id: "testbox-99-abcd1234-w1",
      title: "aesir:nwn2main.exe:0x00010000",
      providerId: "meta_ember",
      providerID: "meta_ember",
      opencodeProviderId: "meta_ember",
      model: "muse-ember-1.1",
      modelId: "muse-ember-1.1",
      modelID: "muse-ember-1.1",
      normalizedModel: "muse-ember-1.1",
      claimModel: "meta_ember:muse-ember-1.1",
      binary: "nwn2main.exe",
      unit: "0x00010000",
      workspace: "/tmp/aesir-drv-resilient",
      cwd: "/tmp/aesir-drv-resilient/work",
      packDir: "/tmp/aesir-drv-resilient/packs",
      pack_dir: "/tmp/aesir-drv-resilient/packs",
      workDir: "/tmp/aesir-drv-resilient/work",
      outputDir: "/tmp/aesir-drv-resilient/work",
      work_dir: "/tmp/aesir-drv-resilient/work",
      sourcePath: "/tmp/aesir-drv-resilient/work/x.cpp",
      source_path: "/tmp/aesir-drv-resilient/work/x.cpp",
      prompt: "solve the unit",
      permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      permission: [{ action: "shell", resource: "*", effect: "deny" }],
      mcp: {
        serverName: "nwn2",
        name: "nwn2",
        type: "remote",
        url: "https://nwn2.dnd35tools.top/mcp",
        headers: { Authorization: "Bearer ak_secret_9999" },
        oauth: false,
        protocol: "auto",
      },
      mcpServer: {
        serverName: "nwn2",
        name: "nwn2",
        type: "remote",
        url: "https://nwn2.dnd35tools.top/mcp",
        headers: { Authorization: "Bearer ak_secret_9999" },
        oauth: false,
        protocol: "auto",
      },
      mcpServers: ["nwn2"],
      packFiles: [],
      signal: new AbortController().signal,
    })

    expect(waitCalls).toBe(3)
    expect(result.outcome).toBe("completed")
    expect(result.submitted).toBe(true)
    expect(result.matched).toBe(true)
    // Session terminated cleanly with confirmed 2xx /wait + SSE terminal event:
    // never interrupt a cleanly completed session.
    expect(requests.some((r) => r.url.includes("/interrupt"))).toBe(false)
  })

  test("exiting without confirmed terminal SSE or 2xx /wait (e.g. 404) triggers /interrupt zombie guard", async () => {
    const requests: Array<{ method: string; url: string }> = []
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET"
      const u = String(url)
      requests.push({ method, url: u })
      if (u.includes("/api/event")) {
        // SSE stream opens and closes without delivering any terminal event.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder()
            controller.enqueue(
              enc.encode(`data: ${JSON.stringify({ id: "e1", type: "server.connected", created: 1, data: {} })}\n\n`),
            )
            controller.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (u.includes("/api/experimental/mcp/")) return Response.json({ ok: true })
      if (u.includes("/api/mcp")) return Response.json({ data: [{ name: "nwn2", status: { status: "connected" } }] })
      if (u.includes("/api/model")) return Response.json({ data: [{ providerID: "meta_ember", id: "muse-ember-1.1" }] })
      if (u.endsWith("/api/session")) return Response.json({ data: { id: "ses_gone" } })
      if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
      if (u.includes("/wait")) return Response.json({ error: "not_found" }, { status: 404 })
      if (u.includes("/interrupt")) return Response.json({ ok: true })
      if (u.includes("/message")) return Response.json({ data: [] })
      return Response.json({}, { status: 404 })
    }) as typeof fetch

    const driver = new OpenCodeSessionDriver({
      baseUrl: "http://127.0.0.1:40999",
      password: "testpw",
      fetchImpl,
      pollIntervalMs: 5,
      waitRetryDelayMs: 5,
    })
    const result = await driver.run({
      workerIndex: 0,
      workerNumber: 1,
      worker: 0,
      agentId: "testbox-99-abcd1234-w1",
      agent_id: "testbox-99-abcd1234-w1",
      title: "aesir:nwn2main.exe:0x00010000",
      providerId: "meta_ember",
      providerID: "meta_ember",
      opencodeProviderId: "meta_ember",
      model: "muse-ember-1.1",
      modelId: "muse-ember-1.1",
      modelID: "muse-ember-1.1",
      normalizedModel: "muse-ember-1.1",
      claimModel: "meta_ember:muse-ember-1.1",
      binary: "nwn2main.exe",
      unit: "0x00010000",
      workspace: "/tmp/aesir-drv-zombie",
      cwd: "/tmp/aesir-drv-zombie/work",
      packDir: "/tmp/aesir-drv-zombie/packs",
      pack_dir: "/tmp/aesir-drv-zombie/packs",
      workDir: "/tmp/aesir-drv-zombie/work",
      outputDir: "/tmp/aesir-drv-zombie/work",
      work_dir: "/tmp/aesir-drv-zombie/work",
      sourcePath: "/tmp/aesir-drv-zombie/work/x.cpp",
      source_path: "/tmp/aesir-drv-zombie/work/x.cpp",
      prompt: "solve the unit",
      permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      permission: [{ action: "shell", resource: "*", effect: "deny" }],
      mcp: {
        serverName: "nwn2",
        name: "nwn2",
        type: "remote",
        url: "https://nwn2.dnd35tools.top/mcp",
        headers: { Authorization: "Bearer ak_secret_9999" },
        oauth: false,
        protocol: "auto",
      },
      mcpServer: {
        serverName: "nwn2",
        name: "nwn2",
        type: "remote",
        url: "https://nwn2.dnd35tools.top/mcp",
        headers: { Authorization: "Bearer ak_secret_9999" },
        oauth: false,
        protocol: "auto",
      },
      mcpServers: ["nwn2"],
      packFiles: [],
      signal: new AbortController().signal,
    })

    expect(result.outcome).toBe("failed")
    expect(result.submitted).toBe(false)
    // Unconfirmed terminal exit MUST invoke /interrupt before returning.
    expect(requests.some((r) => r.method === "POST" && r.url.includes("/api/session/ses_gone/interrupt"))).toBe(true)
  })
})

describe("AesirHybridPool anti-churn provider failure guards", () => {
  function manyUnits(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_, i) => ({
      unit: `0x${(0x10000 + i * 0x100).toString(16).padStart(8, "0")}`,
      binary: "nwn2main.exe",
      fn_name: `FUN_${i}`,
      size: 128,
      failed_attempts: 0,
      state: "open",
      toolchain_id: "vc8_sp1",
    }))
  }

  for (const status of [404, 400] as const) {
    test(`HTTP ${status} model/request failure stops the pool immediately via pool.fatal (1 claim max)`, async () => {
      const coord = makeCoord()
      coord.state.units = manyUnits(10)
      const events: Array<{ kind?: string; fatal?: boolean; message?: string }> = []
      let runs = 0
      const driver: SessionDriver = {
        async run(): Promise<SessionRunResult> {
          runs++
          return {
            sessionId: `ses_bad_${runs}`,
            outcome: "failed",
            attempts: 0,
            apiCalls: 1,
            error: {
              type: "provider.api",
              status,
              message:
                status === 404
                  ? "models/gemini-3.8-flash is not found (key sk-secret12345678901234567890)"
                  : "invalid_model: unsupported model parameter",
            },
          }
        },
      }
      const { pool } = await makePool({
        coord,
        driver,
        providerId: "gemini",
        model: "gemini-3.8-flash",
        events,
      })
      await pool.start()
      await waitFor(() => pool.fatal !== null && coord.calls.giveup.length >= 1, "fatal config/model stop")
      // Give the worker loop a beat to confirm it does NOT claim a 2nd unit.
      await new Promise((r) => setTimeout(r, 40))
      await pool.stop()

      expect(runs).toBe(1)
      expect(coord.calls.claim.length).toBe(1)
      expect(coord.calls.giveup.length).toBe(1)
      expect(pool.fatal).toContain(`HTTP ${status}`)
      expect(pool.fatal).not.toContain("sk-secret12345678901234567890")
      expect(events.some((e) => e.kind === "error" && e.fatal === true)).toBe(true)
    })
  }

  test("thrown structured Error with status 401 is fatal provider-auth after one release", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    const events: Array<{ kind?: string; fatal?: boolean; message?: string }> = []
    let runs = 0
    const driver: SessionDriver = {
      async run(): Promise<SessionRunResult> {
        runs++
        throw Object.assign(new Error("provider rejected credential sk-secret12345678901234567890"), { status: 401 })
      },
    }
    const { pool, workspace } = await makePool({ coord, driver, events, extra: { continuous: false, maxConsecutiveInstantFailures: 3, instantFailureBackoffMs: 10 } })
    try {
      await pool.start()
      await waitFor(() => pool.fatal !== null && coord.calls.giveup.length >= 1, "provider-auth fatal after first release")
      expect(runs).toBe(1)
      expect(coord.calls.claim.length).toBe(1)
      expect(coord.calls.giveup.length).toBe(1)
      expect(pool.fatal).toMatch(/provider.?auth|authentication|unauthori[sz]ed|HTTP 401|\b401\b/i)
      expect(pool.fatal).not.toMatch(/3 consecutive instant/i)
      expect(pool.fatal).not.toContain("sk-secret12345678901234567890")
      expect(events.some((e) => e.kind === "error" && e.fatal === true)).toBe(true)
    } finally {
      await pool.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  test("thrown plain object with statusCode 403 and provider.auth type is fatal provider-auth after one release", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    const events: Array<{ kind?: string; fatal?: boolean; message?: string }> = []
    let runs = 0
    const driver: SessionDriver = {
      async run(): Promise<SessionRunResult> {
        runs++
        throw { statusCode: 403, type: "provider.auth", message: "Forbidden: provider authentication failed" }
      },
    }
    const { pool, workspace } = await makePool({ coord, driver, events, extra: { continuous: false, maxConsecutiveInstantFailures: 3, instantFailureBackoffMs: 10 } })
    try {
      await pool.start()
      await waitFor(() => pool.fatal !== null && coord.calls.giveup.length >= 1, "provider-auth fatal after first release")
      expect(runs).toBe(1)
      expect(coord.calls.claim.length).toBe(1)
      expect(coord.calls.giveup.length).toBe(1)
      expect(pool.fatal).toMatch(/provider.?auth|authentication|unauthori[sz]ed|HTTP 403|\b403\b/i)
      expect(pool.fatal).not.toMatch(/3 consecutive instant/i)
      expect(pool.fatal).not.toContain("sk-secret12345678901234567890")
      expect(events.some((e) => e.kind === "error" && e.fatal === true)).toBe(true)
    } finally {
      await pool.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  test("thrown generic crash mentioning 401 in prose retains generic failure semantics, not provider-auth", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    const events: Array<{ kind?: string; fatal?: boolean; message?: string }> = []
    let runs = 0
    const driver: SessionDriver = {
      async run(): Promise<SessionRunResult> {
        runs++
        throw new Error("driver crashed at step 4010 handling record 401: unexpected boom")
      },
    }
    const { pool, workspace } = await makePool({ coord, driver, events, extra: { continuous: false, maxConsecutiveInstantFailures: 3, instantFailureBackoffMs: 10 } })
    try {
      await pool.start()
      await waitFor(() => pool.fatal !== null && coord.calls.giveup.length >= 3, "generic instant-failure fatal after three releases")
      expect(runs).toBe(3)
      expect(coord.calls.claim.length).toBe(3)
      expect(coord.calls.giveup.length).toBe(3)
      expect(pool.fatal).toMatch(/3 consecutive instant/i)
      expect(pool.fatal).not.toMatch(/provider.?auth|authentication|unauthori[sz]ed/i)
      expect(events.some((e) => e.kind === "error" && e.fatal === true)).toBe(true)
    } finally {
      await pool.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })
  test("thrown structured 403 fails over to another key slot", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    const providers: string[] = []
    const driver: SessionDriver = {
      async run(req): Promise<SessionRunResult> {
        providers.push(req.opencodeProviderId)
        if (req.opencodeProviderId === "meta_ember") throw { statusCode: 403, message: "fixture forbidden" }
        return { outcome: "submitted", submitted: true, matched: true, bytes: 128 }
      },
    }
    const { pool, workspace } = await makePool({
      coord, driver, maxMatches: 1,
      extra: { continuous: false, maxConsecutiveInstantFailures: 3, instantFailureBackoffMs: 10, opencodeProviderIds: ["meta_ember", "meta_ember_k2"] },
    })
    try {
      await pool.start()
      await waitFor(() => pool.getState().matches >= 1 || pool.fatal !== null, "key failover or fatal")
      expect(providers).toEqual(["meta_ember", "meta_ember_k2"])
      expect(pool.fatal).toBeNull()
      expect(coord.calls.giveup).toHaveLength(1)
    } finally {
      await pool.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  test("returned structured provider auth still releases once and stops the pool", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    let runs = 0
    const driver: SessionDriver = {
      async run() {
        runs++
        return { outcome: "failed", error: { type: "provider.auth", status: 402, message: "fixture billing" } }
      },
    }
    const { pool, workspace } = await makePool({ coord, driver, extra: { continuous: false, instantFailureBackoffMs: 10 } })
    try {
      await pool.start()
      await waitFor(() => pool.fatal !== null && coord.calls.giveup.length >= 1, "returned provider auth fatal")
      expect(runs).toBe(1)
      expect(coord.calls.giveup).toHaveLength(1)
      expect(pool.fatal).toContain("HTTP 402")
    } finally {
      await pool.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  test("thrown auth-shaped error on cancellation does not mark the provider fatal", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    let runs = 0
    const driver: SessionDriver = {
      async run(req) {
        runs++
        if (!req.signal.aborted) await new Promise<void>((resolve) => req.signal.addEventListener("abort", () => resolve(), { once: true }))
        throw Object.assign(new Error("aborted driver"), { status: 401 })
      },
    }
    const { pool, workspace } = await makePool({ coord, driver, extra: { continuous: false } })
    try {
      await pool.start()
      await waitFor(() => runs === 1, "driver started")
      await pool.stop()
      expect(pool.fatal).toBeNull()
      expect(coord.calls.giveup).toHaveLength(1)
    } finally {
      await pool.stop()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  test("HTTP 429 rate limit backs off exponentially instead of spinning and resets streak on recovery", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    const events: Array<{ kind?: string; message?: string }> = []
    const claimTimes: number[] = []
    let runs = 0
    const driver: SessionDriver = {
      async run(): Promise<SessionRunResult> {
        claimTimes.push(Date.now())
        runs++
        if (runs === 1 || runs === 2) {
          return {
            sessionId: `ses_rl_${runs}`,
            outcome: "failed",
            attempts: 0,
            apiCalls: 1,
            error: { status: 429, message: "RESOURCE_EXHAUSTED: quota exceeded" },
          }
        }
        if (runs === 3) {
          // Normal recovery session (makes tool progress) -> resets streak!
          return {
            sessionId: "ses_ok_3",
            outcome: "completed",
            attempts: 2,
            apiCalls: 1,
          }
        }
        if (runs === 4) {
          // Another 429 after recovery should use base backoff (60ms), NOT 4x (240ms).
          return {
            sessionId: "ses_rl_4",
            outcome: "failed",
            attempts: 0,
            apiCalls: 1,
            error: { status: 429, message: "Too Many Requests" },
          }
        }
        return {
          sessionId: `ses_done_${runs}`,
          outcome: "submitted",
          matched: true,
          submitted: true,
          attempts: 1,
          apiCalls: 1,
        }
      },
    }
    const { pool } = await makePool({
      coord,
      driver,
      events,
      maxMatches: 1,
      extra: {
        rateLimitBackoffMs: 60,
        rateLimitBackoffMaxMs: 500,
      },
    })
    await pool.start()
    await waitFor(() => runs >= 5 && pool.getState().matches >= 1, "rate-limit backoff + recovery", 5000)
    await pool.stop()

    expect(pool.fatal).toBeNull()
    expect(runs).toBe(5)
    // Gap after 1st 429 >= ~60ms; gap after 2nd consecutive 429 >= ~120ms (2x).
    const gap1 = claimTimes[1]! - claimTimes[0]!
    const gap2 = claimTimes[2]! - claimTimes[1]!
    const gap4 = claimTimes[4]! - claimTimes[3]!
    expect(gap1).toBeGreaterThanOrEqual(45)
    expect(gap2).toBeGreaterThanOrEqual(100)
    // After recovery on run 3, run 4's backoff was reset back to base (~60ms, well below 4x=240ms).
    expect(gap4).toBeGreaterThanOrEqual(45)
    expect(gap4).toBeLessThan(200)
    expect(
      events.some((e) => e.kind === "info" && /rate-limit|quota/i.test(String(e.message ?? ""))),
    ).toBe(true)
  })

  test("3 consecutive instant failed sessions (HTTP 500) stop the pool via pool.fatal instead of spinning", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(10)
    const events: Array<{ kind?: string; fatal?: boolean; message?: string }> = []
    let runs = 0
    const driver: SessionDriver = {
      async run(): Promise<SessionRunResult> {
        runs++
        return {
          sessionId: `ses_500_${runs}`,
          outcome: "failed",
          attempts: 0,
          apiCalls: 1,
          error: { status: 500, message: "Upstream provider 500 internal error" },
        }
      },
    }
    const { pool } = await makePool({
      coord,
      driver,
      events,
      extra: { instantFailureBackoffMs: 10 },
    })
    await pool.start()
    await waitFor(() => pool.fatal !== null && coord.calls.giveup.length >= 3, "3 instant failures fatal stop")
    await new Promise((r) => setTimeout(r, 40))
    await pool.stop()

    expect(runs).toBe(3)
    expect(coord.calls.claim.length).toBe(3)
    expect(coord.calls.giveup.length).toBe(3)
    expect(pool.fatal).toMatch(/3 consecutive instant/i)
    expect(pool.fatal).toContain("HTTP 500")
    expect(events.some((e) => e.kind === "error" && e.fatal === true)).toBe(true)
  })

  test("reaching maxApiCalls emits an explicit stop_reason instead of silent pool paused", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(5)
    const events: Array<{ kind?: string; state?: string; message?: string }> = []
    const driver: SessionDriver = {
      async run(): Promise<SessionRunResult> {
        return { sessionId: "ses_cap", outcome: "completed", attempts: 1, apiCalls: 2 }
      },
    }
    const { pool } = await makePool({ coord, driver, events, maxApiCalls: 2, maxMatches: 50 })
    await pool.start()
    await waitFor(() => pool.getState().phase === "paused", "pool pauses at maxApiCalls")
    await pool.stop()

    const state = pool.getState()
    expect(state.stop_reason).toMatch(/Session AI call limit reached/i)
    expect(events.some((e) => e.kind === "status" && e.state === "paused" && /Session AI call limit reached/i.test(e.message ?? ""))).toBe(true)
  })

  test("transient HTTP 503 gateway errors back off instead of triggering fatal stop", async () => {
    const coord = makeCoord()
    coord.state.units = manyUnits(6)
    const events: Array<{ kind?: string; fatal?: boolean; message?: string }> = []
    let runs = 0
    const driver: SessionDriver = {
      async run(): Promise<SessionRunResult> {
        runs++
        if (runs <= 3) {
          return {
            sessionId: `ses_503_${runs}`,
            outcome: "failed",
            attempts: 0,
            apiCalls: 1,
            error: { status: 503, message: "Service Unavailable" },
          }
        }
        return { sessionId: `ses_ok_${runs}`, outcome: "completed", attempts: 1, apiCalls: 1 }
      },
    }
    const { pool } = await makePool({
      coord,
      driver,
      events,
      maxApiCalls: 4,
      extra: { rateLimitBackoffMs: 5, rateLimitBackoffMaxMs: 20 },
    })
    await pool.start()
    await waitFor(() => runs >= 4, "recovered past 3x 503s")
    await pool.stop()

    expect(pool.fatal).toBeNull()
    expect(runs).toBeGreaterThanOrEqual(4)
  })
})
