import { describe, expect, test } from "bun:test"
import { PairingManager } from "../../src/aesir/pairing"
import type { PairDoneEvent, PairingClient } from "../../src/aesir/pairing"
import type { CoordStatus, DeviceStart } from "../../src/aesir/types"

const OLD_KEY = "ak_fake_old_8c41"
const NEW_KEY = "ak_fake_new_7d02"
const FIXED_NOW = 1_000_000

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolveFn: ((value: T | PromiseLike<T>) => void) | undefined
  let rejectFn: ((reason?: unknown) => void) | undefined
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolveFn = resolvePromise
    rejectFn = rejectPromise
  })
  return {
    promise,
    resolve: (value) => {
      if (resolveFn) resolveFn(value)
    },
    reject: (reason?: unknown) => {
      if (rejectFn) rejectFn(reason)
    },
  }
}

type Outcome<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; error: unknown }

function outcomeOf<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ status: "fulfilled", value }),
    (error: unknown) => ({ status: "rejected", error }),
  )
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 24; i++) {
    await Promise.resolve()
  }
}

function deviceStart(userCode: string): DeviceStart {
  return {
    device_code: `dev-${userCode}`,
    user_code: userCode,
    verification_uri: "/approve",
    verification_uri_complete: `https://example.invalid/approve?code=${userCode}`,
    expires_in: 900,
    interval: 3,
  }
}

interface GatedSleepEntry {
  settled: boolean
  release: () => void
}

interface GatedSleep {
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  releaseAt: (index: number) => void
  releaseAll: () => void
}

function createGatedSleep(): GatedSleep {
  const entries: GatedSleepEntry[] = []
  return {
    sleep: (_ms: number, signal: AbortSignal) =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        let entry: GatedSleepEntry
        const onAbort = () => {
          if (entry.settled) return
          entry.settled = true
          rejectPromise(
            signal.reason instanceof Error ? signal.reason : new Error("pairing cancelled"),
          )
        }
        entry = {
          settled: false,
          release: () => {
            if (entry.settled) return
            entry.settled = true
            signal.removeEventListener("abort", onAbort)
            resolvePromise()
          },
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
        entries.push(entry)
      }),
    releaseAt: (index) => {
      entries[index]?.release()
    },
    releaseAll: () => {
      for (const entry of entries) entry.release()
    },
  }
}

interface FakeHandlers {
  startDevicePairing: (options?: { signal?: AbortSignal }) => Promise<DeviceStart>
  pollDeviceToken: (
    deviceCode: string,
    options?: { signal?: AbortSignal },
  ) => Promise<{ access_token?: string; [key: string]: unknown }>
}

class FakePairingClient implements PairingClient {
  readonly startSignals: AbortSignal[] = []
  readonly pollDeviceCodes: string[] = []
  readonly withKeyKeys: string[] = []
  readonly statusKeys: string[] = []

  constructor(private readonly handlers: FakeHandlers) {}

  startDevicePairing(options?: { signal?: AbortSignal }): Promise<DeviceStart> {
    if (options?.signal) this.startSignals.push(options.signal)
    return this.handlers.startDevicePairing(options)
  }

  pollDeviceToken(
    deviceCode: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ access_token?: string; [key: string]: unknown }> {
    this.pollDeviceCodes.push(deviceCode)
    return this.handlers.pollDeviceToken(deviceCode, options)
  }

  withKey(key: string): {
    status: (options?: { signal?: AbortSignal }) => Promise<CoordStatus>
  } {
    this.withKeyKeys.push(key)
    return {
      status: async (): Promise<CoordStatus> => {
        this.statusKeys.push(key)
        return { handle: "fake-user" }
      },
    }
  }
}

