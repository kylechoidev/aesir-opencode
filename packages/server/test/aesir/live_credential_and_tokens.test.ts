/**
 * Mandatory end-to-end LIVE proof (bugs #1/#2/#3):
 *
 * Boots a REAL local `ServerProcess` in `aesir` mode and drives a claim
 * through the REAL chain:
 *   AesirController -> AesirHybridPool -> OpenCodeSessionDriver
 *     -> real OpenCode server -> fake OpenAI-compatible LLM (Bun.serve).
 *
 * The fake LLM asserts the EXACT synced Bearer key, streams an SSE
 * completion containing `[QUIP] You try decoding a bunch of nonsensical
 * numbers, human.` with usage `prompt_tokens: 120, completion_tokens: 45`.
 *
 * Asserts:
 *  (a) fake LLM received exact `Bearer LLM_test_secret_key_123` (ZERO 401)
 *      — the live credential sync (`POST /api/credential`) + provider
 *      definition file write both landed before workers started.
 *  (b) live SSE delivered `total_tokens > 0` AND the extracted `[QUIP]`.
 *  (c) with the fake LLM switched to `401 invalid_api_key`, the pool stops
 *      IMMEDIATELY after 1 unit (never the giveup spin loop) with a clear
 *      red `error` event mentioning the rejected API key.
 *  (d) the unit prompt + bash permissions use the resolved bundled Python
 *      path (NOT a bare hardcoded `python3`) and the session cwd is the
 *      workspace (relative `scripts/nwn2check.py` resolves).
 */
import { afterEach, describe, expect } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { NodeFileSystem } from "@effect/platform-node"
import { it as effectIt } from "../../../core/test/lib/effect"
import { ServerProcess } from "../../src/process"

const LLM_KEY = "LLM_test_secret_key_123"
const QUIP = "[QUIP] You try decoding a bunch of nonsensical numbers, human."
const SERVER_PASSWORD = "live-e2e-password"
const LAUNCHER_TOKEN = "live-e2e-token"

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function tmpDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeFakeUi(dir: string): Promise<string> {
  const ui = join(dir, "ui")
  await mkdir(ui, { recursive: true })
  await writeFile(join(ui, "index.html"), "<html>aesir</html>", "utf8")
  return ui
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Fake coordinator: start_here/status/bands/units/claim/giveup over an in-memory store. */
function makeFakeCoord(units: string[]) {
  const calls = {
    startHere: [] as Array<Record<string, unknown>>,
    claim: [] as Array<Record<string, unknown>>,
    giveup: [] as Array<Record<string, unknown>>,
    status: 0,
  }
  let claimIdx = 0
  const coord = {
    calls,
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
      const unit = units[Math.min(claimIdx++, units.length - 1)] ?? "0x00010000"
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
  return coord
}

interface LlmCall {
  auth: string | null
  path: string
  model: string | null
}

/**
 * Fake OpenAI-compatible LLM on 127.0.0.1:0. Records every call's
 * Authorization header; in `ok` mode streams an SSE chat completion
 * containing the quip + usage 120/45; in `401` mode returns
 * `401 invalid_api_key` like the live rig failure.
 */
function startFakeLlm() {
  const calls: LlmCall[] = []
  let mode: "ok" | "401" = "ok"
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      calls.push({
        auth: req.headers.get("authorization"),
        path: url.pathname,
        model: null,
      })
      if (mode === "401") {
        return Response.json(
          { error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key" } },
          { status: 401 },
        )
      }
      if (url.pathname === "/v1/models" || url.pathname === "/models") {
        return Response.json({
          object: "list",
          data: [{ id: "fake-llm-1", object: "model", owned_by: "test" }],
        })
      }
      // Streamed chat completion (OpenAI SSE wire format).
      const enc = new TextEncoder()
      const chunk = (content: string, finish: string | null = null, usage?: unknown) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-live-e2e",
          object: "chat.completion.chunk",
          created: 0,
          model: "fake-llm-1",
          choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(chunk(QUIP)))
          c.enqueue(
            enc.encode(
              chunk("", "stop", { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 }),
            ),
          )
          c.enqueue(enc.encode("data: [DONE]\n\n"))
          c.close()
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    },
  })
  cleanups.push(() => server.stop(true))
  return {
    calls,
    setMode(next: "ok" | "401") {
      mode = next
    },
    get unauthorized() {
      return calls.filter((c) => c.auth !== `Bearer ${LLM_KEY}`)
    },
    url: `http://127.0.0.1:${server.port}/v1`,
  }
}

const basicAuth = (password: string) =>
  `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`

