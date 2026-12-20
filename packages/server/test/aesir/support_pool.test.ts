import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { CoordError } from "../../src/aesir/coord_client"
import {
  AesirHybridPool,
  normalizeSessionResult,
  type CoordClientLike,
  type SessionDriver,
} from "../../src/aesir/hybrid_pool"
import type {
  CoordBand,
  CoordClaimResponse,
  CoordStartHereResponse,
  CoordStatus,
  CoordUnit,
  SessionCaps,
} from "../../src/aesir/types"

const BINARY = "nwn2main.exe"
const BAND = "128-255"
const UNIT_ONE = "0x1000"
const UNIT_TWO = "0x1010"
const UNIT_BUSY = "0x2000"
const UNIT_OTHER = "0x2010"

interface UnitSpec {
  unit: string
  size: number
  fn_name: string
  starter: string
}

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function createDeferred(): Deferred {
  let resolvePromise: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: () => resolvePromise() }
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error("missing " + label)
  return value
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

class FakeCoordinator implements CoordClientLike {
  [key: string]: unknown
  readonly claims: Record<string, unknown>[] = []
  readonly giveups: Record<string, unknown>[] = []
  readonly submits: Record<string, unknown>[] = []
  readonly claimedUnits = new Set<string>()
  agentId = ""
  stalePending = false
  staleUnit = ""
  claimHook: ((req: Record<string, unknown>) => Promise<CoordClaimResponse>) | null = null
  onGiveup: ((req: Record<string, unknown>) => void) | null = null

  constructor(readonly units: UnitSpec[]) {}

  claimFor(req: Record<string, unknown>, unit: string): CoordClaimResponse {
    const spec = must(
      this.units.find((candidate) => candidate.unit === unit),
      "unit spec " + unit,
    )
    this.claimedUnits.add(unit)
    void req
    return {
      binary: BINARY,
      unit: spec.unit,
      size: spec.size,
      fn_name: spec.fn_name,
      pack: {
        files: [
          { path: "pack.h", content: "// synthetic pack for " + unit },
          { path: "target.cpp", content: spec.starter },
        ],
      },
    }
  }

  async startHere(caps: SessionCaps): Promise<CoordStartHereResponse> {
    if (typeof caps.agent_id === "string") this.agentId = caps.agent_id
    else if (typeof caps.agentId === "string") this.agentId = caps.agentId
    return {
      session_caps: {
        verified_toolchains: ["vc8_sp1"],
        verified_binaries: [BINARY],
        rejected_hashes: [],
      },
      verified_toolchains: ["vc8_sp1"],
      verified_binaries: [BINARY],
    }
  }

  async status(): Promise<CoordStatus> {
    if (this.stalePending) {
      this.stalePending = false
      return {
        handle: "synthetic-tester",
        tier: "test",
        claims: [{ agent_id: this.agentId, binary: BINARY, unit: this.staleUnit }],
        tier_limits: { open_claims: 4 },
      }
    }
    return {
      handle: "synthetic-tester",
      tier: "test",
      claims: [],
      tier_limits: { open_claims: 4 },
    }
  }

  async listBands(agentId: string): Promise<CoordBand[]> {
    this.agentId = agentId
    return [
      {
        binary: BINARY,
        binary_id: BINARY,
        size_band: BAND,
        band: BAND,
        open_funcs: 10,
        unlocked: true,
        toolchain_id: "vc8_sp1",
      },
    ]
  }

  async listUnits(): Promise<{ units: CoordUnit[] }> {
    const units: CoordUnit[] = this.units.map((spec) => ({
      unit: spec.unit,
      addr: spec.unit,
      binary: BINARY,
      fn_name: spec.fn_name,
      size: spec.size,
      failed_attempts: 0,
      state: "open",
      toolchain_id: "vc8_sp1",
    }))
    return { units }
  }

  async claim(req: Record<string, unknown>): Promise<CoordClaimResponse> {
    this.claims.push({ ...req })
    if (this.claimHook) return this.claimHook(req)
    const requested = typeof req.unit === "string" ? req.unit : ""
    const spec =
      this.units.find((candidate) => candidate.unit === requested) ??
      this.units.find((candidate) => !this.claimedUnits.has(candidate.unit)) ??
      must(this.units[0], "first unit spec")
    return this.claimFor(req, spec.unit)
  }

  async giveup(req: Record<string, unknown>): Promise<unknown> {
    this.giveups.push({ ...req })
    this.onGiveup?.(req)
    return {}
  }

  async submit(req: Record<string, unknown>): Promise<unknown> {
    this.submits.push({ ...req })
    return {}
  }
}

