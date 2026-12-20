/**
 * Project Aesir — local HTTP routes (Hono) + controller facade.
 *
 * Implements EVERY endpoint `packages/aesir-ui/app.js` (and the WebView2
 * launcher, `aesir-launcher`) expects, primary paths first with the UI's
 * documented fallbacks as aliases:
 *
 *   GET  /aesir/health            -> { ok, version, running, pid }
 *   POST /aesir/shutdown          -> stop pool (giveup active claims) + onShutdown
 *   GET  /aesir/progress          -> coordinator /api/v1/progress (cached fallback)
 *   GET  /aesir/config            -> redacted config (never raw keys)
 *   POST /aesir/config            -> persist selection / key (write-only, redacted reply)
 *   GET  /aesir/providers         -> curated providers + live models + selected
 *   POST /aesir/providers/test    -> cheap models probe (ephemeral key)
 *   GET  /aesir/gog/detect        -> auto-detect candidates
 *   POST /aesir/gog/verify        -> verify a folder server-side
 *   POST /aesir/pick-folder       -> native folder dialog (Windows PS fallback)
 *   GET  /aesir/setup/status      -> setup snapshot
 *   POST /aesir/setup/run (+/aesir/setup)  -> one-click kit + toolchain
 *   POST /aesir/pair/start | GET /aesir/pair/status | POST /aesir/pair/cancel
 *   POST /aesir/worker/start (+/aesir/start) | POST /aesir/worker/stop (+/aesir/stop)
 *   GET  /aesir/worker/status (+/aesir/status) -> full snapshot
 *   GET  /aesir/events            -> SSE (snapshot + live + heartbeat)
 *
 * UI fallback aliases also served: /aesir/setup/auto-detect,
 * /aesir/setup/browse-game, /aesir/setup/pair/start|cancel, /aesir/setup/key,
 * /aesir/pair/key.
 *
 * The worker pool is an injected interface (`WorkerPoolLike`) so this module
 * never hard-couples to a concrete pool implementation; a small built-in
 * pool backs the facade when none is supplied. Static files are served by
 * `createAesirStaticRouter` with strict containment, and launcher-token auth
 * is enforced by middleware (`AESIR_LAUNCHER_TOKEN`).
 */

import { spawn } from "node:child_process"
import { createHash, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, readFile, realpath, stat } from "node:fs/promises"
import { hostname } from "node:os"
import { dirname, extname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import type { Context, MiddlewareHandler } from "hono"
import { deriveWorkerAgentId } from "./agent_id"
import {
  AesirConfigStore,
  normalizeApiKeyList,
  providerApiKeysOf,
  resolveAesirDataDir,
  resolveAesirMaxWorkers,
  slotOpencodeProviderId,
  type AesirConfig,
} from "./config"
import { CoordClient, CoordError, type CoordClientOptions } from "./coord_client"
import {
  autoDetectGameFolder,
  detectGogFolders,
  stageGameBinaries,
  verifyGameFolder,
  type VerifyResult as GogVerifyResult,
} from "./gog_detect"
import {
  clExePath,
  dxsdkHeaderExists,
  ensureKit,
  ensureToolchain,
  getToolchainDownloadsStatus,
  importToolchainInstaller,
  resolvePythonCommand,
  type ProgressInfo,
} from "./kit_setup"
import { PairingManager, type PairingManagerOptions, type PairingState } from "./pairing"
import {
  AESIR_PROVIDERS,
  fetchLiveProviderModels,
  getAesirProvider,
  loadProvidersCatalog,
  redactSecret,
  testProviderConnection,
  type AesirProviderPreset,
  type ProviderSelection,
} from "./providers"
import type {
  AesirEvent,
  AesirQuip,
  AesirStatus,
  AesirStatusAccount,
  GogVerificationResult,
  PairingStateInfo,
  PairingStateKind,
  ProviderPreset,
  SelectedModel,
  SetupStage,
  WorkerPoolState,
  WorkerSlot,
} from "./types"
import { AesirHybridPool, type AesirHybridPoolOptions, type HybridPoolListener } from "./hybrid_pool"

// ---------------------------------------------------------------------------
// Constants / small helpers
// ---------------------------------------------------------------------------

export const AESIR_VERSION = "0.2.1"

const HEARTBEAT_MS = 15_000
const RING_BUFFER_SIZE = 256
/** Session cookie carrying the launcher credential for same-origin fetch/SSE. */
export const AESIR_SESSION_COOKIE = "aesir_launcher_token"
const COOKIE_NAME = AESIR_SESSION_COOKIE

/**
 * Redact anything key-shaped before it reaches the DOM, logs, or SSE.
 * Delegates to the shared `redactSecret` pattern set (SECRET-01): `LLM_`,
 * `oc_sk_`, `sk-ant-`, `sk-or-v1-`, `sk-`, `AIza`, `ak_`, `Bearer …`,
 * `token=`/`x-aesir-token:` values, and URL userinfo.
 */
export function scrub(text: unknown): string {
  return redactSecret(String(text ?? ""))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function intInRange(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

/**
 * Session-cap resolution shared by saveConfig and startWorker.
 * Explicit null or numeric zero (including '0') means unlimited (0).
 * A positive finite number truncates to an integer bound clamped to
 * 1000000. Everything else - negatives, blank or non-numeric strings,
 * booleans, objects, NaN/Infinity, and fractions truncating to zero -
 * falls back instead of accidentally becoming unlimited.
 */
function parseSessionCap(value: unknown, fallback: number): number {
  if (value === null) return 0
  let n: number
  if (typeof value === 'number') {
    n = value
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return fallback
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('0x') || lower.startsWith('+0x') || lower.startsWith('-0x')) return fallback
    n = Number(trimmed)
  } else {
    return fallback
  }
  if (!Number.isFinite(n) || n < 0) return fallback
  const truncated = Math.trunc(n)
  if (truncated === 0) return n === 0 ? 0 : fallback
  return Math.min(1000000, truncated)
}

/** First alias actually present on the body, so explicit null is preserved. */
function pickPresent(body: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(body, key) && body[key] !== undefined) return body[key]
  }
  return undefined
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorCodeOf(err: unknown): string | undefined {
  if (err instanceof CoordError) return err.code
  return undefined
}

function jsonError(c: Context, status: number, code: string, message: string): Response {
  return c.json(
    { error: { code, message: scrub(message) } },
    status as Parameters<Context["json"]>[1],
  )
}

class InvalidJsonProblem extends Error {
  readonly status = 400
  readonly code = "invalid_json"
  constructor(message = "Request body must be a JSON object.") {
    super(message)
    this.name = "InvalidJsonProblem"
  }
}

/** Parse a JSON request body; missing/empty body -> {} (UI often sends {}). */
async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  const text = await c.req.text()
  if (!text.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new InvalidJsonProblem()
  }
  if (!isRecord(parsed)) throw new InvalidJsonProblem()
  return parsed
}

/** Hashed constant-time compare (no length leak; same as router.ts/auth.ts). */
function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b) return false
  return nodeTimingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  )
}

/**
 * Whitelist-extract the account/status fields the UI renders (SECRET-04).
 * Raw coordinator objects are open-shaped (`CoordStatus` index signature);
 * forwarding them verbatim on SSE/HTTP would leak any extra field a
 * coordinator adds — including echoed keys. EVERY account sink (`account`
 * and `pair_done` events, `snapshot`, `GET /aesir/status`) goes through
 * this one function.
 *
 * Maps the real coordinator `POST /api/v1/status` shape (`api.py`
 * `tool_status`): verified count under `verifications.verified`,
 * `strikes_7d` as `{strike_count, verdicts_7d, ratio, …}`
 * (`accounts.py` `rolling_7d_strikes`), claims as
 * `{claim_id, binary, unit, lease_until, created, agent_id, …}` (no
 * `state`), and the open-claim cap under `quotas.max_claims`. The flat
 * numeric `verified_7d`/`strikes_7d` spellings are still read so the
 * function is idempotent on its own output.
 */
function sanitizeAccountStatus(raw: unknown): (AesirStatusAccount & { max_claims: number | null }) | null {
  if (!isRecord(raw)) return null
  const claims = Array.isArray(raw.claims) ? raw.claims : []
  const verifications = isRecord(raw.verifications) ? raw.verifications : {}
  const strikes = isRecord(raw.strikes_7d) ? raw.strikes_7d.strike_count : raw.strikes_7d
  const quotas = isRecord(raw.quotas) ? raw.quotas : {}
  const maxClaims = finiteCount(quotas.max_claims) ?? finiteCount(raw.max_claims)
  const verifiedBytes = finiteCount(raw.verified_bytes)
  const coCredited = finiteCount(raw.co_credited)
  return {
    handle: typeof raw.handle === "string" ? scrub(raw.handle) : "",
    tier: typeof raw.tier === "string" ? scrub(raw.tier) : "",
    claims: claims
      .filter((c): c is Record<string, unknown> => isRecord(c))
      .map((c) => ({
        binary: typeof c.binary === "string" ? scrub(c.binary) : "",
        unit: typeof c.unit === "string" ? scrub(c.unit) : "",
        agent_id: typeof c.agent_id === "string" ? scrub(c.agent_id) : "",
        ...(typeof c.lease_until === "string" ? { lease_until: scrub(c.lease_until) } : {}),
        ...(typeof c.state === "string" ? { state: scrub(c.state) } : {}),
      })),
    verified_7d: finiteCount(verifications.verified) ?? finiteCount(raw.verified_7d) ?? 0,
    strikes_7d: finiteCount(strikes) ?? 0,
    paused_until: typeof raw.paused_until === "string" ? scrub(raw.paused_until) : null,
    max_claims: maxClaims ?? null,
    ...(verifiedBytes !== undefined ? { verified_bytes: verifiedBytes } : {}),
    ...(coCredited !== undefined ? { co_credited: coCredited } : {}),
  }
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Whitelist-extract doctor JSON (SECRET-04): known fields only, strings scrubbed. */
function sanitizeDoctor(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null
  const out: Record<string, unknown> = {
    ok: raw.ok === true,
    verified_toolchains: Array.isArray(raw.verified_toolchains)
      ? (raw.verified_toolchains as unknown[]).filter((v): v is string => typeof v === "string").map((v) => scrub(v))
      : [],
  }
  for (const key of ["python", "kit_version", "message", "stage"]) {
    if (typeof raw[key] === "string") out[key] = scrub(raw[key] as string)
  }
  if (typeof raw.checked_at === "number") out.checked_at = raw.checked_at
  return out
}

// ---------------------------------------------------------------------------
// Worker pool abstraction (injected; see `createStubPool` fallback)
// ---------------------------------------------------------------------------

export interface WorkerPoolLike {
  start(opts: WorkerStartOptions): Promise<WorkerPoolState>
  stop(): Promise<WorkerPoolState>
  getState(): WorkerPoolState
  /** Give up every active claim (clean shutdown). */
  giveupActive(reason: string): Promise<void>
}

export interface WorkerStartOptions {
  workers: number
  maxApiCallsSession: number
  maxMatchesSession: number
  providerId: string
  modelId: string
  baseUrl?: string
  instanceId?: string
  continuous?: boolean
  opencodeProviderIds?: string[]
  preferredBinaries?: string[]
  preferredBands?: string[]
}

export interface PoolIdentity {
  provider_id: string
  model_id: string
  agent_ids: string[]
}

function emptyPoolState(caps?: { max_api_calls_session: number; max_matches_session: number }): WorkerPoolState {
  return {
    running: false,
    phase: "paused",
    workers: [],
    matches: 0,
    bytes: 0,
    assists: 0,
    api_calls: 0,
    attempts: 0,
    // F-04: single defaults shared with config.ts / hybrid_pool.ts / app.js.
    caps: caps ?? { max_api_calls_session: 2000, max_matches_session: 50 },
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    total_tokens: 0,
    tokens_per_sec: 0,
    latest_quip: null,
  }
}

/** Minimal in-memory pool used when no concrete hybrid pool is injected. */
export function createStubPool(): WorkerPoolLike {
  let state: WorkerPoolState = emptyPoolState()
  return {
    async start(opts) {
      const workers: WorkerSlot[] = []
      for (let i = 1; i <= opts.workers; i++) {
        const derived = deriveWorkerAgentId({
          providerId: opts.providerId,
          modelId: opts.modelId,
          workerIndex: i,
          hostName: hostname(),
          ...(opts.instanceId ? { instanceId: opts.instanceId } : {}),
        })
        workers.push({
          index: i,
          agent_id: derived.agentId,
          state: "idle",
          current: null,
          session_id: null,
          phase: "idle",
          binary: null,
          unit: null,
          unit_size: null,
          current_action: null,
          started_at: null,
          steps: 0,
          checks: 0,
          best_pct: 0,
        })
      }
      state = {
        running: true,
        phase: "running",
        workers,
        matches: 0,
        bytes: 0,
        assists: 0,
        api_calls: 0,
        attempts: 0,
        caps: { max_api_calls_session: opts.maxApiCallsSession, max_matches_session: opts.maxMatchesSession },
        tokens_input: 0,
        tokens_output: 0,
        tokens_reasoning: 0,
        total_tokens: 0,
        tokens_per_sec: 0,
        latest_quip: null,
      }
      return state
    },
    async stop() {
      state = { ...state, running: false, phase: "paused" }
      return state
    },
    getState() {
      return state
    },
    async giveupActive() {
      state = { ...state, running: false, phase: "paused" }
    },
  }
}

/**
 * Everything needed to build a REAL hybrid pool for one Start Helping
 * request. `makePool` is invoked fresh on every start (a pool is bound to
 * one provider/model/key selection for its whole lifetime — `agent_id` is
 * model-scoped, so a provider switch must never reuse a live pool).
 */
export interface HybridPoolFactoryOptions {
  coordClient: CoordClient
  workspace: string
  providerId: string
  modelId: string
  aesirApiKey: string
  gameDir?: string
  onEvent: HybridPoolListener
  /** Extra pool options (tests inject a fake SessionDriver here). */
  poolOptions?: Partial<AesirHybridPoolOptions>
}

export type HybridPoolFactory = (opts: HybridPoolFactoryOptions) => WorkerPoolLike

/** Default: the real `AesirHybridPool` (defaults to the real `OpenCodeSessionDriver`). */
export function createHybridPool(opts: HybridPoolFactoryOptions): WorkerPoolLike {
  let pool: AesirHybridPool | undefined
  let gen = 0
  let lifecycle: Promise<unknown> = Promise.resolve()
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lifecycle.then(fn, fn)
    lifecycle = next.catch(() => undefined)
    return next
  }
  const build = (startOpts: WorkerStartOptions | undefined, onEvent: HybridPoolListener) =>
    new AesirHybridPool({
      coordClient: opts.coordClient as unknown as NonNullable<AesirHybridPoolOptions["coordClient"]>,
      workspace: opts.workspace,
      providerId: opts.providerId,
      model: opts.modelId,
      aesirApiKey: opts.aesirApiKey || undefined,
      ...(opts.gameDir ? { gameDir: opts.gameDir } : {}),
      onEvent,
      ...(opts.poolOptions ?? {}),
      // Per-start caps/worker count override the static factory defaults.
      ...(startOpts
        ? {
            workerCount: startOpts.workers,
            maxMatches: startOpts.maxMatchesSession,
            maxApiCalls: startOpts.maxApiCallsSession,
            ...(startOpts.instanceId ? { instanceId: startOpts.instanceId } : {}),
            ...(typeof startOpts.continuous === "boolean" ? { continuous: startOpts.continuous } : {}),
            ...(startOpts.opencodeProviderIds && startOpts.opencodeProviderIds.length > 0
              ? { opencodeProviderIds: startOpts.opencodeProviderIds }
              : {}),
            ...(startOpts.preferredBinaries ? { preferredBinaries: startOpts.preferredBinaries } : {}),
            ...(startOpts.preferredBands ? { preferredBands: startOpts.preferredBands } : {}),
            ...(startOpts.baseUrl ? { customBaseUrl: startOpts.baseUrl } : {}),
          }
        : {}),
    })
  return {
    async start(next: WorkerStartOptions) {
      return runSerialized(async () => {
        if (pool) {
          // Do NOT swallow stop failure: starting a new pool with identical
          // agent_ids while the previous pool still holds claims would double-claim.
          await pool.stop()
          pool = undefined
        }
        const myGen = ++gen
        const created = build(next, (ev) => {
          if (myGen === gen) opts.onEvent(ev)
        })
        pool = created
        try {
          await created.start()
        } catch (err) {
          await created.stop().catch(() => undefined)
          if (pool === created) pool = undefined
          throw err
        }
        return created.getState()
      })
    },
    async stop() {
      return runSerialized(async () => {
        if (!pool) return emptyPoolState()
        await pool.stop()
        return pool.getState()
      })
    },
    getState() {
      return pool ? pool.getState() : emptyPoolState()
    },
    async giveupActive() {
      return runSerialized(async () => {
        if (!pool) return
        await pool.stop()
      })
    },
    /** The concrete pool, for hosts/tests that need caps or identity. */
    get underlying() {
      return pool as AesirHybridPool
    },
  } as WorkerPoolLike & { underlying: AesirHybridPool }
}