describe("PairingManager cancellation and persistence regressions", () => {
  test("cancel while the start request is pending prevents a stale resolution from installing a flow", async () => {
    const gated = createGatedSleep()
    const startGate = deferred<DeviceStart>()
    const events: PairDoneEvent[] = []
    const browserCalls: string[] = []
    const client = new FakePairingClient({
      startDevicePairing: () => startGate.promise,
      pollDeviceToken: async () => ({}),
    })
    const manager = new PairingManager({
      client,
      persistKey: () => {},
      openBrowser: (url) => {
        browserCalls.push(url)
        return true
      },
      sleep: gated.sleep,
      now: () => FIXED_NOW,
      onPairEvent: (event) => events.push(event),
    })
    try {
      const started = outcomeOf(manager.start())
      expect(client.startSignals[0]?.aborted).toBe(false)
      manager.cancel()
      expect(client.startSignals[0]?.aborted).toBe(true)
      startGate.resolve(deviceStart("STALE1"))
      const result = await started
      expect(result.status).toBe("rejected")
      await flushMicrotasks()
      expect(manager.getState().state).toBe("idle")
      expect(events).toEqual([])
      expect(browserCalls).toEqual([])
      expect(client.pollDeviceCodes).toEqual([])
    } finally {
      manager.cancel()
      gated.releaseAll()
    }
  })

  test("cancel while openBrowser is pending prevents stale events and polling", async () => {
    const gated = createGatedSleep()
    const browserGate = deferred<boolean>()
    const browserStarted = deferred<undefined>()
    const events: PairDoneEvent[] = []
    const persisted: string[] = []
    const client = new FakePairingClient({
      startDevicePairing: async () => deviceStart("BROWSER1"),
      pollDeviceToken: async () => ({ access_token: OLD_KEY }),
    })
    const manager = new PairingManager({
      client,
      persistKey: (key) => {
        persisted.push(key)
      },
      openBrowser: () => {
        browserStarted.resolve(undefined)
        return browserGate.promise
      },
      sleep: gated.sleep,
      now: () => FIXED_NOW,
      onPairEvent: (event) => events.push(event),
    })
    try {
      const started = outcomeOf(manager.start())
      await browserStarted.promise
      manager.cancel()
      browserGate.resolve(true)
      const result = await started
      expect(result.status).toBe("rejected")
      await flushMicrotasks()
      expect(manager.getState().state).toBe("idle")
      expect(events).toEqual([])
      expect(client.pollDeviceCodes).toEqual([])
      expect(persisted).toEqual([])
      expect(client.withKeyKeys).toEqual([])
      expect(client.statusKeys).toEqual([])
    } finally {
      manager.cancel()
      gated.releaseAll()
    }
  })

  test("failed key save surfaces only the generic failure and never calls withKey/status", async () => {
    const gated = createGatedSleep()
    const events: PairDoneEvent[] = []
    const logs: string[] = []
    const persisted: string[] = []
    const client = new FakePairingClient({
      startDevicePairing: async () => deviceStart("SAVEFAIL"),
      pollDeviceToken: async () => ({ access_token: OLD_KEY }),
    })
    const manager = new PairingManager({
      client,
      persistKey: async (key) => {
        persisted.push(key)
        throw new Error(`disk full while saving ${key}`)
      },
      log: (message) => logs.push(message),
      sleep: gated.sleep,
      now: () => FIXED_NOW,
      onPairEvent: (event) => {
        events.push(event)
      },
    })
    try {
      const started = await manager.start()
      expect(started.user_code).toBe("SAVEFAIL")
      gated.releaseAt(0)
      await flushMicrotasks()
      const done = events.find((event) => event.kind === "pair_done")
      if (!done || done.kind !== "pair_done") throw new Error("expected a pair_done event")
      expect(done.ok).toBe(false)
      expect(done.message).toBe("pairing failed: could not save the pairing key")
      expect(manager.getState().state).toBe("failed")
      expect(manager.getState().message).toBe("pairing failed: could not save the pairing key")
      expect(persisted).toEqual([OLD_KEY])
      expect(client.withKeyKeys).toEqual([])
      expect(client.statusKeys).toEqual([])
      const surface = JSON.stringify({ state: manager.getState(), events, logs })
      expect(surface).not.toContain(OLD_KEY)
      expect(surface).not.toContain("disk full")
    } finally {
      manager.cancel()
      gated.releaseAll()
    }
  })

  test("superseding start while previous persistence resolves cannot call withKey/status for the old key", async () => {
    const gated = createGatedSleep()
    const persistGate = deferred<undefined>()
    const persistStarted = deferred<string>()
    const starts: DeviceStart[] = [deviceStart("OLDCODE"), deviceStart("NEWCODE")]
    const events: PairDoneEvent[] = []
    const logs: string[] = []
    const persisted: string[] = []
    const client = new FakePairingClient({
      startDevicePairing: async () => {
        const next = starts.shift()
        if (!next) throw new Error("fake client: no scripted start remaining")
        return next
      },
      pollDeviceToken: async (deviceCode) =>
        deviceCode === "dev-OLDCODE" ? { access_token: OLD_KEY } : { access_token: NEW_KEY },
    })
    const manager = new PairingManager({
      client,
      persistKey: (key) => {
        persisted.push(key)
        persistStarted.resolve(key)
        return persistGate.promise
      },
      log: (message) => logs.push(message),
      sleep: gated.sleep,
      now: () => FIXED_NOW,
      onPairEvent: (event) => events.push(event),
    })
    try {
      const oldStarted = await manager.start()
      expect(oldStarted.user_code).toBe("OLDCODE")
      gated.releaseAt(0)
      expect(await persistStarted.promise).toBe(OLD_KEY)

      const newStarted = await manager.start()
      expect(newStarted.user_code).toBe("NEWCODE")
      expect(manager.getState().state).toBe("awaiting-approval")
      expect(manager.getState().user_code).toBe("NEWCODE")
      const stateBefore = manager.getState()
      const eventCountBefore = events.length

      persistGate.resolve(undefined)
      await flushMicrotasks()

      expect(persisted).toEqual([OLD_KEY])
      expect(client.withKeyKeys).toEqual([])
      expect(client.statusKeys).toEqual([])
      expect(events).toHaveLength(eventCountBefore)
      expect(
        events.some((event) => event.kind === "pair_done" && event.gen !== stateBefore.gen),
      ).toBe(false)
      expect(manager.getState()).toEqual(stateBefore)
      const surface = JSON.stringify({ state: manager.getState(), events, logs })
      expect(surface).not.toContain(OLD_KEY)
    } finally {
      manager.cancel()
      gated.releaseAll()
      persistGate.resolve(undefined)
    }
  })
})
