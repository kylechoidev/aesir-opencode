import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { OpenCodeSessionDriver, type SessionRunRequest } from "../../src/aesir/hybrid_pool"

async function waitFor(cond: () => boolean, label = "condition", timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function abortError(): Error {
  const err = new Error("aborted")
  err.name = "AbortError"
  return err
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function makeReq(workspace: string, signal: AbortSignal): SessionRunRequest {
  const mcp = {
    serverName: "nwn2",
    name: "nwn2",
    type: "remote" as const,
    url: "https://example.invalid/mcp",
    headers: {},
    oauth: false as const,
    protocol: "auto" as const,
  }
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
    workspace,
    cwd: workspace,
    packDir: join(workspace, "packs"),
    pack_dir: join(workspace, "packs"),
    workDir: join(workspace, "work"),
    work_dir: join(workspace, "work"),
    outputDir: join(workspace, "work"),
    sourcePath: join(workspace, "work", "x.cpp"),
    source_path: join(workspace, "work", "x.cpp"),
    prompt: "solve authored unit",
    permissions: [{ action: "shell", resource: "*", effect: "deny" }],
    permission: [{ action: "shell", resource: "*", effect: "deny" }],
    mcp,
    mcpServer: mcp,
    mcpServers: ["nwn2"],
    packFiles: [],
    signal,
  }
}

interface TimeoutCall {
  ms: number
  controller: AbortController
}

function installControlledTimeouts(calls: TimeoutCall[]): () => void {
  const signalCtor = AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }
  const original = signalCtor.timeout
  signalCtor.timeout = (ms: number) => {
    const controller = new AbortController()
    calls.push({ ms, controller })
    return controller.signal
  }
  return () => {
    signalCtor.timeout = original
  }
}

test(
  "hanging interrupt (hanging body read) receives a fresh bounded timeout signal and abort settles when it fires; concurrent abort shares the in-flight interrupt",
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), "aesir-interrupt-timeout-"))
    const interruptRelease = deferred()
    const timeoutCalls: TimeoutCall[] = []
    const interruptCalls: Array<{ signal: AbortSignal | undefined; abortedAtCall: boolean }> = []
    let waitStarted = false
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
    const enc = new TextEncoder()
    const restoreTimeouts = installControlledTimeouts(timeoutCalls)
    const controller = new AbortController()
    let runPromise: ReturnType<OpenCodeSessionDriver["run"]> | undefined
    let abortPromise: Promise<void> | undefined
    let abortSettled = false
    try {
      const fetchImpl = (async (url: string | URL | Request, init: RequestInit = {}) => {
        const u = String(url)
        const sig = init.signal as AbortSignal | undefined
        if (u.includes("/api/event")) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              sseController = c
              c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e1", type: "server.connected", data: {} })}\n\n`))
            },
          })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        if (u.includes("/api/model")) return Response.json({ data: [] })
        if (u.endsWith("/api/session")) return Response.json({ data: { id: "ses_interrupt" } })
        if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
        if (u.includes("/interrupt")) {
          interruptCalls.push({ signal: sig, abortedAtCall: sig?.aborted ?? true })
          // Headers arrive at once, but the JSON body read hangs until the
          // request signal aborts (or the test gate releases it in cleanup).
          return {
            status: 200,
            ok: true,
            text: () =>
              new Promise<string>((_resolve, reject) => {
                if (sig?.aborted) reject(abortError())
                else sig?.addEventListener("abort", () => reject(abortError()), { once: true })
                void interruptRelease.promise.then(() => reject(abortError()))
              }),
          } as unknown as Response
        }
        if (u.includes("/wait")) {
          waitStarted = true
          return new Promise<Response>((_resolve, reject) => {
            if (sig?.aborted) reject(abortError())
            else sig?.addEventListener("abort", () => reject(abortError()), { once: true })
          })
        }
        if (u.includes("/message")) return Response.json({ data: [] })
        return Response.json({}, { status: 404 })
      }) as unknown as typeof fetch

      const driver = new OpenCodeSessionDriver({
        baseUrl: "http://127.0.0.1:40999",
        fetchImpl,
        pollIntervalMs: 5,
        waitRetryDelayMs: 5,
      })
      runPromise = driver.run(makeReq(workspace, controller.signal))
      await waitFor(() => waitStarted, "wait loop to start")

      controller.abort()
      await waitFor(() => interruptCalls.length >= 1, "interrupt request")

      abortPromise = driver.abort({ sessionId: "ses_interrupt" })
      void abortPromise.then(
        () => {
          abortSettled = true
        },
        () => {
          abortSettled = true
        },
      )
      // The concurrent driver.abort() must share the in-flight interrupt
      // started by the session-signal abort, not issue a second request.
      expect(interruptCalls.length).toBe(1)

      const first = interruptCalls[0]!
      expect(first.signal).toBeInstanceOf(AbortSignal)
      expect(first.signal).not.toBe(controller.signal)
      expect(first.abortedAtCall).toBe(false)
      const timeoutCall = timeoutCalls.find((c) => c.controller.signal === first.signal)
      expect(timeoutCall).toBeTruthy()
      expect(timeoutCall!.ms).toBeGreaterThan(0)
      expect(timeoutCall!.ms).toBeLessThanOrEqual(5_000)

      await Promise.resolve()
      await Promise.resolve()
      expect(abortSettled).toBe(false)

      // Simulate the timeout firing: no real long wait.
      timeoutCall!.controller.abort()
      await abortPromise
      if (!runPromise) throw new Error("fixture session did not start")
      const result = await runPromise
      expect(result.sessionId).toBe("ses_interrupt")
      expect(result.outcome).toBe("aborted")
      expect(interruptCalls.length).toBe(1)
      void sseController
    } finally {
      for (const call of timeoutCalls) {
        try {
          call.controller.abort()
        } catch {}
      }
      interruptRelease.resolve()
      try {
        controller.abort()
      } catch {}
      const pending = [runPromise, abortPromise].filter(Boolean) as Promise<unknown>[]
      if (pending.length > 0) {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((r) => setTimeout(r, 500)),
        ]).catch(() => undefined)
      }
      restoreTimeouts()
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined)
    }
  },
  10_000,
)