// ---------------------------------------------------------------------------
// SSE event hub (EventEmitter + subscriber set + ring buffer)
// ---------------------------------------------------------------------------

export type AesirEventInput =
  | { kind: "setup_progress"; pct: number; message: string }
  | { kind: "setup_done"; ok: boolean; stage?: string; message: string }
  | { kind: "pair_code"; gen: number; code: string; url: string; opened: boolean }
  | { kind: "pair_done"; gen: number; ok: boolean; message?: string; status_data?: unknown }
  | { kind: "status"; state: "running" | "pausing" | "paused"; message: string }
  | { kind: "info" | "tech" | "error"; message: string; worker?: number }
  | {
      kind: "progress"
      message: string
      worker?: number
      attempt?: number
      api_calls?: number
      apiCalls?: number
      attempts?: number
      phase?: string
      binary?: string
      unit?: string
      unit_size?: number
      current_action?: string
      steps?: number
      checks?: number
      best_pct?: number
      matches?: number
      bytes_matched?: number
      assists?: number
      tokens_input?: number
      tokens_output?: number
      tokens_reasoning?: number
      total_tokens?: number
      tokens_per_sec?: number
      latest_quip?: AesirQuip | null
    }
  | {
      kind: "quip"
      message?: string
      text: string
      worker?: number
      model?: string
      tokens_input?: number
      tokens_output?: number
      tokens_reasoning?: number
      total_tokens?: number
      tokens_per_sec?: number
      latest_quip?: AesirQuip | null
    }
  | {
      kind: "match"
      message: string
      worker?: number
      fn_name?: string
      unit_size?: number
      matches?: number
      bytes_matched?: number
    }
  | { kind: "assist"; message: string; worker?: number; fn_name?: string; assists?: number; match_pct?: number }
  | { kind: "account"; message: string; status_data: unknown }
  | { kind: "snapshot"; status: AesirStatus }

export class AesirEventHub {
  readonly emitter = new EventEmitter()
  private readonly subscribers = new Set<(event: AesirEvent) => void>()
  private readonly ring: AesirEvent[] = []
  private seq = 0

  constructor() {
    this.emitter.setMaxListeners(0)
  }

  nextId(): string {
    this.seq += 1
    return `evt_${this.seq.toString(36)}${Date.now().toString(36)}`
  }

  /**
   * SECRET-04 / R3 P2-4: scrub centrally, whatever the producer handed us.
   * The switch is exhaustive (the `never` default fails typecheck when a
   * new kind is added), so no event kind can bypass scrubbing; every
   * free-text field is redacted and every account payload goes through the
   * `sanitizeAccountStatus` whitelist.
   */
  private scrubInput(input: AesirEventInput): AesirEventInput {
    switch (input.kind) {
      case "setup_progress":
      case "status":
      case "info":
      case "tech":
      case "error":
        return { ...input, message: scrub(input.message) }
      case "setup_done":
        return {
          ...input,
          message: scrub(input.message),
          ...(input.stage !== undefined ? { stage: scrub(input.stage) } : {}),
        }
      case "pair_code":
        return { ...input, code: scrub(input.code), url: scrub(input.url) }
      case "pair_done":
        return {
          ...input,
          ...(input.message !== undefined ? { message: scrub(input.message) } : {}),
          ...(input.status_data !== undefined ? { status_data: sanitizeAccountStatus(input.status_data) } : {}),
        }
      case "account":
        return { ...input, message: scrub(input.message), status_data: sanitizeAccountStatus(input.status_data) }
      case "match":
      case "assist":
        return {
          ...input,
          message: scrub(input.message),
          ...(input.fn_name !== undefined ? { fn_name: scrub(input.fn_name) } : {}),
        }
      case "progress":
        return {
          ...input,
          message: scrub(input.message),
          ...(input.current_action ? { current_action: scrub(input.current_action) } : {}),
          ...(input.binary ? { binary: scrub(input.binary) } : {}),
          ...(input.unit ? { unit: scrub(input.unit) } : {}),
          ...(input.latest_quip !== undefined ? { latest_quip: this.safeQuip(input.latest_quip) } : {}),
        }
      case "quip":
        return {
          ...input,
          text: scrub(input.text).slice(0, 140),
          ...(input.message ? { message: scrub(input.message).slice(0, 140) } : {}),
          ...(input.model ? { model: scrub(input.model) } : {}),
          ...(input.latest_quip !== undefined ? { latest_quip: this.safeQuip(input.latest_quip) } : {}),
        }
      case "snapshot":
        return { ...input, status: { ...input.status, account: sanitizeAccountStatus(input.status.account) } }
      default: {
        const unhandled: never = input
        return unhandled
      }
    }
  }

  /** Scrub a quip record (text + model) before it reaches the DOM/SSE. */
  private safeQuip(quip: AesirQuip | null | undefined): AesirQuip | null {
    if (!quip) return null
    return {
      worker: typeof quip.worker === "number" && Number.isFinite(quip.worker) ? quip.worker : 0,
      model: scrub(String(quip.model ?? "")),
      text: scrub(String(quip.text ?? "")).slice(0, 140),
      ts: typeof quip.ts === "number" && Number.isFinite(quip.ts) ? quip.ts : Date.now(),
    }
  }

  publish(input: AesirEventInput): AesirEvent {
    const safeInput = this.scrubInput(input)
    const event = { ...safeInput, id: this.nextId(), ts: Date.now() } as AesirEvent
    this.ring.push(event)
    if (this.ring.length > RING_BUFFER_SIZE) this.ring.shift()
    this.emitter.emit("event", event)
    for (const fn of [...this.subscribers]) {
      try {
        fn(event)
      } catch {
        /* a dead subscriber must never break the hub */
      }
    }
    return event
  }

  subscribe(fn: (event: AesirEvent) => void): () => void {
    this.subscribers.add(fn)
    return () => {
      this.subscribers.delete(fn)
    }
  }

  /** Events newer than `afterTs` (for reconnect replay). */
  replay(afterTs?: number): AesirEvent[] {
    if (afterTs === undefined || !Number.isFinite(afterTs)) return []
    return this.ring.filter((e) => e.ts > afterTs)
  }

  get subscriberCount(): number {
    return this.subscribers.size
  }

  get size(): number {
    return this.ring.length
  }
}

// ---------------------------------------------------------------------------
// Controller facade
// ---------------------------------------------------------------------------

export interface AesirControllerOptions {
  configStore?: AesirConfigStore
  pool?: WorkerPoolLike
  /**
   * Builds the REAL hybrid pool on every Start Helping request (default:
   * {@link createHybridPool}). Set only when a fixed `pool` above is absent.
   * Production (via `router.ts`) receives a factory wired with the real
   * `OpenCodeSessionDriver` against this same server.
   */
  poolFactory?: HybridPoolFactory
  /**
   * Live OpenCode server wiring for the default real pool: base URL of this
   * server + the stock server password (the driver authenticates with the
   * `opencode:<password>` Basic credential).
   */
  opencodeBaseUrl?: string
  opencodePassword?: string
  /**
   * Expected launcher credential for the Hono guard (fail-closed, P0-2).
   * `router.ts` passes the first configured secret (token ?? password), so
   * the guard agrees with the outer router's decision. When unset the
   * guard falls back to `AESIR_LAUNCHER_TOKEN` and still fails closed.
   */
  launcherToken?: string
  /** Overrides the Aesir OpenCode config dir used when syncing the provider key. */
  openCodeConfigDir?: string
  /**
   * Sync the selected provider/model/key into OpenCode's runtime config +
   * auth (`syncToOpenCodeAuth`) before a worker start. Default `true` when
   * `opencodeBaseUrl` is set; tests inject a fake `sessionDriver` instead.
   */
  syncProviderToOpenCode?: boolean
  /** Extra `AesirHybridPool` options for the default factory (tests). */
  hybridPoolOptions?: Partial<AesirHybridPoolOptions>
  /** Coordinator client (unauthenticated progress/device endpoints). */
  coordClient?: CoordClient | null
  coordFetch?: typeof fetch
  coordBaseUrl?: string
  /** Injected fetch for provider tests (default: global fetch). */
  providerFetch?: typeof fetch
  /**
   * Injected fetch for the Tier-1 remote provider catalog
   * (`GET {coordBaseUrl}/aesir-providers.json`). Falls back to
   * `providerFetch`, then global fetch. Tests inject a fake remote.
   */
  catalogFetch?: typeof fetch
  /** Coordinator origin for the remote catalog (defaults to the bundled origin). */
  catalogBaseUrl?: string
  /** Disable the Tier-1 remote catalog (bundled registry only). */
  disableRemoteCatalog?: boolean
  workspace?: string
  dataDir?: string
  uiDir?: string
  version?: string
  /** Called after the pool has been stopped cleanly (server process exit). */
  onShutdown?: () => void | Promise<void>
  /** Best-effort browser open for the pairing approval page. */
  openBrowser?: (url: string) => boolean | Promise<boolean>
  /** Pairing poll-interval sleep override (tests skip the real >=3 s wait). */
  pairingSleep?: PairingManagerOptions["sleep"]
  /** Folder-picker override (tests / non-Windows). */
  pickFolderFn?: (opts: { title?: string; defaultPath?: string }) => Promise<string | null>
  /** Setup-runner override (tests inject a fake kit/toolchain run). */
  runSetupFn?: (gameDir: string | undefined, onProgress: (info: ProgressInfo) => void) => Promise<void>
  /** Hook fired when a worker start succeeds — host may resume claims here. */
  onWorkerStart?: (identity: PoolIdentity) => void | Promise<void>
  /** Hook fired when workers stop — host may release claims here. */
  onWorkerStop?: () => void | Promise<void>
  verifyFn?: (folder: string) => Promise<GogVerifyResult>
  detectFn?: (opts: { extraDirs?: string[] }) => Promise<string[]>
  autoDetectFn?: (opts: { extraDirs?: string[] }) => Promise<string | null>
}

interface SetupRuntime {
  stage: SetupStage
  pct: number
  message: string
  python: string | null
  kitVersion: string | null
  toolchainOk: boolean
  doctor: Record<string, unknown> | null
  game: GogVerifyResult | null
  running: boolean
}

function defaultUiDir(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    // packages/server/src/aesir -> repo root is ../../../.. ; ui at <root>/packages/aesir-ui
    return resolve(here, "..", "..", "..", "..", "packages", "aesir-ui")
  } catch {
    return resolve(process.cwd(), "packages", "aesir-ui")
  }
}

/**
 * Default workspace: `$AESIR_WORKSPACE`, else `<dataDir>/workspace`.
 * NEVER `process.cwd()` (polluted `C:\AesirContributor` on the live rig).
 * `dataDir` defaults to the resolved Aesir data dir
 * (%LOCALAPPDATA%\AesirContributor on Windows / ~/.local/share/... on Linux),
 * or the controller's configured data dir.
 */
export function defaultWorkspace(dataDir?: string): string {
  const envWs = process.env.AESIR_WORKSPACE?.trim()
  if (envWs) return resolve(envWs)
  const base = dataDir?.trim() ? resolve(dataDir) : resolveAesirDataDir()
  return join(base, "workspace")
}

function exeDir(): string {
  return dirname(process.execPath)
}

function appDir(): string {
  const env = process.env.AESIR_APP_DIR?.trim()
  return env ? resolve(env) : exeDir()
}

export interface DiskSetupProbe {
  kitReady: boolean
  toolchainReady: boolean
  checkerReady: boolean
  clReady: boolean
  dxsdkReady: boolean
  kitVersion: string | null
  pythonDisplay: string | null
}

/**
 * Probe an already-installed workspace so returning users see green badges
 * without redoing setup: `kit_manifest.json` + `scripts/nwn2check.py` (the
 * checker kit), AND the real compiler `cl.exe` (at the `clExePath` layout).
 * The kit alone is NOT a ready toolchain (`ensureKit` extracts the checker
 * before `setup_toolchain.py` runs), so `toolchainReady` requires `clExists`
 * (never `clExists || checkerExists`). DirectX SDK headers (`dxsdkReady`) are
 * reported informatively, since `nwn2check.py --doctor` verifies `vc8_sp1`
 * cleanly from `cl.exe` + `c2.dll` even when DirectX SDK is absent.
 */
