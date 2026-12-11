/**
 * Mandatory end-to-end LIVE proof (bugs #1/#2/#3), across MULTIPLE providers.
 *
 * Boots ONE real local `ServerProcess` in `aesir` mode and drives claims
 * through the REAL chain for every provider leg:
 *   AesirController -> AesirHybridPool -> OpenCodeSessionDriver
 *     -> real OpenCode server -> local mock LLM (Bun.serve).
 *
 * The mock LLM serves each provider under its own path prefix
 * (`/<provider>/v1/...`) and speaks the wire protocol that provider's
 * runtime package uses: OpenAI chat-completions SSE for `meta_ember` and
 * `custom` (Bearer auth), Anthropic Messages SSE for `anthropic`
 * (`x-api-key` auth). Each leg streams a provider-specific `[QUIP]` plus
 * usage `120/45`.
 *
 * The test switches providers on the same running server, without a
 * restart: meta_ember -> anthropic -> custom (ok mode), then meta_ember ->
 * anthropic -> custom again with the mock answering `401`. It asserts:
 *  (a) every mock call for a provider carried THAT provider's exact synced
 *      key in THAT provider's auth header (ZERO 401s in ok mode), and hit
 *      the endpoint of the expected protocol — the live credential sync
 *      (`POST /api/credential`) + provider definition file write both
 *      landed before workers started, per provider.
 *  (b) live status delivered `total_tokens > 0` AND the provider-specific
 *      extracted `[QUIP]` for every leg.
 *  (c) with the mock switched to `401` for a provider, the pool stops
 *      IMMEDIATELY after 1 unit (never the giveup spin loop) with a clear
 *      red `error` event mentioning the rejected API key — for EVERY
 *      provider, including Anthropic's distinct error body.
 *  (d) the unit prompt + bash permissions use the resolved bundled Python
 *      path (NOT a bare hardcoded `python3`) and the session cwd is the
 *      workspace (relative `scripts/nwn2check.py` resolves).
 *  (e) every (provider, model) pair derives a distinct model-scoped
 *      `agent_id` (<= 32 chars, even with a long hostname), re-selecting a
 *      pair reuses its id, and the fake coordinator — which binds each
 *      agent_id to the first model it claimed with, like the real one —
 *      never rejects a claim with `409 agent_model`.
 */
import { afterEach, describe, expect } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { NodeFileSystem } from "@effect/platform-node"
import { it as effectIt } from "../../../core/test/lib/effect"
import { AGENT_ID_RE, deriveWorkerAgentId } from "../../src/aesir/agent_id"
import { CoordError } from "../../src/aesir/coord_client"
import { ServerProcess } from "../../src/process"

const SERVER_PASSWORD = "live-e2e-password"
const LAUNCHER_TOKEN = "live-e2e-token"
// Long on purpose: the derived agent_id must still fit in 32 chars.
const HOST_NAME = "aesir-release-gate-workstation.corp.example"
const FATAL_TEXT = "Provider rejected your API key (401 Unauthorized)"
// Provider env vars would shadow the synced credential; keep them out of the run.
const PROVIDER_ENV = ["ANTHROPIC_API_KEY", "META_API_KEY", "META_MODEL_API_KEY", "AESIR_APP_DIR"]

type Protocol = "openai-chat" | "anthropic-messages"

interface Leg {
  provider: string
  /** OpenCode integration / provider id the credential must land under. */
  integrationID: string
  model: string
  key: string
  protocol: Protocol
  quip: string
}

const LEGS: Leg[] = [
  {
    provider: "meta_ember",
    integrationID: "meta_ember",
    model: "muse-ember-1.1",
    key: "META_test_key_ember_456",
    protocol: "openai-chat",
    quip: "[QUIP] Ember here: you try decoding a bunch of nonsensical numbers, human.",
  },
  {
    provider: "anthropic",
    integrationID: "anthropic",
    model: "claude-sonnet-4-5",
    key: "sk-ant-test-anthropic-key-789",
    protocol: "anthropic-messages",
    quip: "[QUIP] Claude here: these registers will not out-stare me, human.",
  },
  {
    provider: "custom",
    integrationID: "custom",
    model: "fake-llm-1",
    key: "LLM_test_secret_key_123",
    protocol: "openai-chat",
    quip: "[QUIP] Custom here: you try decoding a bunch of nonsensical numbers, human.",
  },
]