test("clean completion sends no interrupt", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "aesir-clean-complete-"))
  const interruptCalls: Array<{ signal: AbortSignal | undefined }> = []
  try {
    const enc = new TextEncoder()
    const fetchImpl = (async (url: string | URL | Request, init: RequestInit = {}) => {
      const u = String(url)
      if (u.includes("/api/event")) {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e1", type: "server.connected", data: {} })}\n\n`))
            c.enqueue(
              enc.encode(
                `data: ${JSON.stringify({ id: "e2", type: "session.execution.succeeded", data: { sessionID: "ses_clean" } })}\n\n`,
              ),
            )
            c.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (u.includes("/api/model")) return Response.json({ data: [] })
      if (u.endsWith("/api/session")) return Response.json({ data: { id: "ses_clean" } })
      if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
      if (u.includes("/interrupt")) {
        interruptCalls.push({ signal: init.signal as AbortSignal | undefined })
        return Response.json({ ok: true })
      }
      if (u.includes("/wait")) return Response.json({ data: {} })
      if (u.includes("/message")) return Response.json({ data: [] })
      return Response.json({}, { status: 404 })
    }) as unknown as typeof fetch
    const driver = new OpenCodeSessionDriver({
      baseUrl: "http://127.0.0.1:40999",
      fetchImpl,
      pollIntervalMs: 5,
      waitRetryDelayMs: 5,
    })
    const result = await driver.run(makeReq(workspace, new AbortController().signal))
    expect(result.sessionId).toBe("ses_clean")
    expect(result.outcome).toBe("completed")
    expect(interruptCalls.length).toBe(0)
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined)
  }
})

test("unconfirmed terminal exit still triggers the interrupt zombie guard exactly once", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "aesir-zombie-guard-"))
  const interruptCalls: Array<{ signal: AbortSignal | undefined; abortedAtCall: boolean }> = []
  try {
    const enc = new TextEncoder()
    const fetchImpl = (async (url: string | URL | Request, init: RequestInit = {}) => {
      const u = String(url)
      if (u.includes("/api/event")) {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e1", type: "server.connected", data: {} })}\n\n`))
            c.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (u.includes("/api/model")) return Response.json({ data: [] })
      if (u.endsWith("/api/session")) return Response.json({ data: { id: "ses_gone" } })
      if (u.includes("/prompt")) return Response.json({ data: { queued: true } })
      if (u.includes("/interrupt")) {
        const sig = init.signal as AbortSignal | undefined
        interruptCalls.push({ signal: sig, abortedAtCall: sig?.aborted ?? true })
        return Response.json({ ok: true })
      }
      if (u.includes("/wait")) return Response.json({ error: "not_found" }, { status: 404 })
      if (u.includes("/message")) return Response.json({ data: [] })
      return Response.json({}, { status: 404 })
    }) as unknown as typeof fetch
    const driver = new OpenCodeSessionDriver({
      baseUrl: "http://127.0.0.1:40999",
      fetchImpl,
      pollIntervalMs: 5,
      waitRetryDelayMs: 5,
    })
    const result = await driver.run(makeReq(workspace, new AbortController().signal))
    expect(result.sessionId).toBe("ses_gone")
    expect(result.outcome).toBe("failed")
    expect(interruptCalls.length).toBe(1)
    expect(interruptCalls[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(interruptCalls[0]!.abortedAtCall).toBe(false)
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined)
  }
})