export async function probeDiskSetup(workspace: string): Promise<DiskSetupProbe> {
  const ws = resolve(workspace)
  const isFile = async (p: string): Promise<boolean> => {
    try {
      return (await stat(p)).isFile()
    } catch {
      return false
    }
  }
  const [manifestExists, checkerExists, clExists, dxsdkExists] = await Promise.all([
    isFile(join(ws, "kit_manifest.json")),
    isFile(join(ws, "scripts", "nwn2check.py")),
    isFile(clExePath(ws)),
    dxsdkHeaderExists(ws),
  ])
  let kitVersion: string | null = null
  if (manifestExists) {
    try {
      const parsed = JSON.parse(await readFile(join(ws, "kit_manifest.json"), "utf8")) as Record<string, unknown>
      const v = parsed.kit_version ?? parsed.kitVersion
      kitVersion = typeof v === "string" && v ? v : null
    } catch {
      /* unreadable manifest: version unknown, readiness still counted */
    }
  }
  let pythonDisplay: string | null = null
  try {
    const cmd = resolvePythonCommand({ appDir: appDir(), exeDir: exeDir(), cwd: ws })
    pythonDisplay = cmd?.display ?? null
  } catch {
    pythonDisplay = null
  }
  return {
    kitReady: manifestExists && checkerExists,
    toolchainReady: clExists,
    checkerReady: checkerExists,
    clReady: clExists,
    dxsdkReady: dxsdkExists,
    kitVersion,
    pythonDisplay,
  }
}

function toGogResult(result: GogVerifyResult): GogVerificationResult {
  const verifiedFiles = (result as GogVerifyResult).verified_files ?? {}
  return {
    ok: result.ok,
    folder: result.folder,
    verified_files: verifiedFiles,
    verified_count: Object.keys(verifiedFiles).length,
    mismatched_files: result.mismatched_files ?? [],
    core_count: result.core_count ?? 0,
    is_wrong_version: result.is_wrong_version ?? false,
    message: result.message ?? "",
    locked_files: result.locked_files ?? [],
  } as GogVerificationResult
}

function mapPairingState(raw: PairingState): PairingStateInfo {
  const stateMap: Record<PairingStateKind, PairingStateInfo["state"]> = {
    idle: "idle",
    "awaiting-approval": "awaiting",
    paired: "paired",
    failed: "failed",
    expired: "failed",
  }
  const info: PairingStateInfo = {
    state: stateMap[raw.state] ?? "idle",
    gen: raw.gen,
  }
  if (raw.user_code) info.user_code = raw.user_code
  const url = raw.verification_uri_complete ?? raw.verification_url
  if (url) {
    info.verification_url = url
    info.verification_uri_complete = url
  }
  if (raw.opened !== undefined) info.opened = raw.opened
  if (raw.interval !== undefined) info.interval = raw.interval
  if (raw.expires_at !== undefined) info.expires_at = raw.expires_at
  if (raw.key_hint) info.key_hint = raw.key_hint
  if (raw.message) info.message = raw.message
  return info
}

export class AesirController {
  readonly configStore: AesirConfigStore
  pool: WorkerPoolLike
  coordClient: CoordClient | null
  readonly hub = new AesirEventHub()
  readonly version: string
  readonly workspace: string
  readonly uiDir: string
  readonly onShutdown: (() => void | Promise<void>) | undefined

  private identity: PoolIdentity | null = null
  private setup: SetupRuntime = {
    stage: "idle",
    pct: 0,
    message: "",
    python: null,
    kitVersion: null,
    toolchainOk: false,
    doctor: null,
    game: null,
    running: false,
  }
  private account: AesirStatus["account"] = null
  private lastProgress: Record<string, unknown> | null = null
  private pairingManager: PairingManager | null = null
  private opts: AesirControllerOptions
  private readonly poolFactory: HybridPoolFactory | undefined
  private poolIsInjected: boolean
  private shutdownRequested = false
  private lifecycleChain: Promise<void> = Promise.resolve()

  private runLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(fn, fn)
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  constructor(options: AesirControllerOptions = {}) {
    this.opts = options
    this.version = options.version ?? AESIR_VERSION
    this.workspace = options.workspace ?? defaultWorkspace(options.dataDir ?? options.configStore?.dir)
    this.uiDir = options.uiDir ?? defaultUiDir()
    this.onShutdown = options.onShutdown
    this.configStore = options.configStore ?? new AesirConfigStore({ dir: options.dataDir })
    this.poolFactory = options.poolFactory
    this.poolIsInjected = options.pool !== undefined
    this.pool = options.pool ?? createStubPool()
    if (options.coordClient !== undefined) {
      this.coordClient = options.coordClient
    } else {
      this.coordClient = new CoordClient({
        baseUrl: options.coordBaseUrl,
        fetchImpl: options.coordFetch,
      } as CoordClientOptions)
    }
    // Returning-user fast path: if a previous install already staged the
    // kit/toolchain in this workspace, surface green badges immediately
    // (async probe; getStatus also re-probes while idle — see below).
    void this.refreshDiskSetup().catch(() => undefined)
  }

  /**
   * Probe `<workspace>/kit_manifest.json` + cl.exe/nwn2check.py (and the
   * configured `gameDir`) on disk. When ready, flips the setup runtime to
   * `done` so the UI shows green and Start Helping is clickable without
   * redoing setup. No-op while a setup run is in flight.
   */
  async refreshDiskSetup(): Promise<DiskSetupProbe> {
    const probe = await probeDiskSetup(this.workspace)
    if (this.setup.running) return probe
    // Always hydrate a saved GoG game folder on startup even if the compiler
    // kit is still incomplete, so Step 1 shows Ready ✓ independently of Step 2.
    let gameOk = this.setup.game?.ok === true
    if (!gameOk) {
      try {
        const cfg = await this.configStore.load()
        if (cfg.gameDir) {
          const verifyFn = this.opts.verifyFn ?? ((f: string) => verifyGameFolder(f))
          const verified = await verifyFn(cfg.gameDir).catch(() => null)
          if (verified?.ok) {
            this.setup.game = verified
            gameOk = true
          }
        }
      } catch {
        /* best effort */
      }
    }
    const bothReady = probe.kitReady && probe.toolchainReady
    if (this.setup.stage === "failed") {
      if (!bothReady) {
        // Never let a status poll overwrite a failed setup with "done":
        // the kit can be extracted while the toolchain install failed.
        this.setup = { ...this.setup, toolchainOk: false }
        return probe
      }
      // A genuinely complete on-disk install (e.g. finished manually after
      // a failed run) may clear the failure.
    } else if (probe.kitReady && !probe.toolchainReady) {
      this.setup = {
        ...this.setup,
        toolchainOk: false,
        python: probe.pythonDisplay ?? this.setup.python,
        kitVersion: probe.kitVersion ?? this.setup.kitVersion,
        message:
          "Checker kit is extracted, but Visual C++ 2005 SP1 (cl.exe) is not installed yet — run Set Up Automatically.",
      }
      return probe
    }
    if (!bothReady) return probe
    const already = this.setup.stage === "done" && this.setup.toolchainOk
    this.setup = {
      ...this.setup,
      stage: "done",
      pct: 100,
      message: this.setup.message || "Compiler & checker kit ready.",
      python: probe.pythonDisplay ?? this.setup.python,
      kitVersion: probe.kitVersion ?? this.setup.kitVersion,
      toolchainOk: true,
      running: false,
    }
    if (!already) {
      this.hub.publish({ kind: "snapshot", status: this.getStatus() })
    }
    void gameOk
    return probe
  }

  get running(): boolean {
    try {
      return this.pool.getState().running === true
    } catch {
      return false
    }
  }

  /** Expected launcher credential (P0-2): explicit opt, else env, else "" (fail-closed). */
  get launcherToken(): string {
    return this.opts.launcherToken ?? process.env.AESIR_LAUNCHER_TOKEN ?? ""
  }

  /**
   * Test/host seam: set (or clear) the expected launcher credential after
   * construction. `createAesirRouter` reads it per-request, so this takes
   * effect immediately. Empty string re-arms the fail-closed branch.
   */
  setLauncherTokenForTest(token: string | undefined): void {
    this.opts = { ...this.opts, launcherToken: token }
  }

  getIdentity(): PoolIdentity | null {
    return this.identity ? { ...this.identity, agent_ids: [...this.identity.agent_ids] } : null
  }

  getSetupRuntime(): SetupRuntime {
    return { ...this.setup }
  }

  getAccount() {
    return this.account
  }

  setAccount(account: unknown): void {
    this.applyAccountStatus(account)
  }

  getPairing(): PairingStateInfo {
    if (!this.coordClient && !this.pairingManager) {
      return { state: "idle", gen: 0 }
    }
    try {
      return mapPairingState(this.ensurePairing().getState())
    } catch {
      return { state: "idle", gen: 0 }
    }
  }

  private ensurePairing(): PairingManager {
    if (this.pairingManager) return this.pairingManager
    const client = this.coordClient
    if (!client) throw new Error("Coordinator client unavailable for pairing")
    this.pairingManager = new PairingManager({
      client: client as unknown as ConstructorParameters<typeof PairingManager>[0]["client"],
      persistKey: async (key: string) => {
        await this.configStore.save({ aesirApiKey: key })
      },
      openBrowser: this.opts.openBrowser,
      sleep: this.opts.pairingSleep,
      log: (message) => this.hub.publish({ kind: "tech", message: scrub(message) }),
      onPairEvent: (event) => {
        if (event.kind === "pair_code") {
          this.hub.publish({
            kind: "pair_code",
            gen: event.gen,
            code: event.code,
            url: event.url,
            opened: event.opened,
          })
        } else {
          this.hub.publish({
            kind: "pair_done",
            gen: event.gen,
            ok: event.ok,
            ...(event.message ? { message: scrub(event.message) } : {}),
            // R3 P0-1: never the raw coordinator body — same whitelist as `account`.
            ...(event.status_data !== undefined ? { status_data: sanitizeAccountStatus(event.status_data) } : {}),
          })
          if (event.ok && isRecord(event.status_data)) this.applyAccountStatus(event.status_data)
          this.hub.publish({ kind: "snapshot", status: this.getStatus() })
        }
      },
    })
    return this.pairingManager
  }

  /**
   * R3 P0-2 / R5 P1-1: `this.account` feeds `GET /aesir/status` and every
   * `snapshot`, so it is derived strictly through the whitelist — raw
   * coordinator `claims` (or any other field) never reach the browser.
   */
  private applyAccountStatus(raw: unknown): void {
    this.account = sanitizeAccountStatus(raw)
  }

  getStatus(): AesirStatus {
    const livePool = this.pool.getState()
    // F-04: when no pool is running its caps are meaningless — seed them
    // from the persisted config so `pool.caps` (and the UI inputs fed from
    // it) reflect the user's saved values, not factory defaults. While
    // running, the pool's own caps (built from the start request) win.
    const pool: WorkerPoolState = livePool.running
      ? livePool
      : {
          ...livePool,
          caps: (() => {
            const cfg = this.configStore.getRedactedConfig()
            return {
              max_api_calls_session: cfg.maxApiCalls,
              max_matches_session: cfg.maxMatches,
            }
          })(),
        }
    const setup = this.setup
    const stage: AesirStatus["setup"]["stage"] = setup.running
      ? "running"
      : setup.stage === "done"
        ? "done"
        : setup.stage === "failed"
          ? "failed"
          : "idle"
    let pairing: PairingStateInfo
    try {
      pairing = this.getPairing()
    } catch {
      pairing = { state: "idle", gen: 0 }
    }
    // Include the persisted-kit/toolchain flags alongside the UI stage.
    return {
      setup: {
        stage,
        pct: setup.pct,
        message: setup.message,
        python: setup.python,
        kit_version: setup.kitVersion,
        toolchain_ok: setup.toolchainOk,
        doctor: sanitizeDoctor(setup.doctor) as AesirStatus["setup"]["doctor"],
        game: setup.game ? toGogResult(setup.game) : null,
      },
      pairing: {
        state: pairing.state as AesirStatus["pairing"]["state"],
        ...(pairing.user_code ? { user_code: pairing.user_code } : {}),
        ...(pairing.verification_url ? { verification_url: pairing.verification_url } : {}),
        ...(pairing.key_hint ? { key_hint: pairing.key_hint } : {}),
      },
      account: this.account,
      pool,
      identity: this.getIdentity(),
    } as AesirStatus
  }

  // -- config --------------------------------------------------------------

  async getConfigView(): Promise<Record<string, unknown>> {
    const cfg = await this.configStore.load()
    const redacted = this.configStore.getRedactedConfig(cfg)
    const providers: Record<string, Record<string, unknown>> = {}
    for (const preset of AESIR_PROVIDERS) {
      const keyInfo = redacted.apiKeyByProvider[preset.id]
      providers[preset.id] = {
        has_api_key: Boolean(keyInfo?.hasKey),
        configured: Boolean(keyInfo?.hasKey),
        hasKey: Boolean(keyInfo?.hasKey),
        hint: keyInfo?.hint ?? null,
        key_hint: keyInfo?.hint ?? null,
        model: cfg.modelByProvider[preset.id] ?? preset.defaultModel ?? null,
        base_url: preset.id === "custom" && cfg.customBaseUrl ? cfg.customBaseUrl : preset.baseURL || null,
      }
    }
    // Remembered custom-provider entries not in the curated list.
    for (const [id, keyInfo] of Object.entries(redacted.apiKeyByProvider)) {
      if (!providers[id]) {
        providers[id] = {
          has_api_key: true,
          configured: true,
          hasKey: true,
          hint: keyInfo.hint ?? null,
          key_hint: keyInfo.hint ?? null,
          model: cfg.modelByProvider[id] ?? null,
          base_url: id === "custom" ? cfg.customBaseUrl || null : null,
        }
      }
    }
    const selected: SelectedModel = {
      provider_id: cfg.providerId,
      model_id: cfg.model,
      variant: null,
    }
    return {
      directory: this.configStore.dir,
      default_model: selected,
      provider_id: cfg.providerId,
      model_id: cfg.model,
      variant: null,
      selected,
      providers,
      workers: cfg.workerCount,
      max_api_calls_session: cfg.maxApiCalls,
      max_matches_session: cfg.maxMatches,
      game_dir: cfg.gameDir || null,
      // Flat redacted fields (config.ts shape) for convenience.
      gameDir: cfg.gameDir,
      githubHandle: cfg.githubHandle,
      providerId: cfg.providerId,
      model: cfg.model,
      modelByProvider: { ...cfg.modelByProvider },
      customBaseUrl: cfg.customBaseUrl,
      reasoningEffort: cfg.reasoningEffort ?? "",
      reasoning_effort: cfg.reasoningEffort || null,
      instanceId: cfg.instanceId ?? "",
      instance_id: cfg.instanceId || null,
      maxWorkers: resolveAesirMaxWorkers(),
      max_workers: resolveAesirMaxWorkers(),
      maxApiCalls: cfg.maxApiCalls,
      maxMatches: cfg.maxMatches,
      workerCount: cfg.workerCount,
      hasKey: redacted.hasKey,
      apiKeyHint: redacted.apiKeyHint,
      has_api_key: redacted.hasKey,
      activeKeyCount: redacted.activeKeyCount,
      active_key_count: redacted.activeKeyCount,
      hasAesirApiKey: redacted.hasAesirApiKey,
      has_aesir_key: redacted.hasAesirApiKey,
      aesirApiKeyHint: redacted.aesirApiKeyHint,
      aesir_key_hint: redacted.aesirApiKeyHint,
      apiKeyByProvider: Object.fromEntries(
        Object.entries(redacted.apiKeyByProvider).map(([k, v]) => [
          k,
          {
            hasKey: v.hasKey,
            has_api_key: v.hasKey,
            configured: v.hasKey,
            hint: v.hint,
            key_hint: v.hint,
            ...(v.keyCount !== undefined ? { keyCount: v.keyCount, key_count: v.keyCount, hints: v.hints } : {}),
          },
        ]),
      ),
      apiKeys: Object.fromEntries(
        Object.entries(redacted.apiKeys).map(([k, v]) => [
          k,
          {
            hasKey: v.hasKey,
            has_api_key: v.hasKey,
            configured: v.hasKey,
            hint: v.hint,
            key_hint: v.hint,
            ...(v.keyCount !== undefined ? { keyCount: v.keyCount, key_count: v.keyCount, hints: v.hints } : {}),
          },
        ]),
      ),
    }
  }

