import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { AGENT_ID_RE, deriveWorkerAgentId, matchesMachinePrefix } from "../../src/aesir/agent_id"
import {
  AesirConfigStore,
  DEFAULT_MAX_WORKERS,
  MAX_MAX_WORKERS,
  resolveAesirMaxWorkers,
  syncToLiveCredential,
  syncToOpenCodeAuth,
} from "../../src/aesir/config"
import {
  AesirHybridPool,
  autoWorkerCount,
  type CoordClientLike,
  type SessionDriver,
  type SessionRunRequest,
} from "../../src/aesir/hybrid_pool"
import { scrubbedKitEnv } from "../../src/aesir/kit_setup"
import { buildOpenCodeProviderConfig, getAesirProvider } from "../../src/aesir/providers"
import { AesirController, createAesirRouter } from "../../src/aesir/routes"

const ENV_KEYS = [
  "AESIR_MAX_WORKERS",
  "AESIR_INSTANCE_ID",
  "AESIR_REASONING_EFFORT",
  "AESIR_CONTINUOUS",
  "AESIR_PREFERRED_BINARIES",
  "AESIR_PREFERRED_BANDS",
  "AESIR_LAUNCHER_TOKEN",
] as const

const savedEnv: Record<string, string | undefined> = {}
for (const k of ENV_KEYS) savedEnv[k] = process.env[k]

const tempDirs: string[] = []
async function makeTmpDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

// ---------------------------------------------------------------------------
// 1. AESIR_MAX_WORKERS ceiling
// ---------------------------------------------------------------------------

describe("AESIR_MAX_WORKERS env-gated worker scaling", () => {
  test("resolveAesirMaxWorkers defaults to 12 when unset/invalid and clamps 1..64", () => {
    expect(resolveAesirMaxWorkers({})).toBe(DEFAULT_MAX_WORKERS)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "" })).toBe(12)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "abc" })).toBe(12)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "12px" })).toBe(12)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "0" })).toBe(12)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "-4" })).toBe(12)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "1" })).toBe(1)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "32" })).toBe(32)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "64" })).toBe(MAX_MAX_WORKERS)
    expect(resolveAesirMaxWorkers({ AESIR_MAX_WORKERS: "200" })).toBe(64)
  })

  test("AesirConfigStore and autoWorkerCount respect AESIR_MAX_WORKERS", async () => {
    const dir = await makeTmpDir("aesir-maxw-")
    const store = new AesirConfigStore({ dir })

    // Desktop default: clamped to 12
    delete process.env.AESIR_MAX_WORKERS
    const desktopCfg = await store.save({ workerCount: 30 })
    expect(desktopCfg.workerCount).toBe(12)
    expect(autoWorkerCount(100, 64)).toBe(12)

    // Colab high-RAM override: AESIR_MAX_WORKERS=32
    process.env.AESIR_MAX_WORKERS = "32"
    const colabCfg = await store.save({ workerCount: 28 })
    expect(colabCfg.workerCount).toBe(28)
    const clampedCfg = await store.save({ workerCount: 99 })
    expect(clampedCfg.workerCount).toBe(32)
    expect(autoWorkerCount(100, 64)).toBe(32)

    // Hard ceiling at 64
    process.env.AESIR_MAX_WORKERS = "128"
    const maxCfg = await store.save({ workerCount: 100 })
    expect(maxCfg.workerCount).toBe(64)
    expect(autoWorkerCount(100, 96)).toBe(64)
  })
})

// ---------------------------------------------------------------------------
// 2. Multi-instance agent_id uniqueness (AESIR_INSTANCE_ID)
// ---------------------------------------------------------------------------

