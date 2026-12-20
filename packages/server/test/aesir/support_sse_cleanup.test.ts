import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hono } from "hono"
import { AesirConfigStore } from "../../src/aesir/config"
import { AesirController, createAesirRouter, createStubPool } from "../../src/aesir/routes"
import type { AesirEvent } from "../../src/aesir/types"

const TOKEN = "sse-cleanup-token"

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred {
  let resolveFn: () => void = () => undefined
  const promise = new Promise<void>((resolvePromise) => {
    resolveFn = resolvePromise
  })
  return { promise, resolve: () => resolveFn() }
}

interface RecordedSubscription {
  subscribeCalls: number
  unsubscribeCalls: number
  gate: Deferred
}

interface Fixture {
  app: Hono
  controller: AesirController
  recorded: RecordedSubscription
  cleanup: () => Promise<void>
}

async function makeFixture(): Promise<Fixture> {
  const previousToken = process.env.AESIR_LAUNCHER_TOKEN
  process.env.AESIR_LAUNCHER_TOKEN = TOKEN
  const root = await mkdtemp(join(tmpdir(), "aesir-sse-cleanup-"))
  const workspace = join(root, "workspace")
  const uiDir = join(root, "ui")
  await mkdir(workspace, { recursive: true })
  await mkdir(uiDir, { recursive: true })
  const controller = new AesirController({
    configStore: new AesirConfigStore({ dir: join(root, "data") }),
    pool: createStubPool(),
    launcherToken: TOKEN,
    coordClient: null,
    workspace,
    uiDir,
  })
  const recorded: RecordedSubscription = { subscribeCalls: 0, unsubscribeCalls: 0, gate: deferred() }
  const originalSubscribe = controller.hub.subscribe.bind(controller.hub)
  controller.hub.subscribe = (fn: (event: AesirEvent) => void): (() => void) => {
    recorded.subscribeCalls += 1
    const unsubscribe = originalSubscribe(fn)
    recorded.gate.resolve()
    return () => {
      recorded.unsubscribeCalls += 1
      unsubscribe()
    }
  }
  const app = new Hono()
  app.route("/aesir", createAesirRouter(controller))
  let cleaned = false
  return {
    app,
    controller,
    recorded,
    cleanup: async () => {
      if (cleaned) return
      cleaned = true
      if (previousToken === undefined) {
        delete process.env.AESIR_LAUNCHER_TOKEN
      } else {
        process.env.AESIR_LAUNCHER_TOKEN = previousToken
      }
      await rm(root, { recursive: true, force: true })
    },
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const fixture = await makeFixture()
  try {
    await run(fixture)
  } finally {
    await fixture.cleanup()
  }
}

function authHeaders(): Record<string, string> {
  return { Authorization: "Bearer " + TOKEN, "Accept-Encoding": "identity" }
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<{ done: boolean; text: string }> {
  const result = await reader.read()
  return {
    done: result.done,
    text: result.done || !result.value ? "" : new TextDecoder().decode(result.value),
  }
}

test("cancelling the response body unsubscribes exactly once and stops later writes", async () => {
  await withFixture(async (fixture) => {
    const res = await fixture.app.request("/aesir/events", { headers: authHeaders() })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    const reader = res.body!.getReader()
    try {
      const first = await readChunk(reader)
      expect(first.done).toBe(false)
      expect(first.text).toContain("snapshot")
      await fixture.recorded.gate.promise
      expect(fixture.recorded.subscribeCalls).toBe(1)
      expect(fixture.controller.hub.subscriberCount).toBe(1)
      const liveRead = reader.read()
      fixture.controller.hub.publish({ kind: "info", message: "live-before-cancel" })
      const live = await liveRead
      expect(live.done).toBe(false)
      expect(new TextDecoder().decode(live.value)).toContain("live-before-cancel")
      await reader.cancel()
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
      expect(fixture.controller.hub.subscriberCount).toBe(0)
      fixture.controller.hub.publish({ kind: "info", message: "after-cancel" })
      const after = await reader.read()
      expect(after.done).toBe(true)
      expect(fixture.recorded.subscribeCalls).toBe(1)
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  })
})

test("aborting the request signal unsubscribes exactly once", async () => {
  await withFixture(async (fixture) => {
    const abort = new AbortController()
    const res = await fixture.app.request("/aesir/events", { headers: authHeaders(), signal: abort.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      const first = await readChunk(reader)
      expect(first.done).toBe(false)
      expect(first.text).toContain("snapshot")
      await fixture.recorded.gate.promise
      expect(fixture.recorded.subscribeCalls).toBe(1)
      abort.abort()
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
      expect(fixture.controller.hub.subscriberCount).toBe(0)
      fixture.controller.hub.publish({ kind: "info", message: "after-abort" })
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
    } finally {
      abort.abort()
      await reader.cancel().catch(() => undefined)
    }
  })
})

test("pre-aborted request does not leave a subscription behind", async () => {
  await withFixture(async (fixture) => {
    const abort = new AbortController()
    abort.abort()
    const res = await fixture.app.request("/aesir/events", { headers: authHeaders(), signal: abort.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      const first = await reader.read()
      expect(first.done).toBe(true)
      expect(fixture.recorded.subscribeCalls).toBe(fixture.recorded.unsubscribeCalls)
      expect(fixture.controller.hub.subscriberCount).toBe(0)
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  })
})