  async saveConfig(body: Record<string, unknown>): Promise<AesirConfig> {
    const current = await this.configStore.load()
    const patch: Partial<AesirConfig> = {}

    // -- Selection: default_model {provider_id, model_id, variant} --
    const defaultModel = asRecord(body.default_model)
    const providerString = typeof body.provider === "string" ? str(body.provider) : undefined
    const selProvider =
      str(defaultModel.provider_id) ?? str(body.provider_id) ?? str(body.providerId) ?? providerString
    const selModel = str(defaultModel.model_id) ?? str(body.model_id) ?? str(body.modelId) ?? str(body.model)

    // -- Inline provider definition (custom base URL / free-text model) --
    const providerBlock = asRecord(body.provider)
    const blockId = str(providerBlock.id) ?? selProvider
    const blockBaseUrl =
      str(providerBlock.base_url) ??
      str(providerBlock.baseURL) ??
      str(providerBlock.customBaseUrl) ??
      str(body.customBaseUrl) ??
      str(body.customBaseURL) ??
      str(body.custom_base_url) ??
      str(body.base_url) ??
      str(body.baseURL)
    const blockModels = isRecord(providerBlock.models) ? providerBlock.models : null
    let blockModel: string | undefined
    if (blockModels) {
      const firstKey = Object.keys(blockModels)[0]
      blockModel = firstKey ? str((blockModels[firstKey] as Record<string, unknown>)?.model_id) ?? firstKey : undefined
    }

    const effectiveProviderId = selProvider ?? blockId
    const effectiveModel = selModel ?? blockModel

    if (effectiveProviderId) {
      const preset = getAesirProvider(effectiveProviderId)
      const resolvedId = preset?.id ?? effectiveProviderId
      const model =
        effectiveModel ?? current.modelByProvider[resolvedId] ?? preset?.defaultModel ?? current.model
      patch.providerId = resolvedId
      patch.model = model
      patch.modelByProvider = { [resolvedId]: model }
      if (blockBaseUrl) patch.customBaseUrl = blockBaseUrl
    } else if (blockBaseUrl) {
      patch.customBaseUrl = blockBaseUrl
    }

    // -- Game folder & coordinator key (write-only) --
    const gameDir = str(body.game_dir) ?? str(body.gameDir)
    if (gameDir !== undefined) patch.gameDir = gameDir
    const aesirApiKey = str(body.aesirApiKey) ?? str(body.aesir_api_key)
    if (aesirApiKey !== undefined) patch.aesirApiKey = aesirApiKey

    // -- Optional reasoningEffort & multi-instance discriminator --
    if (body.reasoningEffort !== undefined || body.reasoning_effort !== undefined) {
      const rawEffort = body.reasoningEffort ?? body.reasoning_effort
      patch.reasoningEffort = typeof rawEffort === "string" ? rawEffort.trim().toLowerCase() : ""
    }
    const rawInstanceId =
      body.instanceId ??
      body.instance_id ??
      body.machineId ??
      body.machine_id ??
      body.agentIdPrefix ??
      body.agent_id_prefix
    if (rawInstanceId !== undefined) {
      patch.instanceId = typeof rawInstanceId === "string" ? rawInstanceId.trim() : ""
    }

    // -- Caps / workers (0 or null = unlimited for 24/7 headless operation) --
    const maxWorkers = resolveAesirMaxWorkers()
    if (body.workers !== undefined) patch.workerCount = intInRange(body.workers, 1, maxWorkers, current.workerCount)
    if (body.workerCount !== undefined) patch.workerCount = intInRange(body.workerCount, 1, maxWorkers, current.workerCount)
    // Alias resolution by presence (not nullish) so an explicit snake_case
    // null means unlimited instead of falling through to camelCase.
    // Snake_case wins over camelCase here, matching startWorker.
    if (Object.hasOwn(body, 'max_api_calls_session') || Object.hasOwn(body, 'maxApiCalls'))
      patch.maxApiCalls = parseSessionCap(pickPresent(body, 'max_api_calls_session', 'maxApiCalls'), current.maxApiCalls)
    if (Object.hasOwn(body, 'max_matches_session') || Object.hasOwn(body, 'maxMatches'))
      patch.maxMatches = parseSessionCap(pickPresent(body, 'max_matches_session', 'maxMatches'), current.maxMatches)
    // unlimited:true applied last, so it wins consistently with startWorker.
    if (body.unlimited === true) {
      patch.maxApiCalls = 0
      patch.maxMatches = 0
    }

    if (Object.keys(patch).length > 0) await this.configStore.save(patch)

    // -- API key(s) (write-only): stored per provider, never echoed --
    const keyTargetProvider = effectiveProviderId ?? current.providerId
    const multiKeysRaw = body.apiKeys ?? body.api_keys
    const multiKeys = multiKeysRaw !== undefined ? normalizeApiKeyList(multiKeysRaw) : []
    const apiKey = str(body.api_key) ?? str(body.apiKey)
    let savedProviderKeys = false
    if (multiKeys.length > 0 && keyTargetProvider) {
      const preset = getAesirProvider(keyTargetProvider)
      const combined = apiKey && !multiKeys.includes(apiKey) ? [apiKey, ...multiKeys] : multiKeys
      await this.configStore.setApiKeysForProvider(preset?.id ?? keyTargetProvider, combined)
      savedProviderKeys = true
    } else if (apiKey && keyTargetProvider) {
      const preset = getAesirProvider(keyTargetProvider)
      await this.configStore.setApiKeyForProvider(preset?.id ?? keyTargetProvider, apiKey)
      savedProviderKeys = true
    }

    // Bug #1: when a live server is wired, ALSO push the saved key(s) into the
    // running server's credential store immediately (the file-only
    // auth.json write is ignored by the v2.5.1 runtime). Best-effort: a
    // sync failure must never break the config save itself.
    if (savedProviderKeys && this.opts.opencodeBaseUrl) {
      try {
        await this.syncLiveCredential()
      } catch (err) {
        this.hub.publish({
          kind: "error",
          message: `Live credential sync to OpenCode failed: ${scrub(errorMessageOf(err))}`,
        })
      }
    }

    return this.configStore.load(true)
  }

  /**
   * Bug #1 live sync: push the ACTIVE provider's saved key into the running
   * server via `POST /api/credential` (`Basic opencode:<opencodePassword>`).
   * The provider definition half (`opencode.json` file write) is done by
   * `syncLiveProviderConfig` / `syncToOpenCodeAuth`.
   */
  private async buildSyncConfig(overrideBaseUrl?: string, explicitOverride = false) {
    const loaded = await this.configStore.load()
    if (!explicitOverride) return loaded
    return { ...loaded, customBaseUrl: overrideBaseUrl ?? "" }
  }

  private async syncLiveCredential(customBaseUrl?: string, explicitOverride = false) {
    if (!this.opts.opencodeBaseUrl) return undefined
    const effective = await this.buildSyncConfig(customBaseUrl, explicitOverride)
    return this.configStore.syncToLiveCredential(effective, {
      baseUrl: this.opts.opencodeBaseUrl,
      password: this.opts.opencodePassword,
    })
  }

  /** Provider-definition half of the live sync: file write the watched config picks up. */
  private async syncLiveProviderConfig(customBaseUrl?: string, explicitOverride = false) {
    const effective = await this.buildSyncConfig(customBaseUrl, explicitOverride)
    return this.configStore.syncToOpenCodeAuth(effective, { configDir: this.opts.openCodeConfigDir })
  }

  // -- providers -----------------------------------------------------------

  /** Effective catalog base URL for the Tier-1 remote fetch. */
  private catalogBaseUrl(): string | undefined {
    return this.opts.catalogBaseUrl ?? this.opts.coordBaseUrl ?? this.coordClient?.baseUrl
  }

  /**
   * Tier 1 catalog (cached per controller): validated remote
   * `aesir-providers.json` merged over the bundled registry, falling back
   * silently to cache/bundled on any failure. `forceRefresh` bypasses the
   * 1-hour on-disk cache. Never throws.
   */
  async loadProviderCatalog(forceRefresh = false): Promise<AesirProviderPreset[]> {
    if (this.opts.disableRemoteCatalog) return [...AESIR_PROVIDERS]
    try {
      const result = await loadProvidersCatalog({
        dataDir: this.configStore.dir,
        coordinatorBaseUrl: this.catalogBaseUrl(),
        fetchImpl: this.opts.catalogFetch ?? this.opts.providerFetch ?? this.opts.coordFetch,
        forceRefresh,
      })
      return result.providers
    } catch {
      return [...AESIR_PROVIDERS]
    }
  }

  /** Catalog preset lookup (remote-merged), falling back to the bundled registry. */
  private async catalogPreset(providerId: string): Promise<AesirProviderPreset | undefined> {
    const catalog = await this.loadProviderCatalog()
    const key = providerId.trim().toLowerCase()
    return catalog.find((p) => p.id === key) ?? getAesirProvider(providerId)
  }

  /**
   * Tier 2 — live `/models` discovery for one provider. Uses the supplied
   * (ephemeral) key or the saved key for that provider; the key itself is
   * NEVER returned. Falls back to the remote ("remote") / bundled
   * ("bundled") model list when the live endpoint has no key or fails, so
   * the UI always has something to show.
   */
  async fetchProviderModels(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cfg = await this.configStore.load()
    const requested = str(body.provider_id) ?? str(body.providerId) ?? str(body.provider) ?? cfg.providerId
    if (!requested) {
      return {
        ok: false,
        provider_id: "",
        models: [],
        source: "bundled",
        count: 0,
        error_code: "missing_provider",
        message: "Choose an AI provider first.",
      }
    }
    const preset = await this.catalogPreset(requested)
    const resolvedId = preset?.id ?? requested
    const bundled = getAesirProvider(resolvedId) ?? preset
    const baseUrl = bundled?.customBaseUrlEditable
      ? (str(body.base_url) ?? str(body.baseURL) ?? str(body.baseUrl) ?? (cfg.customBaseUrl || undefined))
      : undefined
    const ephemeralKey = str(body.api_key) ?? str(body.apiKey)
    const storedKey = cfg.apiKeyByProvider[resolvedId]
    const refreshCatalog = body.refresh_catalog === true || body.refreshCatalog === true
    const catalog = await this.loadProviderCatalog(refreshCatalog)
    const catalogPreset = catalog.find((p) => p.id === resolvedId) ?? bundled

    const selection: ProviderSelection = {
      providerId: resolvedId,
      ...(bundled?.defaultModel ? { model: bundled.defaultModel } : {}),
      ...(baseUrl ? { base_url: baseUrl } : {}),
    }
    const live = await fetchLiveProviderModels(selection, ephemeralKey ?? storedKey, {
      fetchImpl: this.opts.providerFetch,
      timeoutMs: 15_000,
    })
    if (live.ok) {
      return {
        ok: true,
        provider_id: live.providerId,
        models: live.models,
        source: "live",
        count: live.models.length,
        ...(live.status !== undefined ? { status: live.status } : {}),
        message: scrub(live.message),
      }
    }
    // Fallbacks (never leak the key; the live error is scrubbed upstream).
    const remoteModels = catalogPreset?.models ?? []
    if (remoteModels.length > 0 && catalogPreset && bundled && catalogPreset !== bundled) {
      return {
        ok: false,
        provider_id: resolvedId,
        models: [...remoteModels],
        source: "remote",
        count: remoteModels.length,
        error_code: live.errorCode ?? "live_unavailable",
        message: scrub(live.message),
      }
    }
    const bundledModels = bundled?.models ?? []
    return {
      ok: false,
      provider_id: resolvedId,
      models: [...bundledModels],
      source: "bundled",
      count: bundledModels.length,
      error_code: live.errorCode ?? "live_unavailable",
      message: scrub(live.message),
    }
  }

  async listProviders(): Promise<{ providers: ProviderPreset[]; selected: SelectedModel }> {
    const cfg = await this.configStore.load()
    const selected: SelectedModel = { provider_id: cfg.providerId, model_id: cfg.model, variant: null }
    const catalog = await this.loadProviderCatalog()
    const providers: ProviderPreset[] = catalog.map((preset) => {
      const hasKey = Boolean(cfg.apiKeyByProvider[preset.id])
      const remembered = cfg.modelByProvider[preset.id]
      const models = preset.models.map((id) => ({
        id,
        name: preset.modelNames[id] ?? id,
        ...(remembered && remembered === id ? {} : {}),
      }))
      // Ensure the remembered model is offered even if it is not curated.
      if (remembered && !models.some((m) => m.id === remembered)) {
        models.unshift({ id: remembered, name: remembered })
      }
      const baseUrl = preset.id === "custom" && cfg.customBaseUrl ? cfg.customBaseUrl : preset.baseURL
      const row: ProviderPreset = {
        id: preset.id,
        provider_id: preset.id,
        name: preset.name,
        company: preset.company,
        canonical_provider_id: preset.canonicalProviderId ?? undefined,
        protocol: preset.protocol,
        package: preset.package,
        base_url: baseUrl || undefined,
        env_vars: [...preset.envVars],
        auth: { type: preset.authKind, header: preset.authHeader },
        default_model: remembered ?? preset.defaultModel ?? null,
        models,
        connected: hasKey,
        has_api_key: hasKey,
        promotion: null,
        restrictions: [],
        spend_cap: preset.spendCap ?? undefined,
        custom: {
          base_url_editable: preset.customBaseUrlEditable,
          model_input: preset.freeTextModel,
        },
        persisted: hasKey,
      }
      return row
    })
    return { providers, selected }
  }

