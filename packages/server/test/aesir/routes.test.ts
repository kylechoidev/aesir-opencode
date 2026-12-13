import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hono } from "hono"
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { AesirConfigStore } from "../../src/aesir/config"
import { createAesirTransform } from "../../src/aesir/router"
import { AesirController, createAesirRouter, createAesirStaticRouter, type AesirControllerOptions } from "../../src/aesir/routes"
import type { AesirEvent } from "../../src/aesir/types"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop() as () => Promise<void>
    await fn().catch(() => undefined)
  }
})

async function tmpDir(prefix = "aesir-routes-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

async function writeFakeUi(dir: string): Promise<string> {
  const ui = join(dir, "ui")
  await mkdir(ui, { recursive: true })
  await writeFile(join(ui, "index.html"), "<!doctype html><title>Aesir Test</title>hello-ui", "utf8")
  await writeFile(join(ui, "app.js"), "console.log('aesir-app')", "utf8")
  await writeFile(join(ui, "styles.css"), "body{color:#111}", "utf8")
  await writeFile(join(ui, "graph.js"), "export const x=1", "utf8")
  return ui
}

/** Fake GoG folder whose nwn2main.exe matches a custom known-binaries table. */
async function writeFakeGame(dir: string): Promise<{ gameDir: string; knownBinariesPath: string }> {
  const gameDir = join(dir, "game")
  await mkdir(gameDir, { recursive: true })
  const content = "fake-nwn2main-binary-content"
  await writeFile(join(gameDir, "nwn2main.exe"), content, "utf8")
  const hash = createHash("sha256").update(content).digest("hex")
  const knownBinariesPath = join(dir, "known_binaries.json")
  await writeFile(knownBinariesPath, JSON.stringify({ release: "test fixture", sha256: { "nwn2main.exe": hash } }, null, 2), "utf8")
  return { gameDir, knownBinariesPath }
}

function jsonInit(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer harness-token" },
    body: JSON.stringify(body),
  }
}

/** Authenticated GET init for the fail-closed harness controller. */
const authGet: RequestInit = { headers: { Authorization: "Bearer harness-token" } }

interface Harness {
  controller: AesirController
  app: Hono
  staticApp: Hono
  dataDir: string
  uiDir: string
  workspace: string
  shutdownCalls: { count: number }
  giveupCalls: { count: number }
}

