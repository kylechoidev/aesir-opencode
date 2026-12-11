import { createHash } from "node:crypto"
import { describe, expect, test } from "bun:test"
import {
  AGENT_ID_RE,
  deriveModelAgentId,
  deriveWorkerAgentId,
  matchesMachinePrefix,
  normalizeCoordinatorModel,
  sanitizeHostSlug,
} from "../../src/aesir/agent_id"
import {
  CoordClient,
  CoordError,
  DEFAULT_BASE_URL,
  scrubSecrets,
} from "../../src/aesir/coord_client"
import { PairingManager } from "../../src/aesir/pairing"

const STRICT_RE = /^[A-Za-z0-9._-]{1,32}$/

function shaTag(providerId: string, normalizedModel: string): string {
  return createHash("sha256")
    .update(`${providerId}:${normalizedModel.toLowerCase()}`, "utf8")
    .digest("hex")
    .slice(0, 8)
}

// ---------------------------------------------------------------------------
// agent_id derivation
// ---------------------------------------------------------------------------

describe("agent_id derivation", () => {
  test("strict regex matches the brief and <= 32 chars", () => {
    expect(AGENT_ID_RE.source).toBe("^[A-Za-z0-9._-]{1,32}$")
    const id = deriveModelAgentId("meta_ember", "muse-ember-1.1", "DESKTOP-AB12").agentId
    expect(id).toMatch(STRICT_RE)
    expect(id.length).toBeLessThanOrEqual(32)
  })

  test("exact shape: <host>-<8hex>-w<n>", () => {
    const identity = deriveModelAgentId("meta_ember", "muse-ember-1.1", "DESKTOP-AB12")
    const tag = shaTag("meta_ember", "muse-ember-1.1")
    expect(tag).toMatch(/^[0-9a-f]{8}$/)
    expect(identity.agentId).toBe(`desktop-ab12-${tag}-w1`)
    expect(identity.baseId).toBe(`desktop-ab12-${tag}`)
    expect(identity.claimModel).toBe("meta_ember:muse-ember-1.1")
    expect(identity.agentId.startsWith("desktop-ab12-")).toBe(true)
    expect(identity.agentId.endsWith("-w1")).toBe(true)
  })

  test("worker suffix always present, even for worker 1", () => {
    for (const w of [1, 2, 9, 12, 99, 100]) {
      const identity = deriveWorkerAgentId({
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
        workerIndex: w,
        hostName: "DESKTOP-AB12",
      })
      expect(identity.agentId.endsWith(`-w${w}`)).toBe(true)
      expect(identity.agentId).toMatch(STRICT_RE)
      expect(identity.agentId.length).toBeLessThanOrEqual(32)
    }
  })

  test("<=32 predicate holds across long hostnames & many workers", () => {
    const hostnames = [
      "",
      "a",
      "DESKTOP-AB12",
      "my pc.local",
      "x".repeat(32),
      "x".repeat(64),
      "a-very-long-hostname-that-goes-on-and-on.example.com",
      "!!!",
      "---",
      "...",
      "ünïcödé hóst ✓",
      '"quoted host"',
      "  spaced  ",
    ]
    const workers = [1, 2, 9, 10, 12, 99, 100, 999, 1000, 12345]
    for (const hostName of hostnames) {
      for (const workerIndex of workers) {
        const identity = deriveWorkerAgentId({
          providerId: "meta_ember",
          modelId: "muse-ember-1.1",
          workerIndex,
          hostName,
        })
        expect(identity.agentId).toMatch(STRICT_RE)
        expect(identity.agentId.length).toBeLessThanOrEqual(32)
        expect(identity.agentId).toMatch(/^[A-Za-z0-9]/)
        expect(identity.agentId.endsWith(`-w${workerIndex}`)).toBe(true)
        // Tag segment is always the 8-hex model tag, never truncated.
        expect(identity.baseId.endsWith(shaTag("meta_ember", "muse-ember-1.1"))).toBe(true)
      }
    }
  })

  test("distinct ids when switching Meta Ember -> Gemini -> Anthropic -> OpenRouter -> OpenCode Go", () => {
    const host = "DESKTOP-AB12"
    const ids = [
      deriveModelAgentId("meta_ember", "muse-ember-1.1", host).agentId,
      deriveModelAgentId("google", "gemini-3.7-flash", host).agentId,
      deriveModelAgentId("anthropic", "claude-sonnet-4-5", host).agentId,
      deriveModelAgentId("openrouter", "meta/muse-ember-1.1:free", host).agentId,
      deriveModelAgentId("opencode-go", "muse-ember-1.1-free", host).agentId,
    ]
    expect(new Set(ids).size).toBe(ids.length)
    // Same host prefix everywhere; only the tag segment differs.
    for (const id of ids) expect(id.startsWith("desktop-ab12-")).toBe(true)
    const tags = ids.map((id) => id.slice("desktop-ab12-".length, -"-w1".length))
    expect(new Set(tags).size).toBe(ids.length)
    for (const tag of tags) expect(tag).toMatch(/^[0-9a-f]{8}$/)
    // OpenRouter's free Ember twin must not collide with direct Meta Ember.
    expect(ids[3]).not.toBe(ids[0])
  })

  test("deterministic: switching model and back reuses the original id", () => {
    const host = "DESKTOP-AB12"
    const first = deriveModelAgentId("meta_ember", "muse-ember-1.1", host, 3)
    deriveModelAgentId("anthropic", "claude-sonnet-4-5", host, 3)
    deriveModelAgentId("google", "gemini-3.7-flash", host, 3)
    const again = deriveModelAgentId("meta_ember", "muse-ember-1.1", host, 3)
    expect(again.agentId).toBe(first.agentId)
    expect(again.baseId).toBe(first.baseId)
    expect(deriveModelAgentId("meta_ember", "muse-ember-1.1", host, 3).agentId).toBe(first.agentId)
  })

  test("provider is part of the identity: same model string, different provider => different id", () => {
    const a = deriveModelAgentId("openai", "gpt-5-mini", "host1")
    const b = deriveModelAgentId("custom", "gpt-5-mini", "host1")
    expect(a.agentId).not.toBe(b.agentId)
    expect(a.claimModel).toBe("openai:gpt-5-mini")
    expect(b.claimModel).toBe("custom:gpt-5-mini")
  })

  test("worker index distinguishes slots of the same model", () => {
    const ids = [1, 2, 3, 4].map(
      (w) =>
        deriveWorkerAgentId({
          providerId: "anthropic",
          modelId: "claude-sonnet-4-5",
          workerIndex: w,
          hostName: "myhost",
        }).agentId,
    )
    expect(new Set(ids).size).toBe(ids.length)
    const bases = [1, 2, 3, 4].map(
      (w) =>
        deriveWorkerAgentId({
          providerId: "anthropic",
          modelId: "claude-sonnet-4-5",
          workerIndex: w,
          hostName: "myhost",
        }).baseId,
    )
    expect(new Set(bases).size).toBe(1)
  })

  test("normalizeCoordinatorModel strips quotes/backticks and Gemini models/ prefix", () => {
    expect(normalizeCoordinatorModel("meta_ember", "  muse-ember-1.1  ")).toBe("muse-ember-1.1")
    expect(normalizeCoordinatorModel("meta_ember", '"muse-ember-1.1"')).toBe("muse-ember-1.1")
    expect(normalizeCoordinatorModel("meta_ember", "'muse-ember-1.1'")).toBe("muse-ember-1.1")
    expect(normalizeCoordinatorModel("meta_ember", "`muse-ember-1.1`")).toBe("muse-ember-1.1")
    expect(normalizeCoordinatorModel("google", "models/gemini-3.7-flash")).toBe("gemini-3.7-flash")
    expect(normalizeCoordinatorModel("google", "Models/GEMINI-X")).toBe("GEMINI-X")
    expect(normalizeCoordinatorModel("openai", "models/gpt-5")).toBe("models/gpt-5")
  })

  test("sanitizeHostSlug lowercases, maps bad chars, collapses, trims", () => {
    expect(sanitizeHostSlug("DESKTOP-AB12")).toBe("desktop-ab12")
    expect(sanitizeHostSlug("my pc.local")).toBe("my-pc.local")
    expect(sanitizeHostSlug("")).toBe("host")
    expect(sanitizeHostSlug("!!!")).toBe("host")
    expect(sanitizeHostSlug("---...")).toBe("host")
    expect(sanitizeHostSlug("  A__B  ")).toBe("a__b")
    expect(sanitizeHostSlug("a--b")).toBe("a-b")
  })

  test("stale-claim machine prefix matching", () => {
    const { baseId, agentId } = deriveModelAgentId("meta_ember", "muse-ember-1.1", "DESKTOP-AB12", 2)
    expect(matchesMachinePrefix(agentId, baseId)).toBe(true)
    expect(matchesMachinePrefix(`${baseId}-w1`, baseId)).toBe(true)
    expect(matchesMachinePrefix(`${baseId}-w12`, baseId)).toBe(true)
    expect(matchesMachinePrefix(baseId, baseId)).toBe(true)
    // Foreign machine / partial-prefix collisions must fail. (AGENT-01a: a
    // different model tag on the SAME host now DOES match — that is the
    // cross-model stale-recovery case; a different HOST must not.)
    expect(matchesMachinePrefix(`${baseId}x-w1`, baseId)).toBe(false)
    expect(matchesMachinePrefix("otherhost-1234abcd-w1", baseId)).toBe(false)
    const otherModel = deriveModelAgentId("anthropic", "claude-sonnet-4-5", "DESKTOP-AB12", 1)
    expect(matchesMachinePrefix(otherModel.agentId, baseId)).toBe(true)
    expect(matchesMachinePrefix(otherModel.agentId, "otherhost-1234abcd")).toBe(false)
    expect(matchesMachinePrefix("", baseId)).toBe(false)
    expect(matchesMachinePrefix(agentId, "")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// CoordClient
// ---------------------------------------------------------------------------

interface CapturedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
}

function recordingFetch(
  handler: (req: CapturedRequest) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === "object") {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k] = v
    }
    const req: CapturedRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: init?.body === undefined ? undefined : String(init.body),
    }
    calls.push(req)
    return handler(req)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("CoordClient", () => {
  test("DEFAULT_BASE_URL is the Project Aesir coordinator", () => {
    expect(DEFAULT_BASE_URL).toBe("https://nwn2.dnd35tools.top")
    const client = new CoordClient()
    expect(client.baseUrl).toBe(DEFAULT_BASE_URL)
  })

  test("claim sends agent_id/model with a fresh UUID idempotency key by default", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ resumed: false }))
    const client = new CoordClient({ apiKey: "ak_live_secret_test", fetchImpl })
    await client.claim({ agentId: "host-1234abcd-w1", model: "meta_ember:muse-ember-1.1", unit: "0x0001" })
    await client.claim({ agentId: "host-1234abcd-w1", model: "meta_ember:muse-ember-1.1", unit: "0x0002" })
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.url).toBe("https://nwn2.dnd35tools.top/api/v1/claim")
      expect(call.method).toBe("POST")
      expect(call.headers.Authorization).toBe("Bearer ak_live_secret_test")
      const idem = call.headers["Idempotency-Key"]
      expect(idem).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      const body = JSON.parse(call.body ?? "{}")
      expect(body.agent_id).toBe("host-1234abcd-w1")
      expect(body.model).toBe("meta_ember:muse-ember-1.1")
    }
    expect(calls[0]!.headers["Idempotency-Key"]).not.toBe(calls[1]!.headers["Idempotency-Key"])
  })

  test("deterministic idempotency keys for attempt/giveup/saveDraft/submit", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ ok: true }))
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    const base = { binary: "nwn2main.exe", unit: "0x0042", agentId: "host-1234abcd-w1" }
    await client.attempt({ ...base, verdictSha256: "abc", sourceHash: "def" })
    await client.attempt({ ...base, verdictSha256: "abc", sourceHash: "def" })
    await client.giveup({ ...base, reason: "session_crashed" })
    await client.saveDraft({ ...base, source: "int x;", matchPct: 80 })
    await client.submit({ ...base, source: "int x;" })
    const keys = calls.map((c) => c.headers["Idempotency-Key"])
    expect(keys[0]).toBe(keys[1])
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/)
    // attempt (deduped), giveup, saveDraft, submit: 4 distinct keys.
    expect(new Set(keys).size).toBe(4)
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{64}$/)
  })

  test("409 agent_model surfaces as CoordError with status/code/payload", async () => {
    const payload = { error: { code: "agent_model", message: "agent already bound to a different model" } }
    const { fetchImpl } = recordingFetch(() => jsonResponse(payload, 409))
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    const err = await client
      .claim({ agentId: "host-1234abcd-w1", model: "anthropic:claude-sonnet-4-5", unit: "0x1" })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(err).toBeInstanceOf(CoordError)
    const coordErr = err as CoordError
    expect(coordErr.status).toBe(409)
    expect(coordErr.code).toBe("agent_model")
    expect(coordErr.payload).toEqual(payload)
    expect(coordErr.message).toContain("agent already bound")
  })

  test("error code extraction handles both envelope spellings", async () => {
    const a = new CoordClient({
      apiKey: "ak",
      fetchImpl: (async () => jsonResponse({ error: "agent_busy" }, 409)) as unknown as typeof fetch,
    })
    const errA = await a.status().catch((e: unknown) => e)
    expect(errA).toBeInstanceOf(CoordError)
    expect((errA as CoordError).code).toBe("agent_busy")
    expect((errA as CoordError).status).toBe(409)

    const b = new CoordClient({
      apiKey: "ak",
      fetchImpl: (async () => jsonResponse({ error_code: "account_paused" }, 403)) as unknown as typeof fetch,
    })
    const errB = await b.status().catch((e: unknown) => e)
    expect((errB as CoordError).code).toBe("account_paused")
    expect((errB as CoordError).status).toBe(403)
  })

  test("HTML login pages are detected instead of parsed as JSON", async () => {
    const client = new CoordClient({
      apiKey: "ak",
      fetchImpl: (async () =>
        new Response("<!doctype html><html><body>login</body></html>", {
          status: 401,
          headers: { "content-type": "text/html" },
        })) as unknown as typeof fetch,
    })
    const err = await client.status().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoordError)
    expect((err as CoordError).code).toBe("html_response")
  })

  test("oversized responses are rejected by the size guard", async () => {
    const big = JSON.stringify({ data: "x".repeat(64) })
    const client = new CoordClient({
      apiKey: "ak",
      maxResponseBytes: 16,
      fetchImpl: (async () =>
        new Response(big, { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    })
    const err = await client.fetchProgress().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoordError)
    expect((err as CoordError).code).toBe("response_too_large")
  })

  test("missing API key fails closed before any network call", async () => {
    let called = false
    const client = new CoordClient({
      fetchImpl: (async () => {
        called = true
        return jsonResponse({})
      }) as unknown as typeof fetch,
    })
    const err = await client.status().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoordError)
    expect((err as CoordError).code).toBe("missing_api_key")
    expect(called).toBe(false)
  })

  test("secrets never leak into error messages", async () => {
    const client = new CoordClient({
      apiKey: "ak_supersecretvalue123",
      fetchImpl: (async () =>
        jsonResponse({ error: { code: "boom", message: "bad key ak_supersecretvalue123 (Bearer ak_supersecretvalue123)" } }, 500)) as unknown as typeof fetch,
    })
    const err = (await client.status().catch((e: unknown) => e)) as CoordError
    expect(err).toBeInstanceOf(CoordError)
    expect(err.message).not.toContain("ak_supersecretvalue123")
    expect(scrubSecrets("token ak_abcdefghijklmnop end")).not.toContain("ak_abcdefghijklmnop")
    expect(scrubSecrets("Authorization: Bearer abcdefgh12345678")).toContain("Bearer ***")
  })

  test("unauthenticated endpoints send no Authorization; authenticated ones do", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ ok: true }))
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    await client.fetchProgress()
    await client.fetchKitLatest()
    await client.startDevicePairing()
    await client.status()
    expect(calls[0]!.headers.Authorization).toBeUndefined()
    expect(calls[1]!.headers.Authorization).toBeUndefined()
    expect(calls[2]!.headers.Authorization).toBeUndefined()
    expect(calls[3]!.headers.Authorization).toBe("Bearer ak_test")
  })

  test("listBands/listUnits unwrap arrays and map camelCase fields", async () => {
    const { fetchImpl, calls } = recordingFetch((req) =>
      req.url.endsWith("/list_bands")
        ? jsonResponse({ bands: [{ binary: "nwn2main.exe", size_band: "128-255", open_funcs: 3 }] })
        : jsonResponse({ units: [{ unit: "0x1", binary: "nwn2main.exe" }] }),
    )
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    const bands = await client.listBands("host-1234abcd-w1")
    expect(bands).toHaveLength(1)
    expect(bands[0]!.binary).toBe("nwn2main.exe")
    const units = await client.listUnits({
      binary: "nwn2main.exe",
      sizeBand: "128-255",
      toolchainId: "vc8_sp1",
      state: "open",
      format: "full",
      limit: 80,
    })
    expect(units).toHaveLength(1)
    const body = JSON.parse(calls[1]!.body ?? "{}")
    expect(body.agent_id).toBeUndefined()
    expect(body.size_band).toBe("128-255")
    expect(body.toolchain_id).toBe("vc8_sp1")
    expect(body.sizeBand).toBeUndefined()
    expect(body.toolchainId).toBeUndefined()
  })

  test("giveup truncates reason to 280 chars and sends closest source", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ ok: true }))
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    await client.giveup({
      binary: "nwn2main.exe",
      unit: "0x1",
      agentId: "host-1234abcd-w1",
      reason: "r".repeat(500),
      closestSource: "int f(){}",
      closestMatchPct: 73,
    })
    const body = JSON.parse(calls[0]!.body ?? "{}")
    expect(body.reason).toHaveLength(280)
    expect(body.closest_source_code).toBe("int f(){}")
    expect(body.closest_match_pct).toBe(73)
    expect(body.agent_id).toBe("host-1234abcd-w1")
  })

  test("startHere/status post to the right paths", async () => {
    const { fetchImpl, calls } = recordingFetch((req) =>
      req.url.endsWith("/start_here")
        ? jsonResponse({ session_caps: { agent_id: "a", verified_toolchains: ["vc8_sp1"] } })
        : jsonResponse({ handle: "tester", tier: "new" }),
    )
    const client = new CoordClient({ apiKey: "ak_test", fetchImpl })
    const hello = await client.startHere({ agent_id: "a", verified_toolchains: ["vc8_sp1"] })
    expect(hello.session_caps?.verified_toolchains).toEqual(["vc8_sp1"])
    const st = await client.status()
    expect(st.handle).toBe("tester")
    expect(calls[0]!.url.endsWith("/api/v1/start_here")).toBe(true)
    expect(calls[1]!.url.endsWith("/api/v1/status")).toBe(true)
  })

  test("withKey produces a client presenting the new key", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ handle: "x" }))
    const client = new CoordClient({ apiKey: "ak_old", fetchImpl })
    await client.withKey("ak_new").status()
    expect(calls[0]!.headers.Authorization).toBe("Bearer ak_new")
  })

  test("timeouts abort the request with code timeout", async () => {
    const hanging = (async (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
      })) as unknown as typeof fetch
    const client = new CoordClient({ apiKey: "ak", fetchImpl: hanging, timeoutMs: 20 })
    const err = await client.fetchProgress().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoordError)
    expect((err as CoordError).code).toBe("timeout")
  })
})