  async testProvider(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cfg = await this.configStore.load()
    const providerId = str(body.provider_id) ?? str(body.providerId) ?? cfg.providerId
    if (!providerId) {
      return {
        ok: false,
        status: null,
        latency_ms: 0,
        latencyMs: 0,
        models_seen: null,
        probe_used: "models",
        probeUsed: "models",
        provider_id: "",
        model_id: null,
        base_url: "",
        message: "Choose an AI provider first.",
        error_code: "missing_provider",
        errorCode: "missing_provider",
      }
    }
    const preset = await this.catalogPreset(providerId)
    const resolvedId = preset?.id ?? providerId
    const bundledPreset = getAesirProvider(resolvedId) ?? preset
    const modelId =
      str(body.model_id) ??
      str(body.modelId) ??
      str(body.model) ??
      cfg.modelByProvider[resolvedId] ??
      bundledPreset?.defaultModel ??
      preset?.defaultModel ??
      undefined
    const baseUrl = bundledPreset?.customBaseUrlEditable
      ? (str(body.base_url) ?? str(body.baseURL) ?? (cfg.customBaseUrl || undefined))
      : undefined
    const ephemeralKey = str(body.api_key) ?? str(body.apiKey)
    const storedKey = cfg.apiKeyByProvider[resolvedId]
    const selection: ProviderSelection = {
      providerId: resolvedId,
      ...(modelId ? { model: modelId } : {}),
      ...(baseUrl ? { base_url: baseUrl } : {}),
    }
    const probe: "models" | "chat" = str(body.probe) === "chat" ? "chat" : "models"
    const result = await testProviderConnection(selection, ephemeralKey ?? storedKey, {
      fetch: this.opts.providerFetch,
      probe,
      timeoutMs: 30_000,
    })
    const out: Record<string, unknown> = {
      ok: result.ok,
      status: result.status ?? null,
      latency_ms: result.latencyMs,
      latencyMs: result.latencyMs,
      models_seen: result.modelsSeen ?? null,
      probe_used: result.probeUsed ?? probe,
      probeUsed: result.probeUsed ?? probe,
      provider_id: result.providerId,
      model_id: result.model,
      base_url: result.baseURL,
      message: scrub(result.message),
    }
    // Tier 2: when the /models probe succeeds, hand the discovered ids to
    // the UI so its dropdown updates immediately (ids only — no secrets).
    if (result.ok && result.models && result.models.length > 0) {
      out.models = [...result.models]
      out.model_count = result.models.length
    }
    if (result.errorCode) {
      out.error_code = result.errorCode
      out.errorCode = result.errorCode
    }
    return out
  }

  // -- GoG detect / verify ---------------------------------------------------

  async detectGog(extraDirs?: string[]): Promise<{ candidates: string[]; found: GogVerifyResult | null }> {
    const detectFn = this.opts.detectFn ?? ((o) => detectGogFolders({ extraDirs: o.extraDirs, cwd: this.workspace }))
    const candidates = await detectFn({ extraDirs })
    let found: GogVerifyResult | null = null
    const verifyFn = this.opts.verifyFn ?? ((folder: string) => verifyGameFolder(folder))
    // autoDetectFn short-circuit (tests may inject a single verified folder).
    if (this.opts.autoDetectFn) {
      const folder = await this.opts.autoDetectFn({ extraDirs })
      if (folder) found = await verifyFn(folder)
      if (!found?.ok && candidates.length > 0) {
        for (const dir of candidates) {
          const r = await verifyFn(dir)
          if (r.ok) {
            found = r
            break
          }
        }
      }
    } else {
      for (const dir of candidates) {
        const r = await verifyFn(dir)
        if (r.ok) {
          found = r
          break
        }
      }
      if (!found) {
        const auto = await autoDetectGameFolder({ extraDirs, cwd: this.workspace }).catch(() => null)
        if (auto) found = await verifyFn(auto)
      }
    }
    if (found?.ok) {
      this.setup.game = found
      const cfg = await this.configStore.load()
      if (cfg.gameDir !== found.folder) await this.configStore.save({ gameDir: found.folder })
    }
    return { candidates, found }
  }

  async verifyGame(folder: string): Promise<GogVerifyResult> {
    const verifyFn = this.opts.verifyFn ?? ((f: string) => verifyGameFolder(f))
    const result = await verifyFn(folder)
    this.setup.game = result
    if (result.ok) {
      const cfg = await this.configStore.load()
      if (cfg.gameDir !== result.folder) await this.configStore.save({ gameDir: result.folder })
    }
    return result
  }

  // -- setup -----------------------------------------------------------------

  getSetupStatus(): { stage: string; pct: number; message: string; ok: boolean; running: boolean; setup: SetupRuntime; toolchain_ok: boolean; python: string | null; kit_version: string | null; doctor: Record<string, unknown> | null; game: unknown } {
    // Kick a disk probe for returning users (fire-and-forget; the constructor
    // already probed once, this covers hosts that mutate the workspace).
    void this.refreshDiskSetup().catch(() => undefined)
    const s = this.setup
    return {
      stage: s.stage,
      pct: s.pct,
      message: s.message,
      ok: s.stage === "done" && s.toolchainOk,
      running: s.running,
      setup: { ...s },
      python: s.python,
      kit_version: s.kitVersion,
      toolchain_ok: s.toolchainOk,
      doctor: s.doctor,
      game: s.game ? toGogResult(s.game) : null,
      // Lightweight download state for fast status polls; full (cached)
      // hash checks live on GET /aesir/setup/downloads.
      downloads_dir: join(this.workspace, ".tools", "downloads"),
      cl_ready: existsSync(clExePath(this.workspace)),
      dxsdk_ready:
        existsSync(join(this.workspace, ".tools", "dxsdk_apr2006", "sdk", "Include", "d3dx9.h")) ||
        existsSync(join(this.workspace, ".tools", "dxsdk_apr2006", "sdk", "Include", "d3d9.h")),
    } as unknown as { stage: string; pct: number; message: string; ok: boolean; running: boolean; setup: SetupRuntime; toolchain_ok: boolean; python: string | null; kit_version: string | null; doctor: Record<string, unknown> | null; game: unknown }
  }

  async runSetup(gameDirInput?: string): Promise<{ started: boolean; already_running?: boolean }> {
    if (this.running) {
      throw new HttpProblem(
        409,
        "pool_running",
        "Stop helpers before running setup so kit files are not replaced under active workers.",
      )
    }
    if (this.setup.running) return { started: false, already_running: true }
    const cfg = await this.configStore.load()
    const gameDir = gameDirInput ?? (cfg.gameDir || undefined)
    this.setup = {
      ...this.setup,
      stage: "resolving-python",
      pct: 0,
      message: "Preparing one-click setup…",
      running: true,
      toolchainOk: false,
      doctor: null,
    }
    this.hub.publish({ kind: "setup_progress", pct: 0, message: "Preparing one-click setup…" })
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
    void this.executeSetup(gameDir)
    return { started: true }
  }

  private async executeSetup(gameDir?: string): Promise<void> {
    const onProgress = (info: ProgressInfo) => {
      const pct = Math.max(0, Math.min(100, info.percent))
      const stageMap: Record<string, SetupStage> = {
        "fetching-manifest": "resolving-python",
        "downloading-kit": "downloading-kit",
        "verifying-kit": "downloading-kit",
        "extracting-kit": "downloading-kit",
        "up-to-date": "downloading-kit",
        "installing-toolchain": "installing-toolchain",
        doctor: "doctor",
        done: "doctor",
      }
      const stage = stageMap[info.stage] ?? (info.stage as SetupStage) ?? "resolving-python"
      this.setup = { ...this.setup, stage, pct, message: scrub(info.message) }
      this.hub.publish({ kind: "setup_progress", pct, message: scrub(info.message) })
    }
    try {
      if (this.opts.runSetupFn) {
        await this.opts.runSetupFn(gameDir, onProgress)
        // Even with an injected setup runner, stage verified binaries when
        // the user supplied a valid game folder.
        if (gameDir) {
          await this.stageVerifiedIntoWorkspace(gameDir, onProgress).catch(() => undefined)
        }
      } else {
        const python = resolvePythonCommand({
          cwd: this.workspace,
          appDir: appDir(),
          exeDir: exeDir(),
        })
        if (!python) throw new Error("Python 3.10+ was not found on this computer. Install Python and try again.")
        this.setup.python = python.display
        onProgress({ percent: 5, stage: "resolving-python", message: `Using Python: ${python.display}` })
        // If a valid game folder was chosen, stage its verified binaries
        // into <workspace>/game_data/bin BEFORE the doctor runs against it.
        if (gameDir) {
          await this.stageVerifiedIntoWorkspace(gameDir, onProgress)
        }
        const manifest = await ensureKit(this.workspace, {
          onProgress,
          client: this.coordClient ?? undefined,
        })
        this.setup.kitVersion = manifest.kit_version ?? null
        onProgress({ percent: 35, stage: "downloading-kit", message: `Kit ${manifest.kit_version} ready` })
        const doctor = await ensureToolchain(this.workspace, python, {
          onProgress,
          gameDir: gameDir ?? join(this.workspace, "game_data", "bin"),
        })
        this.setup.doctor = doctor
        // Never mark ready on a failed/empty doctor verdict.
        const doctorReady =
          doctor?.ok === true &&
          (Array.isArray(doctor.verified_toolchains) ? doctor.verified_toolchains.length > 0 : true)
        if (!doctorReady) {
          const problems = Array.isArray(doctor?.problems)
            ? (doctor.problems as unknown[]).map((p) => String(p)).join("; ")
            : "doctor did not verify the toolchain"
          throw new Error(`Toolchain not ready: ${problems}`)
        }
        this.setup.toolchainOk = true
        // Re-stage after toolchain install as well (idempotent; covers the
        // case where ensureToolchain expected game_data/bin to exist).
        if (gameDir) {
          await this.stageVerifiedIntoWorkspace(gameDir, onProgress).catch(() => undefined)
        }
      }
      if (this.opts.runSetupFn) {
        // Injected runner (tests): completing without throwing = ready.
        this.setup.toolchainOk = true
      }
      this.setup = { ...this.setup, stage: "done", pct: 100, running: false, toolchainOk: true, message: "Compiler & checker kit ready." }
      this.hub.publish({ kind: "setup_done", ok: true, stage: "done", message: "Compiler & checker kit ready." })
    } catch (err) {
      const message = scrub(errorMessageOf(err))
      this.setup = { ...this.setup, stage: "failed", running: false, toolchainOk: false, message }
      this.hub.publish({ kind: "setup_done", ok: false, stage: "failed", message })
      this.hub.publish({ kind: "error", message: `Setup failed: ${message}` })
    }
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
  }

  /**
   * Verify `gameDir` and stage its verified binaries into
   * `<workspace>/game_data/bin` (hardlink-first via `stageGameBinaries`).
   * Best-effort when the folder cannot be verified: records the result and
   * returns the staged count (0 when nothing was staged).
   */
  async stageVerifiedIntoWorkspace(gameDir: string, onProgress?: (info: ProgressInfo) => void): Promise<number> {
    const verifyFn = this.opts.verifyFn ?? ((f: string) => verifyGameFolder(f))
    const verified = await verifyFn(gameDir)
    this.setup.game = verified
    if (!verified.ok) return 0
    const destBin = join(this.workspace, "game_data", "bin")
    await mkdir(destBin, { recursive: true })
    const staged = await stageGameBinaries(verified, destBin)
    onProgress?.({
      percent: 30,
      stage: "staging-binaries",
      message: `Staged ${staged} verified game binar${staged === 1 ? "y" : "ies"} into game_data/bin`,
    })
    return staged
  }

  // -- pairing ---------------------------------------------------------------

  async startPairing(): Promise<Record<string, unknown>> {
    const manager = this.ensurePairing()
    const started = await manager.start()
    const state = manager.getState()
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
    const url = started.verification_uri_complete ?? state.verification_url ?? state.verification_uri_complete ?? ""
    return {
      user_code: started.user_code,
      code: started.user_code,
      verification_url: url,
      verification_uri_complete: url,
      verification_uri: started.verification_uri,
      url,
      opened: started.opened,
      expires_in: started.expires_in,
      interval: started.interval,
      state: state.state,
    }
  }

  getPairStatus(): PairingStateInfo {
    return this.getPairing()
  }

  cancelPairing(): void {
    try {
      this.ensurePairing().cancel()
    } catch {
      /* pairing manager may not exist yet */
    }
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
  }

  async saveManualKey(apiKey: string): Promise<Record<string, unknown>> {
    const trimmed = apiKey.trim()
    if (!trimmed) throw new Error("Paste your Aesir key first (ak_…).")
    await this.configStore.save({ aesirApiKey: trimmed })
    let account: Record<string, unknown> | null = null
    if (this.coordClient) {
      try {
        const status = await this.coordClient.withKey(trimmed).status()
        account = status as unknown as Record<string, unknown>
        this.applyAccountStatus(account)
        this.hub.publish({ kind: "account", message: "Community account connected", status_data: account })
      } catch {
        /* key is saved; account refresh is best-effort */
      }
    }
    const hint = trimmed.length > 4 ? `ak_…${trimmed.slice(-4)}` : "ak_…"
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
    return {
      ok: true,
      pairing: { state: "paired", key_hint: hint },
      // SECRET-04: whitelisted account only — never the raw coordinator object.
      account: account ? sanitizeAccountStatus(account) : null,
      key_hint: hint,
    }
  }

  // -- worker pool -----------------------------------------------------------