const COMPLETION_PATH: Record<Protocol, string> = {
  "openai-chat": "/chat/completions",
  "anthropic-messages": "/messages",
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function tmpDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/**
 * Real-time poll bounded by a millisecond deadline (never an attempt count).
 * Returns as soon as `probe` yields a value; fails with `label` otherwise so
 * a genuine hang is reported precisely instead of as a bare test timeout.
 */
async function poll<T>(probe: () => Promise<T | undefined> | T | undefined, label: () => string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value !== undefined) return value
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label()}`)
}

/**
 * Fake coordinator over an in-memory store. Like the real coordinator it
 * binds `agent_id` to the first `model` ever claimed with it and answers a
 * later mismatch with `409 agent_model`.
 */
function makeFakeCoord(units: string[]) {
  const calls = {
    startHere: [] as Array<Record<string, unknown>>,
    claim: [] as Array<Record<string, unknown>>,
    giveup: [] as Array<Record<string, unknown>>,
    agentModelRejections: [] as Array<{ agentId: string; bound: string; requested: string }>,
    status: 0,
  }
  const bindings = new Map<string, string>()
  let claimIdx = 0
  return {
    calls,
    bindings,
    async startHere(caps: Record<string, unknown>) {
      calls.startHere.push(caps)
      return { session_caps: caps, verified_binaries: ["nwn2main.exe"], verified_toolchains: ["vc8_sp1"] }
    },
    async status() {
      calls.status++
      return { handle: "tester", tier: "new", claims: [], tier_limits: { open_claims: 4 } }
    },
    async listBands() {
      return [{ binary: "nwn2main.exe", size_band: "128-255", open_funcs: 10, unlocked: true }]
    },
    async listUnits() {
      return units.map((unit) => ({
        unit,
        binary: "nwn2main.exe",
        fn_name: `FUN_${unit.replace(/^0x/i, "").toUpperCase()}`,
        size: 128,
        failed_attempts: 0,
        state: "open",
        toolchain_id: "vc8_sp1",
      }))
    },
    async claim(req: Record<string, unknown>) {
      calls.claim.push(req)
      const agentId = String(req.agentId ?? req.agent_id ?? "")
      const model = String(req.model ?? "")
      const bound = bindings.get(agentId)
      if (bound !== undefined && bound !== model) {
        calls.agentModelRejections.push({ agentId, bound, requested: model })
        throw new CoordError({
          status: 409,
          code: "agent_model",
          message: `agent_id ${agentId} is bound to model ${bound}`,
        })
      }
      bindings.set(agentId, model)
      // A fresh unit per claim: the pool never retries a unit within one
      // session, so a recycled unit would starve later claims.
      const unit = `0x${(0x10000 * ++claimIdx).toString(16).padStart(8, "0")}`
      return {
        binary: "nwn2main.exe",
        unit,
        pack: {
          files: [
            { path: "target.cpp", content: "// starter\n" },
            { path: "types.h", content: "// types\n" },
          ],
        },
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
}

interface LlmCall {
  provider: string
  path: string
  authorization: string | null
  apiKey: string | null
  model: string | null
  mode: "ok" | "401"
}

/**
 * Multi-protocol mock LLM on 127.0.0.1:0. Each provider lives under
 * `/<provider>/v1`. Records every call (auth headers + requested model);
 * in `ok` mode streams the provider's quip + usage 120/45 in the provider's
 * wire format, in `401` mode returns that provider's auth-failure body.
 */
function startMockLlm() {
  const calls: LlmCall[] = []
  const modes = new Map<string, "ok" | "401">()
  const enc = new TextEncoder()
  const sse = (frames: string[]) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const frame of frames) c.enqueue(enc.encode(frame))
          c.close()
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  const openaiChunk = (model: string, content: string, finish: string | null = null, usage?: unknown) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-live-e2e",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`
  const anthropicEvent = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const match = /^\/([^/]+)\/v1(\/.*)$/.exec(url.pathname)
      const leg = LEGS.find((l) => l.provider === match?.[1])
      const body = (await req.json().catch(() => null)) as { model?: unknown } | null
      const mode = modes.get(leg?.provider ?? "") ?? "ok"
      calls.push({
        provider: match?.[1] ?? "",
        path: match?.[2] ?? url.pathname,
        authorization: req.headers.get("authorization"),
        apiKey: req.headers.get("x-api-key"),
        model: typeof body?.model === "string" ? body.model : null,
        mode,
      })
      if (!leg || !match) return Response.json({ error: { message: "unknown mock route" } }, { status: 404 })
      const path = match[2]
      if (mode === "401" && leg.protocol === "anthropic-messages") {
        return Response.json(
          { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
          { status: 401 },
        )
      }
      if (mode === "401") {
        return Response.json(
          { error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key" } },
          { status: 401 },
        )
      }
      if (path === "/models") {
        return Response.json({ object: "list", data: [{ id: leg.model, object: "model", owned_by: "test" }] })
      }
      if (path === "/messages") {
        return sse([
          anthropicEvent("message_start", {
            message: {
              id: "msg_live_e2e",
              type: "message",
              role: "assistant",
              model: leg.model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 120, output_tokens: 1 },
            },
          }),
          anthropicEvent("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
          anthropicEvent("content_block_delta", { index: 0, delta: { type: "text_delta", text: leg.quip } }),
          anthropicEvent("content_block_stop", { index: 0 }),
          anthropicEvent("message_delta", {
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 45 },
          }),
          anthropicEvent("message_stop", {}),
        ])
      }
      if (path === "/chat/completions") {
        return sse([
          openaiChunk(leg.model, leg.quip),
          openaiChunk(leg.model, "", "stop", { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 }),
          "data: [DONE]\n\n",
        ])
      }
      return Response.json({ error: { message: `mock does not serve ${path}` } }, { status: 404 })
    },
  })
  cleanups.push(() => server.stop(true))
  const origin = `http://127.0.0.1:${server.port}`
  return {
    calls,
    setMode(provider: string, mode: "ok" | "401") {
      modes.set(provider, mode)
    },
    baseUrl: (leg: Leg) => `${origin}/${leg.provider}/v1`,
    /** Did this call present the leg's exact key in the leg's auth header? */
    authorized(leg: Leg, call: LlmCall) {
      if (leg.protocol === "anthropic-messages") return call.apiKey === leg.key
      return call.authorization === `Bearer ${leg.key}`
    },
  }
}