// ---------------------------------------------------------------------------
// Pairing state machine (fake coordinator + fake timers)
// ---------------------------------------------------------------------------

function fakeClock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
}

function instantSleep(clock: { advance: (ms: number) => void }) {
  return async (ms: number, signal: AbortSignal) => {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("cancelled")
    clock.advance(ms)
  }
}

describe("PairingManager", () => {
  test("happy path: authorization_pending x2 then token persists key and pairs", async () => {
    const clock = fakeClock()
    let polls = 0
    const persisted: string[] = []
    const events: Array<{ kind: string; ok?: boolean }> = []
    const client = {
      baseUrl: "https://coord.example",
      startDevicePairing: async () => ({
        device_code: "devcode-1",
        user_code: "AESIR-7K2P",
        verification_uri: "/approve",
        verification_uri_complete: "https://coord.example/approve?code=AESIR-7K2P",
        expires_in: 900,
        interval: 5,
      }),
      pollDeviceToken: async () => {
        polls++
        if (polls <= 2) throw new CoordError({ status: 400, code: "authorization_pending" })
        return { access_token: "ak_live_secretvalue42" }
      },
      withKey: (_key: string) => ({
        status: async () => ({ handle: "tester", tier: "new" }),
      }),
    }
    const manager = new PairingManager({
      client,
      persistKey: (key) => {
        persisted.push(key)
      },
      openBrowser: () => true,
      sleep: instantSleep(clock),
      now: clock.now,
      onPairEvent: (e) => events.push(e),
    })

    const started = await manager.start()
    expect(started.user_code).toBe("AESIR-7K2P")
    expect(started.opened).toBe(true)
    expect(manager.getState().state).toBe("awaiting-approval")
    expect(manager.getState().user_code).toBe("AESIR-7K2P")

    // Let the background poll loop run to completion.
    await Bun.sleep(25)
    expect(polls).toBe(3)
    expect(persisted).toEqual(["ak_live_secretvalue42"])
    expect(manager.getState().state).toBe("paired")
    expect(manager.getState().key_hint).toBe("ak_…ue42")
    expect(events.some((e) => e.kind === "pair_code")).toBe(true)
    expect(events.some((e) => e.kind === "pair_done" && e.ok === true)).toBe(true)
    // The full key must never appear in observable state or events.
    expect(JSON.stringify(manager.getState())).not.toContain("ak_live_secretvalue42")
    expect(JSON.stringify(events)).not.toContain("ak_live_secretvalue42")
  })

  test("slow_down increases the poll interval by 5s", async () => {
    const clock = fakeClock()
    const sleeps: number[] = []
    let polls = 0
    const manager = new PairingManager({
      client: {
        startDevicePairing: async () => ({
          device_code: "dc",
          user_code: "CODE-1",
          verification_uri: "/approve",
          expires_in: 900,
          interval: 5,
        }),
        pollDeviceToken: async () => {
          polls++
          if (polls === 1) throw new CoordError({ status: 400, code: "slow_down" })
          return { access_token: "ak_second" }
        },
        withKey: (_k: string) => ({ status: async () => ({}) }),
      },
      persistKey: () => {},
      sleep: async (ms: number, signal: AbortSignal) => {
        if (signal.aborted) throw new Error("cancelled")
        sleeps.push(ms)
        clock.advance(ms)
      },
      now: clock.now,
    })
    await manager.start()
    await Bun.sleep(25)
    expect(polls).toBe(2)
    expect(sleeps[0]).toBe(5000)
    expect(sleeps[1]).toBe(10000)
    expect(manager.getState().state).toBe("paired")
  })

  test("expired_token and access_denied are terminal failures", async () => {
    for (const code of ["expired_token", "access_denied"] as const) {
      const clock = fakeClock()
      let polls = 0
      const manager = new PairingManager({
        client: {
          startDevicePairing: async () => ({
            device_code: "dc",
            user_code: "CODE-1",
            verification_uri: "/approve",
            expires_in: 900,
            interval: 5,
          }),
          pollDeviceToken: async () => {
            polls++
            throw new CoordError({ status: 400, code })
          },
          withKey: (_k: string) => ({ status: async () => ({}) }),
        },
        persistKey: () => {
          throw new Error("must not persist")
        },
        sleep: instantSleep(clock),
        now: clock.now,
      })
      await manager.start()
      await Bun.sleep(25)
      expect(polls).toBe(1)
      expect(manager.getState().state).toBe("failed")
    }
  })

  test("deadline expiry ends polling with an expired state", async () => {
    const clock = fakeClock()
    let polls = 0
    const manager = new PairingManager({
      client: {
        startDevicePairing: async () => ({
          device_code: "dc",
          user_code: "CODE-1",
          verification_uri: "/approve",
          expires_in: 6,
          interval: 5,
        }),
        pollDeviceToken: async () => {
          polls++
          throw new CoordError({ status: 400, code: "authorization_pending" })
        },
        withKey: (_k: string) => ({ status: async () => ({}) }),
      },
      persistKey: () => {},
      sleep: instantSleep(clock),
      now: clock.now,
    })
    await manager.start()
    await Bun.sleep(25)
    expect(manager.getState().state).toBe("expired")
    expect(manager.getState().message).toContain("expired")
    expect(polls).toBeGreaterThanOrEqual(1)
  })

  test("cancel aborts polling and returns to idle with no further polls", async () => {
    const clock = fakeClock()
    let polls = 0
    let sleeping = false
    const manager = new PairingManager({
      client: {
        startDevicePairing: async () => ({
          device_code: "dc",
          user_code: "CODE-1",
          verification_uri: "/approve",
          expires_in: 900,
          interval: 5,
        }),
        pollDeviceToken: async () => {
          polls++
          throw new CoordError({ status: 400, code: "authorization_pending" })
        },
        withKey: (_k: string) => ({ status: async () => ({}) }),
      },
      persistKey: () => {},
      sleep: async (ms: number, signal: AbortSignal) => {
        sleeping = true
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms)
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer)
              reject(new Error("cancelled"))
            },
            { once: true },
          )
        })
      },
      now: clock.now,
    })
    await manager.start()
    // Wait until the loop is parked in its first sleep, then cancel.
    for (let i = 0; i < 50 && !sleeping; i++) await Bun.sleep(2)
    manager.cancel()
    await Bun.sleep(25)
    expect(manager.getState().state).toBe("idle")
    expect(polls).toBe(0)
    await Bun.sleep(25)
    expect(polls).toBe(0)
  })

  test("transient network/5xx errors are tolerated and polling continues", async () => {
    const clock = fakeClock()
    let polls = 0
    const persisted: string[] = []
    const manager = new PairingManager({
      client: {
        startDevicePairing: async () => ({
          device_code: "dc",
          user_code: "CODE-1",
          verification_uri: "/approve",
          expires_in: 900,
          interval: 5,
        }),
        pollDeviceToken: async () => {
          polls++
          if (polls === 1) throw new CoordError({ status: 503, code: "network_error" })
          if (polls === 2) throw new Error("socket hang up")
          return { access_token: "ak_third_try" }
        },
        withKey: (_k: string) => ({ status: async () => ({}) }),
      },
      persistKey: (key) => {
        persisted.push(key)
      },
      sleep: instantSleep(clock),
      now: clock.now,
    })
    await manager.start()
    await Bun.sleep(25)
    expect(polls).toBe(3)
    expect(persisted).toEqual(["ak_third_try"])
    expect(manager.getState().state).toBe("paired")
  })

  test("missing verification_uri_complete falls back to approve URL from user_code", async () => {
    const clock = fakeClock()
    const manager = new PairingManager({
      client: {
        startDevicePairing: async () => ({
          device_code: "dc",
          user_code: "AESIR-9XYZ",
          verification_uri: "/approve",
          expires_in: 900,
          interval: 5,
        }),
        pollDeviceToken: async () => ({ access_token: "ak_x" }),
        withKey: (_k: string) => ({ status: async () => ({}) }),
      },
      persistKey: () => {},
      sleep: instantSleep(clock),
      now: clock.now,
    })
    const started = await manager.start()
    expect(started.verification_uri_complete).toContain("/approve?code=AESIR-9XYZ")
    manager.cancel()
  })

  test("incomplete device start throws the actionable message", async () => {
    const manager = new PairingManager({
      client: {
        startDevicePairing: async () => ({
          device_code: "",
          user_code: "",
          verification_uri: "/approve",
          expires_in: 900,
          interval: 5,
        }),
        pollDeviceToken: async () => ({}),
        withKey: (_k: string) => ({ status: async () => ({}) }),
      },
      persistKey: () => {},
    })
    await expect(manager.start()).rejects.toThrow("incomplete pairing code")
  })
})