  /**
   * Build a fresh REAL hybrid pool for this start: coordinator client
   * re-keyed with the user's saved Aesir key, selected provider/model/key
   * synced into OpenCode's runtime config/auth, and `OpenCodeSessionDriver`
   * bound to this same server (see `router.ts`). Never a stub.
   */
  private async buildRealPool(args: {
    providerId: string
    modelId: string
    baseUrl?: string
    gameDir?: string
  }): Promise<WorkerPoolLike> {
    const cfg = await this.configStore.load()
    const apiKey = cfg.aesirApiKey
    const baseClient = this.coordClient ?? new CoordClient({
      baseUrl: this.opts.coordBaseUrl,
      fetchImpl: this.opts.coordFetch,
    } as CoordClientOptions)
    if (!this.coordClient) this.coordClient = baseClient
    const coordClient =
      apiKey && typeof (baseClient as CoordClient).withKey === "function"
        ? baseClient.withKey(apiKey)
        : baseClient
    const factory = this.poolFactory ?? createHybridPool
    const poolOptions: Partial<AesirHybridPoolOptions> = {
      ...(this.opts.hybridPoolOptions ?? {}),
      ...(this.opts.opencodeBaseUrl ? { opencodeBaseUrl: this.opts.opencodeBaseUrl } : {}),
      ...(this.opts.opencodePassword ? { opencodePassword: this.opts.opencodePassword } : {}),
      ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
    }
    return factory({
      coordClient,
      workspace: this.workspace,
      providerId: args.providerId,
      modelId: args.modelId,
      aesirApiKey: apiKey,
      gameDir: args.gameDir,
      onEvent: (event) => {
        if (event.kind === "snapshot") {
          this.hub.publish({ kind: "snapshot", status: this.getStatus() })
          return
        }
        if (event.kind === "account") {
          if (isRecord(event.status_data)) this.applyAccountStatus(event.status_data)
          this.hub.publish({ kind: "account", message: scrub(event.message ?? "account status"), status_data: event.status_data })
          return
        }
        if (event.kind === "kit_updated" as string) {
          const kv = (event as unknown as Record<string, unknown>).kit_version
          if (typeof kv === "string" && kv) this.setup = { ...this.setup, kitVersion: kv }
          this.hub.publish({ kind: "info", message: scrub(typeof (event as { message?: unknown }).message === "string" ? (event as { message: string }).message : `Updated contributor kit to ${String(kv ?? "latest")}.`) })
          this.hub.publish({ kind: "snapshot", status: this.getStatus() })
          return
        }
        const worker = typeof (event as { worker?: unknown }).worker === "number"
          ? ((event as { worker?: number }).worker as number)
          : undefined
        const message = scrub(typeof (event as { message?: unknown }).message === "string" ? (event as { message: string }).message : "")
        const isFatal = (event as unknown as Record<string, unknown>).fatal === true
        switch (event.kind) {
          case "info":
          case "tech":
            this.hub.publish({ kind: event.kind, message, ...(worker !== undefined ? { worker } : {}) })
            break
          case "error":
            this.hub.publish({
              kind: "error",
              message,
              ...(worker !== undefined ? { worker } : {}),
              ...(isFatal ? { fatal: true } : {}),
            } as AesirEventInput)
            break
          case "progress": {
            const ev = event as unknown as Record<string, unknown>
            const num = (k: string) => (typeof ev[k] === "number" ? (ev[k] as number) : undefined)
            const strEv = (k: string) => { const v = ev[k]; return typeof v === "string" && v ? scrub(v) : undefined }
            this.hub.publish({
              kind: "progress",
              message,
              ...(worker !== undefined ? { worker } : {}),
              ...(num("attempt") !== undefined ? { attempt: num("attempt") } : {}),
              ...((num("api_calls") ?? num("apiCalls")) !== undefined ? { api_calls: num("api_calls") ?? num("apiCalls"), apiCalls: num("api_calls") ?? num("apiCalls") } : {}),
              ...(num("attempts") !== undefined ? { attempts: num("attempts") } : {}),
              ...(strEv("phase") ? { phase: strEv("phase") } : {}),
              ...(strEv("binary") ? { binary: strEv("binary") } : {}),
              ...(strEv("unit") ? { unit: strEv("unit") } : {}),
              ...(num("unit_size") !== undefined ? { unit_size: num("unit_size") } : {}),
              ...(strEv("current_action") ? { current_action: strEv("current_action") } : {}),
              ...(num("steps") !== undefined ? { steps: num("steps") } : {}),
              ...(num("checks") !== undefined ? { checks: num("checks") } : {}),
              ...(num("best_pct") !== undefined ? { best_pct: num("best_pct") } : {}),
              ...(num("matches") !== undefined ? { matches: num("matches") } : {}),
              ...(num("bytes_matched") !== undefined ? { bytes_matched: num("bytes_matched") } : {}),
              ...(num("assists") !== undefined ? { assists: num("assists") } : {}),
              ...(num("tokens_input") !== undefined ? { tokens_input: num("tokens_input") } : {}),
              ...(num("tokens_output") !== undefined ? { tokens_output: num("tokens_output") } : {}),
              ...(num("tokens_reasoning") !== undefined ? { tokens_reasoning: num("tokens_reasoning") } : {}),
              ...(num("total_tokens") !== undefined ? { total_tokens: num("total_tokens") } : {}),
              ...(num("tokens_per_sec") !== undefined ? { tokens_per_sec: num("tokens_per_sec") } : {}),
              ...(isRecord(ev.latest_quip) ? { latest_quip: ev.latest_quip as unknown as AesirQuip } : ev.latest_quip === null ? { latest_quip: null } : {}),
            } as AesirEventInput)
            break
          }
          case "quip": {
            const ev = event as unknown as Record<string, unknown>
            const num = (k: string) => (typeof ev[k] === "number" ? (ev[k] as number) : undefined)
            const quipText = scrub(typeof ev.text === "string" ? ev.text : typeof ev.message === "string" ? (ev.message as string) : "")
            this.hub.publish({
              kind: "quip",
              text: quipText,
              message: quipText,
              ...(worker !== undefined ? { worker } : {}),
              ...(typeof ev.model === "string" && ev.model ? { model: scrub(ev.model) } : {}),
              ...(num("tokens_input") !== undefined ? { tokens_input: num("tokens_input") } : {}),
              ...(num("tokens_output") !== undefined ? { tokens_output: num("tokens_output") } : {}),
              ...(num("tokens_reasoning") !== undefined ? { tokens_reasoning: num("tokens_reasoning") } : {}),
              ...(num("total_tokens") !== undefined ? { total_tokens: num("total_tokens") } : {}),
              ...(num("tokens_per_sec") !== undefined ? { tokens_per_sec: num("tokens_per_sec") } : {}),
              ...(isRecord(ev.latest_quip)
                ? { latest_quip: ev.latest_quip as unknown as AesirQuip }
                : { latest_quip: { worker: worker ?? 0, model: typeof ev.model === "string" ? scrub(ev.model) : "", text: quipText, ts: Date.now() } }),
            } as AesirEventInput)
            break
          }
          case "match":
            this.hub.publish({
              kind: "match",
              message,
              ...(worker !== undefined ? { worker } : {}),
              ...((event as { fn_name?: string }).fn_name ? { fn_name: (event as { fn_name?: string }).fn_name } : {}),
              ...((event as { unit_size?: number }).unit_size !== undefined ? { unit_size: (event as { unit_size?: number }).unit_size } : {}),
              ...((event as { matches?: number }).matches !== undefined ? { matches: (event as { matches?: number }).matches } : {}),
              ...((event as { bytes_matched?: number }).bytes_matched !== undefined ? { bytes_matched: (event as { bytes_matched?: number }).bytes_matched } : {}),
            } as AesirEventInput)
            break
          case "assist":
            this.hub.publish({
              kind: "assist",
              message,
              ...(worker !== undefined ? { worker } : {}),
              ...((event as { fn_name?: string }).fn_name ? { fn_name: (event as { fn_name?: string }).fn_name } : {}),
              ...((event as { assists?: number }).assists !== undefined ? { assists: (event as { assists?: number }).assists } : {}),
              ...((event as { match_pct?: number }).match_pct !== undefined ? { match_pct: (event as { match_pct?: number }).match_pct } : {}),
            } as AesirEventInput)
            break
          case "status":
            this.hub.publish({
              kind: "status",
              state: ((event as { state?: "running" | "pausing" | "paused" }).state ?? "running") as "running" | "pausing" | "paused",
              message,
            })
            break
          case "setup_progress":
          case "setup_done":
          case "pair_code":
          case "pair_done":
            break
          default:
            break
        }
      },
      poolOptions,
    })
  }

  async startWorker(body: Record<string, unknown>): Promise<{ ok: true; pool: WorkerPoolState; identity: PoolIdentity }> {
    return this.runLifecycle(() => this.startWorkerUnlocked(body))
  }