const basicAuth = (password: string) =>
  `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`

const authHeaders = { Authorization: `Bearer ${LAUNCHER_TOKEN}`, "content-type": "application/json" }

interface StatusBody {
  pool?: {
    running?: boolean
    fatal?: string | null
    total_tokens?: number
    latest_quip?: { text?: string } | null
  }
  latest_quip?: { text?: string } | null
}

interface StartBody {
  ok?: boolean
  identity?: { provider_id?: string; model_id?: string; agent_ids?: string[] }
}

describe("live multi-provider credential sync + tokens + fatal auth stop + bundled python (real server)", () => {
  effectIt.live(
    "meta_ember -> anthropic -> custom on one live server: exact keys, quips+tokens, distinct agent_ids, 401 stops each pool after 1 unit",
    () =>
      Effect.gen(function* () {
        const llm = startMockLlm()
        const root = yield* Effect.promise(() => tmpDir("aesir-live-e2e-"))
        const workspace = join(root, "workspace")
        const dataDir = join(root, "data")
        const ocConfigDir = join(root, "opencode-config")
        const uiDir = join(root, "ui")
        const gameDir = join(root, "game")
        // Bundled-python fixture: <appDir>/python/bin/python3 symlink to the real python3.
        const appDir = join(root, "app")
        const bundledBin = join(appDir, "python", "bin")
        yield* Effect.promise(async () => {
          await Promise.all(
            [workspace, dataDir, ocConfigDir, uiDir, gameDir, bundledBin, join(workspace, "scripts")].map((dir) =>
              mkdir(dir, { recursive: true }),
            ),
          )
          // Workspace scripts so relative checker paths resolve from cwd.
          await writeFile(join(workspace, "scripts", "nwn2check.py"), "# checker\n", "utf8")
          await writeFile(join(workspace, "scripts", "nwn2lint.py"), "# lint\n", "utf8")
          await writeFile(join(uiDir, "index.html"), "<html>aesir</html>", "utf8")
          const sysPython = execFileSync("which", ["python3"], { encoding: "utf8" }).trim()
          await symlink(sysPython, join(bundledBin, "python3"))
        })

        const savedEnv = PROVIDER_ENV.map((name) => [name, process.env[name]] as const)
        cleanups.push(() => {
          for (const [name, value] of savedEnv) {
            if (value === undefined) delete process.env[name]
            if (value !== undefined) process.env[name] = value
          }
        })
        for (const name of PROVIDER_ENV) delete process.env[name]
        process.env.AESIR_APP_DIR = appDir

        const coord = makeFakeCoord(["0x00010000", "0x00020000", "0x00030000"])
        const promptsSeen: string[] = []
        const permissionsSeen: Array<Array<{ action: string; resource: string; effect: string }>> = []
        const cwdsSeen: string[] = []
        // Observing fetch for the REAL driver: records the session-create
        // payload (permissions + location.cwd) and prompt payloads, then
        // delegates to the global fetch unchanged (real HTTP still happens).
        const observeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          const method = init?.method ?? "GET"
          const bodyText = typeof init?.body === "string" ? init.body : ""
          if (url.includes("/api/session") && method === "POST" && bodyText) {
            const parsed = JSON.parse(bodyText) as {
              location?: { directory?: string }
              permissions?: Array<{ action: string; resource: string; effect: string }>
            }
            if (parsed.location?.directory) cwdsSeen.push(parsed.location.directory)
            if (Array.isArray(parsed.permissions)) permissionsSeen.push(parsed.permissions)
          }
          if (url.includes("/prompt") && method === "POST" && bodyText) {
            const parsed = JSON.parse(bodyText) as { text?: string }
            if (typeof parsed.text === "string") promptsSeen.push(parsed.text)
          }
          return fetch(input, init)
        }) as typeof fetch

        const server = yield* ServerProcess.start<never, never>(
          {
            hostname: "127.0.0.1",
            port: 0,
            password: SERVER_PASSWORD,
            database: { path: ":memory:" },
            models: { fetch: false },
            config: { directory: ocConfigDir },
            aesir: {
              token: LAUNCHER_TOKEN,
              uiDir,
              dataDir,
              workspace,
              openCodeConfigDir: ocConfigDir,
              coordClient: coord as never,
              verifyFn: (async () => ({
                ok: true,
                folder: gameDir,
                verified_files: {},
                mismatched_files: [],
                core_count: 8,
                is_wrong_version: false,
                message: "ok",
                locked_files: [],
              })) as never,
              runSetupFn: (async (
                _g: string | undefined,
                onProgress: (i: { percent: number; stage: string; message: string }) => void,
              ) => {
                onProgress({ percent: 100, stage: "done", message: "ready" })
              }) as never,
              sessionDriverOptions: { fetchImpl: observeFetch } as never,
              hybridPoolOptions: {
                runReportCaps: (async () => ({
                  verified_binaries: ["nwn2main.exe"],
                  verified_toolchains: ["vc8_sp1"],
                })) as never,
                hostName: HOST_NAME,
                pollDelayMs: 5,
                startStaggerMs: 0,
                noOpenBandBackoffMs: 25,
              } as never,
            },
          },
          undefined,
        )
        const origin = HttpServer.formatAddress(server.address)
        const api = async (pathname: string, init?: RequestInit) => {
          const res = await fetch(new URL(pathname, origin), init)
          return { status: res.status, body: (await res.json().catch(() => null)) as unknown }
        }
        const post = (pathname: string, body: unknown) =>
          api(pathname, { method: "POST", headers: authHeaders, body: JSON.stringify(body) })
        const status = async () => (await api("/aesir/worker/status", { headers: authHeaders })).body as StatusBody
        const stopPool = async () => {
          const res = await post("/aesir/worker/stop", {})
          expect(res.status).toBe(200)
          await poll(async () => ((await status()).pool?.running === false ? true : undefined), () => "pool to stop")
        }
        // Never leave a live pool claiming against the fake coordinator if an
        // assertion fails mid-leg (cleanups run LIFO, before the mock stops).
        cleanups.push(() => post("/aesir/worker/stop", {}).then(() => undefined, () => undefined))
        const startPool = async (leg: Leg, workers: number, maxMatches: number) => {
          const res = await post("/aesir/worker/start", {
            workers,
            provider_id: leg.provider,
            model_id: leg.model,
            base_url: llm.baseUrl(leg),
            max_api_calls_session: 200,
            max_matches_session: maxMatches,
          })
          expect(res.status, JSON.stringify(res.body)).toBe(200)
          const body = res.body as StartBody
          expect(body.identity?.provider_id).toBe(leg.provider)
          expect(body.identity?.model_id).toBe(leg.model)
          return body.identity?.agent_ids ?? []
        }

        // -- Setup gates (verify + run setup) via live routes. --
        expect((yield* Effect.promise(() => post("/aesir/gog/verify", { folder: gameDir }))).status).toBe(200)
        expect((yield* Effect.promise(() => post("/aesir/setup/run", { game_dir: gameDir }))).status).toBe(200)
        // runSetup is fire-and-forget: poll setup/status until done.
        yield* Effect.promise(() =>
          poll(
            async () => {
              const body = (await api("/aesir/setup/status", { headers: authHeaders })).body as {
                stage?: string
                setup_stage?: string
              }
              return body.stage === "done" || body.setup_stage === "done" ? true : undefined
            },
            () => "setup to reach done",
          ),
        )

        // ===== Phase 1: ok-mode switching across providers =====
        const agentIdsByProvider = new Map<string, string[]>()
        for (const leg of LEGS) {
          // Save the selection + key through the LIVE /aesir/config route,
          // which live-syncs the credential into the running server.
          const saved = yield* Effect.promise(() =>
            post("/aesir/config", {
              provider_id: leg.provider,
              model_id: leg.model,
              base_url: llm.baseUrl(leg),
              api_key: leg.key,
            }),
          )
          expect(saved.status, `${leg.provider} config save`).toBe(200)

          // Credential landed active, with the exact key, under the
          // provider's own OpenCode integration id.
          const creds = yield* Effect.promise(() =>
            api("/api/credential", { headers: { Authorization: basicAuth(SERVER_PASSWORD) } }),
          )
          expect(creds.status).toBe(200)
          const credList =
            (creds.body as {
              data?: Array<{ integrationID: string; active: boolean; value: { type: string; key?: string } }>
            }).data ?? []
          expect(
            credList.some((e) => e.integrationID === leg.integrationID && e.active && e.value?.key === leg.key),
            `${leg.provider} credential synced under ${leg.integrationID}`,
          ).toBe(true)

          // Real chain: controller -> pool -> driver -> server -> mock LLM.
          const callsBefore = llm.calls.length
          const claimsBefore = coord.calls.claim.length
          const agentIds = yield* Effect.promise(() => startPool(leg, 2, 1))
          agentIdsByProvider.set(leg.provider, agentIds)
          const legCalls = () => llm.calls.slice(callsBefore).filter((c) => c.provider === leg.provider)

          // (b) Live status delivered total_tokens > 0 AND this leg's quip.
          // (The pool is rebuilt per start, so tokens/quip cannot leak from
          // the previous leg; the quip text is provider-specific anyway.)
          const quipNeedle = leg.quip.replace("[QUIP] ", "")
          yield* Effect.promise(() =>
            poll(
              async () => {
                const body = await status()
                const quipText = body.pool?.latest_quip?.text ?? body.latest_quip?.text ?? ""
                return (body.pool?.total_tokens ?? 0) > 0 && quipText.includes(quipNeedle) ? true : undefined
              },
              () => `${leg.provider} tokens + quip (mock calls so far: ${JSON.stringify(legCalls())})`,
              8000,
            ).catch(async (e) => {
              const ba = { Authorization: basicAuth(SERVER_PASSWORD) }
              console.log("DEBUG_STATUS", JSON.stringify(await status()).slice(0, 6000))
              console.log("DEBUG_CLAIMS", coord.calls.claim.length, coord.calls.giveup.length, JSON.stringify(coord.calls.giveup.slice(-4)))
              const models = await api("/api/model", { headers: ba })
              console.log("DEBUG_MODELS", JSON.stringify(models.body).slice(0, 3000))
              console.log("DEBUG_OCFG", await readFile(join(ocConfigDir, "opencode.json"), "utf8"))
              const m2 = await api(`/api/model?location[directory]=${encodeURIComponent(workspace)}`, { headers: ba })
              const summarize = (b: unknown) => ((b as { data?: Array<{ providerID: string; id: string; settings?: { baseURL?: string } }> }).data ?? []).filter((x) => x.providerID !== "anthropic" || /sonnet-4/.test(x.id)).map((x) => `${x.providerID}/${x.id}@${x.settings?.baseURL}`)
              console.log("DEBUG_MODELS_WS", JSON.stringify(summarize(m2.body)))
              const sess = await api("/api/session", { headers: ba })
              console.log("DEBUG_SESS", JSON.stringify(sess.body).slice(0, 1500))
              const list = ((sess.body as { data?: Array<{ id: string }> })?.data ?? [])
              for (const ss of list.filter((x) => JSON.stringify(x).includes("\"custom\"")).slice(0, 1)) {
                const m = await api(`/api/session/${ss.id}/message`, { headers: ba })
                console.log("DEBUG_MSG", ss.id, JSON.stringify(m.body).slice(0, 4000))
              }
              throw e
            }),
          )

          // (a) Every mock call for this leg carried THIS provider's exact
          // key in THIS provider's auth header and hit its protocol endpoint.
          expect(legCalls().length, `${leg.provider} mock calls`).toBeGreaterThanOrEqual(1)
          expect(legCalls().filter((c) => !llm.authorized(leg, c))).toEqual([])
          const completions = legCalls().filter((c) => c.path === COMPLETION_PATH[leg.protocol])
          expect(completions.length, `${leg.provider} ${COMPLETION_PATH[leg.protocol]} calls`).toBeGreaterThanOrEqual(1)
          expect(completions.some((c) => c.model === leg.model), `${leg.provider} requested ${leg.model}`).toBe(true)

          // (e) Distinct model-scoped worker ids for this pair, <= 32 chars,
          // derived from the configured hostname exactly as the deriver does.
          expect(agentIds).toEqual(
            [1, 2].map(
              (workerIndex) =>
                deriveWorkerAgentId({ providerId: leg.provider, modelId: leg.model, workerIndex, hostName: HOST_NAME })
                  .agentId,
            ),
          )
          for (const id of agentIds) {
            expect(id.length).toBeLessThanOrEqual(32)
            expect(AGENT_ID_RE.test(id)).toBe(true)
          }
          const legClaims = coord.calls.claim.slice(claimsBefore)
          expect(legClaims.length).toBeGreaterThanOrEqual(1)
          for (const claim of legClaims) {
            expect(agentIds).toContain(String(claim.agentId))
            expect(claim.model).toBe(`${leg.provider}:${leg.model}`)
          }

          // Provider definition landed in the watched config file; no key material.
          const ocfg = yield* Effect.promise(() => readFile(join(ocConfigDir, "opencode.json"), "utf8"))
          expect(ocfg).toContain(leg.integrationID)
          expect(ocfg).toContain(llm.baseUrl(leg))
          expect(ocfg).toContain(leg.model)
          for (const other of LEGS) expect(ocfg).not.toContain(other.key)

          expect((yield* Effect.promise(status)).pool?.fatal ?? null).toBeNull()
          yield* Effect.promise(stopPool)
        }

        // Zero 401s in ok mode across ALL providers, and no call ever
        // presented one provider's key to another provider's endpoint.
        const okCalls = llm.calls.filter((c) => c.mode === "ok")
        expect(okCalls.filter((c) => !LEGS.some((l) => l.provider === c.provider && llm.authorized(l, c)))).toEqual([])

        // (e) Six distinct ids across three providers, three distinct
        // model tags, and every id bound to exactly one claim model.
        const allIds = [...agentIdsByProvider.values()].flat()
        expect(allIds).toHaveLength(LEGS.length * 2)
        expect(new Set(allIds).size).toBe(allIds.length)
        expect(new Set(allIds.map((id) => id.replace(/-w\d+$/, ""))).size).toBe(LEGS.length)
        expect(coord.calls.agentModelRejections).toEqual([])

        // (d) Resolved bundled python in prompt + permissions (not bare python3).
        const bundledDisplay = join(bundledBin, "python3")
        expect(promptsSeen.length).toBeGreaterThanOrEqual(LEGS.length)
        const joinedPrompt = promptsSeen.join("\n")
        expect(joinedPrompt).toContain(bundledDisplay)
        expect(joinedPrompt).toContain("-I")
        expect(joinedPrompt).toContain("scripts/nwn2check.py")
        // No bare hardcoded `python3` checker invocation anywhere.
        expect(/(^|[\s"`'])python3\s/.test(joinedPrompt)).toBe(false)
        expect(permissionsSeen.length).toBeGreaterThanOrEqual(LEGS.length)
        expect(JSON.stringify(permissionsSeen)).toContain(bundledDisplay)
        expect(cwdsSeen.length).toBeGreaterThanOrEqual(LEGS.length)
        expect(cwdsSeen.every((cwd) => cwd === workspace)).toBe(true)

        // ===== Phase 2: 401 fatal stop, per provider =====
        for (const leg of LEGS) {
          llm.setMode(leg.provider, "401")
          // Hub replay is keyed by server-side event timestamp (same process clock).
          const startedAt = Date.now() - 1
          const callsBefore = llm.calls.length
          const claimsBefore = coord.calls.claim.length
          const giveupsBefore = coord.calls.giveup.length
          const agentIds = yield* Effect.promise(() => startPool(leg, 1, 50))
          // Re-selecting a pair reuses its id: no new binding, no agent_model.
          expect(agentIds).toEqual(agentIdsByProvider.get(leg.provider)?.slice(0, 1) ?? [])

          const fatal = yield* Effect.promise(() =>
            poll(
              async () => {
                const body = await status()
                return body.pool?.running === false ? body : undefined
              },
              () => `${leg.provider} pool to stop after 401`,
            ),
          )
          // Claims stop after exactly one unit (no giveup spin loop).
          expect(coord.calls.claim.length - claimsBefore, `${leg.provider} claims during 401 run`).toBe(1)
          expect(coord.calls.giveup.length - giveupsBefore).toBeLessThanOrEqual(1)
          expect(fatal.pool?.fatal ?? "").toContain(FATAL_TEXT)

          // The 401 really came from the provider endpoint, with the
          // correct key presented — not from a missing credential.
          const legCalls = llm.calls.slice(callsBefore).filter((c) => c.provider === leg.provider)
          expect(legCalls.some((c) => c.mode === "401" && c.path === COMPLETION_PATH[leg.protocol])).toBe(true)
          expect(legCalls.filter((c) => !llm.authorized(leg, c))).toEqual([])

          // Clear red error surfaced on the live SSE feed: replay since this
          // leg started contains the pool's `error` event.
          const eventsText = yield* Effect.promise(() => readEventsUntil(origin, startedAt, FATAL_TEXT))
          expect(eventsText, `${leg.provider} SSE error event`).toContain(FATAL_TEXT)
        }
        expect(coord.calls.agentModelRejections).toEqual([])
        expect(new Set(coord.bindings.keys())).toEqual(new Set(allIds))
        console.log("DEBUG_GIVEUPS", coord.calls.claim.length, JSON.stringify(coord.calls.giveup.map((g) => `${g.agentId}:${g.reason}`)))
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    // Six real pool runs (three providers x ok/401) through a live server;
    // each wait above has its own labeled 30s deadline, so a real hang
    // fails with a precise message well before this outer budget.
    240_000,
  )
})

/**
 * Read `/aesir/events?after=<ts>` until `needle` appears or a 10s deadline
 * passes, then cancel the stream. Returns whatever text was read.
 */
async function readEventsUntil(origin: string, afterTs: number, needle: string) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), needle === "zzzz_never" ? 1500 : 10_000)
  const res = await fetch(new URL(`/aesir/events?after=${afterTs}`, origin), {
    headers: { Authorization: `Bearer ${LAUNCHER_TOKEN}`, accept: "text/event-stream" },
    signal: ctrl.signal,
  })
  const reader = res.body?.getReader()
  const dec = new TextDecoder()
  const read = async (text: string): Promise<string> => {
    if (!reader || text.includes(needle)) return text
    const part = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (part.done) return text
    return read(text + dec.decode(part.value, { stream: true }))
  }
  const text = await read("")
  clearTimeout(timer)
  ctrl.abort()
  return text
}
