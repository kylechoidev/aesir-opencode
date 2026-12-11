/**
 * GitHub RFC 8628 device-code pairing manager.
 *
 * Port of `coord_client.py:92-96` + `app.py:1095-1155` per
 * docs/aesir/03_hybrid_loop_spec.md section 4. State machine:
 *
 *   idle --start()--> awaiting-approval --token ok--> paired (key persisted)
 *                            | slow_down => interval += 5
 *                            | authorization_pending => keep polling
 *                            | expired_token / access_denied => failed
 *                            | deadline (expires_in) => expired
 *   any --cancel()--> idle (polling aborted)
 *
 * The received `ak_…` token is handed to the `persistKey` callback only; it
 * is never stored on this object, never logged, and never put in events
 * (events carry at most a redacted `ak_…last4` hint).
 */

import { CoordError } from "./coord_client"
import type { CoordStatus, DeviceStart, PairingStateKind } from "./types"

/** Minimal coordinator surface the pairing manager needs (injectable for tests). */
export interface PairingClient {
  startDevicePairing(options?: { signal?: AbortSignal }): Promise<DeviceStart>
  pollDeviceToken(deviceCode: string, options?: { signal?: AbortSignal }): Promise<{ access_token?: string; [key: string]: unknown }>
  withKey(key: string): { status(options?: { signal?: AbortSignal }): Promise<CoordStatus> }
}

export interface PairingManagerOptions {
  client: PairingClient
  /** Receives the `ak_…` key for server-side persistence (section 4.3). */
  persistKey: (key: string) => void | Promise<void>
  /** Best-effort browser open. Return false to have the UI show link + code. */
  openBrowser?: (url: string) => boolean | Promise<boolean>
  /** Observability hook receiving scrubbed lifecycle messages (never secrets). */
  log?: (message: string) => void
  /** Emitted on `pair_code` / `pair_done` transitions. */
  onPairEvent?: (event: PairDoneEvent) => void
  /** Injectable timers for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
}

export type PairDoneEvent =
  | { kind: "pair_code"; gen: number; code: string; url: string; opened: boolean }
  | { kind: "pair_done"; gen: number; ok: boolean; message?: string; status_data?: unknown }

export interface PairingState {
  state: PairingStateKind
  gen: number
  user_code?: string
  verification_url?: string
  verification_uri_complete?: string
  opened?: boolean
  interval?: number
  expires_at?: number
  key_hint?: string
  message?: string
}

interface ActiveFlow {
  gen: number
  controller: AbortController
  deviceCode: string
  interval: number
  deadline: number
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("pairing cancelled"))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error("pairing cancelled"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function keyHint(key: string): string {
  return key.length > 4 ? `ak_…${key.slice(-4)}` : "ak_…"
}

export class PairingManager {
  private readonly client: PairingClient
  private readonly persistKey: (key: string) => void | Promise<void>
  private readonly openBrowserFn: ((url: string) => boolean | Promise<boolean>) | undefined
  private readonly logFn: ((message: string) => void) | undefined
  private readonly onPairEventFn: ((event: PairDoneEvent) => void) | undefined
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly nowFn: () => number

  private gen = 0
  private current: ActiveFlow | null = null
  private state: PairingState = { state: "idle", gen: 0 }

  constructor(options: PairingManagerOptions) {
    this.client = options.client
    this.persistKey = options.persistKey
    this.openBrowserFn = options.openBrowser
    this.logFn = options.log
    this.onPairEventFn = options.onPairEvent
    this.sleepFn = options.sleep ?? defaultSleep
    this.nowFn = options.now ?? Date.now
  }

  /** Snapshot of the pairing state machine. Never includes the full key. */
  getState(): PairingState {
    return { ...this.state }
  }