describe("multi-instance agent_id salting and stale-claim isolation", () => {
  test("distinct AESIR_INSTANCE_IDs on the same host with identical provider/model never collide across 64 workers", () => {
    const seen = new Set<string>()
    const bases: string[] = []
    for (const inst of ["meta1", "meta2", "freeai1", "very-long-colab-instance-identifier-alpha", "very-long-colab-instance-identifier-beta"]) {
      const w1 = deriveWorkerAgentId({
        providerId: "meta_ember",
        modelId: "muse-ember-1.1",
        workerIndex: 1,
        hostName: "colab-highram-vm-01",
        instanceId: inst,
      })
      bases.push(w1.baseId)
      for (let w = 1; w <= 64; w++) {
        const id = deriveWorkerAgentId({
          providerId: "meta_ember",
          modelId: "muse-ember-1.1",
          workerIndex: w,
          hostName: "colab-highram-vm-01",
          instanceId: inst,
        })
        expect(id.agentId.length).toBeLessThanOrEqual(32)
        expect(AGENT_ID_RE.test(id.agentId)).toBe(true)
        expect(id.baseId).toBe(w1.baseId)
        expect(seen.has(id.agentId)).toBe(false)
        seen.add(id.agentId)
      }
    }
    expect(new Set(bases).size).toBe(5)
  })

  test("matchesMachinePrefix isolates sibling instances while preserving same-instance model-switch recovery", () => {
    const inst1Meta = deriveWorkerAgentId({
      providerId: "meta_ember",
      modelId: "muse-ember-1.1",
      workerIndex: 3,
      hostName: "a1b2c3d4e5f6",
      instanceId: "k1",
    })
    const inst1Custom = deriveWorkerAgentId({
      providerId: "custom",
      modelId: "muse-ember-1.1",
      workerIndex: 1,
      hostName: "a1b2c3d4e5f6",
      instanceId: "k1",
    })
    const inst2Meta = deriveWorkerAgentId({
      providerId: "meta_ember",
      modelId: "muse-ember-1.1",
      workerIndex: 3,
      hostName: "a1b2c3d4e5f6",
      instanceId: "k2",
    })
    // Same instance across model switch -> matches (recovers own stale claims)
    expect(matchesMachinePrefix(inst1Meta.agentId, inst1Custom.baseId)).toBe(true)
    // Different instance on same host -> NEVER matches (never steals sibling claims)
    expect(matchesMachinePrefix(inst1Meta.agentId, inst2Meta.baseId)).toBe(false)
    expect(matchesMachinePrefix(inst2Meta.agentId, inst1Meta.baseId)).toBe(false)
  })

  test("AESIR_INSTANCE_ID env var is picked up automatically when instanceId option is omitted", () => {
    delete process.env.AESIR_INSTANCE_ID
    const plain = deriveWorkerAgentId({
      providerId: "meta_ember",
      modelId: "muse-ember-1.1",
      workerIndex: 1,
      hostName: "vm01",
    })
    process.env.AESIR_INSTANCE_ID = "slot-a"
    const saltedA = deriveWorkerAgentId({
      providerId: "meta_ember",
      modelId: "muse-ember-1.1",
      workerIndex: 1,
      hostName: "vm01",
    })
    process.env.AESIR_INSTANCE_ID = "slot-b"
    const saltedB = deriveWorkerAgentId({
      providerId: "meta_ember",
      modelId: "muse-ember-1.1",
      workerIndex: 1,
      hostName: "vm01",
    })
    expect(saltedA.agentId).not.toBe(plain.agentId)
    expect(saltedA.agentId).not.toBe(saltedB.agentId)
    expect(matchesMachinePrefix(saltedA.agentId, saltedB.baseId)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 3. Custom / OpenRouter / Meta Ember reasoning_effort config
// ---------------------------------------------------------------------------

describe("reasoning_effort configuration across providers", () => {
  test("custom OpenAI-compatible, meta_ember, opencode_go, and openrouter emit protocol-matched reasoning settings", () => {
    const customCfg = buildOpenCodeProviderConfig({
      providerId: "custom",
      model: "muse-ember-1.1",
      customBaseUrl: "https://www.freeai.com/api/v1",
      reasoningEffort: "high",
    })
    expect(customCfg.providers.custom!.models["muse-ember-1.1"]).toEqual({
      name: "muse-ember-1.1",
      limit: { context: 1_048_576, output: 524_288 },
      settings: { reasoningEffort: "high" },
    })

    const orCfg = buildOpenCodeProviderConfig({
      providerId: "openrouter",
      model: "meta/muse-ember-1.1:free",
      reasoningEffort: "high",
    })
    expect(orCfg.providers.openrouter!.models["meta/muse-ember-1.1:free"]).toEqual({
      name: "meta/muse-ember-1.1:free",
      settings: { reasoning: { effort: "high" } },
    })

    const metaCfg = buildOpenCodeProviderConfig({
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      reasoningEffort: "max",
    })
    expect(metaCfg.providers.meta_ember!.models["muse-ember-1.1"]).toEqual({
      name: "Muse Ember 1.1",
      settings: { reasoningEffort: "max" },
    })
    // Meta Ember zero-restriction policy remains untouched
    const metaPreset = getAesirProvider("meta_ember")!
    expect(metaPreset.promotion).toBeNull()
    expect(metaPreset.restrictions).toEqual([])
    expect(metaPreset.cutoffDate).toBeNull()
    expect(metaPreset.autoStop).toBe(false)
  })

  test("AESIR_REASONING_EFFORT env fallback works and unset desktop default omits settings", () => {
    delete process.env.AESIR_REASONING_EFFORT
    const defaultCfg = buildOpenCodeProviderConfig({
      providerId: "custom",
      model: "muse-ember-1.1",
      customBaseUrl: "https://genmagic.co/api/v1",
    })
    expect(defaultCfg.providers.custom!.models["muse-ember-1.1"]).toEqual({
      name: "muse-ember-1.1",
      limit: { context: 1_048_576, output: 524_288 },
    })

    const subqCfg = buildOpenCodeProviderConfig({
      providerId: "custom",
      model: "subquadratic/subq-savant-1.4",
      customBaseUrl: "https://example.invalid/v1",
    })
    expect(subqCfg.providers.custom!.models["subquadratic/subq-savant-1.4"]).toEqual({
      name: "subquadratic/subq-savant-1.4",
      limit: { context: 4_194_304, output: 4_194_304 },
    })

    process.env.AESIR_REASONING_EFFORT = "high"
    const envCfg = buildOpenCodeProviderConfig({
      providerId: "custom",
      model: "muse-ember-1.1",
      customBaseUrl: "https://genmagic.co/api/v1",
    })
    expect(envCfg.providers.custom!.models["muse-ember-1.1"]!.settings).toEqual({ reasoningEffort: "high" })

    const explicitOff = buildOpenCodeProviderConfig({
      providerId: "custom",
      model: "muse-ember-1.1",
      customBaseUrl: "https://genmagic.co/api/v1",
      reasoningEffort: "",
    })
    expect(explicitOff.providers.custom!.models["muse-ember-1.1"]!.settings).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 4. Linux headless env propagation (kit_setup.ts)
// ---------------------------------------------------------------------------

describe("Linux/Wine env propagation in kit_setup.scrubbedKitEnv", () => {
  test("passes Wine and XDG runtime vars while strictly stripping secrets", () => {
    const clean = scrubbedKitEnv({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/root",
      WINEPREFIX: "/content/wine/slot-0",
      WINEARCH: "win32",
      WINEDEBUG: "-all",
      WINEDLLOVERRIDES: "mscoree,mshtml=",
      AESIR_WINE_POOL_DIR: "/content/wine",
      AESIR_WINE_SLOTS: "16",
      AESIR_WINE_SLOT: "3",
      XDG_RUNTIME_DIR: "/tmp/runtime-root",
      // Secrets that MUST NEVER leak into kit subprocesses:
      META_API_KEY: "LLM_secret_meta_key",
      OPENROUTER_API_KEY: "sk-or-v1-secret",
      AESIR_LAUNCHER_TOKEN: "launcher-secret-token",
      OPENCODE_PASSWORD: "server-password",
      GH_TOKEN: "ghp_secret1234567890",
      LLM_API_KEY: "LLM_other_secret",
    })
    expect(clean.PATH).toBe("/usr/local/bin:/usr/bin")
    expect(clean.WINEPREFIX).toBe("/content/wine/slot-0")
    expect(clean.WINEARCH).toBe("win32")
    expect(clean.WINEDEBUG).toBe("-all")
    expect(clean.WINEDLLOVERRIDES).toBe("mscoree,mshtml=")
    expect(clean.AESIR_WINE_POOL_DIR).toBe("/content/wine")
    expect(clean.AESIR_WINE_SLOTS).toBe("16")
    expect(clean.AESIR_WINE_SLOT).toBe("3")
    expect(clean.XDG_RUNTIME_DIR).toBe("/tmp/runtime-root")

    expect(clean.META_API_KEY).toBeUndefined()
    expect(clean.OPENROUTER_API_KEY).toBeUndefined()
    expect(clean.AESIR_LAUNCHER_TOKEN).toBeUndefined()
    expect(clean.OPENCODE_PASSWORD).toBeUndefined()
    expect(clean.GH_TOKEN).toBeUndefined()
    expect(clean.LLM_API_KEY).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 5. HTTP bootstrap (POST/PATCH /aesir/config + uncapped 0 caps + multi-key)
// ---------------------------------------------------------------------------

describe("HTTP bootstrap, PATCH /aesir/config, uncapped caps, and multi-key sync", () => {
  test("POST & PATCH /aesir/config bootstrap a full headless Colab instance and sync multi-key configs without leaking keys", async () => {
    process.env.AESIR_MAX_WORKERS = "32"
    const dataDir = await makeTmpDir("aesir-http-boot-")
    const configDir = await makeTmpDir("aesir-oc-cfg-")
    const token = "colab-test-token"

    const controller = new AesirController({
      dataDir,
      openCodeConfigDir: configDir,
      launcherToken: token,
      disableRemoteCatalog: true,
    })
    const app = createAesirRouter(controller)
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }

    // Bootstrap via POST /aesir/config with all headless Colab fields in one call
    const postRes = await app.request("/config", {
      method: "POST",
      headers,
      body: JSON.stringify({
        aesirApiKey: "ak_colab_coord_secret_1234",
        gameDir: "/content/nwn2_game",
        provider: "custom",
        model: "muse-ember-1.1",
        customBaseUrl: "https://www.freeai.com/api/v1",
        apiKeys: ["sk-freeai-key-1111", "sk-freeai-key-2222", "sk-freeai-key-3333"],
        workerCount: 24,
        max_api_calls_session: 0,
        max_matches_session: 0,
        reasoningEffort: "high",
        instanceId: "colab-vm1-freeai",
      }),
    })
    expect(postRes.status).toBe(200)
    const postText = await postRes.text()
    expect(postText).not.toContain("ak_colab_coord_secret_1234")
    expect(postText).not.toContain("sk-freeai-key-1111")
    expect(postText).not.toContain("sk-freeai-key-2222")
    expect(postText).not.toContain("sk-freeai-key-3333")

    const view = JSON.parse(postText) as Record<string, unknown>
    expect(view.gameDir).toBe("/content/nwn2_game")
    expect(view.providerId).toBe("custom")
    expect(view.model).toBe("muse-ember-1.1")
    expect(view.customBaseUrl).toBe("https://www.freeai.com/api/v1")
    expect(view.workerCount).toBe(24)
    expect(view.maxWorkers).toBe(32)
    expect(view.maxApiCalls).toBe(0)
    expect(view.maxMatches).toBe(0)
    expect(view.reasoningEffort).toBe("high")
    expect(view.instanceId).toBe("colab-vm1-freeai")
    expect(view.hasAesirApiKey).toBe(true)
    expect(view.hasKey).toBe(true)
    expect(view.activeKeyCount).toBe(3)

    // PATCH /aesir/config works identically
    const patchRes = await app.request("/config", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ workerCount: 30 }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as Record<string, unknown>
    expect(patched.workerCount).toBe(30)

    // syncToOpenCodeAuth writes 3 provider slots (custom, custom_k2, custom_k3) with reasoningEffort
    const cfg = await controller.configStore.load(true)
    const sync = await syncToOpenCodeAuth(cfg, { configDir })
    expect(sync.opencodeProviderIds).toEqual(["custom", "custom_k2", "custom_k3"])
    const ocJson = JSON.parse(await readFile(sync.configPath, "utf8")) as {
      providers: Record<string, { settings: { baseURL: string; provider?: string }; models: Record<string, { settings?: Record<string, unknown> }> }>
    }
    expect(ocJson.providers.custom!.settings).toEqual({ baseURL: "https://www.freeai.com/api/v1", provider: "custom" })
    expect(ocJson.providers.custom_k2!.settings).toEqual({ baseURL: "https://www.freeai.com/api/v1", provider: "custom_k2" })
    expect(ocJson.providers.custom_k3!.settings).toEqual({ baseURL: "https://www.freeai.com/api/v1", provider: "custom_k3" })
    expect(ocJson.providers.custom_k2!.models["muse-ember-1.1"]!.settings).toEqual({ reasoningEffort: "high" })

    // syncToLiveCredential posts all 3 integration credentials
    const postedCreds: Array<{ integrationID: string; key: string }> = []
    const credSync = await syncToLiveCredential(cfg, {
      baseUrl: "http://127.0.0.1:9999",
      password: "pw",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url)
        if (u.endsWith("/api/credential") && (!init?.method || init.method === "GET")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 })
        }
        if (u.endsWith("/api/credential") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { integrationID: string; value: { key: string } }
          postedCreds.push({ integrationID: body.integrationID, key: body.value.key })
          return new Response(JSON.stringify({ data: { id: `cred_${postedCreds.length}` } }), { status: 201 })
        }
        return new Response("not found", { status: 404 })
      }) as typeof fetch,
    })
    expect(credSync.opencodeProviderIds).toEqual(["custom", "custom_k2", "custom_k3"])
    expect(postedCreds).toEqual([
      { integrationID: "custom", key: "sk-freeai-key-1111" },
      { integrationID: "custom_k2", key: "sk-freeai-key-2222" },
      { integrationID: "custom_k3", key: "sk-freeai-key-3333" },
    ])
  })
})

// ---------------------------------------------------------------------------
// 6. 24/7 continuous resilience, multi-key failover, and middleware picking
// ---------------------------------------------------------------------------

describe("24/7 continuous mode, in-process multi-key failover, and middleware binaries", () => {
  function makeMockCoord(bands: Array<Record<string, unknown>>) {
    let unitSeq = 0
    const claimedBinaries: string[] = []
    const claimedToolchains: string[] = []
    const giveups: Array<{ unit: string; agentId: string; reason: string }> = []
    const coord: CoordClientLike = {
      async startHere() {
        return {
          session_caps: {
            verified_toolchains: ["vc8_sp1", "vc71", "vc6pp5", "vc6_rtm"],
            verified_binaries: ["nwn2server", "granny2", "binkw32", "mss32"],
          },
        }
      },
      async status() {
        return { handle: "colab", tier: "trusted", claims: [], tier_limits: { open_claims: 64 } }
      },
      async listBands() {
        return { bands: bands as never }
      },
      async listUnits(req) {
        claimedToolchains.push(String(req.toolchain_id ?? req.toolchainId ?? ""))
        const u = `0x0040${(1000 + ++unitSeq).toString(16)}`
        return {
          units: [
            {
              binary: String(req.binary),
              unit: u,
              size: 160,
              toolchain_id: String(req.toolchain_id ?? "vc8_sp1"),
              state: "open",
            },
          ],
        }
      },
      async claim(req) {
        const u = String(req.unit ?? `0x0040${(2000 + ++unitSeq).toString(16)}`)
        const b = String(req.binary ?? "nwn2server")
        claimedBinaries.push(b)
        return {
          binary: b,
          unit: u,
          unit_facts: { size: 160, binary: b, addr: u },
          pack: { files: { "target.cpp": "// stub\n" } },
        }
      },
      async giveup(req) {
        giveups.push({
          unit: String(req.unit),
          agentId: String(req.agentId ?? req.agent_id ?? ""),
          reason: String(req.reason ?? ""),
        })
        return { ok: true }
      },
      async submit() {
        return { ok: true }
      },
    }
    return { coord, claimedBinaries, claimedToolchains, giveups }
  }

  test("continuous mode backs off and recovers from repeated 502/503/500 outages without latching pool.fatal", async () => {
    const ws = await makeTmpDir("aesir-cont-")
    const { coord } = makeMockCoord([
      { binary_id: "nwn2server", size_band: "128-255", toolchain_id: "vc8_sp1", open_funcs: 50, unlocked: true },
    ])
    let calls = 0
    const driver: SessionDriver = {
      async run(req: SessionRunRequest) {
        calls++
        if (calls <= 4) {
          return {
            sessionId: `ses_${calls}`,
            outcome: "failed",
            error: { status: calls === 1 ? 502 : calls === 2 ? 503 : 500, message: "Upstream 5xx gateway error" },
          }
        }
        return {
          sessionId: `ses_${calls}`,
          outcome: "submitted",
          matched: true,
          submitted: true,
          bytes: 160,
        }
      },
    }

    const pool = new AesirHybridPool({
      coordClient: coord,
      workspace: ws,
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      workerCount: 1,
      maxMatches: 0, // uncapped
      maxApiCalls: 0, // uncapped
      continuous: true,
      rateLimitBackoffMs: 10,
      rateLimitBackoffMaxMs: 30,
      pollDelayMs: 5,
      startStaggerMs: 0,
      heartbeatMs: 0,
      sessionDriver: driver,
      caps: { kit_version: "1.0.0", detected_toolchains: [], detected_binaries: [] },
    })

    await pool.start()
    await waitFor(() => calls >= 5 && pool.getState().matches >= 1, "continuous recovery past 4 5xx errors", 4000)
    expect(pool.fatal).toBeNull()
    expect(pool.getState().running).toBe(true)
    await pool.stop()
  })

  test("in-process multi-key rotates past 429 and dead 401 key without stopping the pool", async () => {
    const ws = await makeTmpDir("aesir-multikey-")
    const { coord } = makeMockCoord([
      { binary_id: "nwn2server", size_band: "128-255", toolchain_id: "vc8_sp1", open_funcs: 50, unlocked: true },
    ])
    const seenProviders: string[] = []
    const driver: SessionDriver = {
      async run(req: SessionRunRequest) {
        seenProviders.push(req.providerID)
        if (req.providerID === "meta_ember") {
          // Key 1 is dead (401)
          return {
            sessionId: "ses_dead",
            outcome: "failed",
            error: { type: "provider.auth", status: 401, message: "invalid_api_key" },
          }
        }
        if (req.providerID === "meta_ember_k2" && seenProviders.filter((p) => p === "meta_ember_k2").length === 1) {
          // Key 2 hits 429 once
          return {
            sessionId: "ses_429",
            outcome: "failed",
            error: { status: 429, message: "rate_limit_error" },
          }
        }
        return {
          sessionId: "ses_ok",
          outcome: "submitted",
          matched: true,
          submitted: true,
          bytes: 160,
        }
      },
    }

    const pool = new AesirHybridPool({
      coordClient: coord,
      workspace: ws,
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      opencodeProviderIds: ["meta_ember", "meta_ember_k2", "meta_ember_k3"],
      workerCount: 1,
      maxMatches: 2,
      maxApiCalls: 0,
      rateLimitBackoffMs: 5000, // huge backoff on k2 — proves immediate failover to k3!
      pollDelayMs: 5,
      startStaggerMs: 0,
      heartbeatMs: 0,
      sessionDriver: driver,
      caps: { kit_version: "1.0.0", detected_toolchains: [], detected_binaries: [] },
    })

    await pool.start()
    await waitFor(() => pool.getState().matches >= 2, "multi-key failover matches on k3", 4000)
    expect(pool.fatal).toBeNull()
    expect(seenProviders[0]).toBe("meta_ember")
    expect(seenProviders[1]).toBe("meta_ember_k2")
    expect(seenProviders[2]).toBe("meta_ember_k3")
    await pool.stop()
  })

  test("middleware binaries (vc71/vc6pp5) are claimable and AESIR_PREFERRED_BINARIES prioritizes them first", async () => {
    const ws = await makeTmpDir("aesir-mw-")
    const { coord, claimedBinaries, claimedToolchains } = makeMockCoord([
      { binary_id: "nwn2server", size_band: "128-255", toolchain_id: "vc8_sp1", open_funcs: 500, unlocked: true },
      { binary_id: "granny2", size_band: "0-127", toolchain_id: "vc71", open_funcs: 10, unlocked: true },
      { binary_id: "mss32", size_band: "0-127", toolchain_id: "vc6pp5", open_funcs: 20, unlocked: true },
    ])
    process.env.AESIR_PREFERRED_BINARIES = "granny2,mss32"

    const driver: SessionDriver = {
      async run() {
        return { outcome: "submitted", matched: true, submitted: true, bytes: 160 }
      },
    }
    const pool = new AesirHybridPool({
      coordClient: coord,
      workspace: ws,
      providerId: "meta_ember",
      model: "muse-ember-1.1",
      workerCount: 1,
      maxMatches: 1,
      pollDelayMs: 5,
      startStaggerMs: 0,
      heartbeatMs: 0,
      sessionDriver: driver,
      caps: { kit_version: "1.0.0", detected_toolchains: [], detected_binaries: [] },
    })

    await pool.start()
    await waitFor(() => pool.getState().matches >= 1, "middleware unit matched", 3000)
    expect(claimedBinaries[0]).toBe("granny2")
    expect(claimedToolchains[0]).toBe("vc71")
    await pool.stop()
  })
})