async function stopBounded(pool: AesirHybridPool): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pool.stop(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("pool stop exceeded synthetic budget")), 3000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function cleanup(pool: AesirHybridPool, workspace: string): Promise<void> {
  try {
    await stopBounded(pool)
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined)
  }
}

interface CreatePoolArgs {
  coord: FakeCoordinator
  driver: SessionDriver
  maxMatches: number
  maxApiCalls: number
  onMatch?: () => void
}

async function createPool(
  args: CreatePoolArgs,
): Promise<{ pool: AesirHybridPool; workspace: string }> {
  const workspace = await mkdtemp(join(tmpdir(), "aesir-support-pool-"))
  try {
    const pool = new AesirHybridPool({
      coordClient: args.coord,
      sessionDriver: args.driver,
      workspace,
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      hostName: "TESTBOX-99",
      workerCount: 1,
      maxMatches: args.maxMatches,
      maxApiCalls: args.maxApiCalls,
      caps: {
        kit_version: "synthetic-kit-1",
        detected_toolchains: [{ toolchain_id: "vc8_sp1" }],
        detected_binaries: [{ binary_id: BINARY }],
      },
      buildUnitSolvePrompt: () => "synthetic authored prompt",
      buildAesirSessionPermissions: () => [
        { action: "external_directory", resource: "*", effect: "deny" },
        { action: "webfetch", resource: "*", effect: "deny" },
        { action: "task", resource: "*", effect: "deny" },
        { action: "execute", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
      ],
      pollDelayMs: 5,
      noOpenBandBackoffMs: 10,
      startStaggerMs: 0,
      heartbeatMs: 0,
      unitTimeoutMs: 5000,
      shutdownTimeoutMs: 800,
      giveupTimeoutMs: 1000,
      instantFailureBackoffMs: 0,
      rateLimitBackoffMs: 10,
      rateLimitBackoffMaxMs: 10,
      onEvent: (event) => {
        if (event.type === "match") args.onMatch?.()
      },
    })
    return { pool, workspace }
  } catch (error) {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

describe("accepted-only pool credit", () => {
  test("uncredited match gives up without consuming the cap, then an accepted safety-net submit earns one credit", async () => {
    const acceptedSource = "// synthetic accepted source for unit two"
    const digest = sha256(acceptedSource)
    const coord = new FakeCoordinator([
      { unit: UNIT_ONE, size: 64, fn_name: "synthetic_one", starter: "// starter one" },
      { unit: UNIT_TWO, size: 48, fn_name: "synthetic_two", starter: "// starter two" },
    ])
    const matched = createDeferred()
    const driverUnits: string[] = []
    const packStaged: boolean[] = []
    const driver: SessionDriver = {
      async run(req) {
        driverUnits.push(req.unit)
        const packText = await readFile(join(req.packDir, "pack.h"), "utf8").catch(() => "")
        packStaged.push(packText.includes("synthetic pack for " + req.unit))
        if (req.unit === UNIT_ONE) {
          return {
            outcome: "matched",
            matched: true,
            submitted: false,
            bytes: 64,
            attempts: 1,
            apiCalls: 1,
          }
        }
        await writeFile(req.sourcePath, acceptedSource, "utf8")
        return {
          outcome: "matched",
          matched: true,
          submitted: false,
          bytes: 48,
          source: acceptedSource,
          attempts: 1,
          apiCalls: 1,
          verdict: {
            verdict: "MATCH-BYTES",
            binary: BINARY,
            unit: req.unit,
            src_sha256: digest,
            diff_bytes: 0,
          },
        }
      },
    }
    const created = await createPool({
      coord,
      driver,
      maxMatches: 1,
      maxApiCalls: 100,
      onMatch: () => matched.resolve(),
    })
    const pool = created.pool
    const workspace = created.workspace
    try {
      await pool.start()
      await matched.promise
      const state = pool.getState()
      expect(state.matches).toBe(1)
      expect(state.bytes).toBe(48)
      expect(driverUnits).toEqual([UNIT_ONE, UNIT_TWO])
      expect(packStaged).toEqual([true, true])
      expect(coord.submits).toHaveLength(1)
      const sent = must(coord.submits[0], "submit request")
      expect(sent.binary).toBe(BINARY)
      expect(sent.unit).toBe(UNIT_TWO)
      expect(sent.source).toBe(acceptedSource)
      expect(sent.verdict).toMatchObject({
        verdict: "MATCH-BYTES",
        binary: BINARY,
        unit: UNIT_TWO,
        src_sha256: digest,
        diff_bytes: 0,
      })
      const firstGiveups = coord.giveups.filter((req) => req.unit === UNIT_ONE)
      expect(firstGiveups).toHaveLength(1)
      expect(must(firstGiveups[0], "first giveup").reason).toBe("unit_not_submitted")
      expect(coord.giveups.filter((req) => req.unit === UNIT_TWO)).toHaveLength(0)
      const expectedAgentId = pool.identityForWorker(0).agentId
      expect(coord.claims.every((req) => req.agent_id === expectedAgentId)).toBe(true)
      expect(coord.claims.every((req) => req.agentId === expectedAgentId)).toBe(true)
    } finally {
      await cleanup(pool, workspace)
    }
  })
})

describe("agent_busy claim retry", () => {
  test("stale recovery retries the same candidate with a stable idempotency key", async () => {
    const coord = new FakeCoordinator([
      { unit: UNIT_BUSY, size: 200, fn_name: "synthetic_busy", starter: "// starter busy" },
      { unit: UNIT_OTHER, size: 200, fn_name: "synthetic_other", starter: "// starter other" },
    ])
    const finalGiveup = createDeferred()
    let busyThrown = false
    coord.onGiveup = (req) => {
      if (req.unit === UNIT_BUSY && req.reason === "unit_not_submitted") finalGiveup.resolve()
    }
    coord.claimHook = async (req) => {
      const unit = typeof req.unit === "string" ? req.unit : ""
      if (unit === UNIT_BUSY && !busyThrown) {
        busyTakenFix()
      }
      function busyTakenFix(): void {
        busyThrown = true
        coord.stalePending = true
        coord.staleUnit = UNIT_BUSY
        throw new CoordError({
          status: 409,
          code: "agent_busy",
          message: "agent_busy: already holds a claim",
        })
      }
      if (unit === UNIT_BUSY) return coord.claimFor(req, UNIT_BUSY)
      throw new CoordError({ status: 422, code: "claim_rejected", message: "synthetic claim rejected" })
    }
    const driverUnits: string[] = []
    const driver: SessionDriver = {
      async run(req) {
        driverUnits.push(req.unit)
        return { outcome: "completed", matched: false, submitted: false, attempts: 0, apiCalls: 1 }
      },
    }
    const created = await createPool({ coord, driver, maxMatches: 0, maxApiCalls: 1 })
    const pool = created.pool
    const workspace = created.workspace
    try {
      await pool.start()
      await finalGiveup.promise
      const expectedAgentId = pool.identityForWorker(0).agentId
      const busyClaims = coord.claims.filter((req) => req.unit === UNIT_BUSY)
      expect(busyClaims).toHaveLength(2)
      const first = must(busyClaims[0], "first busy claim")
      const second = must(busyClaims[1], "busy retry claim")
      expect(typeof first.idempotencyKey).toBe("string")
      expect(first.idempotencyKey).toMatch(/^[0-9a-f-]+$/i)
      expect(second.idempotencyKey).toBe(first.idempotencyKey)
      expect(busyClaims.every((req) => req.agent_id === expectedAgentId)).toBe(true)
      expect(driverUnits).toEqual([UNIT_BUSY])
      expect(
        coord.giveups.some(
          (req) => req.reason === "recovered_stale_client_claim" && req.agentId === expectedAgentId,
        ),
      ).toBe(true)
    } finally {
      await cleanup(pool, workspace)
    }
  })
})

describe("unstructured prose result", () => {
  test("prose mentioning a match earns no pool credit and releases the claim once", async () => {
    const prose = "MATCH-BYTES achieved - submitted"
    const normalized = normalizeSessionResult(prose, 64)
    expect(normalized.outcome).toBe("completed")
    expect(normalized.matched).toBe(false)
    expect(normalized.submitted).toBe(false)
    expect(normalized.bytes).toBe(0)
    expect(normalized.message).toBe(prose)
    const coord = new FakeCoordinator([
      { unit: UNIT_ONE, size: 64, fn_name: "synthetic_prose", starter: "// starter prose" },
      { unit: UNIT_TWO, size: 48, fn_name: "synthetic_next", starter: "// starter next" },
    ])
    const finalGiveup = createDeferred()
    coord.onGiveup = (req) => {
      if (req.unit === UNIT_ONE && req.reason === "unit_not_submitted") finalGiveup.resolve()
    }
    const driver: SessionDriver = {
      async run() {
        return prose
      },
    }
    const created = await createPool({ coord, driver, maxMatches: 5, maxApiCalls: 1 })
    const pool = created.pool
    const workspace = created.workspace
    try {
      await pool.start()
      await finalGiveup.promise
      const state = pool.getState()
      expect(state.matches).toBe(0)
      expect(state.bytes).toBe(0)
      expect(coord.submits).toHaveLength(0)
      expect(coord.giveups.filter((req) => req.unit === UNIT_ONE)).toHaveLength(1)
    } finally {
      await cleanup(pool, workspace)
    }
  })
})