  /**
   * Start a fresh device-code flow: requests a code, best-effort opens the
   * approval page, and begins polling in the background.
   */
  async start(): Promise<DeviceStart & { opened: boolean }> {
    this.cancel()
    const s = await this.client.startDevicePairing()
    if (!s.user_code || !s.device_code) {
      throw new Error("incomplete pairing code — click Connect again")
    }
    const baseUrl = (this.client as { baseUrl?: string }).baseUrl ?? "https://nwn2.dnd35tools.top"
    const url =
      s.verification_uri_complete ?? `${baseUrl}/approve?code=${encodeURIComponent(s.user_code)}`

    let opened = false
    if (this.openBrowserFn) {
      try {
        opened = await this.openBrowserFn(url)
      } catch {
        opened = false
      }
    }

    const gen = ++this.gen
    const interval = Math.max(3, s.interval || 5)
    const deadline = this.nowFn() + (s.expires_in || 900) * 1000
    const flow: ActiveFlow = {
      gen,
      controller: new AbortController(),
      deviceCode: s.device_code,
      interval,
      deadline,
    }
    this.current = flow
    this.state = {
      state: "awaiting-approval",
      gen,
      user_code: s.user_code,
      verification_url: url,
      verification_uri_complete: url,
      opened,
      interval,
      expires_at: deadline,
    }
    this.logFn?.(`pairing started (gen ${gen}, user_code ${s.user_code})`)
    this.emit({ kind: "pair_code", gen, code: s.user_code, url, opened })
    void this.pollLoop(flow)
    return { ...s, verification_uri_complete: url, opened }
  }

  /** Abort any in-flight polling and return to idle. */
  cancel(): void {
    if (this.current) {
      this.current.controller.abort()
      this.current = null
    }
    if (this.state.state === "awaiting-approval") {
      this.state = { state: "idle", gen: this.gen }
    }
  }

  private emit(event: PairDoneEvent): void {
    try {
      this.onPairEventFn?.(event)
    } catch {
      // Listener errors must not break the polling loop.
    }
  }

  private finish(flow: ActiveFlow, next: PairingState, event: PairDoneEvent): void {
    if (this.gen !== flow.gen) return
    this.state = next
    this.current = null
    this.emit(event)
  }

  private async pollLoop(flow: ActiveFlow): Promise<void> {
    const { signal } = flow.controller
    while (!signal.aborted && this.nowFn() < flow.deadline) {
      try {
        await this.sleepFn(flow.interval * 1000, signal)
      } catch {
        return // cancelled mid-sleep
      }
      if (signal.aborted || this.gen !== flow.gen) return

      try {
        const tok = await this.client.pollDeviceToken(flow.deviceCode, { signal })
        if (signal.aborted || this.gen !== flow.gen) return
        if (tok.access_token) {
          const key = tok.access_token
          await this.persistKey(key)
          const st = await this.client.withKey(key).status({ signal }).catch(() => null)
          if (signal.aborted || this.gen !== flow.gen) return
          this.finish(
            flow,
            {
              state: "paired",
              gen: flow.gen,
              user_code: this.state.user_code,
              verification_url: this.state.verification_url,
              key_hint: keyHint(key),
            },
            { kind: "pair_done", gen: flow.gen, ok: true, status_data: st ?? undefined },
          )
          this.logFn?.(`pairing complete (gen ${flow.gen})`)
          return
        }
        // No token yet and no error code: keep polling on the current interval.
      } catch (e) {
        if (signal.aborted || this.gen !== flow.gen) return
        const status = e instanceof CoordError ? e.status : undefined
        const code = e instanceof CoordError ? e.code : undefined
        if (code === "slow_down") {
          flow.interval = Math.min(30, flow.interval + 5)
          if (this.current === flow) this.state = { ...this.state, interval: flow.interval }
          this.logFn?.(`pairing slow_down (gen ${flow.gen}, interval ${flow.interval}s)`)
          continue
        }
        if (code === "authorization_pending" || code === "pending") continue
        if (code === "expired_token" || code === "access_denied") {
          const message = `pairing ${code}`
          this.finish(
            flow,
            { state: "failed", gen: flow.gen, user_code: this.state.user_code, message },
            { kind: "pair_done", gen: flow.gen, ok: false, message },
          )
          return
        }
        if (status == null || status >= 500) continue // transient: keep polling
        const message = "pairing failed"
        this.finish(
          flow,
          { state: "failed", gen: flow.gen, user_code: this.state.user_code, message },
          { kind: "pair_done", gen: flow.gen, ok: false, message },
        )
        return
      }
    }

    if (!signal.aborted && this.gen === flow.gen) {
      const message = "Pairing code expired — click 'Connect with GitHub' for a fresh code."
      this.finish(
        flow,
        { state: "expired", gen: flow.gen, user_code: this.state.user_code, message },
        { kind: "pair_done", gen: flow.gen, ok: false, message },
      )
    }
  }
}