async function makeHarness(opts?: {
  token?: string
  coordFetch?: typeof fetch
  runSetupFn?: NonNullable<AesirControllerOptions["runSetupFn"]>
  providerFetch?: typeof fetch
  withGame?: boolean
}): Promise<Harness> {
  // Default to a harness token so the fail-closed guard (P0-2) has an
  // expected credential; requests present it via `jsonInit`/`authGet`
  // below. An explicitly empty token (`token: ""`) is honoured so the
  // fail-closed test can construct a tokenless controller.
  const harnessToken = opts && "token" in opts ? (opts.token ?? "") : "harness-token"
  const root = await tmpDir()
  const dataDir = join(root, "data")
  const workspace = join(root, "workspace")
  await mkdir(workspace, { recursive: true })
  const uiDir = await writeFakeUi(root)

  let gameDir: string | undefined
  let knownBinariesPath: string | undefined
  if (opts?.withGame) {
    const g = await writeFakeGame(root)
    gameDir = g.gameDir
    knownBinariesPath = g.knownBinariesPath
  }

  const shutdownCalls = { count: 0 }
  const giveupCalls = { count: 0 }

  // Minimal pool double that records giveup.
  const pool = {
    state: {
      running: false,
      phase: "paused" as "paused" | "running",
      workers: [] as never[],
      matches: 0,
      bytes: 0,
      assists: 0,
      api_calls: 0,
      attempts: 0,
      caps: { max_api_calls_session: 200, max_matches_session: 50 },
    },
    async start(o: { workers: number; maxApiCallsSession: number; maxMatchesSession: number; providerId: string; modelId: string }) {
      const workers = Array.from({ length: o.workers }, (_, i) => ({
        index: i + 1,
        agent_id: `test-${o.providerId}-${i + 1}`,
        state: "idle" as const,
        current: null,
        session_id: null,
      }))
      this.state = {
        ...this.state,
        running: true,
        phase: "running" as const,
        workers: workers as never,
        matches: 0,
        bytes: 0,
        assists: 0,
        caps: { max_api_calls_session: o.maxApiCallsSession, max_matches_session: o.maxMatchesSession },
      }
      return this.state
    },
    async stop() {
      this.state = { ...this.state, running: false, phase: "paused" as const }
      return this.state
    },
    getState() {
      return this.state
    },
    async giveupActive(_reason: string) {
      giveupCalls.count += 1
      this.state = { ...this.state, running: false, phase: "paused" as const }
    },
  }

  const controller = new AesirController({
    configStore: new AesirConfigStore({ dir: dataDir }),
    pool: pool as never,
    // P0-2 fail-closed guard: tests that exercise authenticated endpoints
    // construct their controller with an explicit launcherToken (the
    // harness default below), mirroring router.ts wiring.
    launcherToken: harnessToken,
    coordFetch: opts?.coordFetch,
    providerFetch: opts?.providerFetch,
    workspace,
    uiDir,
    coordClient: null,
    onShutdown: () => {
      shutdownCalls.count += 1
    },
    runSetupFn: opts?.runSetupFn,
    verifyFn: knownBinariesPath
      ? async (folder: string) => {
          const { verifyGameFolder } = await import("../../src/aesir/gog_detect")
          return verifyGameFolder(folder, knownBinariesPath)
        }
      : undefined,
  })

  if (gameDir) {
    // Pre-seed a verified game so worker start's setup gate passes in tests
    // that opt into a game fixture.
    const { verifyGameFolder } = await import("../../src/aesir/gog_detect")
    const verified = await verifyGameFolder(gameDir, knownBinariesPath)
    // Drive it through the controller so setup.game is populated.
    await controller.verifyGame(gameDir)
    expect(verified.ok).toBe(true)
  }

  const app = createAesirRouter(controller)
  const staticApp = createAesirStaticRouter(uiDir, opts?.token ? { token: opts.token } : {})
  // Compose like a host would: aesir router first, static second.
  const composed = new Hono()
  composed.route("/aesir", app)
  composed.route("/", staticApp)

  return { controller, app: composed, staticApp, dataDir, uiDir, workspace, shutdownCalls, giveupCalls }
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

describe("GET /aesir/health", () => {
  test("returns ok/version/running/pid", async () => {
    const h = await makeHarness()
    const res = await h.app.request("/aesir/health")
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(typeof body.version).toBe("string")
    expect(body.running).toBe(false)
    expect(typeof body.pid).toBe("number")
  })
})

// ---------------------------------------------------------------------------
// Config redaction round-trip
// ---------------------------------------------------------------------------

describe("config redaction round-trip", () => {
  test("POST /aesir/config stores a key but never echoes it; GET stays redacted", async () => {
    const h = await makeHarness()
    const SECRET = "sk-meta-secret-key-1234abcd"

    const post = await h.app.request(
      "/aesir/config",
      jsonInit({
        default_model: { provider_id: "meta_ember", model_id: "muse-ember-1.1", variant: null },
        api_key: SECRET,
      }),
    )
    expect(post.status).toBe(200)
    const postText = await post.text()
    expect(postText).not.toContain(SECRET)
    const postBody = JSON.parse(postText) as Record<string, unknown>
    expect(postBody.provider_id).toBe("meta_ember")
    expect(postBody.model_id).toBe("muse-ember-1.1")
    expect(postBody.has_api_key).toBe(true)
    // No nested shape may contain the raw key either.
    expect(JSON.stringify(postBody)).not.toContain(SECRET)

    const get = await h.app.request("/aesir/config", authGet)
    expect(get.status).toBe(200)
    const getText = await get.text()
    expect(getText).not.toContain(SECRET)
    const getBody = JSON.parse(getText) as Record<string, unknown>
    expect(getBody.has_api_key).toBe(true)
    const providers = getBody.providers as Record<string, Record<string, unknown>>
    expect(providers.meta_ember?.has_api_key).toBe(true)
    expect(providers.meta_ember?.configured).toBe(true)
  })

  test("provider switching preserves per-provider keys and models", async () => {
    const h = await makeHarness()
    const META = "sk-meta-secret-aaaa1111"
    const ANTH = "sk-ant-secret-bbbb2222"

    await h.app.request(
      "/aesir/config",
      jsonInit({ default_model: { provider_id: "meta_ember", model_id: "muse-ember-1.1", variant: null }, api_key: META }),
    )
    await h.app.request(
      "/aesir/config",
      jsonInit({ default_model: { provider_id: "anthropic", model_id: "claude-sonnet-4-5", variant: null }, api_key: ANTH }),
    )

    const anthropicView = (await (await h.app.request("/aesir/config", authGet)).json()) as Record<string, unknown>
    expect(anthropicView.provider_id).toBe("anthropic")
    expect(anthropicView.model_id).toBe("claude-sonnet-4-5")
    expect(anthropicView.has_api_key).toBe(true)

    // Switch back — remembered meta model + key must still be there.
    await h.app.request(
      "/aesir/config",
      jsonInit({ default_model: { provider_id: "meta_ember", model_id: "muse-ember-1.1", variant: null } }),
    )
    const metaView = (await (await h.app.request("/aesir/config", authGet)).json()) as Record<string, unknown>
    expect(metaView.provider_id).toBe("meta_ember")
    const providers = metaView.providers as Record<string, Record<string, unknown>>
    expect(providers.meta_ember?.has_api_key).toBe(true)
    expect(providers.anthropic?.has_api_key).toBe(true)
    expect(JSON.stringify(metaView)).not.toContain(META)
    expect(JSON.stringify(metaView)).not.toContain(ANTH)

    // And the providers list agrees.
    const list = (await (await h.app.request("/aesir/providers", authGet)).json()) as { providers: Array<Record<string, unknown>> }
    const meta = list.providers.find((p) => p.id === "meta_ember")!
    const anth = list.providers.find((p) => p.id === "anthropic")!
    expect(meta.connected).toBe(true)
    expect(anth.connected).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Providers: Meta Ember preset has zero restrictions
// ---------------------------------------------------------------------------

describe("GET /aesir/providers — Meta Ember preset (neutral, not pre-selected)", () => {
  test("meta_ember is in the neutral list with default model muse-ember-1.1, zero restrictions; nothing pre-selected", async () => {
    const h = await makeHarness()
    const res = await h.app.request("/aesir/providers", authGet)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { providers: Array<Record<string, unknown>>; selected: Record<string, unknown> }
    const meta = body.providers.find((p) => p.id === "meta_ember")!
    expect(meta).toBeDefined()
    expect(meta.provider_id).toBe("meta_ember")
    expect(meta.default_model).toBe("muse-ember-1.1")
    expect(meta.restrictions).toEqual([])
    expect(meta.promotion).toBeNull()
    expect(meta.base_url).toBe("https://api.meta.ai/v1")
    const models = meta.models as Array<Record<string, unknown>>
    expect(models.some((m) => m.id === "muse-ember-1.1")).toBe(true)
    // Owner directive: fresh users start with NO provider pre-selected, and
    // the bundled order is neutral (openrouter first, NOT meta_ember).
    expect(body.selected.provider_id).toBe("")
    expect(body.providers[0]!.id).toBe("openrouter")
    // No restriction-sounding truthy fields anywhere on the preset.
    for (const [k, v] of Object.entries(meta)) {
      if (/cutoff|promo|deadline|expir|auto.?stop|warning|timer/i.test(k)) {
        expect(v === null || v === false || (Array.isArray(v) && v.length === 0)).toBe(true)
      }
    }
    const serialized = JSON.stringify(meta)
    expect(serialized).not.toContain("2025-")
    expect(serialized).not.toContain("2026-")
  })

  test("every provider carries the UI fields (id/name/models/connected/custom)", async () => {
    const h = await makeHarness()
    const body = (await (await h.app.request("/aesir/providers", authGet)).json()) as { providers: Array<Record<string, unknown>> }
    expect(body.providers.length).toBeGreaterThanOrEqual(8)
    for (const p of body.providers) {
      expect(typeof p.id).toBe("string")
      expect(typeof p.name).toBe("string")
      expect(Array.isArray(p.models)).toBe(true)
      expect(typeof p.connected).toBe("boolean")
      expect(p.custom).toBeDefined()
    }
    const custom = body.providers.find((p) => p.id === "custom")!
    expect((custom.custom as Record<string, unknown>).base_url_editable).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Provider test (ephemeral key, mocked upstream)
// ---------------------------------------------------------------------------

describe("POST /aesir/providers/test", () => {
  test("models probe success is reported with latency and never leaks the key", async () => {
    let seenAuth: string | undefined
    const providerFetch = (async (_url: string, init?: RequestInit) => {
      seenAuth = (init?.headers as Record<string, string>)?.Authorization
      return new Response(JSON.stringify({ data: [{ id: "a" }] }), { headers: { "content-type": "application/json" } })
    }) as typeof fetch
    const h = await makeHarness({ providerFetch })
    const res = await h.app.request(
      "/aesir/providers/test",
      jsonInit({ provider_id: "meta_ember", model_id: "muse-ember-1.1", probe: "models", api_key: "sk-ephemeral-secret-9999" }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.probe_used).toBe("models")
    // Tier 2: discovered ids ride along so the UI dropdown updates at once.
    expect(body.models).toEqual(["a"])
    expect(body.model_count).toBe(1)
    expect(typeof body.latency_ms).toBe("number")
    expect(JSON.stringify(body)).not.toContain("sk-ephemeral-secret-9999")
    expect(seenAuth).toBe("Bearer sk-ephemeral-secret-9999")
    // Ephemeral key must NOT be persisted by the test endpoint.
    const cfg = (await (await h.app.request("/aesir/config", authGet)).json()) as Record<string, unknown>
    expect(cfg.has_api_key).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// POST /aesir/providers/models (Tier 2 live discovery via Hono)
// ---------------------------------------------------------------------------

describe("POST /aesir/providers/models", () => {
  test("returns live models for the selected provider and never leaks secrets", async () => {
    let seenAuth: string | undefined
    const providerFetch = (async (_url: string, init?: RequestInit) => {
      seenAuth = (init?.headers as Record<string, string>)?.Authorization
      return new Response(JSON.stringify({ data: [{ id: "live-model-1" }, { id: "live-model-2" }] }), {
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const h = await makeHarness({ providerFetch })
    const res = await h.app.request(
      "/aesir/providers/models",
      jsonInit({ provider_id: "openai", api_key: "sk-live-secret-7777" }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.provider_id).toBe("openai")
    expect(body.source).toBe("live")
    expect(body.models).toEqual(["live-model-1", "live-model-2"])
    expect(body.count).toBe(2)
    expect(JSON.stringify(body)).not.toContain("sk-live-secret-7777")
    expect(seenAuth).toBe("Bearer sk-live-secret-7777")
  })

  test("no provider chosen -> missing_provider with bundled source; live failure falls back to bundled list", async () => {
    const failingFetch = (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch
    const h = await makeHarness({ providerFetch: failingFetch })
    const noProvider = await h.app.request("/aesir/providers/models", jsonInit({}))
    expect(noProvider.status).toBe(200)
    const noBody = (await noProvider.json()) as Record<string, unknown>
    expect(noBody.ok).toBe(false)
    expect(noBody.error_code).toBe("missing_provider")
    expect(noBody.models).toEqual([])

    const res = await h.app.request(
      "/aesir/providers/models",
      jsonInit({ provider_id: "openai", api_key: "sk-failing-secret-1111" }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(false)
    expect(body.source).toBe("bundled")
    expect(body.models).toEqual(["gpt-4.1", "gpt-4.1-mini"])
    expect(JSON.stringify(body)).not.toContain("sk-failing-secret-1111")
  })
})

// ---------------------------------------------------------------------------
// GoG verify
// ---------------------------------------------------------------------------

describe("GoG verify", () => {
  test("POST /aesir/gog/verify + /aesir/setup/browse-game verify a real folder", async () => {
    const h = await makeHarness({ withGame: true })
    const root = await tmpDir()
    const { gameDir } = await writeFakeGame(root)
    // The harness verifyFn is bound to its own fixture table; verify the
    // harness game dir through both route spellings.
    const expectedDir = (h.controller.getStatus().setup.game?.folder ?? "") as string
    expect(expectedDir).toContain("game")

    for (const path of ["/aesir/gog/verify", "/aesir/setup/browse-game"]) {
      const res = await h.app.request(path, jsonInit({ folder: expectedDir }))
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.ok).toBe(true)
      expect(body.folder).toBe(expectedDir)
      expect((body.verified_files as Record<string, unknown>)["nwn2main.exe"]).toBeDefined()
      void gameDir
    }
  })

  test("missing folder -> 400; nonexistent folder -> ok:false with message", async () => {
    const h = await makeHarness()
    const missing = await h.app.request("/aesir/gog/verify", jsonInit({}))
    expect(missing.status).toBe(400)

    const res = await h.app.request("/aesir/gog/verify", jsonInit({ folder: "/definitely/not/here-aesir-test" }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(false)
    expect(typeof body.message).toBe("string")
  })

  test("GET /aesir/gog/detect returns candidates + found shape", async () => {
    const h = await makeHarness()
    const res = await h.app.request("/aesir/gog/detect", authGet)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(Array.isArray(body.candidates)).toBe(true)
    expect("found" in body).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Static assets & traversal
// ---------------------------------------------------------------------------

describe("static asset serving", () => {
  test("serves /, app.js, styles.css, graph.js with correct content types", async () => {
    const h = await makeHarness()
    const auth = { headers: { Authorization: "Bearer harness-token" } }
    const root = await h.app.request("/", auth)
    expect(root.status).toBe(200)
    expect(root.headers.get("content-type")).toContain("text/html")
    expect(await root.text()).toContain("hello-ui")

    const js = await h.app.request("/app.js", auth)
    expect(js.status).toBe(200)
    expect(js.headers.get("content-type")).toContain("javascript")
    expect(await js.text()).toContain("aesir-app")

    const css = await h.app.request("/styles.css", auth)
    expect(css.status).toBe(200)
    expect(css.headers.get("content-type")).toContain("text/css")

    const graph = await h.app.request("/graph.js", auth)
    expect(graph.status).toBe(200)
  })

  test("path traversal is blocked (403/404, never serves parent files)", async () => {
    const h = await makeHarness()
    const auth = { headers: { Authorization: "Bearer harness-token" } }
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/subdir/../../secret.txt"]) {
      const res = await h.app.request(p, auth)
      expect([403, 404]).toContain(res.status)
      const text = await res.text()
      expect(text).not.toContain("hello-ui")
    }
  })

  test("/aesir/* and /api/* are not swallowed by the static router", async () => {
    const h = await makeHarness()
    const health = await h.app.request("/aesir/health")
    expect(health.status).toBe(200)
    const apiMiss = await h.app.request("/api/v1/progress")
    // Static router must delegate (404 from the composed app), not serve HTML.
    expect(apiMiss.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// SSE snapshot stream
// ---------------------------------------------------------------------------

describe("GET /aesir/events (SSE)", () => {
  test("streams an initial snapshot event with the full status shape", async () => {
    const h = await makeHarness()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    const res = await h.app.request("/aesir/events", {
      signal: controller.signal,
      headers: { Authorization: "Bearer harness-token", "Accept-Encoding": "identity" },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    const deadline = Date.now() + 1400
    while (Date.now() < deadline && !buf.includes("snapshot")) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
    }
    clearTimeout(timer)
    controller.abort()
    await reader.cancel().catch(() => undefined)

    expect(buf).toContain("snapshot")
    expect(buf).toContain('"kind":"snapshot"')
    // Snapshot status carries setup/pairing/account/pool/identity keys.
    expect(buf).toContain('"setup"')
    expect(buf).toContain('"pairing"')
    expect(buf).toContain('"pool"')
    expect(buf).toContain('"identity"')
    const parsed = JSON.parse(buf.split("\n").find((l) => l.startsWith("data:"))!.slice(5).trim()) as Record<string, unknown>
    expect(parsed.kind).toBe("snapshot")
    expect(typeof parsed.id).toBe("string")
    expect(typeof parsed.ts).toBe("number")
  })

  test("hub.publish reaches live subscribers with typed kinds", async () => {
    const h = await makeHarness()
    const seen: string[] = []
    const unsub = h.controller.hub.subscribe((e) => seen.push(e.kind))
    h.controller.hub.publish({ kind: "info", message: "hello" })
    h.controller.hub.publish({ kind: "status", state: "running", message: "go" })
    unsub()
    expect(seen).toEqual(["info", "status"])
  })
})

// ---------------------------------------------------------------------------
// Setup run + status
// ---------------------------------------------------------------------------

describe("setup run/status", () => {
  test("POST /aesir/setup/run starts setup and GET /aesir/setup/status reflects progress then done", async () => {
    let progressSeen = false
    const h = await makeHarness({
      runSetupFn: async (_gameDir, onProgress) => {
        progressSeen = true
        onProgress({ percent: 50, stage: "downloading-kit", message: "Downloading…" })
        onProgress({ percent: 100, stage: "done", message: "Kit ready" })
      },
    })
    const res = await h.app.request("/aesir/setup/run", jsonInit({}))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.started).toBe(true)

    // Poll status until the fake runner completes (it runs in background).
    let status: Record<string, unknown> | null = null
    for (let i = 0; i < 50; i++) {
      const r = await h.app.request("/aesir/setup/status", authGet)
      status = (await r.json()) as Record<string, unknown>
      if (status.stage === "done" || status.stage === "failed") break
      await Bun.sleep(20)
    }
    expect(progressSeen).toBe(true)
    expect(status!.stage).toBe("done")
    // Alias endpoint also works.
    const alias = await h.app.request("/aesir/setup", jsonInit({}))
    expect(alias.status).toBe(200)
  })

  test("setup events are published to the hub (setup_progress/setup_done)", async () => {
    const kinds: string[] = []
    const h = await makeHarness({
      runSetupFn: async (_g, onProgress) => {
        onProgress({ percent: 10, stage: "downloading-kit", message: "working" })
      },
    })
    const unsub = h.controller.hub.subscribe((e) => kinds.push(e.kind))
    await h.app.request("/aesir/setup/run", jsonInit({}))
    for (let i = 0; i < 50 && !kinds.includes("setup_done"); i++) await Bun.sleep(20)
    unsub()
    expect(kinds).toContain("setup_progress")
    expect(kinds).toContain("setup_done")
  })
})

// ---------------------------------------------------------------------------
// Worker start/stop + status aliases
// ---------------------------------------------------------------------------

describe("worker start/stop", () => {
  test("start requires setup (409 mentioning setup) before game+kit are ready", async () => {
    const h = await makeHarness()
    const res = await h.app.request(
      "/aesir/worker/start",
      jsonInit({ workers: 1, max_api_calls_session: 200, max_matches_session: 50, provider_id: "meta_ember", model_id: "muse-ember-1.1" }),
    )
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message.toLowerCase()).toContain("setup")
  })

  test("start succeeds after setup; second start 409s; stop pauses; status aliases agree", async () => {
    const h2 = await makeHarness({
      withGame: true,
      runSetupFn: async (_g, onProgress) => {
        onProgress({ percent: 100, stage: "done", message: "ready" })
      },
    })
    await h2.app.request("/aesir/setup/run", jsonInit({}))
    for (let i = 0; i < 50; i++) {
      const st = (await (await h2.app.request("/aesir/setup/status", authGet)).json()) as Record<string, unknown>
      if (st.stage === "done") break
      await Bun.sleep(20)
    }
    // Game verified + fake setup done -> start must succeed outright.
    const start = await h2.app.request(
      "/aesir/worker/start",
      jsonInit({ workers: 2, max_api_calls_session: 200, max_matches_session: 50, provider_id: "meta_ember", model_id: "muse-ember-1.1" }),
    )
    expect(start.status).toBe(200)
    const body = (await start.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    const again = await h2.app.request("/aesir/worker/start", jsonInit({ workers: 1 }))
    expect(again.status).toBe(409)

    const statusBody = (await (await h2.app.request("/aesir/status", authGet)).json()) as Record<string, unknown>
    const pool = statusBody.pool as Record<string, unknown>
    expect(pool.running).toBe(true)
    expect((statusBody.identity as Record<string, unknown>).provider_id).toBe("meta_ember")

    const alias = await h2.app.request("/aesir/start", jsonInit({ workers: 1 }))
    expect(alias.status).toBe(409)

    const stop = await h2.app.request("/aesir/worker/stop", jsonInit({}))
    expect(stop.status).toBe(200)
    const after = (await (await h2.app.request("/aesir/worker/status", authGet)).json()) as Record<string, unknown>
    expect((after.pool as Record<string, unknown>).running).toBe(false)
    const stopAlias = await h2.app.request("/aesir/stop", jsonInit({}))
    expect(stopAlias.status).toBe(200)
  })

  test("verified GoG folder alone does NOT open the gate: start 409s while toolchain/setup is not ready", async () => {
    // Regression: an older gate keyed only on `game.ok`. With a verified GoG
    // folder but setup never marked done/toolchainOk, Start must still 409.
    const h = await makeHarness({
      withGame: true,
      runSetupFn: async (_g, onProgress) => {
        onProgress({ percent: 100, stage: "done", message: "ready" })
      },
    })
    expect(h.controller.getStatus().setup.game?.ok).toBe(true)
    expect(h.controller.getSetupRuntime().stage).not.toBe("done")
    expect(h.controller.getSetupRuntime().toolchainOk).toBe(false)

    const res = await h.app.request(
      "/aesir/worker/start",
      jsonInit({ workers: 1, max_api_calls_session: 200, max_matches_session: 50, provider_id: "meta_ember", model_id: "muse-ember-1.1" }),
    )
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe("setup_incomplete")
    expect(body.error.message.toLowerCase()).toContain("setup")
    expect(body.error.message).toContain("compiler & checker kit setup (step 2)")
    // The verified game must NOT be listed as missing.
    expect(body.error.message).not.toContain("verified GoG NWN2 folder (step 1)")
    expect(h.controller.running).toBe(false)
  })

  test("start 409s after a failed setup even with a verified GoG folder, naming the failure", async () => {
    const h = await makeHarness({
      withGame: true,
      runSetupFn: async () => {
        throw new Error("toolchain install exploded (fake route test)")
      },
    })
    expect(h.controller.getStatus().setup.game?.ok).toBe(true)
    await h.app.request("/aesir/setup/run", jsonInit({}))
    for (let i = 0; i < 100; i++) {
      if (h.controller.getSetupRuntime().stage === "failed") break
      await Bun.sleep(20)
    }
    expect(h.controller.getSetupRuntime().stage).toBe("failed")
    expect(h.controller.getSetupRuntime().toolchainOk).toBe(false)

    const res = await h.app.request(
      "/aesir/worker/start",
      jsonInit({ workers: 1, max_api_calls_session: 200, max_matches_session: 50, provider_id: "meta_ember", model_id: "muse-ember-1.1" }),
    )
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe("setup_incomplete")
    expect(body.error.message).toContain("last setup failed")
    expect(body.error.message).toContain("toolchain install exploded")
    expect(h.controller.running).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

describe("POST /aesir/shutdown", () => {
  test("gives up active claims and invokes onShutdown exactly once", async () => {
    const h = await makeHarness({ withGame: true })
    await h.app.request("/aesir/setup/run", jsonInit({}))
    // Best-effort start (may 409 if kit gate not satisfied in this harness).
    await h.app.request("/aesir/worker/start", jsonInit({ workers: 1, provider_id: "meta_ember", model_id: "muse-ember-1.1" }))

    const before = h.giveupCalls.count
    const res = await h.app.request("/aesir/shutdown", jsonInit({}))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.shutting_down).toBe(true)
    if (h.controller.running) {
      // Pool was running: giveup must have fired at least once.
      expect(h.giveupCalls.count).toBeGreaterThan(before)
    }
    expect(h.shutdownCalls.count).toBe(1)
    // Second call is a no-op (idempotent) — callback not fired again.
    await h.app.request("/aesir/shutdown", jsonInit({}))
    expect(h.shutdownCalls.count).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Progress proxy + cached fallback
// ---------------------------------------------------------------------------

describe("GET /aesir/progress", () => {
  test("proxies coordinator progress; falls back to cached zeros on failure", async () => {
    const coordFetch = (async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
      if (href.includes("/api/v1/progress")) {
        return new Response(
          JSON.stringify({ functions_matched: 10, functions_total: 100, bytes_matched: 500, bytes_total: 5000, active_helpers: 7 }),
          { headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { headers: { "content-type": "application/json" } })
    }) as typeof fetch
    const h = await makeHarness({ coordFetch: coordFetch as never })
    // Force the controller to use a real CoordClient over the fake fetch.
    const { CoordClient } = await import("../../src/aesir/coord_client")
    h.controller.setCoordClient(
      new CoordClient({
        baseUrl: "https://coord.example",
        fetchImpl: coordFetch,
      }),
    )
    const okRes = await h.app.request("/aesir/progress", authGet)
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as Record<string, unknown>
    expect(okBody.functions_matched).toBe(10)
    expect(okBody.active_helpers).toBe(7)

    // Now the coordinator dies — expect graceful cached fallback, still 200.
    h.controller.setCoordClient(
      new CoordClient({
        baseUrl: "https://coord.example",
        fetchImpl: (async () => {
          throw new Error("ECONNREFUSED")
        }) as unknown as typeof fetch,
      }),
    )
    const fbRes = await h.app.request("/aesir/progress", authGet)
    expect(fbRes.status).toBe(200)
    const fbBody = (await fbRes.json()) as Record<string, unknown>
    expect(fbBody.cached).toBe(true)
    expect(fbBody.functions_matched).toBe(10)
  })

  test("progress responses carry Cache-Control: no-store", async () => {
    const h = await makeHarness()
    const res = await h.app.request("/aesir/progress", authGet)
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
  })

  test("coordinator omitting active_helpers: local running pool supplies the count; stopped pool reports 0", async () => {
    const coordFetch = (async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
      if (href.includes("/api/v1/progress")) {
        // Real coordinator shape: { binaries, at } — NO active_helpers at all.
        return new Response(
          JSON.stringify({
            at: "2026-12-13T00:00:00Z",
            binaries: [{ binary: "nwn2main", verified: 3, units: 10, bytes: 100, bytes_total: 1000 }],
          }),
          { headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { headers: { "content-type": "application/json" } })
    }) as typeof fetch
    const h = await makeHarness({
      withGame: true,
      coordFetch: coordFetch as never,
      runSetupFn: async (_g, onProgress) => {
        onProgress({ percent: 100, stage: "done", message: "ready" })
      },
    })
    const { CoordClient } = await import("../../src/aesir/coord_client")
    h.controller.setCoordClient(
      new CoordClient({ baseUrl: "https://coord.example", fetchImpl: coordFetch }),
    )
    await h.app.request("/aesir/setup/run", jsonInit({}))
    for (let i = 0; i < 100; i++) {
      if (h.controller.getSetupRuntime().stage === "done") break
      await Bun.sleep(10)
    }
    expect(h.controller.getSetupRuntime().stage).toBe("done")

    const start = await h.app.request(
      "/aesir/worker/start",
      jsonInit({ workers: 2, max_api_calls_session: 200, max_matches_session: 50, provider_id: "meta_ember", model_id: "muse-ember-1.1" }),
    )
    expect(start.status).toBe(200)

    const running = await h.app.request("/aesir/progress", authGet)
    expect(running.status).toBe(200)
    expect(running.headers.get("cache-control")).toBe("no-store")
    const runningBody = (await running.json()) as Record<string, unknown>
    expect(runningBody.server_active_helpers).toBeNull()
    expect(runningBody.local_active_helpers).toBe(2)
    expect(runningBody.active_helpers as number).toBeGreaterThanOrEqual(2)
    expect(runningBody.active_helpers).toBe(2)

    await h.app.request("/aesir/worker/stop", jsonInit({}))
    const stopped = await h.app.request("/aesir/progress", authGet)
    expect(stopped.status).toBe(200)
    const stoppedBody = (await stopped.json()) as Record<string, unknown>
    expect(stoppedBody.server_active_helpers).toBeNull()
    expect(stoppedBody.local_active_helpers).toBe(0)
    expect(stoppedBody.active_helpers).toBe(0)
  })

  test("coordinator active_helpers below the local pool: resolved count is max(server, local)", async () => {
    const coordFetch = (async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
      if (href.includes("/api/v1/progress")) {
        return new Response(
          JSON.stringify({
            functions_matched: 5,
            functions_total: 50,
            bytes_matched: 100,
            bytes_total: 1000,
            active_helpers: 1,
          }),
          { headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { headers: { "content-type": "application/json" } })
    }) as typeof fetch
    const h = await makeHarness({
      withGame: true,
      coordFetch: coordFetch as never,
      runSetupFn: async (_g, onProgress) => {
        onProgress({ percent: 100, stage: "done", message: "ready" })
      },
    })
    const { CoordClient } = await import("../../src/aesir/coord_client")
    h.controller.setCoordClient(
      new CoordClient({ baseUrl: "https://coord.example", fetchImpl: coordFetch }),
    )
    await h.app.request("/aesir/setup/run", jsonInit({}))
    for (let i = 0; i < 100; i++) {
      if (h.controller.getSetupRuntime().stage === "done") break
      await Bun.sleep(10)
    }
    const start = await h.app.request(
      "/aesir/worker/start",
      jsonInit({ workers: 3, max_api_calls_session: 200, max_matches_session: 50, provider_id: "meta_ember", model_id: "muse-ember-1.1" }),
    )
    expect(start.status).toBe(200)

    const res = await h.app.request("/aesir/progress", authGet)
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    const body = (await res.json()) as Record<string, unknown>
    expect(body.active_helpers).toBe(3)
    expect(body.server_active_helpers).toBe(1)
    expect(body.local_active_helpers).toBe(3)
  })
})

// ---------------------------------------------------------------------------
// Pairing routes (no network: cancel/status only, plus manual key)
// ---------------------------------------------------------------------------

describe("pairing routes", () => {
  test("GET /aesir/pair/status and POST cancel return idle shapes without network", async () => {
    const h = await makeHarness()
    const status = await h.app.request("/aesir/pair/status", authGet)
    expect(status.status).toBe(200)
    const body = (await status.json()) as Record<string, unknown>
    expect(body.state).toBe("idle")

    const cancel = await h.app.request("/aesir/pair/cancel", jsonInit({}))
    expect(cancel.status).toBe(200)
    const cancelBody = (await cancel.json()) as Record<string, unknown>
    expect(cancelBody.ok).toBe(true)
    expect(cancelBody.state).toBe("idle")

    const alias = await h.app.request("/aesir/setup/pair/cancel", jsonInit({}))
    expect(alias.status).toBe(200)
  })

  test("POST /aesir/setup/key saves the manual key (redacted reply, no echo)", async () => {
    const h = await makeHarness()
    const KEY = "ak_manual-secret-key-4242"
    const res = await h.app.request("/aesir/setup/key", jsonInit({ api_key: KEY }))
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(KEY)
    const body = JSON.parse(text) as Record<string, unknown>
    expect(body.ok).toBe(true)
    const cfg = (await (await h.app.request("/aesir/config", authGet)).json()) as Record<string, unknown>
    expect(cfg.has_aesir_key).toBe(true)
    expect(JSON.stringify(cfg)).not.toContain(KEY)
  })
})

// ---------------------------------------------------------------------------
// Launcher token guard
// ---------------------------------------------------------------------------

describe("launcher token guard", () => {
  test("GET /aesir/setup/downloads returns downloads_dir + the 3 pinned installers", async () => {
    const h = await makeHarness()
    const res = await h.app.request("/aesir/setup/downloads", authGet)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.downloads_dir).toBe(join(h.workspace, ".tools", "downloads"))
    const installers = body.installers as Array<Record<string, unknown>>
    expect(Array.isArray(installers)).toBe(true)
    expect(installers.map((i) => i.name)).toEqual([
      "VC.iso",
      "VS80sp1-KB926748-X86-INTL.exe",
      "dxsdk_apr2006.exe",
    ])
    for (const entry of installers) {
      expect(typeof entry.url).toBe("string")
      expect(typeof entry.hash).toBe("string")
      expect(entry.ready).toBe(false)
      expect(typeof entry.bytes).toBe("number")
      expect(typeof entry.part_bytes).toBe("number")
    }
    expect(installers.find((i) => i.name === "VC.iso")?.hash_algo).toBe("sha256")
    expect(installers.find((i) => i.name === "dxsdk_apr2006.exe")?.hash_algo).toBe("sha1")
  })

  test("POST /aesir/setup/import-installer: 400 on missing path/filename, traversal, and hash mismatch (JSON + chunk modes)", async () => {
    const h = await makeHarness()
    const { readFile: readFileFs } = await import("node:fs/promises")
    void readFileFs

    // JSON mode: missing path.
    const missingPath = await h.app.request("/aesir/setup/import-installer", jsonInit({}))
    expect(missingPath.status).toBe(400)
    expect(((await missingPath.json()) as { error: { code: string } }).error.code).toBe("missing_path")

    // JSON mode: create the source first so the filename validation (not the
    // source-existence check) is what rejects these requests.
    const traversalSrc = join(h.workspace, "src-VC.iso")
    await writeFile(traversalSrc, "fake iso bytes", "utf8")
    const traversal = await h.app.request(
      "/aesir/setup/import-installer",
      jsonInit({ path: traversalSrc, filename: "../VC.iso" }),
    )
    expect(traversal.status).toBe(400)
    expect(((await traversal.json()) as { error: { message: string } }).error.message).toMatch(
      /Invalid toolchain installer filename|Unknown toolchain installer filename/,
    )

    // JSON mode: unknown filename.
    const unknownSrc = join(h.workspace, "evil.exe")
    await writeFile(unknownSrc, "evil bytes", "utf8")
    const unknown = await h.app.request(
      "/aesir/setup/import-installer",
      jsonInit({ path: unknownSrc, filename: "evil.exe" }),
    )
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toMatch(
      /Unknown toolchain installer filename/,
    )

    // JSON mode: real local file, wrong bytes -> hash mismatch (corrupt .part removed).
    const fakeSrc = join(h.workspace, "VC.iso")
    await writeFile(fakeSrc, "not the pinned VC.iso bytes", "utf8")
    const mismatch = await h.app.request("/aesir/setup/import-installer", jsonInit({ path: fakeSrc }))
    expect(mismatch.status).toBe(400)
    const mismatchBody = (await mismatch.json()) as { error: { code: string; message: string } }
    expect(mismatchBody.error.code).toBe("hash_mismatch")
    expect(mismatchBody.error.message).toMatch(/sha256_mismatch/)

    // Chunk mode: missing ?filename=.
    const missingFilename = await h.app.request("/aesir/setup/import-installer?offset=0&total=4", {
      method: "POST",
      headers: { Authorization: "Bearer harness-token", "content-type": "application/octet-stream" },
      body: new Uint8Array([1, 2, 3, 4]),
    })
    expect(missingFilename.status).toBe(400)
    expect(((await missingFilename.json()) as { error: { code: string } }).error.code).toBe("missing_filename")

    // Chunk mode: traversal filename.
    const chunkTraversal = await h.app.request(
      "/aesir/setup/import-installer?filename=..%2FVC.iso&offset=0&total=4",
      {
        method: "POST",
        headers: { Authorization: "Bearer harness-token", "content-type": "application/octet-stream" },
        body: new Uint8Array([1, 2, 3, 4]),
      },
    )
    expect(chunkTraversal.status).toBe(400)

    // Chunk mode: unknown filename.
    const chunkUnknown = await h.app.request(
      "/aesir/setup/import-installer?filename=foo%2Fbar.exe&offset=0&total=4",
      {
        method: "POST",
        headers: { Authorization: "Bearer harness-token", "content-type": "application/octet-stream" },
        body: new Uint8Array([1, 2, 3, 4]),
      },
    )
    expect(chunkUnknown.status).toBe(400)

    // Chunk mode: partial chunk succeeds (ready:false), finish with bad
    // bytes -> 400 hash mismatch and the .part is deleted.
    const partial = await h.app.request(
      "/aesir/setup/import-installer?filename=dxsdk_apr2006.exe&offset=0&total=8",
      {
        method: "POST",
        headers: { Authorization: "Bearer harness-token", "content-type": "application/octet-stream" },
        body: new Uint8Array([1, 2, 3, 4]),
      },
    )
    expect(partial.status).toBe(200)
    const partialBody = (await partial.json()) as Record<string, unknown>
    expect(partialBody.ok).toBe(true)
    expect(partialBody.ready).toBe(false)
    expect(partialBody.bytes).toBe(4)

    const finishBad = await h.app.request(
      "/aesir/setup/import-installer?filename=dxsdk_apr2006.exe&offset=4&total=8&finish=1",
      {
        method: "POST",
        headers: { Authorization: "Bearer harness-token", "content-type": "application/octet-stream" },
        body: new Uint8Array([5, 6, 7, 8]),
      },
    )
    expect(finishBad.status).toBe(400)
    const finishBody = (await finishBad.json()) as { error: { code: string; message: string } }
    expect(finishBody.error.code).toBe("hash_mismatch")
    expect(finishBody.error.message).toMatch(/sha1_mismatch/)

    const downloads = (await (await h.app.request("/aesir/setup/downloads", authGet)).json()) as {
      installers: Array<Record<string, unknown>>
    }
    const dx = downloads.installers.find((i) => i.name === "dxsdk_apr2006.exe")!
    expect(dx.ready).toBe(false)
    expect(dx.part_bytes).toBe(0)
  })

  test("requests without a token are rejected when AESIR_LAUNCHER_TOKEN is set", async () => {
    const token = "test-launcher-token-xyz"
    const h = await makeHarness({ token })
    process.env.AESIR_LAUNCHER_TOKEN = token
    try {
      const denied = await h.app.request("/aesir/config", authGet)
      expect(denied.status).toBe(401)

      const bearer = await h.app.request("/aesir/config", { headers: { Authorization: `Bearer ${token}` } })
      expect(bearer.status).toBe(200)

      const header = await h.app.request("/aesir/config", { headers: { "X-Aesir-Token": token } })
      expect(header.status).toBe(200)

      // AUTH-02: ?token= in the URL is NOT accepted anymore.
      const query = await h.app.request(`/aesir/config?token=${token}`)
      expect(query.status).toBe(401)

      // Health stays public (launcher readiness probe).
      const health = await h.app.request("/aesir/health")
      expect(health.status).toBe(200)
    } finally {
      delete process.env.AESIR_LAUNCHER_TOKEN
    }
  })

  test("fails closed (401) when no token is configured at all", async () => {
    // P0-2: the Hono guard must deny, never wave through, when the expected
    // token is empty. (Standalone mode mints a per-run token in production;
    // an empty expected token here is the misconfigured-host case.)
    delete process.env.AESIR_LAUNCHER_TOKEN
    // Explicit empty token overrides the harness default.
    const h = await makeHarness({ token: "" })
    const denied = await h.app.request("/aesir/config")
    expect(denied.status).toBe(401)
    const deniedAuthed = await h.app.request("/aesir/config", authGet)
    expect(deniedAuthed.status).toBe(401)
    const health = await h.app.request("/aesir/health")
    expect(health.status).toBe(200)
  })

  test("initial / load with ?token= sets a SameSite=Strict HttpOnly cookie (standalone bootstrap)", async () => {
    // The Hono-layer static router keeps its bootstrap for standalone hosts;
    // the LIVE cookie minting happens in router.ts (authorized navigation).
    // Here we pin the Hono contract: a valid ?token= on `/` sets the cookie.
    const token = "cookie-token-abc"
    const h = await makeHarness({ token })
    process.env.AESIR_LAUNCHER_TOKEN = token
    try {
      const res = await h.app.request(`/?token=${token}`)
      expect(res.status).toBe(200)
      const cookie = res.headers.get("set-cookie") ?? ""
      expect(cookie).toContain("aesir_launcher_token")
      expect(cookie).toContain("HttpOnly")
      expect(cookie).toContain("SameSite=Strict")
      // Cookie alone authenticates subsequent same-origin requests.
      const authed = await h.app.request("/aesir/config", {
        headers: { Cookie: `aesir_launcher_token=${encodeURIComponent(token)}` },
      })
      expect(authed.status).toBe(200)
    } finally {
      delete process.env.AESIR_LAUNCHER_TOKEN
    }
  })
})

// ---------------------------------------------------------------------------
// Status snapshot shape (UI renderSnapshot contract)
// ---------------------------------------------------------------------------

describe("GET /aesir/status snapshot shape", () => {
  test("carries setup/pairing/account/pool/identity with UI-expected fields", async () => {
    const h = await makeHarness()
    const res = await h.app.request("/aesir/status", authGet)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    for (const key of ["setup", "pairing", "account", "pool", "identity"]) {
      expect(key in body).toBe(true)
    }
    const setup = body.setup as Record<string, unknown>
    expect(typeof setup.stage).toBe("string")
    expect(typeof setup.pct).toBe("number")
    expect(typeof setup.message).toBe("string")
    expect("toolchain_ok" in setup).toBe(true)
    expect("game" in setup).toBe(true)
    const pairing = body.pairing as Record<string, unknown>
    expect(typeof pairing.state).toBe("string")
    const pool = body.pool as Record<string, unknown>
    expect(typeof pool.running).toBe("boolean")
    expect(typeof pool.phase).toBe("string")
    expect(pool.caps).toBeDefined()
    expect(body.identity).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// R3 P0-1 / P0-2 / R5 P1-1: account status whitelist on every sink
// ---------------------------------------------------------------------------

/**
 * The real coordinator `POST /api/v1/status` body (`api.py` `tool_status`,
 * `accounts.py` `rolling_7d_strikes` / `live_claims`), plus planted
 * key-shaped strings and extra fields that must never reach the browser.
 */
const REAL_COORD_STATUS = {
  handle: "octocat",
  tier: "regular",
  paused_until: null,
  banked_quota_resets: 1,
  banked_reset_progress: { large_funcs_verified: 3, needed: 5 },
  strikes: 1,
  strikes_7d: { strike_count: 2, verdicts_7d: 40, ratio: 0.05, pause_threshold_active: false },
  lapsed_24h: { lapsed: 0, finished: 4 },
  verifications: { verified: 17, failed: 1, refused_standards: 0, needs_review: 0, pending: 2 },
  quotas: {
    max_claims: 4,
    active_claims: 1,
    daily_submissions_cap: 50,
    daily_submissions_used: 3,
    banked_quota_resets: 1,
    pending_cap: 10,
    pending_now: 2,
    claim_paused_until: null,
    submit_paused_until: null,
  },
  limits: { requests_per_minute: { limit: 60, usage: 1, scope: "this key", window_seconds: 60 } },
  never_limited: ["giveup", "status"],
  tiers: { regular: { open: 4 } },
  claims: [
    {
      claim_id: 7,
      binary: "nwn2server",
      unit: "0x00419c20",
      lease_until: "2026-12-12T03:00:00Z",
      created: "2026-12-12T02:00:00Z",
      agent_id: "host-1234abcd-w1",
      pack_version: "v1",
      tu_id: null,
      this_key: true,
      echoed_key: "ak_LEAKEDclaimsecret9999",
    },
  ],
  problems: [],
  news: [{ text: "sk-ant-LEAKEDnewssecret0000" }],
  kit_version: "kit-1",
  grace_notice: null,
  debug_echo: "Bearer ak_LEAKEDtopsecret1111",
}

const EXPECTED_ACCOUNT = {
  handle: "octocat",
  tier: "regular",
  claims: [{ binary: "nwn2server", unit: "0x00419c20", agent_id: "host-1234abcd-w1", lease_until: "2026-12-12T03:00:00Z" }],
  verified_7d: 17,
  strikes_7d: 2,
  paused_until: null,
  max_claims: 4,
}

/** Markers that only exist in raw (unwhitelisted) coordinator fields. */
const RAW_ONLY_MARKERS = ["LEAKED", "this_key", "pack_version", "claim_id", "echoed_key", "debug_echo", "news", "limits"]

function expectNoRawStatusFields(serialized: string) {
  for (const marker of RAW_ONLY_MARKERS) expect(serialized).not.toContain(marker)
}

/** Fake coordinator: device-code pairing that approves on the first poll, then the real status body. */
const fakeCoordFetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith("/api/v1/device/code"))
    return Response.json({
      user_code: "WDJB-MJHT",
      device_code: "dev-code-1",
      verification_uri: "https://coord.test/approve",
      interval: 1,
      expires_in: 900,
    })
  if (url.endsWith("/api/v1/device/token")) return Response.json({ access_token: "ak_pairedsecretkey4242", token_type: "Bearer" })
  if (url.endsWith("/api/v1/status")) return Response.json(REAL_COORD_STATUS)
  return Response.json({ error: "not_found", message: url }, { status: 404 })
}) as typeof fetch

async function makeCoordController() {
  const root = await tmpDir()
  const workspace = join(root, "workspace")
  await mkdir(workspace, { recursive: true })
  const controller = new AesirController({
    configStore: new AesirConfigStore({ dir: join(root, "data") }),
    launcherToken: "harness-token",
    coordFetch: fakeCoordFetch,
    coordBaseUrl: "https://coord.test",
    openBrowser: () => false,
    // Skip the real >=3 s pairing poll interval.
    pairingSleep: async () => undefined,
    workspace,
    uiDir: await writeFakeUi(root),
  })
  const app = new Hono().route("/aesir", createAesirRouter(controller))
  return { controller, app }
}

async function readFirstSseFrame(app: Hono): Promise<Record<string, unknown>> {
  const abort = new AbortController()
  const res = await app.request("/aesir/events", {
    signal: abort.signal,
    headers: { Authorization: "Bearer harness-token", "Accept-Encoding": "identity" },
  })
  expect(res.status).toBe(200)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  while (!buf.includes("\n\n")) {
    const chunk = await reader.read()
    if (chunk.done) break
    buf += decoder.decode(chunk.value, { stream: true })
  }
  abort.abort()
  await reader.cancel().catch(() => undefined)
  return JSON.parse(buf.split("\n").find((l) => l.startsWith("data:"))!.slice(5).trim()) as Record<string, unknown>
}

describe("account status never leaks raw coordinator fields (R3 P0-1/P0-2, R5 P1-1)", () => {
  test("pair_done, snapshot SSE and GET /aesir/status carry only the whitelisted real-shape account", async () => {
    const h = await makeCoordController()
    const events: AesirEvent[] = []
    const unsub = h.controller.hub.subscribe((e) => events.push(e))

    const started = await h.app.request("/aesir/pair/start", jsonInit({}))
    expect(started.status).toBe(200)
    const deadline = Date.now() + 4000
    while (Date.now() < deadline && !events.some((e) => e.kind === "pair_done")) await Bun.sleep(5)
    unsub()

    const pairDone = events.find((e) => e.kind === "pair_done")
    expect(pairDone).toBeDefined()
    if (pairDone?.kind !== "pair_done") throw new Error("pair_done missing")
    expect(pairDone.ok).toBe(true)
    expect(pairDone.status_data).toEqual(EXPECTED_ACCOUNT)
    // No hub event of any kind (pair_done, snapshot, tech logs) carries a raw field or the paired key.
    const allEvents = JSON.stringify(events)
    expectNoRawStatusFields(allEvents)
    expect(allEvents).not.toContain("ak_pairedsecretkey4242")
    const snapshot = events.findLast((e) => e.kind === "snapshot")
    if (snapshot?.kind !== "snapshot") throw new Error("snapshot missing")
    expect(snapshot.status.account).toEqual(EXPECTED_ACCOUNT)

    const statusText = await (await h.app.request("/aesir/status", authGet)).text()
    expectNoRawStatusFields(statusText)
    expect((JSON.parse(statusText) as Record<string, unknown>).account).toEqual(EXPECTED_ACCOUNT)

    const frame = await readFirstSseFrame(h.app)
    expect(frame.kind).toBe("snapshot")
    expectNoRawStatusFields(JSON.stringify(frame))
    expect((frame.status as Record<string, unknown>).account).toEqual(EXPECTED_ACCOUNT)
  })

  test("manual key save maps real status telemetry (verifications.verified, strikes_7d object, lease_until)", async () => {
    const h = await makeCoordController()
    const events: AesirEvent[] = []
    const unsub = h.controller.hub.subscribe((e) => events.push(e))
    const res = await h.app.request("/aesir/setup/key", jsonInit({ api_key: "ak_manualsecretkey4242" }))
    unsub()
    expect(res.status).toBe(200)
    const reply = await res.text()
    expectNoRawStatusFields(reply)
    expect((JSON.parse(reply) as Record<string, unknown>).account).toEqual(EXPECTED_ACCOUNT)
    expect(h.controller.getAccount()).toEqual(EXPECTED_ACCOUNT)
    const account = events.find((e) => e.kind === "account")
    if (account?.kind !== "account") throw new Error("account event missing")
    expect(account.status_data).toEqual(EXPECTED_ACCOUNT)
    expectNoRawStatusFields(JSON.stringify(events))
  })

  test("setAccount and directly published snapshots are whitelisted too", async () => {
    const h = await makeHarness()
    h.controller.setAccount(REAL_COORD_STATUS)
    expect(h.controller.getAccount()).toEqual(EXPECTED_ACCOUNT)
    const events: AesirEvent[] = []
    const unsub = h.controller.hub.subscribe((e) => events.push(e))
    const status = h.controller.getStatus()
    h.controller.hub.publish({ kind: "snapshot", status: { ...status, account: REAL_COORD_STATUS as never } })
    h.controller.hub.publish({ kind: "pair_done", gen: 1, ok: true, status_data: REAL_COORD_STATUS })
    unsub()
    expectNoRawStatusFields(JSON.stringify(events))
    const snapshot = events[0]
    if (snapshot?.kind !== "snapshot") throw new Error("snapshot missing")
    expect(snapshot.status.account).toEqual(EXPECTED_ACCOUNT)
  })
})

// ---------------------------------------------------------------------------
// R3 P2-4: the hub scrubs every free-text field of every event kind
// ---------------------------------------------------------------------------

describe("hub scrubs secrets on every event kind (R3 P2-4)", () => {
  test("match/assist/status/setup_done/setup_progress strings are redacted centrally", async () => {
    const h = await makeHarness()
    const SECRETS = ["sk-ant-hubsecret123456", "ak_hubfnsecret7777", "LLM_hubsecret8888", "ghp_hubsecret99999999"]
    const events: AesirEvent[] = []
    const unsub = h.controller.hub.subscribe((e) => events.push(e))
    h.controller.hub.publish({ kind: "match", message: `matched with ${SECRETS[0]}`, fn_name: SECRETS[1], worker: 1 })
    h.controller.hub.publish({ kind: "assist", message: `assist ${SECRETS[2]}`, fn_name: `fn ${SECRETS[3]}` })
    h.controller.hub.publish({ kind: "status", state: "running", message: `go ${SECRETS[0]}` })
    h.controller.hub.publish({ kind: "setup_done", ok: false, stage: SECRETS[1], message: `fail ${SECRETS[2]}` })
    h.controller.hub.publish({ kind: "setup_progress", pct: 10, message: `token=${SECRETS[3]}` })
    unsub()

    expect(events.map((e) => e.kind)).toEqual(["match", "assist", "status", "setup_done", "setup_progress"])
    const serialized = JSON.stringify(events)
    for (const secret of SECRETS) expect(serialized).not.toContain(secret)
    const match = events[0]
    if (match?.kind !== "match") throw new Error("match missing")
    expect(match.message).toBe("matched with [REDACTED]")
    expect(match.fn_name).toBe("[REDACTED]")
    expect(match.worker).toBe(1)
    const assist = events[1]
    if (assist?.kind !== "assist") throw new Error("assist missing")
    expect(assist.message).toBe("assist [REDACTED]")
    expect(assist.fn_name).toBe("fn [REDACTED]")
    // The ring buffer replayed to late SSE subscribers holds the scrubbed copies only.
    const replayed = JSON.stringify(h.controller.hub.replay(0))
    expect(replayed).toContain("matched with [REDACTED]")
    for (const secret of SECRETS) expect(replayed).not.toContain(secret)
  })
})

// ---------------------------------------------------------------------------
// R3 P1: `?auth_token=` refused on /aesir/* by the outer (process) router
// ---------------------------------------------------------------------------

describe("outer router refuses ?auth_token= on /aesir/* (R3 P1)", () => {
  async function makeOuter() {
    const root = await tmpDir()
    const workspace = join(root, "workspace")
    await mkdir(workspace, { recursive: true })
    const app = createAesirTransform({
      token: "outer-token",
      password: "outer-pass",
      uiDir: await writeFakeUi(root),
      dataDir: join(root, "data"),
      workspace,
    })(Effect.succeed(HttpServerResponse.empty({ status: 404 })))
    return (path: string, init?: RequestInit) =>
      Effect.runPromise(
        app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init))),
          Effect.scoped,
          Effect.map((response) => HttpServerResponse.toWeb(response)),
        ),
      )
  }

  const AUTH_TOKEN = Buffer.from("opencode:outer-pass", "utf8").toString("base64")
  const startBody = JSON.stringify({ workers: 1, provider_id: "meta_ember", model_id: "muse-ember-1.1" })

  test("valid ?auth_token= is 401 on /aesir/config and /aesir/worker/start; header spellings still work", async () => {
    const call = await makeOuter()

    expect((await call(`/aesir/config?auth_token=${AUTH_TOKEN}`)).status).toBe(401)
    const start = await call(`/aesir/worker/start?auth_token=${AUTH_TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: startBody,
    })
    expect(start.status).toBe(401)
    // Refused outright, even alongside an otherwise valid credential.
    const mixed = await call(`/aesir/config?auth_token=${AUTH_TOKEN}`, { headers: { authorization: "Bearer outer-token" } })
    expect(mixed.status).toBe(401)

    // Positive controls: the same password as Basic, and the launcher Bearer, authorize.
    expect((await call("/aesir/config", { headers: { authorization: `Basic ${AUTH_TOKEN}` } })).status).toBe(200)
    expect((await call("/aesir/config", { headers: { authorization: "Bearer outer-token" } })).status).toBe(200)
    const startAuthed = await call("/aesir/worker/start", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer outer-token" },
      body: startBody,
    })
    expect(startAuthed.status).not.toBe(401)
  })

  test("GET /?token= document-load bootstrap still mints the HttpOnly cookie, which authorizes /aesir/*", async () => {
    const call = await makeOuter()
    const doc = await call("/?token=outer-token")
    expect(doc.status).toBe(200)
    const cookie = doc.headers.get("set-cookie") ?? ""
    expect(cookie).toContain("aesir_launcher_token=outer-token")
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("Path=/aesir/")
    expect(cookie).toContain("SameSite=Strict")
    expect((await call("/aesir/config", { headers: { cookie: "aesir_launcher_token=outer-token" } })).status).toBe(200)
    // ?token= stays refused on API paths (AUTH-02).
    expect((await call("/aesir/config?token=outer-token")).status).toBe(401)
  })
})
