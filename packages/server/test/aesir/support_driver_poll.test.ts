import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import {
  OpenCodeSessionDriver,
  type OpenCodeSessionDriverOptions,
  type SessionRunRequest,
} from "../../src/aesir/hybrid_pool"

// pollIntervalMs is a private readonly field with no public getter, and its
// only external effect is the timing of the GET /api/mcp poll loop, which
// cannot be observed for invalid values without either real long waits or
// (on the unfixed code) a hot microtask spin. Reading the JS-visible
// property is therefore the minimal seam for the normalization table; the
// behavioral tests below exercise the real public run() lifecycle with an
// injected fake fetch to prove normal polling, model readiness, and wait
// retry still work.
function normalizedPollIntervalMs(driver: OpenCodeSessionDriver): number {
  return (driver as unknown as { pollIntervalMs: number }).pollIntervalMs
}

const neverFetch = Object.assign(async () => {
  throw new Error("constructor must not fetch")
}, { preconnect: fetch.preconnect })

function makeDriver(options: OpenCodeSessionDriverOptions): OpenCodeSessionDriver {
  return new OpenCodeSessionDriver({
    baseUrl: "http://127.0.0.1:40999",
    fetchImpl: neverFetch,
    ...options,
  })
}

interface FakeState {
  mcpPolls: number
  modelPolls: number
  waitCalls: number
  sessionCreates: number
  order: string[]
}

function makeFakeFetch(
  state: FakeState,
  opts: { mcpConnectAfter: number; modelReadyAfter: number; waitFailures: number },
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input)
    const method = init?.method ?? "GET"
    if (u.includes("/api/event")) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected"}\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    if (u.includes("/api/experimental/mcp/")) return Response.json({ ok: true })
    if (u.includes("/api/mcp")) {
      state.mcpPolls++
      state.order.push("mcp-poll")
      const connected = state.mcpPolls >= opts.mcpConnectAfter
      return Response.json({
        data: [{ name: "nwn2", status: { status: connected ? "connected" : "connecting" } }],
      })
    }
    if (u.includes("/api/model")) {
      state.modelPolls++
      state.order.push("model-poll")
      const ready = state.modelPolls >= opts.modelReadyAfter
      return Response.json({
        data: [ready ? { providerID: "meta_ember", id: "muse-ember-1.1" } : { providerID: "other", id: "other-model" }],
      })
    }
    if (u.includes("/interrupt")) return Response.json({ ok: true })
    if (u.includes("/wait")) {
      state.waitCalls++
      state.order.push("wait")
      return state.waitCalls <= opts.waitFailures
        ? Response.json({ error: "busy" }, { status: 503 })
        : Response.json({ data: {} })
    }
    if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
    if (method === "POST" && u.endsWith("/api/session")) {
      state.sessionCreates++
      state.order.push("session-create")
      return Response.json({ data: { id: "ses_poll" } })
    }
    if (u.includes("/message")) return Response.json({ data: [{ text: "done" }] })
    return Response.json({}, { status: 404 })
  }) as typeof fetch
}

function makeRequest(cwd: string, signal: AbortSignal): SessionRunRequest {
  const mcp = {
    serverName: "nwn2",
    name: "nwn2",
    type: "remote" as const,
    url: "https://example.invalid/mcp",
    headers: { Authorization: "Bearer test-token" },
    oauth: false as const,
    protocol: "auto" as const,
  }
  const perms = [{ action: "shell", resource: "*", effect: "deny" as const }]
  return {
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
    workspace: cwd,
    cwd,
    packDir: join(cwd, "packs"),
    pack_dir: join(cwd, "packs"),
    workDir: join(cwd, "work"),
    outputDir: join(cwd, "work"),
    work_dir: join(cwd, "work"),
    sourcePath: join(cwd, "work", "x.cpp"),
    source_path: join(cwd, "work", "x.cpp"),
    prompt: "solve the unit",
    permissions: perms,
    permission: perms,
    mcp,
    mcpServer: mcp,
    mcpServers: ["nwn2"],
    packFiles: [],
    signal,
  }
}

describe("OpenCodeSessionDriver pollIntervalMs normalization", () => {
  test("invalid values fall back to 250ms; valid values are truncated and clamped to [10, 60000]", () => {
    const cases: Array<[number | undefined, number]> = [
      [undefined, 250],
      [-100, 250],
      [-1, 250],
      [0, 250],
      [Number.NaN, 250],
      [Number.POSITIVE_INFINITY, 250],
      [Number.NEGATIVE_INFINITY, 250],
      ["100" as unknown as number, 250],
      [0.5, 10],
      [1, 10],
      [9.9, 10],
      [10, 10],
      [12.9, 12],
      [100, 100],
      [250, 250],
      [250.7, 250],
      [60_000, 60_000],
      [1_000_000_000, 60_000],
    ]
    for (const [value, expected] of cases) {
      const driver = makeDriver(value === undefined ? {} : { pollIntervalMs: value })
      expect(normalizedPollIntervalMs(driver)).toBe(expected)
    }
  })

  test("normal polling: waits for MCP to connect before creating the session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aesir-driver-poll-"))
    const controller = new AbortController()
    try {
      const state: FakeState = { mcpPolls: 0, modelPolls: 0, waitCalls: 0, sessionCreates: 0, order: [] }
      const driver = makeDriver({
        pollIntervalMs: 10,
        mcpConnectedTimeoutMs: 5_000,
        fetchImpl: makeFakeFetch(state, { mcpConnectAfter: 3, modelReadyAfter: 1, waitFailures: 0 }),
      })
      const result = await driver.run(makeRequest(dir, controller.signal))
      expect(result.sessionId).toBe("ses_poll")
      expect(result.outcome).toBe("completed")
      expect(state.mcpPolls).toBeGreaterThanOrEqual(3)
      expect(state.sessionCreates).toBe(1)
      expect(state.order.indexOf("session-create")).toBeGreaterThan(state.order.lastIndexOf("mcp-poll"))
    } finally {
      controller.abort()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("model readiness and wait retry are unaffected by an invalid poll interval", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aesir-driver-poll-"))
    const controller = new AbortController()
    try {
      const state: FakeState = { mcpPolls: 0, modelPolls: 0, waitCalls: 0, sessionCreates: 0, order: [] }
      const driver = makeDriver({
        pollIntervalMs: Number.NaN,
        mcpConnectedTimeoutMs: 5_000,
        modelReadyTimeoutMs: 5_000,
        waitRetryDelayMs: 5,
        fetchImpl: makeFakeFetch(state, { mcpConnectAfter: 1, modelReadyAfter: 2, waitFailures: 1 }),
      })
      const result = await driver.run(makeRequest(dir, controller.signal))
      expect(normalizedPollIntervalMs(driver)).toBe(250)
      expect(result.outcome).toBe("completed")
      expect(state.modelPolls).toBeGreaterThanOrEqual(2)
      expect(state.waitCalls).toBe(2)
      expect(state.sessionCreates).toBe(1)
    } finally {
      controller.abort()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