  private async startWorkerUnlocked(body: Record<string, unknown>): Promise<{ ok: true; pool: WorkerPoolState; identity: PoolIdentity }> {
    if (this.shutdownRequested) throw new HttpProblem(503, 'shutting_down', 'Server is shutting down - workers cannot be started.')
    if (this.running) throw new HttpProblem(409, "already_running", "Already helping — press Stop Helping if you'd like a break.")
    const cfg = await this.configStore.load()
    if (
      !this.setup.running &&
      this.setup.stage !== "failed" &&
      !(this.setup.stage === "done" && this.setup.toolchainOk && this.setup.game?.ok === true)
    ) {
      await this.refreshDiskSetup()
    }
    const setupOk =
      this.setup.stage === "done" && this.setup.toolchainOk && this.setup.game?.ok === true
    // Persist any freshly typed selection first (UI already does this, but
    // accept provider_id/model_id/base_url here too for direct API callers).
    const providerId =
      str(body.provider_id) ?? str(body.providerId) ?? str(body.provider) ?? cfg.providerId
    if (!providerId) {
      throw new HttpProblem(400, "missing_provider", "Choose an AI provider first, then press Start Helping.")
    }
    const preset = getAesirProvider(providerId)
    const resolvedId = preset?.id ?? providerId
    const modelId =
      str(body.model_id) ??
      str(body.modelId) ??
      str(body.model) ??
      cfg.modelByProvider[resolvedId] ??
      preset?.defaultModel ??
      cfg.model
    if (!modelId) {
      throw new HttpProblem(400, "missing_model", "Choose a model for this provider, then press Start Helping.")
    }
    const baseUrl =
      str(body.base_url) ??
      str(body.baseURL) ??
      str(body.customBaseUrl) ??
      str(body.custom_base_url) ??
      (!preset || preset.customBaseUrlEditable ? cfg.customBaseUrl || undefined : undefined)
    const maxWorkers = resolveAesirMaxWorkers()
    const workers = intInRange(body.workers ?? body.workerCount, 1, maxWorkers, cfg.workerCount)
    const parseStartCap = (rawVal: unknown, fallback: number): number => {
      if (body.unlimited === true) return 0
      return parseSessionCap(rawVal, fallback)
    }
    const maxApiCalls = parseStartCap(pickPresent(body, 'max_api_calls_session', 'maxApiCalls'), cfg.maxApiCalls)
    const maxMatches = parseStartCap(pickPresent(body, 'max_matches_session', 'maxMatches'), cfg.maxMatches)
    const reasoningEffort =
      body.reasoningEffort !== undefined || body.reasoning_effort !== undefined
        ? String(body.reasoningEffort ?? body.reasoning_effort ?? "").trim().toLowerCase()
        : undefined
    const instanceId =
      str(body.instanceId) ??
      str(body.instance_id) ??
      str(body.machineId) ??
      str(body.machine_id) ??
      str(body.agentIdPrefix) ??
      str(body.agent_id_prefix) ??
      (cfg.instanceId || undefined)
    const continuous =
      typeof body.continuous === "boolean" ? body.continuous : undefined
    const parseCsvOpt = (raw: unknown): string[] | undefined => {
      if (Array.isArray(raw)) {
        const cleaned = raw.map((s) => String(s ?? "").trim()).filter(Boolean)
        return cleaned.length > 0 ? cleaned : undefined
      }
      if (typeof raw === "string" && raw.trim()) {
        const cleaned = raw.split(",").map((s) => s.trim()).filter(Boolean)
        return cleaned.length > 0 ? cleaned : undefined
      }
      return undefined
    }
    const preferredBinaries = parseCsvOpt(body.preferredBinaries ?? body.preferred_binaries)
    const preferredBands = parseCsvOpt(body.preferredBands ?? body.preferred_bands)

    // Setup gating (strict AND): done + toolchain verified + game verified.
    // A verified game folder alone no longer opens the gate.
    if (!setupOk) {
      const missing: string[] = []
      if (this.setup.game?.ok !== true) missing.push("verified GoG NWN2 folder (step 1)")
      if (!(this.setup.stage === "done" && this.setup.toolchainOk)) {
        missing.push(
          this.setup.stage === "failed"
            ? `compiler & checker kit setup (step 2) — last setup failed: ${this.setup.message}`
            : "compiler & checker kit setup (step 2)",
        )
      }
      throw new HttpProblem(
        409,
        "setup_incomplete",
        `Please finish setup first — still missing: ${missing.join(", ")}.`,
      )
    }

    // Remember caps + selection for next time (keys untouched here).
    const aesirApiKey = str(body.aesirApiKey) ?? str(body.aesir_api_key)
    await this.configStore.save({
      providerId: resolvedId,
      model: modelId,
      modelByProvider: { [resolvedId]: modelId },
      workerCount: workers,
      maxApiCalls,
      maxMatches,
      ...(baseUrl ? { customBaseUrl: baseUrl } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(instanceId !== undefined ? { instanceId } : {}),
      ...(aesirApiKey ? { aesirApiKey } : {}),
    })
    const multiKeysRaw = body.apiKeys ?? body.api_keys
    const multiKeys = multiKeysRaw !== undefined ? normalizeApiKeyList(multiKeysRaw) : []
    const apiKey = str(body.api_key) ?? str(body.apiKey)
    if (multiKeys.length > 0) {
      const combined = apiKey && !multiKeys.includes(apiKey) ? [apiKey, ...multiKeys] : multiKeys
      await this.configStore.setApiKeysForProvider(resolvedId, combined)
    } else if (apiKey) {
      await this.configStore.setApiKeyForProvider(resolvedId, apiKey)
    }

    // No pool was injected by the host: build the REAL hybrid pool for this
    // selection (coordinator keyed with the saved Aesir key + provider sync
    // into OpenCode auth where the host wired a live server). An injected
    // pool (tests) is used as-is.
    let opencodeProviderIds: string[] | undefined
    if (!this.poolIsInjected) {
      const gameDir = this.setup.game?.folder ?? cfg.gameDir ?? undefined
      try {
        if (this.opts.syncProviderToOpenCode ?? this.opts.opencodeBaseUrl !== undefined) {
          // Bug #1: BOTH halves of the live sync, in order:
          //  (a) provider definition (baseURL/npm/model) -> watched config file
          //  (b) active API key(s) -> live credential store (POST /api/credential)
          // The legacy file-only sync alone left the runtime keyless (401).
          const authSync = await this.syncLiveProviderConfig(baseUrl, true)
          opencodeProviderIds = authSync?.opencodeProviderIds
          if (this.opts.opencodeBaseUrl) {
            const credSync = await this.syncLiveCredential(baseUrl, true)
            if (credSync?.opencodeProviderIds?.length) opencodeProviderIds = credSync.opencodeProviderIds
          }
        } else if (this.opts.openCodeConfigDir) {
          const authSync = await this.syncLiveProviderConfig(baseUrl, true)
          opencodeProviderIds = authSync.opencodeProviderIds
        } else {
          const freshCfg = await this.configStore.load()
          const keys = providerApiKeysOf(freshCfg, resolvedId, preset?.id)
          if (keys.length > 1) {
            const baseOpId = preset?.opencodeProviderId ?? resolvedId
            opencodeProviderIds = keys.map((_, i) => slotOpencodeProviderId(baseOpId, i))
          }
        }
      } catch (err) {
        this.hub.publish({ kind: "error", message: `Provider sync to OpenCode failed: ${scrub(errorMessageOf(err))}` })
        throw new HttpProblem(500, "provider_sync_failed", scrub(errorMessageOf(err)))
      }
      if (this.pool) {
        try {
          await this.pool.stop()
        } catch (err) {
          this.hub.publish({
            kind: "error",
            message: `Previous worker pool failed to stop cleanly: ${scrub(errorMessageOf(err))}`,
          })
          throw new HttpProblem(500, "previous_pool_stop_failed", scrub(errorMessageOf(err)))
        }
      }
      this.pool = await this.buildRealPool({ providerId: resolvedId, modelId, baseUrl, gameDir })
    }

    const poolState = await this.pool.start({
      workers,
      maxApiCallsSession: maxApiCalls,
      maxMatchesSession: maxMatches,
      providerId: resolvedId,
      modelId,
      baseUrl,
      ...(instanceId ? { instanceId } : {}),
      ...(continuous !== undefined ? { continuous } : {}),
      ...(opencodeProviderIds && opencodeProviderIds.length > 0 ? { opencodeProviderIds } : {}),
      ...(preferredBinaries ? { preferredBinaries } : {}),
      ...(preferredBands ? { preferredBands } : {}),
    })
    this.identity = {
      provider_id: resolvedId,
      model_id: modelId,
      agent_ids: poolState.workers.map((w) => w.agent_id),
    }
    try {
      await this.opts.onWorkerStart?.(this.getIdentity()!)
    } catch (err) {
      this.hub.publish({ kind: "error", message: `Worker start hook failed: ${scrub(errorMessageOf(err))}` })
    }
    this.hub.publish({ kind: "status", state: "running", message: `Helping now with ${resolvedId}` })
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
    // Return the fresh pool (stub pool returns its live state object).
    return { ok: true, pool: this.pool.getState(), identity: this.getIdentity()! }
  }

  async stopWorker(): Promise<{ ok: true; pool: WorkerPoolState }> {
    return this.runLifecycle(() => this.stopWorkerUnlocked())
  }

  private async stopWorkerUnlocked(): Promise<{ ok: true; pool: WorkerPoolState }> {
    if (!this.running) {
      return { ok: true, pool: this.pool.getState() }
    }
    this.hub.publish({ kind: "status", state: "pausing", message: "Pausing — handing unfinished work back cleanly…" })
    const poolState = await this.pool.stop()
    try {
      await this.opts.onWorkerStop?.()
    } catch (err) {
      this.hub.publish({ kind: "error", message: `Worker stop hook failed: ${scrub(errorMessageOf(err))}` })
    }
    this.hub.publish({ kind: "status", state: "paused", message: "Paused. Thank you for helping!" })
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
    return { ok: true, pool: poolState }
  }

  async shutdown(): Promise<void> {
    return this.runLifecycle(() => this.shutdownUnlocked())
  }

  private async shutdownUnlocked(): Promise<void> {
    if (this.shutdownRequested) return
    this.shutdownRequested = true
    try {
      // Always await giveupActive (idempotent), even while pausing, so
      // in-flight claim releases finish before the launcher exits.
      await this.pool.giveupActive("server_shutdown")
    } catch (err) {
      this.hub.publish({ kind: "error", message: `Shutdown giveup failed: ${scrub(errorMessageOf(err))}` })
    }
    try {
      this.ensurePairing().cancel()
    } catch {
      /* no pairing in flight */
    }
    this.hub.publish({ kind: "status", state: "paused", message: "Shutting down — work handed back cleanly." })
    this.hub.publish({ kind: "snapshot", status: this.getStatus() })
    if (this.onShutdown) await this.onShutdown()
  }

  // -- progress ----------------------------------------------------------------

  /**
   * F-03: aggregate the coordinator's raw `{at, binaries[]}` payload (and any
   * flat variant) into the single flat shape `app.js` reads:
   * `functions_matched/total`, `bytes_matched/total`, `active_helpers`, `pct`.
   * The raw `binaries[]` rows pass through untouched for other clients.
   */
  private aggregateProgress(raw: unknown): Record<string, unknown> {
    const record = (raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : {}) as Record<
      string,
      unknown
    >
    const binaries = Array.isArray(record.binaries) ? (record.binaries as Array<Record<string, unknown>>) : []
    const sum = (keys: string[]) =>
      binaries.reduce((acc, b) => {
        for (const k of keys) {
          const v = b[k]
          if (typeof v === "number" && Number.isFinite(v)) return acc + v
        }
        return acc
      }, 0)
    const firstNum = (keys: string[]) => {
      for (const k of keys) {
        const v = record[k]
        if (typeof v === "number" && Number.isFinite(v)) return v
      }
      return undefined
    }
    const functionsMatched = firstNum(["functions_matched", "matched_functions"]) ?? sum(["verified", "units_verified", "functions_matched"])
    const functionsTotal = firstNum(["functions_total", "total_functions"]) ?? sum(["units", "functions_total", "total"])
    const bytesMatched = firstNum(["bytes_matched", "matched_bytes"]) ?? sum(["verified_bytes", "bytes", "bytes_matched"])
    const bytesTotal = firstNum(["bytes_total", "total_bytes"]) ?? sum(["bytes_total", "bytes", "total_bytes"])
    const activeHelpers = firstNum(["active_helpers", "helpers_online", "online_helpers", "helpers"])
    const pct =
      firstNum(["pct", "percent", "percentage"]) ??
      (bytesTotal > 0 ? (bytesMatched / bytesTotal) * 100 : functionsTotal > 0 ? (functionsMatched / functionsTotal) * 100 : 0)
    // Local pool counts towards ACTIVE HELPERS so an older coordinator that
    // omits `active_helpers` still shows this machine's live helpers (>=1).
    let localRunning = false
    let localActiveWorkers = 0
    try {
      const state = this.pool.getState()
      localRunning = state.running === true
      const workers = Array.isArray(state.workers) ? state.workers : []
      localActiveWorkers = localRunning
        ? Math.max(
            0,
            workers.filter((w: WorkerSlot) => (w as { state?: string }).state !== "stopped").length,
          )
        : 0
    } catch {
      localRunning = false
      localActiveWorkers = 0
    }
    const serverActiveHelpers = activeHelpers ?? null
    const resolvedActiveHelpers =
      activeHelpers === undefined
        ? localRunning
          ? localActiveWorkers
          : 0
        : localRunning
          ? Math.max(activeHelpers, localActiveWorkers)
          : activeHelpers
    return {
      ...record,
      functions_matched: functionsMatched,
      functions_total: functionsTotal,
      bytes_matched: bytesMatched,
      bytes_total: bytesTotal,
      active_helpers: resolvedActiveHelpers,
      server_active_helpers: serverActiveHelpers,
      local_active_helpers: localActiveWorkers,
      pct,
    }
  }

  async getProgress(): Promise<Record<string, unknown>> {
    if (this.coordClient) {
      try {
        const progress = await this.coordClient.fetchProgress()
        const aggregated = this.aggregateProgress(progress)
        this.lastProgress = aggregated
        return aggregated
      } catch (err) {
        const cached = this.lastProgress
        return {
          ...(cached ?? {}),
          cached: true,
          stale: true,
          error_code: errorCodeOf(err) ?? "network_error",
          message: scrub(errorMessageOf(err)),
          functions_matched: numberOr0(cached?.functions_matched),
          functions_total: numberOr0(cached?.functions_total),
          bytes_matched: numberOr0(cached?.bytes_matched),
          bytes_total: numberOr0(cached?.bytes_total),
          active_helpers: numberOr0(cached?.active_helpers),
          server_active_helpers:
            typeof cached?.server_active_helpers === "number" ? cached.server_active_helpers : null,
          local_active_helpers: numberOr0(cached?.local_active_helpers),
          pct: numberOr0(cached?.pct),
        }
      }
    }
    return {
      cached: true,
      stale: true,
      functions_matched: 0,
      functions_total: 0,
      bytes_matched: 0,
      bytes_total: 0,
      active_helpers: 0,
      pct: 0,
    }
  }

  getLastProgress(): Record<string, unknown> | null {
    return this.lastProgress
  }

  /** Replace the coordinator client (hosts / tests may swap base URL or fetch). */
  setCoordClient(client: CoordClient | null): void {
    this.coordClient = client
    this.pairingManager = null
  }

  /** Pick a folder via the injected picker (or the Windows dialog fallback). */
  async pickFolder(opts: { title?: string; defaultPath?: string }): Promise<string | null> {
    if (this.opts.pickFolderFn) return this.opts.pickFolderFn(opts)
    return pickFolderWindows(opts)
  }
}

function numberOr0(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

export class HttpProblem extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "HttpProblem"
    this.status = status
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// Launcher-token guard
// ---------------------------------------------------------------------------

export interface LauncherAuthOptions {
  /** Explicit token; defaults to process.env.AESIR_LAUNCHER_TOKEN. */
  token?: string
  /** Paths that never require auth (default: /aesir/health). */
  publicPaths?: string[]
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie") ?? ""
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq < 0) continue
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim()
      try {
        return decodeURIComponent(raw)
      } catch {
        return raw // malformed percent-encoding: compare raw, never throw
      }
    }
  }
  return undefined
}

/**
 * Presented credential: Bearer header, `X-Aesir-Launcher-Token` /
 * `X-Aesir-Token` headers, or the HttpOnly session cookie set by the
 * initial `GET /` bootstrap (F-01). Query-string tokens are NOT accepted
 * (AUTH-02: they leak into logs/history/referrers; the stock `?auth_token=`
 * path is handled by the outer router and is NOT honoured here either).
 */
function presentedToken(c: Context): string | undefined {
  const auth = c.req.header("authorization") ?? c.req.header("Authorization")
  if (auth) {
    const m = auth.match(/^Bearer\s+(.+)$/i)
    if (m) return m[1]!.trim()
  }
  const header =
    c.req.header("x-aesir-launcher-token") ??
    c.req.header("X-Aesir-Launcher-Token") ??
    c.req.header("x-aesir-token") ??
    c.req.header("X-Aesir-Token")
  if (header) return header.trim()
  return readCookie(c.req.raw, COOKIE_NAME)
}

export function launcherAuthMiddleware(options: LauncherAuthOptions = {}): MiddlewareHandler {
  const publicPaths = new Set(options.publicPaths ?? ["/aesir/health"])
  return async (c, next) => {
    // Read per-request so hosts/tests can rotate AESIR_LAUNCHER_TOKEN and
    // both composed routers (aesir + static) share one source of truth.
    const expected = options.token ?? process.env.AESIR_LAUNCHER_TOKEN ?? ""
    const path = c.req.path
    if (publicPaths.has(path)) return next()
    // P0-2 fail CLOSED: no configured token means nobody is authorized.
    // (Standalone mode mints a per-run token — see aesir-assets.ts — so this
    // branch means a misconfigured host, and it must deny, not wave through.)
    if (!expected) {
      return jsonError(c, 401, "unauthorized", "Missing or invalid Aesir launcher token.")
    }
    const presented = presentedToken(c)
    if (presented && timingSafeEqual(presented, expected)) return next()
    return jsonError(c, 401, "unauthorized", "Missing or invalid Aesir launcher token.")
  }
}

// ---------------------------------------------------------------------------
// Folder picker (Windows PowerShell dialog fallback)
// ---------------------------------------------------------------------------

export async function pickFolderWindows(opts: { title?: string; defaultPath?: string }): Promise<string | null> {
  if (process.platform !== "win32") return null
  const title = (opts.title ?? "Browse NWN2 Folder").replace(/'/g, "''")
  const initial = (opts.defaultPath ?? "").replace(/'/g, "''")
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
    `$d.Description = '${title}'`,
    initial ? `$d.SelectedPath = '${initial}'` : "",
    "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }",
  ]
    .filter(Boolean)
    .join("; ")
  return new Promise<string | null>((resolvePromise) => {
    const child = spawn("powershell", ["-NoProfile", "-STA", "-Command", script], {
      windowsHide: false,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolvePromise(null)
    }, 120_000)
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8")
    })
    child.on("error", () => {
      clearTimeout(timer)
      resolvePromise(null)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      const path = out.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() ?? ""
      resolvePromise(code === 0 && path ? path : null)
    })
  })
}

// ---------------------------------------------------------------------------
// Static asset router
// ---------------------------------------------------------------------------

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
}

function cacheHeadersFor(filePath: string): Record<string, string> {
  const ext = extname(filePath).toLowerCase()
  if (ext === ".html") return { "Cache-Control": "no-store" }
  // Hashed/immutable assets are not used in aesir-ui; keep a short cache.
  return { "Cache-Control": "public, max-age=300" }
}

/**
 * Serve `packages/aesir-ui/` at `/` with strict path-traversal containment.
 * `/aesir/*` and `/api/*` are never intercepted. Unknown paths fall back to
 * `index.html` (SPA), except asset-looking misses which 404 cleanly.
 */
export function createAesirStaticRouter(uiDirInput?: string, auth?: LauncherAuthOptions): Hono {
  const uiDir = resolve(uiDirInput ?? defaultUiDir())
  const app = new Hono()
  // NOTE: no auth guard on static assets (mirrors router.ts): the UI files
  // contain no secrets, and the initial authorized navigation must be able
  // to load `/` so the handler below can mint the HttpOnly session cookie
  // (F-01). The credential boundary is the controller router's fail-closed
  // guard on `/aesir/*` (launcherAuthMiddleware in createAesirRouter).

  const serveFile = async (c: Context, relPath: string) => {
    const normalized = relPath.replaceAll("\\", "/")
    const parts = normalized.split("/").filter((p) => p !== "" && p !== ".")
    if (parts.includes("..")) return jsonError(c, 403, "forbidden", "Forbidden path.")
    const target = parts.length === 0 ? join(uiDir, "index.html") : resolve(uiDir, ...parts)
    if (target !== uiDir && !target.startsWith(uiDir + sep)) {
      return jsonError(c, 403, "forbidden", "Forbidden path.")
    }
    let st
    try {
      st = await stat(target)
    } catch {
      return null
    }
    if (!st.isFile()) return null
    // STATIC-01: never follow a symlink out of the UI root — resolve the
    // real path and re-check containment before reading.
    try {
      const real = await realpath(target)
      const realRoot = await realpath(uiDir)
      if (real !== realRoot && !real.startsWith(realRoot + sep)) {
        return jsonError(c, 403, "forbidden", "Forbidden path.")
      }
    } catch {
      return null
    }
    const body = await readFile(target)
    const ext = extname(target).toLowerCase()
    return c.body(body, 200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": String(body.byteLength),
      ...cacheHeadersFor(target),
    })
  }

  app.get("/", async (c) => {
    // Bootstrap: an authorized initial navigation (header credential or
    // the standalone `?token=` one-time bootstrap — see router.ts F-01)
    // sets the HttpOnly SameSite=Strict session cookie so fetch/EventSource
    // authenticate without re-presenting the token. Cookie scope is
    // `/aesir/` so the stock API and other cookies are untouched.
    const expected = auth?.token ?? process.env.AESIR_LAUNCHER_TOKEN ?? ""
    const headerToken = (() => {
      const authHeader = c.req.header("authorization") ?? c.req.header("Authorization")
      const m = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader) : null
      return m ? m[1]!.trim() : undefined
    })()
    const queryToken = c.req.query("token")
    const cookieToken = readCookie(c.req.raw, COOKIE_NAME)
    const res = await serveFile(c, "index.html")
    if (!res) return c.json({ error: { code: "not_found", message: "UI not found." } }, 404)
    const presented = [headerToken, queryToken, cookieToken].find(
      (v) => v !== undefined && expected !== "" && timingSafeEqual(v, expected),
    )
    if (presented !== undefined) {
      res.headers.set(
        "Set-Cookie",
        `${COOKIE_NAME}=${encodeURIComponent(expected)}; HttpOnly; Path=/aesir/; SameSite=Strict; Max-Age=${60 * 60 * 24 * 400}`,
      )
    }
    return res
  })

  app.get("/*", async (c) => {
    const path = c.req.path
    if (path.startsWith("/aesir/") || path === "/aesir" || path.startsWith("/api/") || path === "/api" || path === "/auth" || path.startsWith("/auth/") || path === "/openapi.json") {
      return c.notFound()
    }
    let rel: string
    try {
      rel = decodeURIComponent(path.slice(1))
    } catch {
      return jsonError(c, 400, "bad_request", "Malformed request path.")
    }
    const res = await serveFile(c, rel)
    if (res) return res
    // Asset-looking miss -> clean 404 (never serve HTML for a missing .js).
    if (extname(rel)) return jsonError(c, 404, "not_found", "File not found.")
    // SPA fallback for non-asset routes.
    const index = await serveFile(c, "index.html")
    if (index) return index
    return jsonError(c, 404, "not_found", "File not found.")
  })

  return app
}