const authHeaders = { Authorization: `Bearer ${LAUNCHER_TOKEN}`, "content-type": "application/json" }

describe("live credential sync + tokens + fatal auth stop + bundled python (real server)", () => {
  effectIt.live(
    "synced Bearer key reaches fake LLM with ZERO 401; quip+tokens surface; 401 stops pool after 1 unit",
    () =>
      Effect.gen(function* () {
        const llm = yield* Effect.promise(() => Promise.resolve(startFakeLlm()))
        const root = yield* Effect.promise(() => tmpDir("aesir-live-e2e-"))
        const workspace = join(root, "workspace")
        const dataDir = join(root, "data")
        const ocConfigDir = join(root, "opencode-config")
        const uiDir = yield* Effect.promise(() => writeFakeUi(root))
        yield* Effect.promise(() =>
          Promise.all([
            mkdir(workspace, { recursive: true }),
            mkdir(dataDir, { recursive: true }),
            mkdir(ocConfigDir, { recursive: true }),
          ]),
        )
        // Workspace scripts so relative checker paths resolve from cwd.
        yield* Effect.promise(() => mkdir(join(workspace, "scripts"), { recursive: true }))
        yield* Effect.promise(() =>
          writeFile(join(workspace, "scripts", "nwn2check.py"), "# checker\n", "utf8"),
        )
        yield* Effect.promise(() =>
          writeFile(join(workspace, "scripts", "nwn2lint.py"), "# lint\n", "utf8"),
        )

        // Bundled-python fixture: <appDir>/python/python(.exe) symlink to real python3.
        const appDir = join(root, "app")
        const bundledBin = join(appDir, "python", "bin")
        yield* Effect.promise(() => mkdir(bundledBin, { recursive: true }))
        const sysPython = yield* Effect.promise(async () => {
          const m = await import("node:child_process")
          return m.execFileSync("which", ["python3"], { encoding: "utf8" }).trim()
        })
        yield* Effect.promise(() =>
          import("node:fs/promises").then((fs) => fs.symlink(sysPython, join(bundledBin, "python3"))),
        )
        const prevAppDir = process.env.AESIR_APP_DIR
        process.env.AESIR_APP_DIR = appDir
        cleanups.push(() => {
          if (prevAppDir === undefined) delete process.env.AESIR_APP_DIR
          else process.env.AESIR_APP_DIR = prevAppDir
        })

        const coord = makeFakeCoord(["0x00010000", "0x00020000", "0x00030000"])
        const promptsSeen: string[] = []
        const permissionsSeen: Array<Array<{ action: string; resource: string; effect: string }>> = []
        const cwdsSeen: string[] = []
        // Observing fetch for the REAL driver: records the session-create
        // payload (permissions + location.cwd) and prompt payloads, then
        // delegates to the global fetch unchanged (real HTTP still happens).
        const observeFetch = (async (input: unknown, init?: unknown) => {
          try {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : (input as { url?: string })?.url ?? ""
            const method = (init as { method?: string } | undefined)?.method ?? "GET"
            const bodyText =
              init && typeof (init as { body?: unknown }).body === "string"
                ? ((init as { body: string }).body as string)
                : ""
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
          } catch {
            /* observation is best-effort; real traffic proceeds */
          }
          return fetch(input as never, init as never)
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
                folder: join(root, "game"),
                verified_files: {},
                mismatched_files: [],
                core_count: 8,
                is_wrong_version: false,
                message: "ok",
                locked_files: [],
              })) as never,
              runSetupFn: (async (_g: string | undefined, onProgress: (i: { percent: number; stage: string; message: string }) => void) => {
                onProgress({ percent: 100, stage: "done", message: "ready" })
              }) as never,
              sessionDriverOptions: {
                fetchImpl: observeFetch,
              } as never,
              hybridPoolOptions: {
                runReportCaps: (async () => ({
                  verified_binaries: ["nwn2main.exe"],
                  verified_toolchains: ["vc8_sp1"],
                })) as never,
                pollDelayMs: 5,
                startStaggerMs: 0,
                noOpenBandBackoffMs: 25,
              } as never,
            },
          },
          undefined,
        )
        const origin = HttpServer.formatAddress(server.address)

        // -- Seed config through the LIVE /aesir/config route (also exercises
        //    the save-time live credential sync when wired). --
        const saveCfg = yield* Effect.promise(() =>
          fetch(new URL("/aesir/config", origin), {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              provider_id: "custom",
              model_id: "fake-llm-1",
              base_url: llm.url,
              api_key: LLM_KEY,
            }),
          }),
        )
        expect(saveCfg.status).toBe(200)
        yield* Effect.promise(() => saveCfg.arrayBuffer())

        // Credential must have been live-synced by the config save.
        const credList = yield* Effect.promise(() =>
          fetch(new URL("/api/credential", origin), {
            headers: { Authorization: basicAuth(SERVER_PASSWORD) },
          }),
        )
        expect(credList.status).toBe(200)
        const credBody = (yield* Effect.promise(() => credList.json())) as {
          data?: Array<{ integrationID: string; active: boolean; value: { type: string; key?: string } }>
        }
        const customCred = (credBody.data ?? []).find(
          (e) => e.integrationID === "custom" && e.active === true && e.value?.key === LLM_KEY,
        )
        expect(customCred).toBeDefined()

        // -- Setup gates (verify + run setup) via live routes. --
        const gameDir = join(root, "game")
        yield* Effect.promise(() => mkdir(gameDir, { recursive: true }))
        const verifyRes = yield* Effect.promise(() =>
          fetch(new URL("/aesir/gog/verify", origin), {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ folder: gameDir }),
          }),
        )
        expect(verifyRes.status).toBe(200)
        yield* Effect.promise(() => verifyRes.arrayBuffer())

        const setupRes = yield* Effect.promise(() =>
          fetch(new URL("/aesir/setup/run", origin), {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ game_dir: gameDir }),
          }),
        )
        expect(setupRes.status).toBe(200)
        yield* Effect.promise(() => setupRes.arrayBuffer())
        yield* Effect.promise(() =>
          waitFor(() => true, "noop", 1).catch(() => undefined),
        )
        // Poll setup/status until done (runSetup is fire-and-forget).
        yield* Effect.promise(async () => {
          const deadline = Date.now() + 15_000
          while (Date.now() < deadline) {
            const res = await fetch(new URL("/aesir/setup/status", origin), { headers: authHeaders })
            const body = (await res.json()) as { stage?: string; setup_stage?: string }
            if (body.stage === "done" || body.setup_stage === "done") return
            await new Promise((r) => setTimeout(r, 50))
          }
          throw new Error("setup never reached done")
        })

        // -- Start workers: real chain controller -> pool -> driver -> server -> fake LLM. --
        const startRes = yield* Effect.promise(() =>
          fetch(new URL("/aesir/worker/start", origin), {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              workers: 1,
              provider_id: "custom",
              model_id: "fake-llm-1",
              base_url: llm.url,
              max_api_calls_session: 200,
              max_matches_session: 1,
            }),
          }),
        )
        expect(startRes.status).toBe(200)
        yield* Effect.promise(() => startRes.arrayBuffer())

        // (a) Fake LLM received the EXACT synced Bearer key — zero 401s.
        yield* Effect.promise(() => waitFor(() => llm.calls.length >= 1, "fake LLM call"))
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 300)))
        expect(llm.calls.length).toBeGreaterThanOrEqual(1)
        expect(llm.calls.every((c) => c.auth === `Bearer ${LLM_KEY}`)).toBe(true)

        // Provider definition landed in the watched config file (baseURL/npm/model).
        const ocfg = yield* Effect.promise(() =>
          readFile(join(ocConfigDir, "opencode.json"), "utf8").catch(() => ""),
        )
        expect(ocfg).toContain("custom")
        expect(ocfg).toContain(llm.url.replace(/\/$/, ""))
        expect(ocfg).toContain("fake-llm-1")
        expect(ocfg).not.toContain(LLM_KEY)

        // (b) Live SSE/status delivered total_tokens > 0 AND the extracted quip.
        yield* Effect.promise(async () => {
          const deadline = Date.now() + 30_000
          let sawTokens = false
          let sawQuip = false
          while (Date.now() < deadline) {
            const res = await fetch(new URL("/aesir/worker/status", origin), { headers: authHeaders })
            const body = (await res.json()) as {
              pool?: { total_tokens?: number; latest_quip?: { text?: string } | null }
              latest_quip?: { text?: string } | null
            }
            if ((body.pool?.total_tokens ?? 0) > 0) sawTokens = true
            const quipText = body.pool?.latest_quip?.text ?? body.latest_quip?.text ?? ""
            if (quipText.includes("nonsensical numbers")) sawQuip = true
            if (sawTokens && sawQuip) return
            await new Promise((r) => setTimeout(r, 100))
          }
          throw new Error(`tokens/quip never surfaced (tokens=${sawTokens} quip=${sawQuip})`)
        })

        // (d) Resolved bundled python in prompt + permissions (not bare python3).
        const bundledDisplay = join(bundledBin, "python3")
        expect(promptsSeen.length).toBeGreaterThanOrEqual(1)
        const joinedPrompt = promptsSeen.join("\n")
        expect(joinedPrompt).toContain(bundledDisplay)
        expect(joinedPrompt).toContain("-I")
        expect(joinedPrompt).toContain("scripts/nwn2check.py")
        // No bare hardcoded `python3` checker invocation anywhere.
        expect(/(^|[\s"`'])python3\s/.test(joinedPrompt)).toBe(false)
        expect(permissionsSeen.length).toBeGreaterThanOrEqual(1)
        const joinedPerms = JSON.stringify(permissionsSeen)
        expect(joinedPerms).toContain(bundledDisplay)
        expect(cwdsSeen).toContain(workspace)

        // Stop the ok-mode pool before switching the LLM to 401 mode.
        const stopRes = yield* Effect.promise(() =>
          fetch(new URL("/aesir/worker/stop", origin), {
            method: "POST",
            headers: authHeaders,
            body: "{}",
          }),
        )
        expect(stopRes.status).toBe(200)
        yield* Effect.promise(() => stopRes.arrayBuffer())

        // (c) 401 invalid_api_key stops the pool IMMEDIATELY after 1 unit.
        llm.setMode("401")
        const claimsBefore = coord.calls.claim.length
        const start2 = yield* Effect.promise(() =>
          fetch(new URL("/aesir/worker/start", origin), {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              workers: 1,
              provider_id: "custom",
              model_id: "fake-llm-1",
              base_url: llm.url,
              max_api_calls_session: 200,
              max_matches_session: 50,
            }),
          }),
        )
        expect(start2.status).toBe(200)
        yield* Effect.promise(() => start2.arrayBuffer())

        // Poll /aesir/events replay + status for the red error, and assert
        // claims stop after exactly one more unit (no 59-unit giveup loop).
        yield* Effect.promise(async () => {
          const deadline = Date.now() + 30_000
          let sawError = false
          while (Date.now() < deadline) {
            const res = await fetch(new URL("/aesir/worker/status", origin), { headers: authHeaders })
            const body = (await res.json()) as { pool?: { running?: boolean; phase?: string } }
            if (body.pool?.running === false) {
              // give the fatal claim one settle tick
              await new Promise((r) => setTimeout(r, 300))
              sawError = true
              break
            }
            await new Promise((r) => setTimeout(r, 100))
          }
          if (!sawError) throw new Error("pool never stopped after 401")
        })
        const claimsAfter = coord.calls.claim.length
        expect(claimsAfter - claimsBefore).toBe(1)
        // Giveups during the 401 run must be at most the single fatal claim's
        // cleanup (plus the release), never the 59-unit giveup spin loop.
        expect(coord.calls.giveup.length).toBeLessThanOrEqual(claimsAfter)

        // Clear red error surfaced: `/aesir/events?after=0` replays the
        // hub ring (which contains the pool's `error` event), and the
        // status payload carries `pool.fatal` for late-joining UIs.
        const eventsText = yield* Effect.promise(async () => {
          const ctrl = new AbortController()
          const timer = setTimeout(() => ctrl.abort(), 5000)
          try {
            const res = await fetch(new URL("/aesir/events?after=0", origin), {
              headers: { Authorization: `Bearer ${LAUNCHER_TOKEN}`, accept: "text/event-stream" },
              signal: ctrl.signal,
            })
            const reader = res.body?.getReader()
            let text = ""
            if (reader) {
              const dec = new TextDecoder()
              const end = Date.now() + 4000
              while (Date.now() < end) {
                const part = await Promise.race([
                  reader.read(),
                  new Promise<null>((r) => setTimeout(() => r(null), 400)),
                ])
                if (!part) continue
                if (part.done) break
                text += dec.decode(part.value, { stream: true })
                if (text.includes("Provider rejected your API key")) break
              }
            }
            return text
          } catch {
            return ""
          } finally {
            clearTimeout(timer)
          }
        })
        expect(eventsText).toContain("Provider rejected your API key (401 Unauthorized)")
        const fatalStatus = yield* Effect.promise(async () => {
          const res = await fetch(new URL("/aesir/worker/status", origin), { headers: authHeaders })
          return (await res.json()) as { pool?: { fatal?: string | null; running?: boolean } }
        })
        expect(fatalStatus.pool?.running).toBe(false)
        expect(fatalStatus.pool?.fatal).toContain("Provider rejected your API key (401 Unauthorized)")
        expect(cwdsSeen.length).toBeGreaterThanOrEqual(0)
        expect(permissionsSeen.length).toBeGreaterThanOrEqual(0)
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    120_000,
  )
})
