/**
 * Token meter + funny-AI-quips (Agent 4C-1):
 *  - prompt mentions `[QUIP]` and strictly forbids quips inside `.cpp`/comments
 *  - `extractQuips`: fences ignored, <=140 chars, secrets scrubbed
 *  - streaming estimates + official-usage reconciliation (monotonic, no double count)
 *  - rolling `tokens_per_sec` decays to 0 when idle
 *  - `quip` SSE events + token fields propagate through pool AND controller hub
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AesirConfigStore } from "../../src/aesir/config"
import {
  AesirHybridPool,
  OpenCodeSessionDriver,
  TokenMeter,
  SessionTokenAggregator,
  estimateTokensForText,
  extractQuips,
  extractTokenUsage,
  type SessionDriver,
  type SessionRunRequest,
} from "../../src/aesir/hybrid_pool"
import { buildUnitSolvePrompt } from "../../src/aesir/prompts"
import { AesirController, type AesirControllerOptions } from "../../src/aesir/routes"
import type { AesirEvent } from "../../src/aesir/types"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.().catch(() => undefined)
})

async function tmpDir(prefix = "aesir-tokens-"): Promise<string> {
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

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

describe("buildUnitSolvePrompt quip instruction", () => {
  test("includes [QUIP] instruction and forbids quips inside .cpp files/comments", () => {
    const prompt = buildUnitSolvePrompt({
      binary: "nwn2main.exe",
      unit: "0x00401230",
      address: "0x00401230",
      size: 184,
      packDir: "/ws/packs/nwn2main.exe/0x00401230",
      sourcePath: "/ws/src/nwn2main.exe/0x00401230.cpp",
      agentId: "testbox-99-abcd3581-w1",
      python: "python3",
    })
    expect(prompt).toContain("[QUIP]")
    expect(prompt).toContain("Outside of code blocks")
    expect(prompt.toLowerCase()).toContain("never put")
    expect(prompt).toContain(".cpp")
    expect(prompt).toContain("comments")
    expect(prompt).toContain("Q1-Q15")
    expect(prompt).toContain("VC++ 2005 just swapped eax and ecx purely out of spite")
    expect(prompt).toContain("Only 4 bytes off")
  })
})

// ---------------------------------------------------------------------------
// extractQuips
// ---------------------------------------------------------------------------

describe("extractQuips", () => {
  test("extracts valid quips and ignores everything else", () => {
    expect(extractQuips("[QUIP] I am trying my hardest now, human.\nhello there")).toEqual([
      "I am trying my hardest now, human.",
    ])
    expect(extractQuips("no quips here")).toEqual([])
    expect(extractQuips("")).toEqual([])
    expect(extractQuips(undefined as never)).toEqual([])
    const multi = extractQuips("[QUIP] first quip\nsome text\n[QUIP] second quip!")
    expect(multi).toEqual(["first quip", "second quip!"])
  })

  test("ignores [QUIP] lines inside fenced code blocks", () => {
    const text = [
      "before",
      "```cpp",
      "[QUIP] inside a fence, must not surface",
      "```",
      "[QUIP] after the fence, this one counts",
      "```",
      "[QUIP] also fenced, must not surface",
    ].join("\n")
    expect(extractQuips(text)).toEqual(["after the fence, this one counts"])
  })

  test("caps length at <=140, strips controls, and scrubs secrets", () => {
    const long = "[QUIP] " + "x".repeat(300)
    const out = extractQuips(long)
    expect(out).toHaveLength(1)
    expect(out[0]!.length).toBeLessThanOrEqual(140)

    const dirty = extractQuips("[QUIP] my key is ak_testsecret1234 ok")
    expect(dirty).toHaveLength(1)
    expect(dirty[0]).not.toContain("ak_testsecret1234")
    expect(dirty[0]!.length).toBeLessThanOrEqual(140)
    // control chars stripped (no \u0000-\u001f left)
    expect(/[\u0000-\u001f]/.test(dirty[0]!)).toBe(false)

    const bearer = extractQuips("[QUIP] token Bearer sk-secretvalue999 here")
    expect(bearer[0]).not.toContain("sk-secretvalue999")
  })
})

// ---------------------------------------------------------------------------
// Token estimation + reconciliation + rolling rate
// ---------------------------------------------------------------------------

describe("TokenMeter (estimates + official reconciliation)", () => {
  test("estimateTokensForText: ~4 chars/token, min 1, empty = 0", () => {
    expect(estimateTokensForText("")).toBe(0)
    expect(estimateTokensForText("a")).toBe(1)
    expect(estimateTokensForText("abcd")).toBe(1)
    expect(estimateTokensForText("x".repeat(40))).toBe(10)
  })

  test("streaming estimates tick live, official usage reconciles monotonically without double-counting", () => {
    const meter = new TokenMeter(10_000)
    const t0 = 1_000_000
    // two output deltas (4 chars each -> 1 token each) + one reasoning delta
    meter.addEstimate("output", estimateTokensForText("abcd"), { messageId: "msg_1", ts: t0 })
    meter.addEstimate("output", estimateTokensForText("efgh"), { messageId: "msg_1", ts: t0 + 100 })
    meter.addEstimate("reasoning", estimateTokensForText("thinking..."), { messageId: "msg_1", ts: t0 + 200 })
    let snap = meter.snapshot(t0 + 200)
    expect(snap.tokens_output).toBe(2)
    expect(snap.tokens_reasoning).toBe(3) // round(11/4)=3
    expect(snap.total_tokens).toBe(5)

    // official usage arrives: input 100, output 10, reasoning 5 -> only the
    // delta beyond the estimates counts (output 2->10 adds 8, reasoning 3->5 adds 2)
    snap = meter.applyUsage({ messageId: "msg_1", input: 100, output: 10, reasoning: 5 }, t0 + 300)
    expect(snap.tokens_input).toBe(100)
    expect(snap.tokens_output).toBe(10)
    expect(snap.tokens_reasoning).toBe(5)
    expect(snap.total_tokens).toBe(115)

    // replaying the same official usage must not double-count
    snap = meter.applyUsage({ messageId: "msg_1", input: 100, output: 10, reasoning: 5 }, t0 + 400)
    expect(snap.total_tokens).toBe(115)
    expect(snap.tokens_output).toBe(10)

    // a stale/smaller replay must not go backward
    snap = meter.applyUsage({ messageId: "msg_1", input: 50, output: 4, reasoning: 1 }, t0 + 500)
    expect(snap.tokens_input).toBe(100)
    expect(snap.tokens_output).toBe(10)
    expect(snap.total_tokens).toBe(115)

    // a second message adds independently
    snap = meter.addEstimate("output", estimateTokensForText("x".repeat(40)), { messageId: "msg_2", ts: t0 + 600 })
    expect(snap.tokens_output).toBe(20)
    expect(snap.total_tokens).toBe(125)

    // estimate overshoot: official below estimate must not rewind
    const m2 = new TokenMeter(10_000)
    m2.addEstimate("output", 50, { messageId: "m", ts: t0 })
    const after = m2.applyUsage({ messageId: "m", input: 10, output: 20, reasoning: 0 }, t0 + 100)
    expect(after.tokens_output).toBe(50) // max(estimate, official)
    expect(after.tokens_input).toBe(10)
  })

  test("rolling tokens_per_sec measures generation (output+reasoning) only and decays toward 0 when idle (H3)", () => {
    const meter = new TokenMeter(10_000)
    const t0 = 5_000_000
    // 50,000 input + 200 output in a 10s window -> 20 tok/s (never 5020 tok/s!)
    meter.applyUsage({ messageId: "a", input: 50_000, output: 200, reasoning: 0 }, t0)
    expect(meter.tokensPerSec(t0 + 100)).toBeCloseTo(20)
    // Pure input burst adds to tokens_input/total_tokens but NEVER spikes tok/s
    meter.applyUsage({ messageId: "b", input: 100_000, output: 0, reasoning: 0 }, t0 + 1_000)
    expect(meter.tokensPerSec(t0 + 1_100)).toBeCloseTo(20)
    meter.addEstimate("reasoning", 50, { messageId: "b", ts: t0 + 5_000 })
    // (200 + 50) / 10 = 25/s at t0+5s
    expect(meter.tokensPerSec(t0 + 5_000)).toBeCloseTo(25)
    // 11s after the first sample but 6s after the second: only 50 remain -> 5/s
    expect(meter.tokensPerSec(t0 + 11_000)).toBeCloseTo(5)
    // fully idle past the window -> 0
    expect(meter.tokensPerSec(t0 + 20_000)).toBe(0)
    expect(meter.snapshot(t0 + 20_000).tokens_per_sec).toBe(0)
    // totals themselves never decay
    expect(meter.snapshot(t0 + 20_000).tokens_input).toBe(150_000)
    expect(meter.snapshot(t0 + 20_000).total_tokens).toBe(150_250)
  })

  test("extractTokenUsage reads OpenCode shapes (tokens.*, usage.prompt_tokens, cached subtraction H2, assistantMessageID H4)", () => {
    expect(
      extractTokenUsage({
        type: "message.updated",
        data: { info: { id: "msg_9", tokens: { input: 120, output: 30, reasoning: 7, total: 157 } } },
      }),
    ).toMatchObject({ input: 120, output: 30, reasoning: 7, total: 157, messageId: "msg_9" })

    // OpenCode v2 session.step.ended: uses data.assistantMessageID, tokens.input is already non-cached, cache.read is separate
    expect(
      extractTokenUsage({
        id: "evt_unique_1",
        type: "session.step.ended",
        data: {
          sessionID: "ses_1",
          assistantMessageID: "msg_v2_1",
          tokens: { input: 300, output: 45, reasoning: 12, cache: { read: 97_000, write: 0 } },
        },
      }),
    ).toMatchObject({ input: 300, output: 45, reasoning: 12, cacheRead: 97_000, messageId: "msg_v2_1" })

    // OpenAI-style usage.prompt_tokens with cached_tokens: subtracts cached_tokens so tokens_input is non-cached (H2)
    expect(
      extractTokenUsage({
        usage: {
          prompt_tokens: 97_300,
          completion_tokens: 8,
          total_tokens: 97_308,
          prompt_tokens_details: { cached_tokens: 97_000 },
        },
      }),
    ).toMatchObject({ input: 300, output: 8, cacheRead: 97_000, total: 97_308 })

    // SSE envelope without a messageID must NOT fall back to root.id (evt_...) (H1)
    expect(
      extractTokenUsage({
        id: "evt_cumulative_99",
        type: "session.usage.updated",
        data: { sessionID: "ses_1", tokens: { input: 97_000, output: 100, reasoning: 0 } },
      }).messageId,
    ).toBeUndefined()

    expect(
      extractTokenUsage({ usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 } }),
    ).toMatchObject({ input: 42, output: 8, total: 50 })

    expect(extractTokenUsage({ data: { text: "hi" } })).toEqual({})
    expect(extractTokenUsage(null)).toEqual({})
  })

  test("SessionTokenAggregator: monotonic per worker, summed across workers, generation-only decaying rate (H3)", () => {
    const agg = new SessionTokenAggregator(10_000)
    const t0 = 9_000_000
    agg.report(0, { input: 100, output: 50, reasoning: 10 }, t0)
    agg.report(1, { input: 200, output: 100, reasoning: 20 }, t0)
    let snap = agg.snapshot(t0)
    expect(snap.tokens_input).toBe(300)
    expect(snap.tokens_output).toBe(150)
    expect(snap.tokens_reasoning).toBe(30)
    expect(snap.total_tokens).toBe(480)
    // Generation-only: (150 output + 30 reasoning) / 10s = 18 tok/s (input excluded)
    expect(agg.tokensPerSec(t0)).toBeCloseTo(18)

    // stale replay must not go backward or double-count the window
    snap = agg.report(0, { input: 10, output: 5, reasoning: 1 }, t0 + 100)
    expect(snap.total_tokens).toBe(480)
    expect(agg.tokensPerSec(t0 + 100)).toBeCloseTo(18)

    // input-only growth adds to tokens_input/total_tokens without spiking tok/s
    snap = agg.report(0, { input: 50_100, output: 50, reasoning: 10 }, t0 + 200)
    expect(snap.tokens_input).toBe(50_300)
    expect(snap.total_tokens).toBe(50_480)
    expect(agg.tokensPerSec(t0 + 200)).toBeCloseTo(18)

    // idle decay
    expect(agg.tokensPerSec(t0 + 20_000)).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Driver SSE observer (mock fetch)
// ---------------------------------------------------------------------------

function sseResponse(events: Array<Record<string, unknown>>): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const evt of events) controller.enqueue(enc.encode(`data: ${JSON.stringify(evt)}\n\n`))
      controller.close()
    },
  })
  return new Response(stream, { headers: { "content-type": "text/event-stream" } })
}

function makeDriver(events: Array<Record<string, unknown>>) {
  const requests: Array<{ method: string; url: string; body: unknown }> = []
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET"
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, url: String(url), body })
    const u = String(url)
    if (u.includes("/api/event")) return sseResponse(events)
    if (u.includes("/api/experimental/mcp/")) return Response.json({ ok: true })
    if (u.includes("/api/mcp")) return Response.json({ data: [{ name: "nwn2", status: { status: "connected" } }] })
    if (u.includes("/api/model")) return Response.json({ data: [{ providerID: "meta_ember", id: "muse-ember-1.1" }] })
    if (u.endsWith("/api/session")) return Response.json({ data: { id: "ses_tok" } })
    if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
    if (u.includes("/wait")) {
      await new Promise((r) => setTimeout(r, 30))
      return Response.json({ data: {} })
    }
    if (u.includes("/message")) return Response.json({ data: [{ text: "MATCH-BYTES submitted" }] })
    return Response.json({}, { status: 404 })
  }) as typeof fetch
  return { driver: new OpenCodeSessionDriver({ baseUrl: "http://127.0.0.1:40998", fetchImpl, pollIntervalMs: 5 }), requests }
}

function baseReq(overrides: Partial<SessionRunRequest> = {}): SessionRunRequest {
  return {
    workerIndex: 0,
    workerNumber: 1,
    worker: 0,
    agentId: "testbox-99-abcd3582-w1",
    agent_id: "testbox-99-abcd3582-w1",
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
    workspace: "/tmp/aesir-tok-test",
    cwd: "/tmp/aesir-tok-test/work",
    packDir: "/tmp/aesir-tok-test/packs",
    pack_dir: "/tmp/aesir-tok-test/packs",
    workDir: "/tmp/aesir-tok-test/work",
    outputDir: "/tmp/aesir-tok-test/work",
    work_dir: "/tmp/aesir-tok-test/work",
    sourcePath: "/tmp/aesir-tok-test/work/x.cpp",
    source_path: "/tmp/aesir-tok-test/work/x.cpp",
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
    ...overrides,
  }
}

describe("OpenCodeSessionDriver token/quip SSE observer", () => {
  test("streamed deltas tick the meter live; official usage reconciles; quips deduped + fenced-out", async () => {
    const events: Array<Record<string, unknown>> = [
      { id: "e0", type: "server.connected", data: {} },
      // streamed reasoning delta: "thinking out loud" (17 chars -> 4 tokens)
      {
        id: "e1",
        type: "message.part.delta",
        data: { sessionID: "ses_tok", messageID: "msg_1", partID: "prt_1", field: "reasoning", delta: "thinking out loud" },
      },
      // streamed text delta carrying a quip (39 chars -> 10 tokens)
      {
        id: "e2",
        type: "message.part.delta",
        data: { sessionID: "ses_tok", messageID: "msg_1", partID: "prt_2", field: "text", delta: "[QUIP] I can smell the match!" },
      },
      // same quip again -> deduped
      {
        id: "e3",
        type: "message.part.delta",
        data: { sessionID: "ses_tok", messageID: "msg_1", partID: "prt_2", field: "text", delta: "[QUIP] I can smell the match!" },
      },
      // quip inside a fenced code block -> ignored
      {
        id: "e4",
        type: "message.part.updated",
        data: {
          sessionID: "ses_tok",
          part: { id: "prt_3", messageID: "msg_1", type: "text", text: "```cpp\n[QUIP] fenced, never surfaces\n```" },
        },
      },
      // official usage for msg_1
      {
        id: "e5",
        type: "message.updated",
        data: { sessionID: "ses_tok", info: { id: "msg_1", tokens: { input: 500, output: 40, reasoning: 9 } } },
      },
      { id: "e6", type: "session.execution.succeeded", data: { sessionID: "ses_tok" } },
    ]
    const { driver } = makeDriver(events)
    const quips: Array<{ text: string; model: string }> = []
    const tokenEvents: Array<Record<string, unknown>> = []
    const result = await driver.run(
      baseReq({
        onQuip: (q) => quips.push(q),
        onActivity: (ev) => {
          if (ev.kind === "tokens") tokenEvents.push(ev as Record<string, unknown>)
        },
      }),
    )

    // quip deduped, fenced ignored, model label attached
    expect(quips).toHaveLength(1)
    expect(quips[0]!.text).toBe("I can smell the match!")
    expect(quips[0]!.model).toContain("muse-ember-1.1")

    // meter ticked from estimates BEFORE official usage, then reconciled up
    expect(tokenEvents.length).toBeGreaterThanOrEqual(4)
    const firstEstimated = tokenEvents.find((e) => e.estimated === true)
    expect(firstEstimated).toBeTruthy()
    expect((firstEstimated!.total_tokens as number)).toBeGreaterThan(0)
    const last = tokenEvents[tokenEvents.length - 1]!
    expect(last.tokens_input).toBe(500)
    // output: max(estimates 10+10+fence~11, official 40) = 40 (no double count)
    expect(last.tokens_output).toBe(40)
    // reasoning: max(estimate 4, official 9) = 9
    expect(last.tokens_reasoning).toBe(9)
    expect(last.total_tokens).toBe(549)

    // driver result carries the final meter
    expect(result.tokens_input).toBe(500)
    expect(result.tokens_output).toBe(40)
    expect(result.tokens_reasoning).toBe(9)
    expect(result.total_tokens).toBe(549)
  })

  test("OpenCode v2 SSE: cumulative session.usage.updated never inflates totals (H1), assistantMessageID reconciles deltas (H4), tok/s excludes input (H3)", async () => {
    const events: Array<Record<string, unknown>> = [
      { id: "evt_0", type: "server.connected", data: {} },
      // Turn 1: V2 streamed deltas + ended + step.ended + cumulative session.usage.updated
      {
        id: "evt_1",
        type: "session.reasoning.delta",
        data: { sessionID: "ses_tok", assistantMessageID: "msg_1", ordinal: 0, delta: "checking prolog..." },
      },
      {
        id: "evt_2",
        type: "session.text.delta",
        data: { sessionID: "ses_tok", assistantMessageID: "msg_1", ordinal: 1, delta: "[QUIP] VC++ 2005 swapped eax " },
      },
      {
        id: "evt_3",
        type: "session.text.delta",
        data: { sessionID: "ses_tok", assistantMessageID: "msg_1", ordinal: 1, delta: "and ecx out of spite!" },
      },
      {
        id: "evt_4",
        type: "session.text.ended",
        data: {
          sessionID: "ses_tok",
          assistantMessageID: "msg_1",
          ordinal: 1,
          text: "[QUIP] VC++ 2005 swapped eax and ecx out of spite!",
        },
      },
      {
        id: "evt_5",
        type: "session.step.ended",
        data: {
          sessionID: "ses_tok",
          assistantMessageID: "msg_1",
          tokens: { input: 15_000, output: 100, reasoning: 20, cache: { read: 0, write: 0 } },
        },
      },
      // Cumulative session.usage.updated with distinct evt.id MUST NOT be added!
      {
        id: "evt_6",
        type: "session.usage.updated",
        data: {
          sessionID: "ses_tok",
          tokens: { input: 15_000, output: 100, reasoning: 20, cache: { read: 0, write: 0 } },
        },
      },
      // Turn 2: small non-cached input + large cache.read + cumulative session.usage.updated
      {
        id: "evt_7",
        type: "session.step.ended",
        data: {
          sessionID: "ses_tok",
          assistantMessageID: "msg_2",
          tokens: { input: 300, output: 80, reasoning: 0, cache: { read: 97_000, write: 0 } },
        },
      },
      // 5 cumulative session.usage.updated replays with distinct evt.ids (H1 regression)
      {
        id: "evt_8",
        type: "session.usage.updated",
        data: {
          sessionID: "ses_tok",
          tokens: { input: 97_000, output: 180, reasoning: 20, cache: { read: 97_000, write: 0 } },
        },
      },
      {
        id: "evt_9",
        type: "session.usage.updated",
        data: {
          sessionID: "ses_tok",
          tokens: { input: 97_000, output: 180, reasoning: 20, cache: { read: 97_000, write: 0 } },
        },
      },
      {
        id: "evt_10",
        type: "session.usage.updated",
        data: {
          sessionID: "ses_tok",
          tokens: { input: 97_000, output: 180, reasoning: 20, cache: { read: 97_000, write: 0 } },
        },
      },
      { id: "evt_11", type: "session.execution.succeeded", data: { sessionID: "ses_tok" } },
    ]
    const { driver } = makeDriver(events)
    const quips: Array<{ text: string; model: string }> = []
    const result = await driver.run(baseReq({ onQuip: (q) => quips.push(q) }))

    // H1 + H2: exact sum of per-step non-cached input (15,000 + 300), zero cumulative inflation
    expect(result.tokens_input).toBe(15_300)
    // H4: streamed delta estimates reconciled into msg_1, never added on top of official output
    expect(result.tokens_output).toBe(180)
    expect(result.tokens_reasoning).toBe(20)
    expect(result.total_tokens).toBe(15_500)
    // H3: tok/s = (180 + 20) / 10s = 20 tok/s (NEVER ~1550+ from input)
    expect(result.tokens_per_sec).toBeCloseTo(20, 1)
    // V2 split-chunk [QUIP] surfaced intact from session.text.ended
    expect(quips).toHaveLength(1)
    expect(quips[0]!.text).toBe("VC++ 2005 swapped eax and ecx out of spite!")
  })
})

// ---------------------------------------------------------------------------
// Pool propagation
// ---------------------------------------------------------------------------

function makePoolCoord() {
  const state = { units: [{ unit: "0x00010000", binary: "nwn2main.exe", fn_name: "FUN_00010000", size: 128, failed_attempts: 0, state: "open", toolchain_id: "vc8_sp1" }] }
  const calls = { giveup: [] as Array<Record<string, unknown>> }
  const coord = {
    calls,
    async startHere(caps: Record<string, unknown>) {
      return { session_caps: caps, verified_binaries: ["nwn2main.exe"], verified_toolchains: ["vc8_sp1"] }
    },
    async status() {
      return { handle: "tester", tier: "new", claims: [], tier_limits: { open_claims: 4 } }
    },
    async listBands() {
      return [{ binary: "nwn2main.exe", size_band: "128-255", open_funcs: 10, unlocked: true }]
    },
    async listUnits() {
      return state.units
    },
    async claim(req: Record<string, unknown>) {
      return {
        binary: String(req.binary ?? "nwn2main.exe"),
        unit: String(req.unit ?? "0x00010000"),
        pack: { files: [{ path: "types.h", content: "// types" }, { path: "target.cpp", content: "// starter\n" }] },
      }
    },
    async giveup(req: Record<string, unknown>) {
      calls.giveup.push(req)
      return {}
    },
    async submit() {
      return {}
    },
  }
  return coord
}

describe("AesirHybridPool token/quip propagation", () => {
  test("quip SSE event + token fields land on pool state, slot, progress, and snapshot", async () => {
    const workspace = await tmpDir()
    const coord = makePoolCoord()
    const driver: SessionDriver = {
      async run(req) {
        req.onSessionCreated?.("ses_pool_tok")
        // live estimated tokens via activity
        req.onActivity?.({
          kind: "tokens",
          tokens_input: 120,
          tokens_output: 15,
          tokens_reasoning: 3,
          total_tokens: 138,
          tokens_per_sec: 13.8,
          estimated: true,
        } as never)
        // quip via dedicated callback (dedup is the driver's job; pool scrubs + emits)
        req.onQuip?.({ text: "VC++ 2005 swapped eax and ecx out of spite.", model: "meta_ember:muse-ember-1.1" })
        req.onQuip?.({ text: "leak check ak_p00lsecret9999 here", model: "meta_ember:muse-ember-1.1" })
        // official totals via result
        return {
          sessionId: "ses_pool_tok",
          outcome: "submitted",
          submitted: true,
          matched: true,
          attempts: 1,
          apiCalls: 1,
          tokens_input: 200,
          tokens_output: 40,
          tokens_reasoning: 10,
          total_tokens: 250,
          tokens_per_sec: 25,
        }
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
      unitTimeoutMs: 60_000,
      runReportCaps: (async () => ({ verified_binaries: ["nwn2main.exe"], verified_toolchains: ["vc8_sp1"] })) as never,
      aesirApiKey: "ak_test_key_1234",
      onEvent: (e) => events.push(e as unknown as Record<string, unknown>),
    })
    await pool.start()
    await waitFor(
      () => (pool.getState().total_tokens ?? 0) >= 250 && pool.getState().latest_quip != null,
      "pool tokens + quip",
    )

    const state = pool.getState()
    expect(state.tokens_input).toBe(200)
    expect(state.tokens_output).toBe(40)
    expect(state.tokens_reasoning).toBe(10)
    expect(state.total_tokens).toBe(250)
    expect(state.tokens_per_sec).toBeGreaterThan(0)
    expect(state.latest_quip).toBeTruthy()
    expect(state.latest_quip!.text).toContain("leak check")
    expect(state.latest_quip!.text).not.toContain("ak_p00lsecret9999")
    expect(state.latest_quip!.worker).toBe(0)
    expect(state.latest_quip!.model).toContain("muse-ember-1.1")

    const slot = state.workers[0]!
    expect(slot.last_quip).toEqual(state.latest_quip)
    expect(slot.total_tokens).toBe(250)

    const quipEvents = events.filter((e) => e.kind === "quip")
    expect(quipEvents.length).toBeGreaterThanOrEqual(2)
    expect(quipEvents[0]).toMatchObject({ worker: 0, text: "VC++ 2005 swapped eax and ecx out of spite." })
    expect((quipEvents[0]!.text as string).length).toBeLessThanOrEqual(140)
    expect(quipEvents.some((e) => String(e.text).includes("ak_p00lsecret9999"))).toBe(false)
    expect(quipEvents[0]!.total_tokens).toBeDefined()

    const progressWithTokens = events.filter(
      (e) => e.kind === "progress" && typeof e.total_tokens === "number" && (e.total_tokens as number) >= 138,
    )
    expect(progressWithTokens.length).toBeGreaterThan(0)
    expect(progressWithTokens[0]).toMatchObject({ tokens_input: 120, tokens_output: 15 })

    const snapshots = events.filter((e) => e.kind === "snapshot")
    expect(snapshots.length).toBeGreaterThan(0)
    const withMeter = snapshots.find((s) => {
      const st = (s.status as Record<string, unknown> | undefined)?.pool as Record<string, unknown> | undefined
      return typeof st?.total_tokens === "number" && (st.total_tokens as number) >= 138
    })
    expect(withMeter).toBeTruthy()

    await pool.stop()
  })
})

// ---------------------------------------------------------------------------
// Controller hub forwarding
// ---------------------------------------------------------------------------

describe("AesirController hub forwarding (quip + tokens)", () => {
  test("buildRealPool forwards quip SSE events and token progress fields, scrubbing secrets", async () => {
    const root = await tmpDir()
    const dataDir = join(root, "data")
    const workspace = join(root, "workspace")
    await mkdir(workspace, { recursive: true })
    const uiDir = join(root, "ui")
    await mkdir(uiDir, { recursive: true })
    await Bun.write(join(uiDir, "index.html"), "<html></html>")

    const coord = makePoolCoord()
    const driver: SessionDriver = {
      async run(req) {
        req.onSessionCreated?.("ses_hub_tok")
        req.onActivity?.({
          kind: "tokens",
          tokens_input: 80,
          tokens_output: 20,
          tokens_reasoning: 5,
          total_tokens: 105,
          tokens_per_sec: 10.5,
          estimated: true,
        } as never)
        req.onQuip?.({ text: "hub quip ak_hubsecret9999 lol", model: "meta_ember:muse-ember-1.1" })
        return {
          sessionId: "ses_hub_tok",
          outcome: "submitted",
          submitted: true,
          matched: true,
          attempts: 1,
          apiCalls: 1,
          tokens_input: 80,
          tokens_output: 20,
          tokens_reasoning: 5,
          total_tokens: 105,
          tokens_per_sec: 10.5,
        }
      },
    }

    const opts: AesirControllerOptions = {
      coordClient: coord as never,
      workspace,
      uiDir,
      dataDir,
      configStore: new AesirConfigStore({ dir: dataDir }),
      hybridPoolOptions: {
        sessionDriver: driver,
        runReportCaps: (async () => ({ verified_binaries: ["nwn2main.exe"], verified_toolchains: ["vc8_sp1"] })) as never,
        pollDelayMs: 5,
        startStaggerMs: 0,
      },
      runSetupFn: async (_g, p) => p({ percent: 100, stage: "done", message: "ready" }),
      verifyFn: async () =>
        ({ ok: true, folder: join(root, "game"), verified_files: {}, mismatched_files: [], core_count: 8, is_wrong_version: false, message: "ok", locked_files: [] }) as never,
    }
    const controller = new AesirController(opts)

    const hubEvents: AesirEvent[] = []
    const unsubscribe = controller.hub.subscribe((e) => hubEvents.push(e))

    await controller.verifyGame(join(root, "game"))
    await controller.runSetup(undefined)
    await waitFor(() => controller.getSetupRuntime().stage === "done", "setup done")

    const started = await controller.startWorker({
      workers: 1,
      max_api_calls_session: 200,
      max_matches_session: 1,
      provider_id: "meta_ember",
      model_id: "muse-ember-1.1",
    })
    expect(started.ok).toBe(true)

    await waitFor(
      () => hubEvents.some((e) => e.kind === "quip") && (controller.getStatus().pool.total_tokens ?? 0) >= 105,
      "hub quip + tokens",
    )

    const quipEvent = hubEvents.find((e) => e.kind === "quip")
    expect(quipEvent).toBeTruthy()
    if (quipEvent?.kind === "quip") {
      expect(quipEvent.text).toContain("hub quip")
      expect(quipEvent.text).not.toContain("ak_hubsecret9999")
      expect(quipEvent.text.length).toBeLessThanOrEqual(140)
      expect(quipEvent.worker).toBe(0)
      expect(quipEvent.model).toContain("muse-ember-1.1")
      expect(quipEvent.latest_quip).toBeTruthy()
      expect(quipEvent.latest_quip!.text).not.toContain("ak_hubsecret9999")
      expect(quipEvent.total_tokens).toBe(105)
    }

    const status = controller.getStatus()
    expect(status.pool.tokens_input).toBe(80)
    expect(status.pool.tokens_output).toBe(20)
    expect(status.pool.tokens_reasoning).toBe(5)
    expect(status.pool.total_tokens).toBe(105)
    expect(status.pool.tokens_per_sec).toBeGreaterThan(0)
    expect(status.pool.latest_quip).toBeTruthy()
    expect(status.pool.latest_quip!.text).not.toContain("ak_hubsecret9999")

    const progressWithTokens = hubEvents.filter(
      (e) => e.kind === "progress" && typeof (e as { total_tokens?: unknown }).total_tokens === "number",
    )
    expect(progressWithTokens.length).toBeGreaterThan(0)
    const prog = progressWithTokens[progressWithTokens.length - 1] as { total_tokens?: number; tokens_input?: number }
    expect(prog.total_tokens).toBeGreaterThanOrEqual(105)
    expect(prog.tokens_input).toBe(80)

    unsubscribe()
    await controller.stopWorker()
  })
})