// ---------------------------------------------------------------------------
// Main Aesir router
// ---------------------------------------------------------------------------

export function createAesirRouter(controller: AesirController): Hono {
  const app = new Hono()
  app.onError((err, c) => {
    if (err instanceof InvalidJsonProblem) {
      return jsonError(c, err.status, err.code, err.message)
    }
    if (err instanceof HttpProblem) {
      return jsonError(c, err.status, err.code, err.message)
    }
    return jsonError(c, 500, "internal_error", "Internal server error.")
  })
  // P0-2: expected token is read PER-REQUEST from the controller (explicit
  // `launcherToken` opt, else AESIR_LAUNCHER_TOKEN env) so hosts/tests that
  // configure the credential after construction still agree; fails closed
  // when neither is set. router.ts passes the first configured secret.
  app.use("*", async (c, next) => launcherAuthMiddleware({ token: controller.launcherToken })(c, next))

  app.get("/health", (c) => {
    return c.json({ ok: true, version: controller.version, running: controller.running, pid: process.pid })
  })

  app.post("/shutdown", async (c) => {
    await controller.shutdown()
    return c.json({ ok: true, shutting_down: true })
  })

  app.get("/progress", async (c) => {
    const progress = await controller.getProgress()
    c.header("Cache-Control", "no-store")
    return c.json(progress)
  })

  app.get("/config", async (c) => {
    const view = await controller.getConfigView()
    return c.json(view)
  })

  const configWriteHandler = async (c: Context) => {
    const body = await readJsonBody(c)
    // Block provider/model switches while the pool is running (409).
    const wantsSwitch =
      body.default_model !== undefined || body.provider_id !== undefined || body.providerId !== undefined || body.provider !== undefined
    if (wantsSwitch && controller.running) {
      return jsonError(c, 409, "already_running", "Stop Helping before switching providers or models.")
    }
    try {
      await controller.saveConfig(body)
      const view = await controller.getConfigView()
      return c.json(view)
    } catch (err) {
      if (err instanceof HttpProblem) return jsonError(c, err.status, err.code, err.message)
      return jsonError(c, 500, "config_failed", scrub(errorMessageOf(err)))
    }
  }
  app.post("/config", configWriteHandler)
  app.patch("/config", configWriteHandler)

  app.get("/providers", async (c) => {
    const { providers, selected } = await controller.listProviders()
    return c.json({ providers, selected })
  })

  app.post("/providers/test", async (c) => {
    const body = await readJsonBody(c)
    try {
      const result = await controller.testProvider(body)
      return c.json(result)
    } catch (err) {
      return jsonError(c, 400, "invalid_config", scrub(errorMessageOf(err)))
    }
  })

  // Tier 2 live discovery: { provider_id, api_key?, base_url?, refresh_catalog? }
  // -> { ok, provider_id, models, source: "live"|"remote"|"bundled", count }.
  // The key (supplied or saved) is used server-side only — NEVER echoed.
  app.post("/providers/models", async (c) => {
    const body = await readJsonBody(c)
    try {
      const result = await controller.fetchProviderModels(body)
      return c.json(result)
    } catch (err) {
      return jsonError(c, 500, "models_failed", scrub(errorMessageOf(err)))
    }
  })

  // -- GoG -------------------------------------------------------------------

  app.get("/gog/detect", async (c) => {
    const extra = c.req.query("folder") ?? c.req.query("extra") ?? undefined
    const { candidates, found } = await controller.detectGog(extra ? [extra] : undefined)
    return c.json({
      ok: true,
      candidates,
      found: found ? toGogResult(found) : null,
      folder: found?.folder ?? null,
      verified: found?.ok ?? false,
    })
  })

  const verifyHandler = async (c: Context) => {
    const body = await readJsonBody(c)
    const folder = str(body.folder) ?? str(body.path) ?? str(body.game_dir) ?? str(body.gameDir)
    if (!folder) return jsonError(c, 400, "missing_folder", "Pick the folder containing nwn2main.exe, then press Verify.")
    const result = await controller.verifyGame(folder)
    return c.json(toGogResult(result))
  }
  app.post("/gog/verify", verifyHandler)
  app.post("/setup/browse-game", verifyHandler)

  app.post("/setup/auto-detect", async (c) => {
    const body = await readJsonBody(c)
    const extra = str(body.folder) ?? str(body.path) ?? undefined
    const { candidates, found } = await controller.detectGog(extra ? [extra] : undefined)
    return c.json({
      ok: true,
      found: found ? toGogResult(found) : null,
      candidates,
    })
  })

  app.post("/pick-folder", async (c) => {
    const body = await readJsonBody(c)
    const title = str(body.title) ?? "Browse NWN2 Folder"
    const defaultPath = str(body.defaultPath) ?? str(body.default_path) ?? str(body.current) ?? undefined
    const path = await controller.pickFolder({ title, defaultPath })
    if (!path) {
      // Plain-browser / non-Windows fallback: client pastes the path manually.
      return c.json({ path: null, folder: null, cancelled: true })
    }
    return c.json({ path, folder: path })
  })

  // -- Setup -------------------------------------------------------------------

  const setupStatusHandler = async (c: Context) => {
    const status = controller.getStatus()
    const setup = controller.getSetupRuntime()
    const setupView = controller.getSetupStatus() as unknown as Record<string, unknown>
    return c.json({
      stage: status.setup.stage,
      pct: status.setup.pct,
      percent: status.setup.pct,
      message: status.setup.message,
      ok: status.setup.stage === "done" && status.setup.toolchain_ok,
      running: setup.running,
      setup_stage: setup.stage,
      python: status.setup.python,
      kit_version: status.setup.kit_version,
      toolchain_ok: status.setup.toolchain_ok,
      doctor: status.setup.doctor,
      game: status.setup.game,
      downloads_dir: setupView.downloads_dir ?? join(controller.workspace, ".tools", "downloads"),
      cl_ready: setupView.cl_ready ?? false,
      dxsdk_ready: setupView.dxsdk_ready ?? false,
      // Full snapshot for clients that poll this shape.
      status,
    } as unknown as Record<string, unknown>)
  }
  app.get("/setup/status", setupStatusHandler)

  const setupRunHandler = async (c: Context) => {
    const body = await readJsonBody(c)
    const gameDir = str(body.game_dir) ?? str(body.gameDir) ?? str(body.folder) ?? str(body.path)
    const { started } = await controller.runSetup(gameDir)
    return c.json({ ok: true, started, stage: controller.getSetupRuntime().stage, pct: controller.getSetupRuntime().pct, message: controller.getSetupRuntime().message })
  }
  app.post("/setup/run", setupRunHandler)
  app.post("/setup", setupRunHandler)

  // Manual installer import (Issue 2): full cached-hash status lives here so
  // /aesir/setup/status stays fast enough for rapid polling.
  app.get("/setup/downloads", async (c) => {
    try {
      const status = await getToolchainDownloadsStatus(controller.workspace)
      return c.json(status)
    } catch (err) {
      return jsonError(c, 500, "downloads_status_failed", scrub(errorMessageOf(err)))
    }
  })

  app.post("/setup/import-installer", async (c) => {
    const contentType = (c.req.header("content-type") ?? "").toLowerCase()
    try {
      if (contentType.includes("application/json")) {
        const body = await readJsonBody(c)
        const path = str(body.path)
        const filename = str(body.filename)
        if (!path) return jsonError(c, 400, "missing_path", "Provide the local installer path to import.")
        const result = await importToolchainInstaller(controller.workspace, {
          path,
          ...(filename ? { filename } : {}),
        })
        return c.json({ ok: true, ...result })
      }
      const filename = c.req.query("filename")
      const offsetRaw = c.req.query("offset")
      const totalRaw = c.req.query("total")
      const finishRaw = c.req.query("finish")
      if (!filename) {
        return jsonError(c, 400, "missing_filename", "Provide ?filename=<installer name> for a chunked upload.")
      }
      const offset = offsetRaw === undefined ? 0 : Number(offsetRaw)
      const total = totalRaw === undefined ? NaN : Number(totalRaw)
      if (!Number.isFinite(offset) || offset < 0) {
        return jsonError(c, 400, "invalid_offset", "Chunk offset must be a non-negative number.")
      }
      if (!Number.isFinite(total) || total <= 0) {
        return jsonError(c, 400, "invalid_total", "Chunk total must be a positive number.")
      }
      if (offset > total) {
        return jsonError(c, 400, "invalid_offset", "Chunk offset exceeds total size.")
      }
      const buf = new Uint8Array(await c.req.arrayBuffer())
      const finish = finishRaw === "1" || finishRaw === "true"
      const result = await importToolchainInstaller(controller.workspace, {
        filename,
        offset,
        total,
        chunk: buf,
        finish,
      })
      return c.json({ ok: true, ...result })
    } catch (err) {
      if (err instanceof InvalidJsonProblem) return jsonError(c, err.status, err.code, err.message)
      if (err instanceof HttpProblem) return jsonError(c, err.status, err.code, err.message)
      const message = scrub(errorMessageOf(err))
      const code = /mismatch/.test(message) ? "hash_mismatch" : "import_failed"
      return jsonError(c, 400, code, message)
    }
  })

  // -- Pairing -----------------------------------------------------------------

  const pairStartHandler = async (c: Context) => {
    try {
      const started = await controller.startPairing()
      return c.json(started)
    } catch (err) {
      return jsonError(c, 502, errorCodeOf(err) ?? "pairing_failed", scrub(errorMessageOf(err)))
    }
  }
  app.post("/pair/start", pairStartHandler)
  app.post("/setup/pair/start", pairStartHandler)

  const pairStatusHandler = async (c: Context) => {
    const state = controller.getPairStatus()
    return c.json({
      state: state.state,
      gen: state.gen,
      user_code: state.user_code ?? null,
      verification_url: state.verification_url ?? null,
      verification_uri_complete: state.verification_uri_complete ?? null,
      opened: state.opened ?? null,
      interval: state.interval ?? null,
      expires_at: state.expires_at ?? null,
      key_hint: state.key_hint ?? null,
      message: state.message ?? null,
    })
  }
  app.get("/pair/status", pairStatusHandler)
  app.get("/setup/pair/status", pairStatusHandler)

  const pairCancelHandler = async (c: Context) => {
    controller.cancelPairing()
    return c.json({ ok: true, state: "idle" })
  }
  app.post("/pair/cancel", pairCancelHandler)
  app.post("/setup/pair/cancel", pairCancelHandler)

  const saveKeyHandler = async (c: Context) => {
    const body = await readJsonBody(c)
    const key = str(body.api_key) ?? str(body.apiKey) ?? str(body.key)
    if (!key) return jsonError(c, 400, "missing_key", "Paste your Aesir key first (ak_…).")
    try {
      const result = await controller.saveManualKey(key)
      return c.json(result)
    } catch (err) {
      return jsonError(c, 400, errorCodeOf(err) ?? "invalid_key", scrub(errorMessageOf(err)))
    }
  }
  app.post("/setup/key", saveKeyHandler)
  app.post("/pair/key", saveKeyHandler)

  // -- Worker ------------------------------------------------------------------

  const workerStartHandler = async (c: Context) => {
    const body = await readJsonBody(c)
    try {
      const result = await controller.startWorker(body)
      return c.json({ ...result })
    } catch (err) {
      if (err instanceof HttpProblem) return jsonError(c, err.status, err.code, err.message)
      return jsonError(c, 500, "start_failed", scrub(errorMessageOf(err)))
    }
  }
  app.post("/worker/start", workerStartHandler)
  app.post("/start", workerStartHandler)

  const workerStopHandler = async (c: Context) => {
    try {
      const result = await controller.stopWorker()
      return c.json({ ...result })
    } catch (err) {
      return jsonError(c, 500, "stop_failed", scrub(errorMessageOf(err)))
    }
  }
  app.post("/worker/stop", workerStopHandler)
  app.post("/stop", workerStopHandler)

  const statusHandler = async (c: Context) => {
    const rt = controller.getSetupRuntime()
    if (!rt.running && !(rt.stage === "done" && rt.toolchainOk && rt.game?.ok === true)) {
      await controller.refreshDiskSetup()
    }
    return c.json(controller.getStatus())
  }
  app.get("/worker/status", statusHandler)
  app.get("/status", statusHandler)

  // -- SSE ---------------------------------------------------------------------

  app.get("/events", async (c) => {
    const afterParam = c.req.query("after")
    const afterTs = afterParam ? Number(afterParam) : undefined
    return streamSSE(c, async (stream) => {
      let closed = false
      const writeEvent = async (event: AesirEvent) => {
        if (closed) return
        await stream.writeSSE({ event: event.kind, data: JSON.stringify(event), id: event.id })
      }
      // Initial snapshot first (UI contract), then replay missed events.
      await writeEvent({
        id: controller.hub.nextId(),
        ts: Date.now(),
        kind: "snapshot",
        status: controller.getStatus(),
      } as AesirEvent)
      for (const missed of controller.hub.replay(afterTs)) {
        await writeEvent(missed)
      }
      const unsubscribe = controller.hub.subscribe((event) => {
        void writeEvent(event).catch(() => undefined)
      })
      const heartbeat = setInterval(() => {
        if (closed) return
        void stream.write(": heartbeat\n\n").catch(() => {
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
        })
      }, HEARTBEAT_MS)
      c.req.raw.signal?.addEventListener(
        "abort",
        () => {
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
        },
        { once: true },
      )
      // Park until the client disconnects (streamSSE keeps the connection).
      // `closed` flips on abort and on write failure above; the interval
      // checks it so the promise always settles even in test harnesses that
      // cancel the readable side directly.
      await new Promise<void>((resolvePromise) => {
        const done = () => {
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
          resolvePromise()
        }
        c.req.raw.signal?.addEventListener("abort", done, { once: true })
        const poll = setInterval(() => {
          if (closed) {
            clearInterval(poll)
            done()
          }
        }, 250)
        void poll
      })
    })
  })

  return app
}
