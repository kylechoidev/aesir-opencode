import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { AesirConfigStore } from '../../src/aesir/config'
import { AesirController, createAesirRouter, createStubPool } from '../../src/aesir/routes'
import type { AesirEvent } from '../../src/aesir/types'

const TOKEN = 'sse-replay-gap-token'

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
  publishDuringSnapshot: (messages: readonly string[]) => void
  cleanup: () => Promise<void>
}

async function makeFixture(): Promise<Fixture> {
  const previousToken = process.env.AESIR_LAUNCHER_TOKEN
  process.env.AESIR_LAUNCHER_TOKEN = TOKEN
  const root = await mkdtemp(join(tmpdir(), 'aesir-sse-replay-gap-'))
  const workspace = join(root, 'workspace')
  const uiDir = join(root, 'ui')
  await mkdir(workspace, { recursive: true })
  await mkdir(uiDir, { recursive: true })
  const controller = new AesirController({
    configStore: new AesirConfigStore({ dir: join(root, 'data') }),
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
  let duringSnapshot: string[] = []
  const originalGetStatus = controller.getStatus.bind(controller)
  controller.getStatus = () => {
    const messages = duringSnapshot
    duringSnapshot = []
    for (const message of messages) {
      controller.hub.publish({ kind: 'info', message })
    }
    return originalGetStatus()
  }
  const app = new Hono()
  app.route('/aesir', createAesirRouter(controller))
  let cleaned = false
  return {
    app,
    controller,
    recorded,
    publishDuringSnapshot: (messages: readonly string[]) => {
      duringSnapshot.push(...messages)
    },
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
  return { Authorization: 'Bearer ' + TOKEN, 'Accept-Encoding': 'identity' }
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  needle: string,
): Promise<string> {
  let text = ''
  const decoder = new TextDecoder()
  for (let i = 0; i < 100 && !text.includes(needle); i++) {
    const result = await reader.read()
    if (result.done) break
    if (result.value) text += decoder.decode(result.value, { stream: true })
  }
  return text
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

test('buffers events published during snapshot preparation without after', async () => {
  await withFixture(async (fixture) => {
    const abort = new AbortController()
    fixture.controller.hub.publish({ kind: 'info', message: 'seed-before-connect' })
    fixture.publishDuringSnapshot(['during-snapshot-marker'])
    const res = await fixture.app.request('/aesir/events', { headers: authHeaders(), signal: abort.signal })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    try {
      const first = await reader.read()
      expect(first.done).toBe(false)
      // Once the subscriber attaches, publish a final marker on either implementation.
      void fixture.recorded.gate.promise.then(() => fixture.controller.hub.publish({ kind: 'info', message: 'end-marker' }))
      const text = new TextDecoder().decode(first.value) + await readUntil(reader, 'end-marker')
      expect(text.indexOf('snapshot')).toBeGreaterThanOrEqual(0)
      expect(text.indexOf('snapshot')).toBeLessThan(text.indexOf('during-snapshot-marker'))
      expect(countOccurrences(text, 'during-snapshot-marker')).toBe(1)
      expect(text).not.toContain('seed-before-connect')
      await fixture.recorded.gate.promise
      expect(fixture.recorded.subscribeCalls).toBe(1)
      const liveRead = reader.read()
      fixture.controller.hub.publish({ kind: 'info', message: 'after-flush-live' })
      const live = await liveRead
      expect(live.done).toBe(false)
      expect(new TextDecoder().decode(live.value)).toContain('after-flush-live')
      abort.abort()
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
      expect(fixture.controller.hub.subscriberCount).toBe(0)
      fixture.controller.hub.publish({ kind: 'info', message: 'after-abort' })
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
    } finally {
      abort.abort()
      await reader.cancel().catch(() => undefined)
    }
  })
})

test('replays missed events first then buffered live events exactly once with after', async () => {
  await withFixture(async (fixture) => {
    const abort = new AbortController()
    const seed = fixture.controller.hub.publish({ kind: 'info', message: 'seed-before-connect' })
    fixture.controller.hub.publish({ kind: 'info', message: 'replay-one-marker' })
    fixture.controller.hub.publish({ kind: 'info', message: 'replay-two-marker' })
    fixture.publishDuringSnapshot(['buffered-one-marker', 'buffered-two-marker'])
    const after = String(seed.ts - 1)
    const res = await fixture.app.request('/aesir/events?after=' + after, {
      headers: authHeaders(),
      signal: abort.signal,
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      const initial = await readUntil(reader, 'replay-one-marker')
      fixture.controller.hub.publish({ kind: 'info', message: 'during-replay-marker' })
      void fixture.recorded.gate.promise.then(() => fixture.controller.hub.publish({ kind: 'info', message: 'gate-live-marker' }))
      const text = initial + await readUntil(reader, 'gate-live-marker')
      const snapshotIndex = text.indexOf('snapshot')
      const replayOneIndex = text.indexOf('replay-one-marker')
      const replayTwoIndex = text.indexOf('replay-two-marker')
      const bufferedOneIndex = text.indexOf('buffered-one-marker')
      const bufferedTwoIndex = text.indexOf('buffered-two-marker')
      const gateLiveIndex = text.indexOf('gate-live-marker')
      expect(snapshotIndex).toBeGreaterThanOrEqual(0)
      expect(snapshotIndex).toBeLessThan(replayOneIndex)
      expect(replayOneIndex).toBeLessThan(replayTwoIndex)
      expect(replayTwoIndex).toBeLessThan(bufferedOneIndex)
      expect(bufferedOneIndex).toBeLessThan(bufferedTwoIndex)
      expect(bufferedTwoIndex).toBeLessThan(gateLiveIndex)
      expect(countOccurrences(text, 'replay-one-marker')).toBe(1)
      expect(countOccurrences(text, 'replay-two-marker')).toBe(1)
      expect(countOccurrences(text, 'buffered-one-marker')).toBe(1)
      expect(countOccurrences(text, 'buffered-two-marker')).toBe(1)
      expect(countOccurrences(text, 'gate-live-marker')).toBe(1)
      expect(countOccurrences(text, 'seed-before-connect')).toBe(1)
      expect(countOccurrences(text, 'during-replay-marker')).toBe(1)
      expect(text.indexOf('buffered-two-marker')).toBeLessThan(text.indexOf('during-replay-marker'))
      expect(text.indexOf('during-replay-marker')).toBeLessThan(gateLiveIndex)
      abort.abort()
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
      expect(fixture.controller.hub.subscriberCount).toBe(0)
    } finally {
      abort.abort()
      await reader.cancel().catch(() => undefined)
    }
  })
})

test('disconnects instead of silently dropping when initial buffering overflows', async () => {
  await withFixture(async (fixture) => {
    const abort = new AbortController()
    const messages = Array.from({ length: 257 }, (_value, index) => 'overflow-' + index)
    fixture.publishDuringSnapshot(messages)
    const res = await fixture.app.request('/aesir/events', { headers: authHeaders(), signal: abort.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      const first = await reader.read()
      expect(first.done).toBe(true)
      expect(fixture.recorded.subscribeCalls).toBe(1)
      expect(fixture.recorded.unsubscribeCalls).toBe(1)
      expect(fixture.controller.hub.subscriberCount).toBe(0)
    } finally {
      abort.abort()
      await reader.cancel().catch(() => undefined)
    }
  })
})
