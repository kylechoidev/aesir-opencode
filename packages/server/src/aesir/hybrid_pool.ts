/**
 * Aesir hybrid SETI@home worker pool: `1 unit = 1 fresh OpenCode session`.
 *
 * Implements docs/aesir/03_hybrid_loop_spec.md sections 1, 5 and 6 wired to
 * the real OpenCode server APIs of docs/aesir/01_server_arch.md section 3
 * (programmatic session create, MCP attach, prompt, SSE observation, abort).
 *
 * Invariants enforced here:
 * - Deterministic model-scoped `agent_id` per worker slot (see agent_id.ts):
 *   switching provider/model derives a fresh id, so a `409 agent_model` can
 *   never be triggered by a company/model switch.
 * - ZERO restrictions on Meta Ember: no promo cutoff, no auto-stop date, no
 *   provider-specific plumbing. This module never checks any date.
 * - One fresh OpenCode session per claimed unit, created after the claim and
 *   destroyed after judging; never reused across units.
 * - Zero-penalty `giveup` on every abnormal exit (Stop, crash, timeout,
 *   unsubmitted unit), always with the claim's own `agent_id`.
 *
 * Prompt/permissions integration: this module prefers the parallel
 * `prompts.ts` module (`buildUnitSolvePrompt` / `buildAesirSessionPermissions`)
 * when it is present (loaded via a cached dynamic `import("./prompts")`), then
 * injected builder options, then the local fallback builders exported below.
 * The builder interface is the `UnitSolvePromptInput` /
 * `AesirSessionPermissionsInput` object shape defined in this file.
 */

import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { cpus } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import {
  deriveWorkerAgentId,
  matchesMachinePrefix,
  type AgentIdentity,
} from "./agent_id"
import { resolveAesirMaxWorkers } from "./config"
import {
  CLIENT_FEATURES,
  POLICY_BOUNDS,
  compareKitVersions,
  parseClientPolicy,
  renderCoordinatorNotes,
  resolveUnitPolicy,
  type ParsedPolicy,
} from "./client_policy"
import { CoordError, scrubSecrets } from "./coord_client"
import {
  ensureKit,
  resolvePythonCommand,
  runReportCaps as realRunReportCaps,
  type PythonCommand,
} from "./kit_setup"
import { Option, Schema } from "effect"
import { resolveProviderSelection } from "./providers"
import type {
  AesirEvent,
  AesirQuip,
  CheckerVerdict,
  ClaimPack,
  CoordBand,
  CoordClaimResponse,
  CoordStartHereResponse,
  CoordStatus,
  CoordUnit,
  SessionCaps,
  WorkerPhase,
  WorkerPoolState,
  WorkerSlot,
  WorkerSlotState,
} from "./types"

export { deriveWorkerAgentId, matchesMachinePrefix }
export type { AgentIdentity }

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Aesir coordinator Streamable-HTTP MCP endpoint (spec section 5.5.2). */
export const AESIR_MCP_URL = "https://nwn2.dnd35tools.top/mcp"
export const DEFAULT_AESIR_MCP_URL = AESIR_MCP_URL
/** MCP server name used when attaching to a real OpenCode server (01 spec §3.2). */
export const DEFAULT_MCP_SERVER_NAME = "nwn2"

export const DEFAULT_UNIT_TIMEOUT_MS = 90 * 60_000
/** Whole stop sequence budget (PROC-01): inside the launcher's 6 s POST budget. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4_000
export const DEFAULT_GIVEUP_TIMEOUT_MS = 6_000

/** Band preference order (spec section 5.2a). */
export const PREFERRED_BANDS = ["128-255", "256-511", "0-127", "512-649"] as const
export const PREFERRED_SIZE_BANDS = PREFERRED_BANDS
/** Binary preference order (spec section 5.2a). */
export const PREFERRED_BINARIES = [
  "nwn2server.exe",
  "nwn2server",
  "nwn2main_amdxp.exe",
  "nwn2main_amdxp",
  "nwn2main.exe",
  "nwn2main",
  "NWN2RulesLib.dll",
  "ServerMonitorConsole.exe",
  "nwn2scriptcompiler.exe",
  "NWN2_MemoryMgr.dll",
  "NWN2_MemoryMgr_amdxp.dll",
] as const

const MAX_TRIED_UNITS = 5000

// ---------------------------------------------------------------------------
// Small shared types / helpers
// ---------------------------------------------------------------------------

export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

export type PoolPhase = WorkerPoolState["phase"]

/** One point of the live graph series (matches/bytes/assists over time). */
export interface GraphSeriesPoint {
  ts: number
  matches: number
  bytes: number
  assists: number
  api_calls: number
  apiCalls: number
  attempts: number
}

export interface ExtendedPoolState extends WorkerPoolState {
  apiCalls: number
  series: GraphSeriesPoint[]
  graphSeries: GraphSeriesPoint[]
  agent_ids: string[]
  agentIds: string[]
  /** Pool-wide fatal error (e.g. rejected API key); null while healthy. */
  fatal?: string | null
}

/** Events emitted to registered listeners (superset of the SSE taxonomy). */
export type HybridPoolEvent = AesirEvent & { type: string }
export type HybridPoolListener = (event: HybridPoolEvent) => void

type AnyRecord = Record<string, unknown>

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AnyRecord) : {}
}

function isRecordLike(value: unknown): value is AnyRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function pickString(obj: AnyRecord, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === "string" && v.trim() !== "") return v
  }
  return undefined
}

function pickNumber(obj: AnyRecord, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === "number" && Number.isFinite(v)) return v
  }
  return undefined
}

/** Abort-aware sleep. Resolves `false` when aborted before the delay elapsed. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      cleanup()
      resolvePromise(true)
    }, ms)
    const onAbort = () => {
      cleanup()
      resolvePromise(false)
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

export const sleep = sleepAbortable

/** The machine cannot produce start_here attestation (no kit/python, report-caps failed or incomplete). */
export class KitAttestationError extends Error {
  override name = "KitAttestationError"
}

function errorCodeOf(err: unknown): string | undefined {
  if (err instanceof CoordError) return err.code
  const rec = asRecord(err)
  if (typeof rec.code === "string") return rec.code
  const payload = asRecord(rec.payload)
  const nested = asRecord(payload.error)
  if (typeof nested.code === "string") return nested.code
  if (typeof payload.error === "string") return payload.error
  if (typeof payload.error_code === "string") return payload.error_code
  if (typeof payload.code === "string") return payload.code
  return undefined
}

function errorStatusOf(err: unknown): number | undefined {
  if (err instanceof CoordError) return err.status ?? undefined
  const rec = asRecord(err)
  return typeof rec.status === "number" ? rec.status : undefined
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function isAgentModelError(err: unknown): boolean {
  const code = errorCodeOf(err)
  if (code === "agent_model") return true
  return /agent[_ ]model/i.test(errorMessageOf(err))
}

function isAgentBusyError(err: unknown): boolean {
  if (errorCodeOf(err) === "agent_busy") return true
  if (errorStatusOf(err) !== 409) return false
  return /agent_busy|already holds/i.test(errorMessageOf(err))
}

function isNothingOpenError(err: unknown): boolean {
  const code = errorCodeOf(err)
  return code === "nothing_open" || errorStatusOf(err) === 404
}

function isTransientCoordError(err: unknown): boolean {
  const status = errorStatusOf(err)
  if (status === 429 || status === 503 || (status !== undefined && status >= 500)) return true
  const code = errorCodeOf(err)
  return code === "network_error" || code === "timeout" || status === undefined
}

/**
 * Normalise `pack.files` from a real coordinator `_packet` (object map
 * `{[name]: content}`) or the array spelling (`[{path, content}, ...]`) into
 * a uniform `PackFile[]` for staging. Exported for tests / prompt builders.
 */
export function normalizePackFiles(
  files: ClaimPack["files"] | PackFile[] | Record<string, string> | unknown,
): PackFile[] {
  if (Array.isArray(files)) {
    return (files as Array<Record<string, unknown>>)
      .filter((f) => f && typeof f === "object")
      .map((f) => {
        const path = String((f.path as string) ?? (f.name as string) ?? (f.filename as string) ?? "")
        return { path, content: String((f.content as string) ?? (f.text as string) ?? "") }
      })
      .filter((f) => f.path.length > 0)
  }
  if (files && typeof files === "object") {
    return Object.entries(files as Record<string, unknown>).map(([path, content]) => ({
      path,
      content: typeof content === "string" ? content : String(content ?? ""),
    }))
  }
  return []
}

/** Alias: stage-ready view of a claim packet's files. */
export const packFilesOf = normalizePackFiles

export function stagePackFiles(pack: ClaimPack | undefined | null): PackFile[] {
  return normalizePackFiles(pack?.files)
}

// ---------------------------------------------------------------------------
// Optional `[QUIP]` lines + live token meter (pure helpers)
// ---------------------------------------------------------------------------

/** Max length of a single surfaced quip (dashboard safety). */
export const MAX_QUIP_LENGTH = 140

/** Default sliding window for `tokens_per_sec` (10 seconds). */
export const TOKEN_WINDOW_MS = 10_000

/**
 * Estimate tokens for a streamed text/reasoning delta: ~4 chars per token,
 * minimum 1 for any non-empty delta (spec: `Math.max(1, Math.round(len / 4))`).
 */
export function estimateTokensForText(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0
  return Math.max(1, Math.round(text.length / 4))
}

/**
 * Extract `[QUIP]` lines from assistant chat text: only lines outside fenced
 * code blocks (``` fences), 1-line each, scrubbed of secrets, stripped of
 * newlines/control chars, capped at {@link MAX_QUIP_LENGTH} chars. Returns
 * the quip *texts* (prefix removed). Pure + defensive: non-string input
 * yields `[]`.
 */
export function extractQuips(text: string): string[] {
  if (typeof text !== "string" || !text) return []
  const out: string[] = []
  let inFence = false
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim()
    if (line.startsWith("```")) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^\[QUIP\]\s*(.*)$/.exec(line)
    if (!match) continue
    const cleaned = scrubSecrets(match[1] ?? "")
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_QUIP_LENGTH)
      .trim()
    if (cleaned) out.push(cleaned)
  }
  return out
}

/** Quip callback threaded from the driver to the pool (`onQuip({text, model})`). */
export type SessionQuipCallback = (quip: { text: string; model: string }) => void

/** Cumulative official token counts extracted from an OpenCode event/message. */
export interface ExtractedTokenUsage {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  total?: number
  messageId?: string
}

function tokenCountsFromRecord(rec: AnyRecord): {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  total?: number
} {
  if (!isRecordLike(rec)) return {}
  const tokens = asRecord(rec.tokens)
  const usage = asRecord(rec.usage)
  const tokensCache = asRecord(tokens.cache)
  const promptDetails = asRecord(usage.prompt_tokens_details)
  const inputDetails = asRecord(usage.input_tokens_details)
  const inclusiveCached =
    pickNumber(promptDetails, "cached_tokens", "cachedTokens") ??
    pickNumber(inputDetails, "cached_tokens", "cachedTokens") ??
    pickNumber(usage, "cachedInputTokens", "cached_tokens")
  const anthropicCache = pickNumber(usage, "cache_read_input_tokens", "cacheReadInputTokens")
  const cacheRead = pickNumber(tokensCache, "read") ?? inclusiveCached ?? anthropicCache
  const tokensInput = pickNumber(tokens, "input")
  const rawUsagePrompt = pickNumber(usage, "prompt_tokens", "input_tokens", "promptTokens", "inputTokens")
  // OpenCode v2 `tokens.input` and Anthropic `input_tokens` (paired with
  // `cache_read_input_tokens`) are already non-cached input. OpenAI-style
  // `prompt_tokens` / `input_tokens` + `*_details.cached_tokens` / `cachedInputTokens`
  // are inclusive of cache reads, so subtract those so `tokens_input` is non-cached.
  const input =
    tokensInput !== undefined
      ? tokensInput
      : rawUsagePrompt !== undefined
        ? anthropicCache !== undefined && inclusiveCached === undefined
          ? rawUsagePrompt
          : inclusiveCached !== undefined && inclusiveCached > 0 && rawUsagePrompt >= inclusiveCached
            ? rawUsagePrompt - inclusiveCached
            : rawUsagePrompt
        : undefined
  const output =
    pickNumber(tokens, "output") ??
    pickNumber(usage, "completion_tokens", "output_tokens", "completionTokens", "outputTokens")
  const reasoning =
    pickNumber(tokens, "reasoning") ??
    pickNumber(usage, "reasoning_tokens", "thinking_tokens", "reasoningTokens", "thinkingTokens")
  const total =
    pickNumber(tokens, "total") ?? pickNumber(usage, "total_tokens", "totalTokens")
  return {
    ...(input !== undefined ? { input: Math.max(0, Math.trunc(input)) } : {}),
    ...(output !== undefined ? { output: Math.max(0, Math.trunc(output)) } : {}),
    ...(reasoning !== undefined ? { reasoning: Math.max(0, Math.trunc(reasoning)) } : {}),
    ...(cacheRead !== undefined ? { cacheRead: Math.max(0, Math.trunc(cacheRead)) } : {}),
    ...(total !== undefined ? { total: Math.max(0, Math.trunc(total)) } : {}),
  }
}

/**
 * Extract the message ID associated with any OpenCode v1/v2 SSE event or
 * message object. Never falls back to an SSE envelope's `evt.id` (which is a
 * unique per-event ID, not a message ID).
 */
export function extractEventMessageId(value: unknown): string | undefined {
  const root = asRecord(value)
  if (!isRecordLike(value)) return undefined
  const info = asRecord(root.info)
  const part = asRecord(root.part)
  const data = asRecord(root.data)
  const dataInfo = asRecord(data.info)
  const dataPart = asRecord(data.part)
  const isEnvelope = typeof root.type === "string" || isRecordLike(root.data)
  return (
    pickString(root, "assistantMessageID", "assistantMessageId", "messageID", "messageId") ??
    pickString(info, "id", "assistantMessageID", "assistantMessageId", "messageID", "messageId") ??
    pickString(part, "assistantMessageID", "assistantMessageId", "messageID", "messageId") ??
    pickString(data, "assistantMessageID", "assistantMessageId", "messageID", "messageId") ??
    pickString(dataInfo, "id", "assistantMessageID", "assistantMessageId", "messageID", "messageId") ??
    pickString(dataPart, "assistantMessageID", "assistantMessageId", "messageID", "messageId") ??
    (isEnvelope ? undefined : pickString(root, "id"))
  )
}

/**
 * Pull official token counts out of any OpenCode SSE event / message shape:
 * `tokens.{input,output,reasoning,total}`, `usage.{prompt_tokens,
 * completion_tokens,total_tokens,...}`, nested under `data`, `info`, or
 * `part` wrappers. Returns `{}` when no usage is present.
 */
export function extractTokenUsage(value: unknown): ExtractedTokenUsage {
  const root = asRecord(value)
  if (!isRecordLike(value)) return {}
  const info = asRecord(root.info)
  const part = asRecord(root.part)
  const data = asRecord(root.data)
  const candidates: AnyRecord[] = [
    root,
    info,
    part,
    data,
    asRecord(data.info),
    asRecord(data.part),
  ]
  let found: ExtractedTokenUsage | undefined
  for (const candidate of candidates) {
    const counts = tokenCountsFromRecord(candidate)
    if (counts.input !== undefined || counts.output !== undefined || counts.reasoning !== undefined || counts.total !== undefined) {
      found = counts
      break
    }
  }
  if (!found) return {}
  const messageId = extractEventMessageId(root)
  return { ...found, ...(messageId ? { messageId } : {}) }
}

/** Point-in-time token meter snapshot (pool + SSE spellings). */
export interface TokenUsageSnapshot {
  tokens_input: number
  tokens_output: number
  tokens_reasoning: number
  total_tokens: number
  tokens_per_sec: number
}

interface MessageTokenLedger {
  /** Latest cumulative official counts seen for this message. */
  official?: { input: number; output: number; reasoning: number }
  /** Sum of streamed estimates for this message. */
  estOutput: number
  estReasoning: number
  /** Amount currently included in the meter totals for this message. */
  accountedInput: number
  accountedOutput: number
  accountedReasoning: number
}

interface TokenWindowSample {
  ts: number
  tokens: number
}

/**
 * Live token meter for ONE session driver run (the pool aggregates meters
 * across workers — see {@link SessionTokenAggregator}).
 *
 * Streaming deltas are estimated (`estimateTokensForText`) so the meter ticks
 * smoothly while tokens stream; official message usage then reconciles per
 * message: counted(message) = max(estimate-so-far, official-so-far), so
 * totals are monotonic — never double-counted, never going backward when an
 * estimate overshoots the official count.
 *
 * `tokens_per_sec` = tokens incrementally counted inside a sliding
 * {@link TOKEN_WINDOW_MS} window / window seconds; it decays to 0 as samples
 * age out while idle.
 */
export class TokenMeter {
  private readonly windowMs: number
  private input = 0
  private output = 0
  private reasoning = 0
  private readonly messages = new Map<string, MessageTokenLedger>()
  private window: TokenWindowSample[] = []

  constructor(windowMs: number = TOKEN_WINDOW_MS) {
    this.windowMs = windowMs > 0 ? windowMs : TOKEN_WINDOW_MS
  }

  private ledgerFor(messageId: string | undefined): MessageTokenLedger {
    const key = messageId && messageId.trim() ? messageId : "anon"
    let ledger = this.messages.get(key)
    if (!ledger) {
      ledger = {
        estOutput: 0,
        estReasoning: 0,
        accountedInput: 0,
        accountedOutput: 0,
        accountedReasoning: 0,
      }
      this.messages.set(key, ledger)
    }
    return ledger
  }

  private pruneWindow(now: number): void {
    const cutoff = now - this.windowMs
    this.window = this.window.filter((s) => s.ts > cutoff)
  }

  private countTokens(n: number, ts: number): void {
    if (n <= 0) return
    this.window.push({ ts, tokens: n })
    this.pruneWindow(ts)
  }

  /** Rolling tokens/sec over the sliding window at `now` (decays when idle). */
  tokensPerSec(now: number = Date.now()): number {
    this.pruneWindow(now)
    const sum = this.window.reduce((acc, s) => acc + s.tokens, 0)
    return sum / (this.windowMs / 1000)
  }

  /** Current meter snapshot (window pruned to `now`). */
  snapshot(now: number = Date.now()): TokenUsageSnapshot {
    return {
      tokens_input: this.input,
      tokens_output: this.output,
      tokens_reasoning: this.reasoning,
      total_tokens: this.input + this.output + this.reasoning,
      tokens_per_sec: this.tokensPerSec(now),
    }
  }

  /**
   * Add a streamed-estimate delta for `kind` ("output" | "reasoning") on
   * `messageId`. Only the increase beyond what official usage already
   * accounted for this message is counted (never double-counts).
   */
  addEstimate(
    kind: "output" | "reasoning",
    tokens: number,
    opts: { messageId?: string; ts?: number } = {},
  ): TokenUsageSnapshot {
    const ts = opts.ts ?? Date.now()
    if (!Number.isFinite(tokens) || tokens <= 0) return this.snapshot(ts)
    const n = Math.trunc(tokens)
    const ledger = this.ledgerFor(opts.messageId)
    if (kind === "output") {
      ledger.estOutput += n
      const target = Math.max(ledger.accountedOutput, ledger.estOutput, ledger.official?.output ?? 0)
      const delta = target - ledger.accountedOutput
      if (delta > 0) {
        this.output += delta
        ledger.accountedOutput = target
        this.countTokens(delta, ts)
      }
    } else {
      ledger.estReasoning += n
      const target = Math.max(ledger.accountedReasoning, ledger.estReasoning, ledger.official?.reasoning ?? 0)
      const delta = target - ledger.accountedReasoning
      if (delta > 0) {
        this.reasoning += delta
        ledger.accountedReasoning = target
        this.countTokens(delta, ts)
      }
    }
    return this.snapshot(ts)
  }

  /**
   * Reconcile official cumulative usage for `usage.messageId`: each channel's
   * counted amount moves up to `max(accounted, official)` — adding only the
   * difference, so repeated/replayed events and estimate overshoot never
   * double-count or go backward.
   */
  applyUsage(usage: ExtractedTokenUsage, ts: number = Date.now()): TokenUsageSnapshot {
    if (!usage || (usage.input === undefined && usage.output === undefined && usage.reasoning === undefined && usage.total === undefined)) {
      return this.snapshot(ts)
    }
    const ledger = this.ledgerFor(usage.messageId)
    const prev = ledger.official ?? { input: 0, output: 0, reasoning: 0 }
    const next = {
      input: usage.input ?? prev.input,
      output: usage.output ?? prev.output,
      reasoning: usage.reasoning ?? prev.reasoning,
    }
    // Official cumulative counts never shrink for a message; ignore replays
    // of older snapshots so a stale event cannot rewind the ledger.
    next.input = Math.max(next.input, prev.input)
    next.output = Math.max(next.output, prev.output)
    next.reasoning = Math.max(next.reasoning, prev.reasoning)
    ledger.official = next

    const dInput = Math.max(0, next.input - ledger.accountedInput)
    const dOutput = Math.max(0, next.output - ledger.accountedOutput)
    const dReasoning = Math.max(0, next.reasoning - ledger.accountedReasoning)
    if (dInput > 0) {
      this.input += dInput
      ledger.accountedInput = next.input
      // Exclude prompt/input tokens from rolling tok/s so speed reflects live
      // AI generation velocity (output + reasoning), not prompt ingestion bursts.
    }
    if (dOutput > 0) {
      this.output += dOutput
      ledger.accountedOutput = next.output
      this.countTokens(dOutput, ts)
    }
    if (dReasoning > 0) {
      this.reasoning += dReasoning
      ledger.accountedReasoning = next.reasoning
      this.countTokens(dReasoning, ts)
    }
    return this.snapshot(ts)
  }
}

/** Token-event payload shape forwarded through activity callbacks. */
export interface TokenEvent {
  kind: "tokens"
  tokens_input: number
  tokens_output: number
  tokens_reasoning: number
  total_tokens: number
  tokens_per_sec: number
  estimated?: boolean
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// Pool-level token aggregation (consumed by AesirHybridPool)
// ---------------------------------------------------------------------------

/** Per-worker rolling token-window sample (delta tokens at a timestamp). */
export interface SessionTokenSample {
  ts: number
  tokens: number
}

/** Aggregated live-velocity sample summed across all active workers. */
export interface TokenVelocitySample {
  ts: number
  tokens: number
}

/**
 * Pool-level aggregator: owns each worker's reported totals and the shared
 * sliding-window velocity. `report(worker, snapshot)` replaces that worker's
 * totals with the latest snapshot (monotonic per worker — never going
 * backward) and records just the *increase* in the rolling window, so
 * out-of-order or duplicate reports cannot double-count. `tokensPerSec`
 * decays to 0 as samples age out while idle.
 */
export class SessionTokenAggregator {
  private readonly perWorker = new Map<
    number,
    { input: number; output: number; reasoning: number }
  >()
  private window: TokenVelocitySample[] = []
  private readonly windowMs: number

  constructor(windowMs: number = TOKEN_WINDOW_MS) {
    this.windowMs = windowMs > 0 ? windowMs : TOKEN_WINDOW_MS
  }

  /** Record a worker's latest snapshot; returns the aggregated meter. */
  report(
    worker: number,
    snap: { input: number; output: number; reasoning: number },
    ts: number = Date.now(),
  ): TokenUsageSnapshot {
    const prev = this.perWorker.get(worker) ?? { input: 0, output: 0, reasoning: 0 }
    const next = {
      input: Math.max(0, Math.trunc(snap.input), prev.input),
      output: Math.max(0, Math.trunc(snap.output), prev.output),
      reasoning: Math.max(0, Math.trunc(snap.reasoning), prev.reasoning),
    }
    // Generation velocity (output + reasoning) only; exclude prompt input
    // deltas so initial prompt/context reads never spike live tok/s.
    const gained = next.output - prev.output + (next.reasoning - prev.reasoning)
    this.perWorker.set(worker, next)
    if (gained > 0) {
      this.window.push({ ts, tokens: gained })
      this.pruneWindow(ts)
    }
    return this.snapshot(ts)
  }

  /** Current cumulative totals recorded for `worker` (for multi-unit offsets). */
  workerTotals(worker: number): { input: number; output: number; reasoning: number } {
    const cur = this.perWorker.get(worker)
    return cur ? { input: cur.input, output: cur.output, reasoning: cur.reasoning } : { input: 0, output: 0, reasoning: 0 }
  }

  /** Rolling tokens/sec over the sliding window at `now` (decays when idle). */
  tokensPerSec(now: number = Date.now()): number {
    this.pruneWindow(now)
    const sum = this.window.reduce((acc, s) => acc + s.tokens, 0)
    return sum / (this.windowMs / 1000)
  }

  snapshot(now: number = Date.now()): TokenUsageSnapshot {
    let input = 0
    let output = 0
    let reasoning = 0
    for (const w of this.perWorker.values()) {
      input += w.input
      output += w.output
      reasoning += w.reasoning
    }
    return {
      tokens_input: input,
      tokens_output: output,
      tokens_reasoning: reasoning,
      total_tokens: input + output + reasoning,
      tokens_per_sec: this.tokensPerSec(now),
    }
  }

  private pruneWindow(now: number): void {
    const cutoff = now - this.windowMs
    this.window = this.window.filter((s) => s.ts > cutoff)
  }
}

/** Sanitise one path segment (binary/unit) for use under decomp/ and work/. */
export function sanitizePathSegment(raw: string): string {
  const cleaned = String(raw ?? "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\.\.+/g, "_")
    .trim()
  return cleaned && cleaned !== "." ? cleaned : "_"
}

/**
 * Canonical hex unit path segment matching Python `hex(unit)` in
 * `scripts/match_check.py` (lowercase, no leading zeros, e.g. `0x0042e040` ->
 * `0x42e040`). Non-hex identifiers fall back to {@link sanitizePathSegment}.
 */
export function canonicalUnitPathSegment(raw: string): string {
  const trimmed = String(raw ?? "").trim()
  if (/^0x[0-9a-fA-F]+$/i.test(trimmed)) {
    try {
      return `0x${BigInt(trimmed).toString(16)}`
    } catch {
      /* fall through */
    }
  }
  return sanitizePathSegment(trimmed)
}

function safeJoinUnder(base: string, relPath: string): string | null {
  const baseResolved = resolve(base)
  const target = resolve(baseResolved, relPath)
  if (target !== baseResolved && !target.startsWith(baseResolved + sep)) return null
  return target
}

/**
 * PACK-01: refuse to write through a symlinked parent component. Lexical
 * containment (safeJoinUnder) cannot see a planted link; walk `target`'s
 * parents from `base` down and reject the first symlink found (the final
 * component itself may be replaced/unlinked by the caller, never followed).
 */
async function assertNoSymlinkParents(base: string, target: string): Promise<boolean> {
  const rel = relative(resolve(base), resolve(target))
  if (!rel || rel.startsWith("..")) return false
  let cur = resolve(base)
  const parts = rel.split(sep)
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i] as string)
    try {
      const st = await lstat(cur)
      if (st.isSymbolicLink()) return false
    } catch {
      return true // does not exist yet: parents below will be created fresh
    }
  }
  return true
}

// ---------------------------------------------------------------------------
// Pool sizing (spec section 5.2)
// ---------------------------------------------------------------------------

/**
 * `max(1, min(cores, tierMaxClaims, hardCap))` — the Python pool sizing rule.
 * Accepts either positional args or a single options object.
 */
export function autoWorkerCount(
  tierMaxClaims?: number | null | { tierMaxClaims?: number | null; cpuCount?: number; hardCap?: number },
  cpuCount?: number,
  hardCap?: number,
): number {
  let tier: number | null | undefined
  let cores = cpuCount
  let cap = hardCap
  if (tierMaxClaims && typeof tierMaxClaims === "object") {
    tier = tierMaxClaims.tierMaxClaims
    cores = tierMaxClaims.cpuCount ?? cores
    cap = tierMaxClaims.hardCap ?? cap
  } else {
    tier = tierMaxClaims
  }
  const defaultHardCap = resolveAesirMaxWorkers()
  const effectiveCap = cap ?? defaultHardCap
  const coreCount =
    cores && Number.isFinite(cores) && cores > 0 ? Math.trunc(cores) : Math.max(1, cpus().length || 1)
  const tierCap =
    tier !== null && tier !== undefined && Number.isFinite(tier) && (tier as number) >= 0
      ? Math.trunc(tier as number)
      : effectiveCap
  const hard = Number.isFinite(effectiveCap) && effectiveCap > 0 ? Math.trunc(effectiveCap) : defaultHardCap
  return Math.max(1, Math.min(coreCount, tierCap, hard))
}

// ---------------------------------------------------------------------------
// Coordinator client surface used by the pool (real CoordClient satisfies it)
// ---------------------------------------------------------------------------

export interface CoordClientLike {
  startHere(
    caps: SessionCaps,
    options?: { signal?: AbortSignal },
  ): Promise<CoordStartHereResponse>
  status(options?: { signal?: AbortSignal }): Promise<CoordStatus>
  listBands(
    agentId: string,
    options?: { signal?: AbortSignal },
  ): Promise<CoordBand[] | { bands?: CoordBand[] }>
  listUnits(req: AnyRecord): Promise<CoordUnit[] | { units?: CoordUnit[] }>
  claim(req: AnyRecord): Promise<CoordClaimResponse>
  giveup(req: AnyRecord): Promise<unknown>
  submit?(req: AnyRecord): Promise<unknown>
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// Prompt / permission builder interface (matches prompts.ts exports)
// ---------------------------------------------------------------------------

export interface PackFile {
  path: string
  content: string
}

export interface UnitSolvePromptInput {
  binary: string
  unit: string
  fn_name?: string
  fnName?: string
  size?: number
  agentId: string
  agent_id: string
  providerId: string
  providerID: string
  opencodeProviderId: string
  model: string
  modelId: string
  modelID: string
  normalizedModel: string
  claimModel: string
  workspace: string
  packDir: string
  workDir: string
  outputDir: string
  sourcePath: string
  /** Resolved bundled-Python display (`resolvePythonCommand(...).display`); prompts.ts prefers it over bare `python3`. */
  python?: string
  pythonCmd?: string
  pythonDisplay?: string
  pack?: ClaimPack
  packFiles: PackFile[]
  claim?: CoordClaimResponse
  candidate?: CoordUnit
  maxAttemptsPerUnit?: number
  [key: string]: unknown
}

export type UnitSolvePromptResult =
  | string
  | { system?: string; systemPrompt?: string; prompt?: string; text?: string; user?: string; [key: string]: unknown }

export type BuildUnitSolvePromptFn = (
  input: UnitSolvePromptInput,
) => UnitSolvePromptResult | Promise<UnitSolvePromptResult>

export interface AesirSessionPermissionsInput {
  binary: string
  unit: string
  agentId: string
  workspace: string
  /** Alias of `workspace` (prompts.ts `AesirSessionPermissionsOptions`). */
  workspaceDir: string
  cwd: string
  packDir: string
  workDir: string
  /** Alias of `workDir` (prompts.ts preferred edit scoping). */
  unitDir: string
  scratchDir: string
  outputDir: string
  sourcePath: string
  mcpServerName: string
  /** Alias of `mcpServerName` (prompts.ts). */
  mcpServer: string
  /** Resolved bundled-Python display (`resolvePythonCommand(...).display`); bash allowlist prefers it over bare `python3`. */
  python?: string
  pythonCmd?: string
  pythonDisplay?: string
  [key: string]: unknown
}

export type AesirSessionPermissionsResult =
  | PermissionRule[]
  | { permissions?: PermissionRule[]; rules?: PermissionRule[]; [key: string]: unknown }

export type BuildAesirSessionPermissionsFn = (
  input: AesirSessionPermissionsInput,
) => AesirSessionPermissionsResult | Promise<AesirSessionPermissionsResult>

/** Shape of the parallel prompts.ts module. */
export interface AesirPromptsModule {
  buildUnitSolvePrompt?: BuildUnitSolvePromptFn
  buildAesirSessionPermissions?: BuildAesirSessionPermissionsFn
  [key: string]: unknown
}

function normalizePromptResult(
  result: UnitSolvePromptResult,
): { system?: string; prompt: string } | null {
  if (typeof result === "string" && result.trim()) return { prompt: result }
  if (result && typeof result === "object") {
    const system = result.system ?? result.systemPrompt
    const prompt = result.prompt ?? result.text ?? result.user
    if (typeof prompt === "string" && prompt.trim()) {
      return { system: typeof system === "string" ? system : undefined, prompt }
    }
    if (typeof system === "string" && system.trim()) return { system, prompt: system }
  }
  return null
}

/** Fallback unit prompt (used only when prompts.ts / injected builder absent). */
export function defaultBuildUnitSolvePrompt(input: UnitSolvePromptInput): UnitSolvePromptResult {
  const python = (input.python ?? input.pythonCmd ?? input.pythonDisplay ?? "").trim()
  const basePrefix = python || "python3"
  const pyPrefix = basePrefix === "-I" || basePrefix.endsWith(" -I") ? basePrefix : `${basePrefix} -I`
  // PowerShell (the Windows default shell) only runs a quoted exe via `&`.
  const run = /^"(?:[A-Za-z]:[\\/]|\\\\)/.test(pyPrefix) ? `& ${pyPrefix}` : pyPrefix
  const quotedSrc =
    /\s/.test(input.sourcePath) && !input.sourcePath.startsWith('"')
      ? `"${input.sourcePath.replaceAll('"', "")}"`
      : input.sourcePath
  const system = [
    "You are a C++ decompilation engineer matching NWN2 Complete (GoG 1.23) x86 machine code byte-for-byte.",
    "Target VC++ 2005 SP1 with /O2 /MD /EHsc /Gy. Write the file with `edit`, then verify with the allowlisted `bash` checker (`nwn2check` / `nwn2lint`); iterate on the first differing byte.",
    `Checker: ${run} scripts/nwn2check.py --binary ${input.binary} --unit ${input.unit} --src ${quotedSrc} --listing --json`,
    `Lint: ${run} scripts/nwn2lint.py --binary ${input.binary} --unit ${input.unit} --src ${quotedSrc} --json`,
    "Declare — never define — other FUN_/DAT_ symbols. No __asm, no <windows.h>, no <stdint.h>. No Ghidra leftovers (param_N, uVar*, local_*, CONCAT*, in_EAX) and no sequential v1/r1/n1/argN names.",
    "When the checker says MATCH-BYTES and nwn2lint is clean, call the MCP submit tool with binary, unit, agent_id, source (the exact checked file text) and verdict (the complete checker --json object, verbatim). There is no attempt tool.",
  ].join("\n")
  const fn = input.fn_name ?? input.fnName ?? ""
  const header = [
    `Target: ${input.unit}${fn ? ` (${fn})` : ""}${input.size ? ` (${input.size} B)` : ""}`,
    `Binary: ${input.binary}`,
    `Model: ${input.claimModel}`,
    `Source file to edit: ${input.sourcePath}`,
    `Pack dir: ${input.packDir}`,
    `Work dir: ${input.workDir}`,
  ].join("\n")
  const packText = input.packFiles
    .filter((f) => f.path.endsWith(".cpp") || f.path.endsWith(".h") || f.path.endsWith(".hpp"))
    .slice(0, 8)
    .map((f) => `\n--- ${f.path} ---\n${f.content.slice(0, 12000)}`)
    .join("\n")
  const notesText = renderCoordinatorNotes(
    (input as unknown as { coordinatorNotes?: { global?: readonly string[]; unit?: readonly string[] } }).coordinatorNotes,
  )
  return {
    system,
    prompt: `${header}\n${packText}${notesText ? `\n\n${notesText}` : ""}\n\nWrite ${input.sourcePath} so it compiles byte-exact, run the checker, and iterate.`,
  }
}

/** Importable alias matching the prompts.ts builder name. */
export const buildUnitSolvePromptFallback = defaultBuildUnitSolvePrompt

/**
 * Lockdown ruleset fallback (01 spec §3.4 shape, last matching rule wins):
 * edit confined to the unit source, shell allowlisted to the checkers only,
 * web/question/external-directory denied, MCP tools allowed.
 */
export function defaultBuildAesirSessionPermissions(
  input: AesirSessionPermissionsInput,
): PermissionRule[] {
  const relSource = (() => {
    try {
      const rel = relative(resolve(input.workspace), resolve(input.sourcePath))
      return rel && !rel.startsWith("..") ? rel.split(sep).join("/") : undefined
    } catch {
      return undefined
    }
  })()
  const rules: PermissionRule[] = [
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
  ]
  for (const editAction of ["edit", "write", "patch"] as const) {
    rules.push(
      { action: editAction, resource: "*", effect: "deny" },
      { action: editAction, resource: resolve(input.sourcePath), effect: "allow" },
    )
    if (relSource) rules.push({ action: editAction, resource: relSource, effect: "allow" })
    rules.push({ action: editAction, resource: "*..*", effect: "deny" })
  }
  // PERM-02: the fallback mirrors prompts.ts — BOTH `bash` and `shell`
  // spellings, anchored allows only (no `*nwn2check.py *` suffix smuggling,
  // P0-1), and the full mandatory denies (task/execute/skill/doom_loop).
  // Bug #3: the resolved bundled-Python display replaces the bare `python3`
  // hardcode (`resolvePythonCommand(...).display`, quoted when it has spaces).
  const pythonDisplay = (input.python ?? input.pythonCmd ?? input.pythonDisplay ?? "").trim()
  const basePrefix = pythonDisplay || "python3"
  const pyPrefix = basePrefix === "-I" || basePrefix.endsWith(" -I") ? basePrefix : `${basePrefix} -I`
  // A quoted (spaced) interpreter also gets the PowerShell `& "<py>"` form;
  // `>` and `<` redirections and orchestrator-only flags are denied last.
  const heads = pyPrefix.startsWith('"') ? [pyPrefix, `& ${pyPrefix}`] : [pyPrefix]
  for (const action of ["bash", "shell"] as const) {
    rules.push({ action, resource: "*", effect: "deny" })
    for (const head of heads) {
      rules.push(
        { action, resource: `${head} scripts/nwn2check.py *`, effect: "allow" },
        { action, resource: `${head} scripts/nwn2check.py`, effect: "allow" },
        { action, resource: `${head} scripts/nwn2lint.py *`, effect: "allow" },
        { action, resource: `${head} scripts/nwn2lint.py`, effect: "allow" },
      )
    }
    rules.push(
      { action, resource: "*>*", effect: "deny" },
      { action, resource: "*<*", effect: "deny" },
      { action, resource: "*--flags*", effect: "deny" },
      { action, resource: "*--decomp*", effect: "deny" },
      { action, resource: "*--batch*", effect: "deny" },
      { action, resource: "*--tu-manifest*", effect: "deny" },
      { action, resource: "*--units*", effect: "deny" },
      { action, resource: "*--exceptions*", effect: "deny" },
    )
  }
  rules.push(
    { action: "webfetch", resource: "*", effect: "deny" },
    { action: "websearch", resource: "*", effect: "deny" },
    { action: "question", resource: "*", effect: "deny" },
    { action: "task", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "deny" },
    { action: "skill", resource: "*", effect: "deny" },
    { action: "doom_loop", resource: "*", effect: "deny" },
  )
  const mcpServer = (input.mcpServerName ?? input.mcpServer ?? "aesir").trim().replaceAll(/[^A-Za-z0-9_-]/g, "_") || "aesir"
  for (const prefix of Array.from(new Set([mcpServer, "aesir", "nwn2"]))) {
    rules.push({ action: `${prefix}_*`, resource: "*", effect: "deny" })
    for (const tool of ["save_draft", "submit", "giveup"] as const) {
      rules.push({ action: `${prefix}_${tool}`, resource: "*", effect: "allow" })
    }
  }
  void input.mcpServerName
  return rules
}

/** Importable alias matching the prompts.ts builder name. */
export const buildAesirSessionPermissionsFallback = defaultBuildAesirSessionPermissions

// ---------------------------------------------------------------------------
// SessionDriver interface (injectable; real impl below)
// ---------------------------------------------------------------------------

export interface SessionMcpConfig {
  serverName: string
  name: string
  type: "remote"
  url: string
  headers: Record<string, string>
  oauth: false
  protocol: "auto"
  [key: string]: unknown
}

export interface SessionProgressEvent {
  kind?: string
  type?: string
  name?: string
  tool?: string
  message?: string
  attempt?: number
  apiCalls?: number
  attempts?: number
  matchPct?: number
  bestPct?: number
  assists?: number
  steps?: number
  checks?: number
  phase?: string
  binary?: string
  unit?: string
  current_action?: string
  action?: string
  sessionId?: string
  session_id?: string
  data?: unknown
  // -- Live tokens / quips (additive; pool aggregates across workers) --
  tokens_input?: number
  tokens_output?: number
  tokens_reasoning?: number
  total_tokens?: number
  tokens_per_sec?: number
  estimated?: boolean
  quip?: string
  model?: string
  [key: string]: unknown
}

/**
 * Live activity callback threaded into OpenCode SSE observation: the driver
 * invokes it on tool calls / assistant turns / `nwn2check` runs so the pool
 * can update the `WorkerSlot` and emit rich `progress` + `snapshot` events.
 */
export type SessionActivityCallback = (event: SessionProgressEvent) => void

export interface SessionRunRequest {
  /** 0-based pool slot index. */
  workerIndex: number
  /** 1-based worker number (matches the `-w<n>` agent_id suffix). */
  workerNumber: number
  worker: number
  agentId: string
  agent_id: string
  title: string
  agent?: string
  providerId: string
  providerID: string
  opencodeProviderId: string
  model: string
  modelId: string
  modelID: string
  normalizedModel: string
  claimModel: string
  binary: string
  unit: string
  fn_name?: string
  size?: number
  workspace: string
  cwd: string
  packDir: string
  /** Alias of packDir. */
  pack_dir: string
  workDir: string
  outputDir: string
  work_dir: string
  sourcePath: string
  source_path: string
  prompt: string
  text?: string
  budget?: { maxChecks: number; maxTurns: number; timeoutMs: number }
  system?: string
  systemPrompt?: string
  permissions: PermissionRule[]
  permission: PermissionRule[]
  mcp: SessionMcpConfig
  mcpServer: SessionMcpConfig
  mcpServers: string[]
  aesirApiKey?: string
  claim?: CoordClaimResponse
  pack?: ClaimPack
  packFiles: PackFile[]
  signal: AbortSignal
  timeoutMs?: number
  onEvent?: (event: SessionProgressEvent) => void
  onProgress?: (event: SessionProgressEvent) => void
  /** Live SSE activity hook (tool calls, checker runs, match % outputs). */
  onActivity?: SessionActivityCallback
  /** Funny `[QUIP]` hook: one deduped, lightly-throttled quip from chat text. */
  onQuip?: SessionQuipCallback
  onSessionCreated?: (sessionId: string) => void
  [key: string]: unknown
}

export interface SessionHandle {
  sessionId?: string
  session_id?: string
  workerIndex?: number
  agentId?: string
  binary?: string
  unit?: string
  [key: string]: unknown
}

export type SessionOutcome =
  | "matched"
  | "submitted"
  | "match"
  | "completed"
  | "gave_up"
  | "aborted"
  | "failed"
  | "crashed"
  | "timed_out"
  | "timeout"
  | "error"
  | "finished"

/** Structured provider/session error (`@opencode/schema/session-error`). */
export interface SessionStructuredError {
  type?: string
  message?: string
  status?: number
  response?: { body?: string; [key: string]: unknown }
  retryAfterMs?: number
  [key: string]: unknown
}

export interface SessionRunResult {
  sessionId?: string
  session_id?: string
  outcome?: SessionOutcome | string
  status?: SessionOutcome | string
  /** Structured provider error (e.g. 401 `provider.auth` `invalid_api_key`). */
  error?: string | Error | SessionStructuredError
  matched?: boolean
  submitted?: boolean
  isMatch?: boolean
  match?: boolean
  matchPct?: number
  bestPct?: number
  pct?: number
  bytes?: number
  bytesMatched?: number
  bytes_matched?: number
  size?: number
  assists?: number
  attempts?: number
  apiCalls?: number
  api_calls?: number
  source?: string
  sourceCode?: string
  source_code?: string
  verdict?: unknown
  reason?: string
  message?: string
  text?: string
  tokens_input?: number
  tokens_output?: number
  tokens_reasoning?: number
  total_tokens?: number
  tokens_per_sec?: number
  [key: string]: unknown
}

/**
 * Injectable per-unit session runner. The pool calls `run` (or the
 * `runUnit`/`solve`/`runSession`/`execute` aliases) exactly once per claimed
 * unit with a fresh request — `1 unit = 1 fresh session`. `abort` should stop
 * the given (or, with no handle, all) in-flight sessions promptly.
 */
export interface SessionDriver {
  run(req: SessionRunRequest): Promise<SessionRunResult | string | void>
  abort?(handle?: SessionHandle): void | Promise<void>
  runUnit?(req: SessionRunRequest): Promise<SessionRunResult | string | void>
  solve?(req: SessionRunRequest): Promise<SessionRunResult | string | void>
  runSession?(req: SessionRunRequest): Promise<SessionRunResult | string | void>
  execute?(req: SessionRunRequest): Promise<SessionRunResult | string | void>
  stop?(handle?: SessionHandle): void | Promise<void>
  cancel?(handle?: SessionHandle): void | Promise<void>
  interrupt?(handle?: SessionHandle): void | Promise<void>
}

export interface NormalizedSessionResult {
  sessionId?: string
  outcome: string
  matched: boolean
  submitted: boolean
  bytes: number
  assists: number
  attempts: number
  apiCalls: number
  matchPct?: number
  source?: string
  /** Validated `nwn2check.py --json` verdict the driver captured (P0-2). */
  verdict?: CheckerVerdict
  reason?: string
  message?: string
  /** Structured provider/session error, when the driver surfaced one. */
  error?: SessionStructuredError
  /** Best checked draft captured before budget/giveup (for closest_source_code). */
  bestDraft?: { source: string; pct: number }
  turns?: number
  checkRuns?: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  totalTokens: number
}

/** Normalise any driver return shape (object / string / boolean / void). */
export function normalizeSessionResult(
  raw: SessionRunResult | string | boolean | void | null | undefined,
  fallbackBytes = 0,
): NormalizedSessionResult {
  if (typeof raw === "string") {
    const matched = /MATCH-BYTES|submitted/i.test(raw)
    return {
      outcome: matched ? "submitted" : "completed",
      matched,
      submitted: matched,
      bytes: matched ? fallbackBytes : 0,
      assists: 0,
      attempts: 0,
      apiCalls: 1,
      message: raw,
      tokensInput: 0,
      tokensOutput: 0,
      tokensReasoning: 0,
      totalTokens: 0,
    }
  }
  const rec = asRecord(raw ?? {})
  const outcomeRaw = String(rec.outcome ?? rec.status ?? "").toLowerCase()
  // Structured error survives normalization so the pool can detect fatal
  // auth failures (`provider.auth` / 401 / invalid_api_key) instead of
  // silently giving up unit after unit.
  const structuredError = (() => {
    const e = rec.error
    if (typeof e === "string" && e.trim()) {
      return { message: e.trim() } as SessionStructuredError
    }
    if (e instanceof Error && e.message) {
      return { message: e.message } as SessionStructuredError
    }
    if (e && typeof e === "object" && !Array.isArray(e)) {
      const srec = e as SessionStructuredError
      if (typeof srec.type === "string" || typeof srec.message === "string" || typeof srec.status === "number") {
        return {
          ...(typeof srec.type === "string" ? { type: srec.type } : {}),
          ...(typeof srec.message === "string" ? { message: srec.message } : {}),
          ...(typeof srec.status === "number" ? { status: srec.status } : {}),
          ...(srec.response && typeof srec.response === "object" ? { response: srec.response } : {}),
          ...(typeof srec.retryAfterMs === "number" ? { retryAfterMs: srec.retryAfterMs } : {}),
        } as SessionStructuredError
      }
    }
    return undefined
  })()
  const matchedFlag =
    rec.matched === true || rec.isMatch === true || rec.match === true || rec.submitted === true
  const matchOutcome = ["matched", "match", "submitted", "match-bytes"].includes(outcomeRaw)
  const matched = matchedFlag || matchOutcome
  const submitted = rec.submitted === true || outcomeRaw === "submitted" || (matched && rec.submitted !== false && (matchedFlag || matchOutcome))
  const bytes =
    pickNumber(rec, "bytes", "bytesMatched", "bytes_matched") ?? (matched ? fallbackBytes : 0)
  const tokensInput = Math.max(0, Math.trunc(pickNumber(rec, "tokens_input", "tokensInput") ?? 0))
  const tokensOutput = Math.max(0, Math.trunc(pickNumber(rec, "tokens_output", "tokensOutput") ?? 0))
  const tokensReasoning = Math.max(0, Math.trunc(pickNumber(rec, "tokens_reasoning", "tokensReasoning") ?? 0))
  const totalTokens =
    Math.max(0, Math.trunc(pickNumber(rec, "total_tokens", "totalTokens") ?? 0)) ||
    tokensInput + tokensOutput + tokensReasoning
  // P0-2: the checker verdict must survive normalization for the safety-net submit.
  const verdict = parseCheckerVerdict(rec.verdict)
  const rawBestDraft = asRecord(rec.best_draft ?? rec.bestDraft)
  const bestDraftSource =
    typeof rawBestDraft.source === "string" && rawBestDraft.source.length <= 256 * 1024
      ? rawBestDraft.source
      : undefined
  const bestDraftPct = pickNumber(rawBestDraft, "pct", "match_pct")
  const bestDraft =
    bestDraftSource !== undefined && bestDraftPct !== undefined && bestDraftPct >= 0 && bestDraftPct <= 100
      ? { source: bestDraftSource, pct: bestDraftPct }
      : undefined
  const turns = pickNumber(rec, "turns")
  const checkRuns = pickNumber(rec, "check_runs", "checkRuns")
  return {
    sessionId: pickString(rec, "sessionId", "session_id"),
    outcome: outcomeRaw || (matched ? "submitted" : "completed"),
    matched,
    submitted: matched && submitted,
    bytes,
    assists: pickNumber(rec, "assists") ?? 0,
    attempts: pickNumber(rec, "attempts") ?? 0,
    apiCalls: pickNumber(rec, "apiCalls", "api_calls") ?? 1,
    matchPct: pickNumber(rec, "matchPct", "bestPct", "pct"),
    source: pickString(rec, "source", "sourceCode", "source_code"),
    ...(verdict ? { verdict } : {}),
    reason: pickString(rec, "reason"),
    message: pickString(rec, "message", "text"),
    ...(structuredError ? { error: structuredError } : {}),
    ...(bestDraft ? { bestDraft } : {}),
    ...(turns !== undefined ? { turns: Math.max(0, Math.trunc(turns)) } : {}),
    ...(checkRuns !== undefined ? { checkRuns: Math.max(0, Math.trunc(checkRuns)) } : {}),
    // An all-zero result (tests / older drivers) carries no token signal —
    // the pool falls back to its live meter, never to a fake count.
    tokensInput,
    tokensOutput,
    tokensReasoning,
    totalTokens,
  }
}

// ---------------------------------------------------------------------------
// Checker verdict capture (P0-2)
// ---------------------------------------------------------------------------

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/**
 * The `nwn2check.py --json` verdict in `raw` (the object itself, or checker
 * stdout that may carry log lines around the JSON), validated the way the
 * coordinator's `_verdict` does: string `verdict`, `binary` and `unit`, and
 * `diff_bytes` a whole number or null. With `binary`/`unit` given it must
 * also be for that claim (`unit` compared as a hex address).
 */
export function parseCheckerVerdict(raw: unknown, binary?: string, unit?: string): CheckerVerdict | undefined {
  const objects =
    typeof raw === "string"
      ? jsonCandidates(raw).flatMap((text) => Option.toArray(decodeJson(text)))
      : [raw]
  return objects
    .map((candidate) => asCheckerVerdict(candidate))
    .find(
      (v): v is CheckerVerdict =>
        v !== undefined &&
        (binary === undefined || v.binary === binary) &&
        (unit === undefined || normalizeUnitAddress(v.unit) === normalizeUnitAddress(unit)),
    )
}

/** Whole text, the outermost `{…}` span, then single `{…}` lines. */
function jsonCandidates(text: string): string[] {
  const trimmed = text.trim()
  const first = trimmed.indexOf("{")
  const last = trimmed.lastIndexOf("}")
  return [
    trimmed,
    ...(first >= 0 && last > first ? [trimmed.slice(first, last + 1)] : []),
    ...trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") && line.endsWith("}"))
      .reverse(),
  ]
}

function asCheckerVerdict(value: unknown): CheckerVerdict | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const rec = value as AnyRecord
  if (typeof rec.verdict !== "string" || !rec.verdict) return undefined
  if (typeof rec.binary !== "string" || !rec.binary) return undefined
  if (typeof rec.unit !== "string" || !rec.unit) return undefined
  const diff = rec.diff_bytes
  if (diff !== undefined && diff !== null && !(Number.isInteger(diff) && (diff as number) >= 0)) return undefined
  return rec as CheckerVerdict
}

function normalizeUnitAddress(unit: string): string {
  const hex = /^(?:0x)?([0-9a-f]+)$/i.exec(unit.trim())
  return hex ? Number.parseInt(hex[1]!, 16).toString(16) : unit.trim().toLowerCase()
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

// ---------------------------------------------------------------------------
// Stale-claim recovery (spec section 1.3)
// ---------------------------------------------------------------------------

export interface ReleaseStaleClaimsDeps {
  client?: CoordClientLike
  coordClient?: CoordClientLike
  status: CoordStatus
  baseId: string
  ownAgentId?: string
  includeSiblings: boolean
  log?: (msg: string) => void
}

/**
 * Release stale claims owned by this machine, each with that claim's OWN
 * recorded `agent_id` (never ours). Foreign-machine claims are ignored.
 */
export async function releaseStaleClaims(deps: ReleaseStaleClaimsDeps): Promise<number> {
  const client = deps.client ?? deps.coordClient
  if (!client) return 0
  let released = 0
  for (const cl of deps.status.claims ?? []) {
    const cid = cl.agent_id ?? ""
    const clRec = cl as unknown as Record<string, unknown>
    const unit = cl.unit ?? (typeof clRec.addr === "string" ? clRec.addr : "")
    const isOwn = !!deps.ownAgentId && cid === deps.ownAgentId
    const isSibling =
      deps.includeSiblings && !!cid && matchesMachinePrefix(cid, deps.baseId)
    if (!(isOwn || isSibling) || !cl.binary || !unit) continue
    try {
      await client.giveup({
        binary: cl.binary,
        unit,
        agentId: cid,
        agent_id: cid,
        reason: "recovered_stale_client_claim",
      })
      released++
    } catch (e) {
      deps.log?.(`stale-claim release failed for ${cid} ${cl.binary} ${unit}: ${scrubSecrets(errorMessageOf(e))}`)
    }
  }
  return released
}

// ---------------------------------------------------------------------------
// OpenCodeSessionDriver — real server/session/MCP wiring (01 spec section 3)
// ---------------------------------------------------------------------------

export interface OpenCodeSessionDriverOptions {
  baseUrl?: string
  url?: string
  serverUrl?: string
  password?: string
  token?: string
  authToken?: string
  authorization?: string
  auth?: string
  headers?: Record<string, string>
  fetchImpl?: typeof fetch
  fetch?: typeof fetch
  mcpUrl?: string
  mcpServerName?: string
  serverName?: string
  aesirApiKey?: string
  apiKey?: string
  mcpToken?: string
  mcpConnectedTimeoutMs?: number
  /** Max time to wait for the selected provider/model to appear in `/api/model` after config sync (default 1500 ms). */
  modelReadyTimeoutMs?: number
  pollIntervalMs?: number
  /** Delay before re-issuing POST /wait after a transient drop or non-2xx (default 1000 ms). */
  waitRetryDelayMs?: number
  /** Driver-level activity hook (merged with the per-request one). */
  onActivity?: SessionActivityCallback
  /** Driver-level `[QUIP]` hook (merged with the per-request one). */
  onQuip?: SessionQuipCallback
  [key: string]: unknown
}

/** Plain-English activity text for an OpenCode tool call. */
export function describeToolActivity(toolName: string, binary?: string, unit?: string, unitSize?: number): string {
  const name = String(toolName ?? "")
  const target = unit ? `${binary ? `${binary} ` : ""}${unit}${unitSize ? ` (${unitSize} B)` : ""}` : "the claimed unit"
  if (/nwn2check|nwn2lint/i.test(name)) return "Compiling with VC++ 2005 (nwn2check.py)…"
  if (/submit/i.test(name)) return `Submitting ${target}…`
  if (/attempt|check/i.test(name)) return `Checking ${target}…`
  if (/edit|write/i.test(name)) return "AI writing C++…"
  if (/read|grep|glob/i.test(name)) return "AI reading assembly & writing C++…"
  if (/bash|shell/i.test(name)) return "AI running the checker…"
  if (/save_draft|assist/i.test(name)) return "Saving near-miss draft…"
  return name ? `AI used ${name}…` : "AI reading assembly & writing C++…"
}

interface RunningOpenCodeSession {
  sessionId: string
  interrupt: () => Promise<void>
  abortWait: () => void
}

/**
 * Concrete `SessionDriver` speaking the fork's real HTTP API:
 * attach remote MCP (`PUT /api/experimental/mcp/:server`, §3.2), poll
 * `GET /api/mcp` until connected, `POST /api/session` with model +
 * permissions (§3.3–3.4), `POST …/prompt` (§3.5), observe via
 * `POST /api/experimental/session/:id/wait` + SSE `GET /api/event`
 * (auto-rejecting stray `permission.asked`), and abort via
 * `POST /api/session/:id/interrupt` (§3.6).
 */
export class OpenCodeSessionDriver implements SessionDriver {
  readonly baseUrl: string
  private readonly authHeader: string | undefined
  private readonly extraHeaders: Record<string, string>
  private readonly fetchImpl: typeof fetch
  private readonly defaultMcpUrl: string
  private readonly defaultMcpServerName: string
  private readonly defaultAesirApiKey: string | undefined
  private readonly mcpConnectedTimeoutMs: number
  private readonly modelReadyTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly waitRetryDelayMs: number
  private readonly driverOnActivity: SessionActivityCallback | undefined
  private readonly driverOnQuip: SessionQuipCallback | undefined
  private readonly running = new Map<string, RunningOpenCodeSession>()

  constructor(options: OpenCodeSessionDriverOptions = {}) {
    const rawBase =
      options.baseUrl ?? options.url ?? options.serverUrl ?? process.env.AESIR_OPENCODE_BASE_URL ?? "http://127.0.0.1:4096"
    this.baseUrl = String(rawBase).replace(/\/+$/, "")
    const authorization =
      options.authorization ??
      options.auth ??
      (options.password
        ? `Basic ${Buffer.from(`opencode:${options.password}`, "utf8").toString("base64")}`
        : undefined) ??
      (options.authToken || options.token
        ? `Bearer ${options.authToken ?? options.token}`
        : undefined)
    this.authHeader = authorization
    this.extraHeaders = options.headers ?? {}
    this.fetchImpl = options.fetchImpl ?? options.fetch ?? fetch
    this.defaultMcpUrl = options.mcpUrl ?? AESIR_MCP_URL
    this.defaultMcpServerName = options.mcpServerName ?? options.serverName ?? DEFAULT_MCP_SERVER_NAME
    this.defaultAesirApiKey = options.aesirApiKey ?? options.apiKey ?? options.mcpToken
    this.mcpConnectedTimeoutMs = options.mcpConnectedTimeoutMs ?? 30_000
    this.modelReadyTimeoutMs =
      typeof options.modelReadyTimeoutMs === "number" &&
      Number.isFinite(options.modelReadyTimeoutMs) &&
      options.modelReadyTimeoutMs >= 0
        ? options.modelReadyTimeoutMs
        : 1_500
    // Normalize pollIntervalMs: sleepAbortable() returns immediately for
    // ms <= 0 and setTimeout() cannot schedule NaN/Infinity, so an invalid
    // value would degenerate the MCP poll loop into a hot spin (or an
    // invalid schedule). Fall back to the 250 ms default for non-finite or
    // non-positive values; otherwise truncate to an integer and clamp to
    // [10, 60_000] ms -- 10 ms mirrors the existing model-poll floor and
    // caps polling at 100/s, while 60 s is far above any sensible poll
    // yet well below setTimeout's 2^31-1 overflow.
    this.pollIntervalMs =
      typeof options.pollIntervalMs === "number" &&
      Number.isFinite(options.pollIntervalMs) &&
      options.pollIntervalMs > 0
        ? Math.min(60_000, Math.max(10, Math.trunc(options.pollIntervalMs)))
        : 250
    this.waitRetryDelayMs =
      typeof options.waitRetryDelayMs === "number" &&
      Number.isFinite(options.waitRetryDelayMs) &&
      options.waitRetryDelayMs >= 0
        ? options.waitRetryDelayMs
        : 1_000
    this.driverOnActivity =
      typeof options.onActivity === "function" ? options.onActivity : undefined
    this.driverOnQuip = typeof options.onQuip === "function" ? options.onQuip : undefined
  }

  private notifyActivity(req: SessionRunRequest, event: SessionProgressEvent): void {
    try {
      this.driverOnActivity?.(event)
    } catch {
      /* activity listeners must never break the session */
    }
    // Call ONE request callback alias (onActivity/onProgress/onEvent are aliases
    // often bound to the exact same handler; calling all three tripled every event).
    const cb = req.onActivity ?? req.onProgress ?? req.onEvent
    try {
      cb?.(event)
    } catch {
      /* ignore */
    }
  }

  private notifyQuip(req: SessionRunRequest, quip: { text: string; model: string }): void {
    try {
      this.driverOnQuip?.(quip)
    } catch {
      /* quip listeners must never break the session */
    }
    if (req.onQuip) {
      try {
        req.onQuip(quip)
      } catch {
        /* ignore */
      }
    } else {
      this.notifyActivity(req, {
        kind: "quip",
        type: "quip",
        sessionId: undefined,
        message: quip.text,
        quip: quip.text,
        model: quip.model,
      })
    }
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.authHeader ? { Authorization: this.authHeader } : {}),
      ...this.extraHeaders,
      ...(extra ?? {}),
    }
  }

  private async requestJson(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; ok: boolean; json: unknown }> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(body !== undefined ? { "Content-Type": "application/json" } : undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    })
    const text = typeof res.text === "function" ? await res.text().catch(() => "") : ""
    let json: unknown
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = { raw: text }
    }
    return { status: res.status, ok: typeof res.ok === "boolean" ? res.ok : res.status >= 200 && res.status < 300, json }
  }

  /** Abort a running session by id/handle, or all running sessions. */
  async abort(handle?: SessionHandle): Promise<void> {
    const targets: RunningOpenCodeSession[] = []
    if (handle?.sessionId || handle?.session_id) {
      const found = this.running.get((handle.sessionId ?? handle.session_id) as string)
      if (found) targets.push(found)
    } else if (this.running.size > 0) {
      targets.push(...this.running.values())
    }
    for (const target of targets) {
      try {
        target.abortWait()
      } catch {
        /* ignore */
      }
      await target.interrupt().catch(() => undefined)
    }
  }

  stop(handle?: SessionHandle): Promise<void> {
    return this.abort(handle)
  }
  cancel(handle?: SessionHandle): Promise<void> {
    return this.abort(handle)
  }
  interrupt(handle?: SessionHandle): Promise<void> {
    return this.abort(handle)
  }

  async run(req: SessionRunRequest): Promise<SessionRunResult> {
    const signal = req.signal
    const throwIfAborted = () => {
      if (signal?.aborted) {
        const err = new Error("session aborted")
        err.name = "AbortError"
        throw err
      }
    }
    const locationParam = `?location[directory]=${encodeURIComponent(req.cwd)}`
    const mcp: SessionMcpConfig = req.mcp ?? {
      serverName: this.defaultMcpServerName,
      name: this.defaultMcpServerName,
      type: "remote",
      url: this.defaultMcpUrl,
      headers: this.defaultAesirApiKey ? { Authorization: `Bearer ${this.defaultAesirApiKey}` } : {},
      oauth: false,
      protocol: "auto",
    }
    const serverName = mcp.serverName ?? mcp.name ?? this.defaultMcpServerName

    // §3.2 Attach the Aesir Streamable-HTTP MCP server before prompting.
    const mcpTokenPresent = Object.keys(mcp.headers ?? {}).length > 0
    if (mcpTokenPresent) {
      const put = await this.requestJson(
        "PUT",
        `/api/experimental/mcp/${encodeURIComponent(serverName)}${locationParam}`,
        {
          config: {
            type: "remote",
            url: mcp.url ?? this.defaultMcpUrl,
            headers: mcp.headers ?? {},
            oauth: false,
            protocol: "auto",
          },
        },
        signal,
      ).catch((e) => {
        throwIfAborted()
        req.onEvent?.({ kind: "tech", message: `MCP attach failed: ${errorMessageOf(e)}` })
        return null
      })
      void put
      // Poll GET /api/mcp until connected (tool discovery is async).
      const deadline = Date.now() + this.mcpConnectedTimeoutMs
      let connected = false
      while (Date.now() < deadline && !signal.aborted) {
        try {
          const res = await this.requestJson("GET", `/api/mcp${locationParam}`, undefined, signal)
          const data = asRecord(res.json).data
          const list = Array.isArray(data) ? (data as AnyRecord[]) : []
          const entry = list.find((e) => e.name === serverName)
          const statusRec = asRecord(entry?.status)
          if (statusRec.status === "connected") {
            connected = true
            break
          }
        } catch {
          throwIfAborted()
        }
        await sleepAbortable(this.pollIntervalMs, signal)
      }
      if (!connected && !signal.aborted) {
        req.onEvent?.({ kind: "tech", message: `MCP server "${serverName}" not connected yet; proceeding` })
      }
    }

    // §3.1 Best-effort model validation: if the provider/model was just written
    // to `opencode.json`, OpenCode's file watcher may take ~100-500ms to emit
    // `provider.updated`. Poll `/api/model` briefly until the model appears so
    // we do not immediately fail with `provider.no-route` during config reload
    // (never hard-fail if the snapshot still omits it after the grace period).
    try {
      const modelDeadline = Date.now() + this.modelReadyTimeoutMs
      let found = false
      let sawNonEmptyList = false
      for (;;) {
        const models = await this.requestJson("GET", `/api/model${locationParam}`, undefined, signal)
        const data = asRecord(models.json).data
        const list = Array.isArray(data) ? (data as AnyRecord[]) : isRecordLike(data) ? [data as AnyRecord] : []
        if (list.length === 0) break
        sawNonEmptyList = true
        found = list.some(
          (m) =>
            (m.providerID ?? m.provider_id ?? m.providerId) === req.providerID &&
            (m.id ?? m.modelID ?? m.modelId) === req.modelId,
        )
        if (found || Date.now() >= modelDeadline || signal.aborted) break
        await sleepAbortable(Math.min(50, Math.max(10, this.pollIntervalMs)), signal)
      }
      if (sawNonEmptyList && !found && !signal.aborted) {
        req.onEvent?.({ kind: "tech", message: `model ${req.providerID}/${req.modelId} not in /api/model snapshot yet` })
      }
    } catch {
      throwIfAborted()
    }

    throwIfAborted()
    await mkdir(req.cwd, { recursive: true }).catch(() => undefined)

    // §3.3 Create the (fresh) session with locked-down permissions.
    const created = await this.requestJson(
      "POST",
      "/api/session",
      {
        title: req.title,
        model: { providerID: req.providerID, id: req.modelId },
        location: { directory: req.cwd },
        permissions: req.permissions,
      },
      signal,
    )
    if (!created.ok) {
      throw new Error(`session create failed (${created.status}): ${errorMessageOf(asRecord(created.json).error ?? created.json)}`)
    }
    const sessionData = asRecord(asRecord(created.json).data ?? created.json)
    const sessionId = String(sessionData.id ?? "")
    if (!sessionId) throw new Error("session create returned no session id")
    req.onSessionCreated?.(sessionId)
    req.onEvent?.({ kind: "info", sessionId, message: `session ${sessionId} created` })

    const waitLoopAbort = new AbortController()
    let currentWaitController: AbortController | null = null
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    const runningEntry: RunningOpenCodeSession = {
      sessionId,
      abortWait: () => {
        waitLoopAbort.abort()
        currentWaitController?.abort()
      },
      interrupt: async () => {
        await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}, undefined).catch(
          () => undefined,
        )
      },
    }
    this.running.set(sessionId, runningEntry)

    let toolCalls = 0
    // Hard per-unit budget enforcement (server-tunable via client_policy).
    type BudgetReason = "check_budget_exceeded" | "turn_budget_exceeded" | "session_timeout"
    const clampNum = (v: number | undefined, b: { def: number; min: number; max: number }) =>
      typeof v === "number" && Number.isFinite(v) && v > 0
        ? Math.max(b.min, Math.min(b.max, Math.trunc(v)))
        : b.def
    const budget = {
      maxChecks: clampNum(req.budget?.maxChecks, POLICY_BOUNDS.maxChecksPerUnit),
      maxTurns: clampNum(req.budget?.maxTurns, POLICY_BOUNDS.maxTurnsPerUnit),
      timeoutMs:
        typeof req.budget?.timeoutMs === "number" && Number.isFinite(req.budget.timeoutMs) && req.budget.timeoutMs > 0
          ? Math.max(60_000, Math.min(POLICY_BOUNDS.unitTimeoutMs.max, Math.trunc(req.budget.timeoutMs)))
          : typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
            ? Math.max(60_000, Math.min(POLICY_BOUNDS.unitTimeoutMs.max, Math.trunc(req.timeoutMs)))
            : POLICY_BOUNDS.unitTimeoutMs.def,
    }
    const CHECKER_RE = /(?:^|[\s"'&])(?:[^\s"']*[\\/])?scripts[\\/]nwn2check\.py(?=[\s"]|$)/i
    let checkRuns = 0
    const checkKeys = new Set<string>()
    let v2Steps = 0
    const v2StepKeys = new Set<string>()
    let v1Turns = 0
    const v1TurnIds = new Set<string>()
    const currentTurns = () => Math.max(v2Steps, v1Turns)
    let budgetTrip: BudgetReason | null = null
    let pendingTrip: BudgetReason | null = null
    const submitCalls = new Set<string>()
    let bestDraft: { source: string; pct: number; sha: string } | undefined
    let draftCapture: Promise<void> = Promise.resolve()

    // P0-2: tool calls are correlated by call id so a MATCH-BYTES verdict is
    // read from a real `nwn2check.py --json` result and `submitted` from a
    // successful MCP submit result — never from prose or a rejected submit.
    const toolCallsById = new Map<string, { name?: string; command?: string }>()
    let matchVerdict: CheckerVerdict | undefined
    let mcpSubmitted = false

    let terminalOutcome: string | null = null
    let serverTerminalConfirmed = false
    let resolveTerminal: () => void = () => undefined
    const terminalPromise = new Promise<void>((r) => {
      resolveTerminal = r
    })

    let pendingSubmitTimer: ReturnType<typeof setTimeout> | undefined
    const tripBudget = (reason: BudgetReason) => {
      if (budgetTrip || terminalOutcome) return
      if (submitCalls.size > 0 && reason !== "session_timeout") {
        pendingTrip ??= reason
        if (!pendingSubmitTimer) {
          pendingSubmitTimer = setTimeout(() => {
            if (pendingTrip) {
              submitCalls.clear()
              tripBudget(pendingTrip)
            }
          }, 30_000)
        }
        return
      }
      budgetTrip = reason
      terminalOutcome = "budget_exceeded"
      this.notifyActivity(req, {
        kind: "budget",
        type: "budget",
        reason,
        check_runs: checkRuns,
        turns: currentTurns(),
        sessionId,
        binary: req.binary,
        unit: req.unit,
        current_action: `Stopping: ${reason.replaceAll("_", " ")}`,
        message: `Budget reached (${reason.replaceAll("_", " ")})`,
      })
      void runningEntry.interrupt().catch(() => undefined)
      runningEntry.abortWait()
      resolveTerminal()
    }
    const countCheck = (key: string, command: string) => {
      if (!CHECKER_RE.test(command) || /--report-caps|--doctor/i.test(command) || checkKeys.has(key)) return
      checkKeys.add(key)
      checkRuns++
      this.notifyActivity(req, {
        kind: "compiling",
        type: "compiling",
        check_runs: checkRuns,
        turns: currentTurns(),
        sessionId,
        binary: req.binary,
        unit: req.unit,
        phase: "compiling",
        current_action: `Compiling with VC++ 2005 (check ${checkRuns}/${budget.maxChecks})…`,
        message: `Compiling with VC++ 2005 (check ${checkRuns}/${budget.maxChecks})…`,
      })
      if (checkRuns > budget.maxChecks) tripBudget("check_budget_exceeded")
    }
    const afterTurn = () => {
      if (currentTurns() >= budget.maxTurns) tripBudget("turn_budget_exceeded")
    }

    const isAcceptedSubmitOutput = (output: string): boolean => {
      const trimmed = output.trim()
      if (!trimmed) return true // legacy mock drivers with empty output
      const firstBrace = trimmed.indexOf("{")
      const lastBrace = trimmed.lastIndexOf("}")
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>
          if (parsed.error || parsed.isError === true || parsed.ok === false) return false
          return true
        } catch {
          /* fall through */
        }
      }
      return !/\b(error|no_claim|hash_mismatch|refused|submit_paused|rate_limited|rejected)\b/i.test(trimmed)
    }

    const onToolResult = (name: string, command: string, output: string, type: string, callKey?: string) => {
      if (/(?:^|_)submit$/i.test(name)) {
        if (callKey) submitCalls.delete(callKey)
        if (!mcpSubmitted && isAcceptedSubmitOutput(output)) {
          mcpSubmitted = true
          this.notifyActivity(req, {
            kind: "submitted",
            type,
            sessionId,
            binary: req.binary,
            unit: req.unit,
            phase: "submitting",
            submitted: true,
            current_action: `Submitted ${req.binary} ${req.unit}`,
            action: `Submitted ${req.binary} ${req.unit}`,
            steps: toolCalls,
            message: `Submitted ${req.unit}`,
          })
        }
        if (pendingTrip && submitCalls.size === 0) tripBudget(pendingTrip)
        return
      }
      if (!/nwn2check\.py/i.test(command)) return
      const verdict = parseCheckerVerdict(output, req.binary, req.unit)
      if (!verdict) return
      if (verdict.verdict === "MATCH-BYTES") matchVerdict = verdict
      const pct =
        verdict.verdict === "MATCH-BYTES"
          ? 100
          : (typeof (verdict as AnyRecord).overall_match_pct === "number"
              ? ((verdict as AnyRecord).overall_match_pct as number)
              : typeof (verdict as AnyRecord).match_pct === "number"
                ? ((verdict as AnyRecord).match_pct as number)
                : typeof verdict.diff_bytes === "number" && typeof req.size === "number" && req.size > 0
                  ? Math.max(0, 100 * (1 - verdict.diff_bytes / req.size))
                  : undefined)
      if (pct !== undefined && pct > (bestDraft?.pct ?? -1) && typeof verdict.src_sha256 === "string") {
        const want = verdict.src_sha256.toLowerCase()
        draftCapture = draftCapture.then(async () => {
          const st = await stat(req.sourcePath).catch(() => null)
          if (!st || st.size > 256 * 1024) return
          const src = await readFile(req.sourcePath, "utf8").catch(() => undefined)
          if (src !== undefined && sha256Text(src) === want) {
            bestDraft = { source: src, pct, sha: want }
          }
        })
      }
      if (checkRuns >= budget.maxChecks && !matchVerdict) {
        tripBudget("check_budget_exceeded")
      }
    }
    // -- Live token meter + quip dedupe (per session; see TokenMeter) --
    const tokenMeter = new TokenMeter()
    const seenQuips = new Set<string>()
    const partEst = new Map<string, number>()
    let lastQuipAt = 0
    const modelLabel = req.claimModel || (req.providerID && req.modelId ? `${req.providerID}:${req.modelId}` : req.modelId || "")
    const emitTokens = (estimated: boolean, ts: number) => {
      const snap = tokenMeter.snapshot(ts)
      this.notifyActivity(req, {
        kind: "tokens",
        type: "tokens",
        sessionId,
        binary: req.binary,
        unit: req.unit,
        tokens_input: snap.tokens_input,
        tokens_output: snap.tokens_output,
        tokens_reasoning: snap.tokens_reasoning,
        total_tokens: snap.total_tokens,
        tokens_per_sec: snap.tokens_per_sec,
        estimated,
      })
    }
    const bumpPartEstimate = (
      key: string,
      text: string,
      mode: "delta" | "full",
      kind: "output" | "reasoning",
      messageId: string | undefined,
      ts: number,
    ) => {
      if (!text) return
      const est = estimateTokensForText(text)
      if (est <= 0) return
      const prev = partEst.get(key) ?? 0
      const next = mode === "delta" ? prev + est : Math.max(prev, est)
      if (next <= prev) return
      partEst.set(key, next)
      tokenMeter.addEstimate(kind, next - prev, { messageId, ts })
      emitTokens(true, ts)
    }
    const considerQuips = (text: string, ts: number) => {
      if (!text) return
      for (const quip of extractQuips(text)) {
        if (seenQuips.has(quip)) continue
        if (ts - lastQuipAt < 2_000) continue // light throttle: do not burn seenQuips before emitting
        seenQuips.add(quip)
        lastQuipAt = ts
        this.notifyQuip(req, { text: quip, model: modelLabel })
      }
    }
    // Bug #2: capture the structured provider/session error so a failed
    // FIRST turn (401 invalid_api_key etc.) surfaces as outcome "failed"
    // with {type,status,message} instead of a silent "crashed"/giveup.
    let structuredError: SessionStructuredError | undefined
    const captureErrorObject = (candidate: unknown): void => {
      if (structuredError || !candidate) return
      if (typeof candidate === "string") {
        if (candidate.trim()) structuredError = { message: candidate.trim() }
        return
      }
      if (typeof candidate !== "object" || Array.isArray(candidate)) return
      const errRec = asRecord(candidate)
      const type = typeof errRec.type === "string" ? errRec.type : undefined
      const message = typeof errRec.message === "string" ? errRec.message : undefined
      const status =
        typeof errRec.status === "number"
          ? errRec.status
          : typeof errRec.statusCode === "number"
            ? errRec.statusCode
            : undefined
      if (type === undefined && message === undefined && status === undefined) return
      const body =
        errRec.response && typeof errRec.response === "object" && !Array.isArray(errRec.response)
          ? (errRec.response as Record<string, unknown>).body
          : undefined
      const retryAfterMs =
        typeof errRec.retryAfterMs === "number" && Number.isFinite(errRec.retryAfterMs) && errRec.retryAfterMs > 0
          ? errRec.retryAfterMs
          : undefined
      structuredError = {
        ...(type !== undefined ? { type } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(typeof body === "string" ? { response: { body } } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      }
    }
    // Only extract explicit `.error` / `.info.error` unless `allowBare` is true
    // (on explicit failure events like `session.execution.failed`). Otherwise a
    // healthy assistant message `{ type: "assistant", text: "..." }` would be
    // misclassified as `{ type: "assistant" }` error.
    const captureError = (candidate: unknown, allowBare = false): void => {
      if (structuredError || !candidate || typeof candidate !== "object" || Array.isArray(candidate)) return
      const rec = asRecord(candidate)
      if (rec.error !== undefined) {
        captureErrorObject(rec.error)
        return
      }
      if (rec.info && typeof rec.info === "object" && asRecord(rec.info).error !== undefined) {
        captureErrorObject(asRecord(rec.info).error)
        return
      }
      if (allowBare) {
        captureErrorObject(rec)
      }
    }

    const onAbort = () => {
      void runningEntry.interrupt().catch(() => undefined)
      runningEntry.abortWait()
      resolveTerminal()
    }
    signal.addEventListener("abort", onAbort, { once: true })

    // Dedicated SSE abort controller so /api/event never leaks past run exit,
    // plus sseReady so POST /prompt waits briefly for the stream to connect.
    const sseAbort = new AbortController()
    const onSseAbort = () => sseAbort.abort()
    signal.addEventListener("abort", onSseAbort, { once: true })
    let markSseReady!: () => void
    const sseReady = new Promise<void>((r) => {
      markSseReady = r
    })
    const budgetTimer = setTimeout(() => tripBudget("session_timeout"), budget.timeoutMs)

    // SSE observation (fetch + reader — EventSource cannot set auth headers).
    const ssePromise = (async () => {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/api/event`, {
          headers: this.headers({ Accept: "text/event-stream" }),
          signal: sseAbort.signal,
        })
        const body = (res as Response).body as ReadableStream<Uint8Array> | null
        if (!body || typeof body.getReader !== "function") {
          markSseReady()
          return
        }
        reader = body.getReader()
        markSseReady()
        const decoder = new TextDecoder()
        let buffer = ""
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let idx: number
          while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx).trim()
            buffer = buffer.slice(idx + 1)
            if (!line.startsWith("data:")) continue
            const jsonText = line.slice(5).trim()
            if (!jsonText) continue
            let evt: AnyRecord
            try {
              evt = JSON.parse(jsonText) as AnyRecord
            } catch {
              continue
            }
            const data = asRecord(evt.data)
            const eventSession = String(data.sessionID ?? data.sessionId ?? evt.sessionID ?? "")
            if (eventSession && eventSession !== sessionId) continue
            const type = String(evt.type ?? "")
            const nowTs = Date.now()
            // V2 tool lifecycle: name on input.started, input on called,
            // output (content text) on success; all keyed by call `id`.
            // Canonical wire (schema session-event Tool.*): started carries
            // `name`, called carries `input` + `executed`, success carries
            // `content` + `executed` (no name/input) — correlate by `id`,
            // and never drop a success just because its `id` was unseeded.
            const callId = typeof data.id === "string" ? data.id : ""
            if (type === "session.tool.input.started" || type === "session.tool.called") {
              if (callId) {
                const entry = toolCallsById.get(callId) ?? {}
                if (typeof data.name === "string" && data.name) entry.name = data.name
                const command = asRecord(data.input).command
                if (typeof command === "string") entry.command = command
                toolCallsById.set(callId, entry)
                if (type === "session.tool.called") {
                  if (entry.name && /(?:^|_)submit$/i.test(entry.name)) submitCalls.add(callId)
                  if (typeof entry.command === "string") countCheck(callId, entry.command)
                }
              }
            } else if (type === "session.tool.success" || type === "session.tool.failed" || type === "session.tool.error") {
              const entry = callId ? toolCallsById.get(callId) : undefined
              const output = (Array.isArray(data.content) ? (data.content as unknown[]) : [])
                .map((c) => asRecord(c))
                .filter((c) => c.type === "text" && typeof c.text === "string")
                .map((c) => c.text as string)
                .join("\n")
              const successCommand = asRecord(data.input).command
              const resolvedCmd = entry?.command ?? (typeof successCommand === "string" ? successCommand : "")
              const resolvedName = entry?.name ?? String(data.name ?? "")
              if (resolvedCmd) countCheck(callId || String(evt.id ?? `chk_${checkRuns}`), resolvedCmd)
              if (type === "session.tool.success") {
                onToolResult(resolvedName, resolvedCmd, output, type, callId || undefined)
              } else if (callId) {
                submitCalls.delete(callId)
                if (pendingTrip && submitCalls.size === 0) tripBudget(pendingTrip)
              }
              if (callId) toolCallsById.delete(callId)
            }
            // V1-style projection: one completed tool part carries all three.
            const toolPart = asRecord(data.part)
            const toolState = asRecord(toolPart.state)
            if (type === "message.part.updated" && toolPart.type === "tool") {
              const command = asRecord(toolState.input).command
              const v1CallKey = String(toolPart.callID ?? toolPart.id ?? evt.id ?? "")
              if (typeof command === "string" && (toolState.status === "running" || toolState.status === "completed" || toolState.status === "error")) {
                countCheck(v1CallKey || `v1_${checkRuns}`, command)
              }
              if (toolState.status === "completed") {
                onToolResult(
                  String(toolPart.tool ?? ""),
                  typeof command === "string" ? command : "",
                  typeof toolState.output === "string" ? toolState.output : "",
                  type,
                  v1CallKey || undefined,
                )
              }
            }
            // Count completed assistant turns for hard turn-cap enforcement.
            if (type === "session.step.ended" || type === "session.step.failed") {
              const stepKey =
                typeof evt.id === "string" && evt.id
                  ? evt.id
                  : `${extractEventMessageId(evt) ?? "anon"}:${v2Steps}`
              if (!v2StepKeys.has(stepKey)) {
                v2StepKeys.add(stepKey)
                v2Steps++
                afterTurn()
              }
            } else if (type === "message.updated") {
              const info = asRecord(data.info)
              const done = typeof asRecord(info.time).completed === "number" || typeof info.finish === "string"
              if (info.role === "assistant" && done && typeof info.id === "string" && !v1TurnIds.has(info.id)) {
                v1TurnIds.add(info.id)
                v1Turns++
                afterTurn()
              }
            }
            // -- Live tokens + quips from every relevant event shape --
            // Per-message official usage lives on OpenCode v2 `session.step.ended`
            // / `session.step.failed` / `session.compaction.{ended,failed}` and
            // V1 `message.updated` / `message.part.updated`. NEVER feed cumulative
            // session summary events (`session.usage.updated`, `session.updated`)
            // into `TokenMeter.applyUsage` — those carry running session totals
            // with fresh event IDs and would cause quadratic O(N^2) inflation.
            const isCompactionUsageEvent =
              type === "session.compaction.ended" || type === "session.compaction.failed"
            const isPerMessageUsageEvent =
              type === "session.step.ended" ||
              type === "session.step.failed" ||
              isCompactionUsageEvent ||
              type === "message.updated" ||
              type === "message.part.updated"
            const officialUsage = isPerMessageUsageEvent ? extractTokenUsage(evt) : {}
            if (
              officialUsage.input !== undefined ||
              officialUsage.output !== undefined ||
              officialUsage.reasoning !== undefined ||
              officialUsage.total !== undefined
            ) {
              const reconciledUsage =
                isCompactionUsageEvent && !officialUsage.messageId && typeof evt.id === "string" && evt.id
                  ? { ...officialUsage, messageId: `compaction:${evt.id}` }
                  : officialUsage
              tokenMeter.applyUsage(reconciledUsage, nowTs)
              emitTokens(false, nowTs)
            }
            const part = asRecord(data.part)
            const partType = String(part.type ?? "")
            const partText = typeof part.text === "string" ? part.text : ""
            const streamMessageId = extractEventMessageId(evt) ?? officialUsage.messageId
            const v2Ord = typeof data.ordinal === "number" ? String(data.ordinal) : "_"
            const v1PartKey = String(data.partID ?? part.id ?? "_")
            if (type === "session.text.delta") {
              const deltaText = typeof data.delta === "string" ? data.delta : ""
              bumpPartEstimate(`out:${streamMessageId ?? "anon"}:${v2Ord}`, deltaText, "delta", "output", streamMessageId, nowTs)
            } else if (type === "session.text.ended") {
              const fullText = typeof data.text === "string" ? data.text : ""
              bumpPartEstimate(`out:${streamMessageId ?? "anon"}:${v2Ord}`, fullText, "full", "output", streamMessageId, nowTs)
              considerQuips(fullText, nowTs)
            } else if (type === "session.reasoning.delta") {
              const deltaText = typeof data.delta === "string" ? data.delta : ""
              bumpPartEstimate(`reas:${streamMessageId ?? "anon"}:${v2Ord}`, deltaText, "delta", "reasoning", streamMessageId, nowTs)
            } else if (type === "session.reasoning.ended") {
              const fullText = typeof data.text === "string" ? data.text : ""
              bumpPartEstimate(`reas:${streamMessageId ?? "anon"}:${v2Ord}`, fullText, "full", "reasoning", streamMessageId, nowTs)
            } else if (type === "message.part.delta") {
              const deltaText = typeof data.delta === "string" ? data.delta : ""
              const field = String(data.field ?? "")
              const kind: "output" | "reasoning" =
                field === "reasoning" || partType === "reasoning" ? "reasoning" : "output"
              bumpPartEstimate(`${kind}:${streamMessageId ?? "anon"}:${v1PartKey}`, deltaText, "delta", kind, streamMessageId, nowTs)
              if (kind === "output") considerQuips(deltaText, nowTs)
            } else if (type === "message.part.updated" && (partType === "text" || partType === "reasoning")) {
              const kind: "output" | "reasoning" = partType === "reasoning" ? "reasoning" : "output"
              bumpPartEstimate(`${kind}:${streamMessageId ?? "anon"}:${v1PartKey}`, partText, "full", kind, streamMessageId, nowTs)
              if (kind === "output") considerQuips(partText, nowTs)
            }
            // Extract any match-% a tool result may carry (nwn2check JSON/text).
            const pctCandidates = [
              typeof data.matchPct === "number" ? data.matchPct : undefined,
              typeof data.bestPct === "number" ? data.bestPct : undefined,
              typeof data.pct === "number" ? data.pct : undefined,
            ]
            const textBlob = [
              typeof data.text === "string" ? data.text : "",
              typeof data.output === "string" ? data.output : "",
              typeof data.result === "string" ? data.result : "",
              typeof data.message === "string" ? data.message : "",
            ].join("\n")
            const pctMatch = textBlob.match(/(\d+(?:\.\d+)?)\s*%/)
            const observedPct =
              pctCandidates.find((v) => typeof v === "number") ??
              (pctMatch ? Number(pctMatch[1]) : undefined)
            const isTool =
              type.startsWith("session.tool") ||
              type.includes("tool.called") ||
              type.includes("tool.input") ||
              type.includes("tool.result") ||
              type.includes("tool.completed")
            const isAssistant =
              type.includes("message.updated") ||
              type.includes("assistant") ||
              type.includes("session.updated")
            if (isTool) {
              toolCalls++
              const toolName = String(
                data.name ?? data.tool ?? data.toolName ?? (data.tool ? String(data.tool) : ""),
              )
              const isCheck = /nwn2check|nwn2lint/i.test(toolName) || /nwn2check|nwn2lint|MATCH-BYTES/i.test(textBlob)
              const baseAction = describeToolActivity(toolName, req.binary, req.unit, req.size)
              this.notifyActivity(req, {
                kind: isCheck ? "compiling" : "tool",
                type,
                name: toolName,
                tool: toolName,
                sessionId,
                binary: req.binary,
                unit: req.unit,
                phase: isCheck ? "compiling" : /submit/i.test(toolName) ? "submitting" : "thinking",
                current_action: baseAction,
                action: baseAction,
                steps: toolCalls,
                checks: isCheck ? 1 : 0,
                ...(typeof observedPct === "number" && Number.isFinite(observedPct)
                  ? { bestPct: observedPct, matchPct: observedPct }
                  : {}),
                message: baseAction,
                data,
              })
            } else if (/submit/i.test(type)) {
              this.notifyActivity(req, {
                kind: "submitting",
                type,
                sessionId,
                binary: req.binary,
                unit: req.unit,
                phase: "submitting",
                current_action: `Submitting ${req.binary} ${req.unit}…`,
                action: `Submitting ${req.binary} ${req.unit}…`,
                steps: toolCalls,
                message: `Submitting ${req.unit}…`,
                data,
              })
            } else if (isAssistant) {
              this.notifyActivity(req, {
                kind: "thinking",
                type,
                sessionId,
                binary: req.binary,
                unit: req.unit,
                phase: "thinking",
                current_action: "AI reading assembly & writing C++…",
                action: "AI reading assembly & writing C++…",
                steps: toolCalls,
                ...(typeof observedPct === "number" && Number.isFinite(observedPct)
                  ? { bestPct: observedPct, matchPct: observedPct }
                  : {}),
                message: "AI reading assembly & writing C++…",
                data,
              })
            }
            if (type === "permission.asked") {
              const requestId = String(data.requestID ?? data.id ?? "")
              if (requestId) {
                void this.requestJson(
                  "POST",
                  `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
                  { decision: "reject" },
                  undefined,
                ).catch(() => undefined)
              }
            }
            // Bug #2: harvest structured errors from every event shape
            // (`session.execution.failed` data.error, status/message
            // `session.idle` on V1-ish streams, `message.updated` info.error).
            if (
              type === "session.execution.failed" ||
              type === "session.idle" ||
              type === "message.updated" ||
              type === "session.error"
            ) {
              const isExplicitErrorEvent = type === "session.execution.failed" || type === "session.error"
              captureError(data, isExplicitErrorEvent)
            }
            if (!budgetTrip) {
              if (type === "session.execution.succeeded") {
                serverTerminalConfirmed = true
                terminalOutcome = "completed"
                resolveTerminal()
              } else if (type === "session.execution.failed") {
                serverTerminalConfirmed = true
                terminalOutcome = "failed"
                resolveTerminal()
              } else if (type === "session.execution.interrupted") {
                serverTerminalConfirmed = true
                terminalOutcome = signal.aborted ? "aborted" : "interrupted"
                resolveTerminal()
              }
            }
          }
        }
      } catch {
        /* SSE is best-effort; the wait endpoint below is authoritative */
      } finally {
        markSseReady()
      }
    })()
    void ssePromise

    try {
      // Wait briefly for /api/event SSE stream to connect before prompting so
      // early turn-1 deltas/events are not missed.
      await Promise.race([sseReady, sleepAbortable(2_000, signal)])
      // §3.5 Prompt (ack-only), then wait for idle.
      const prompted = await this.requestJson(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/prompt`,
        { text: req.prompt, metadata: { aesirBinary: req.binary, aesirUnit: req.unit, agentId: req.agentId } },
        signal,
      )
      if (!prompted.ok) {
        throw new Error(`session prompt failed (${prompted.status})`)
      }

      // Resilient /wait loop: a dropped socket or transient non-2xx (e.g. 408,
      // 502, 503, 504) must NEVER resolve the session early and strand a live
      // OpenCode session behind a given-up claim. Only a 2xx /wait response,
      // a confirmed terminal SSE event, a 404 (session gone), budget trip, or
      // explicit abort may resolve `terminalPromise`.
      const waitLoopPromise = (async () => {
        for (let attempt = 0; !signal.aborted && !waitLoopAbort.signal.aborted && !budgetTrip; attempt++) {
          if (attempt > 0 && terminalOutcome) break
          currentWaitController = new AbortController()
          const onLoopAbort = () => currentWaitController?.abort()
          waitLoopAbort.signal.addEventListener("abort", onLoopAbort, { once: true })
          try {
            const res = await this.requestJson(
              "POST",
              `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`,
              {},
              currentWaitController.signal,
            )
            if (res.ok) {
              serverTerminalConfirmed = true
              if (!terminalOutcome) terminalOutcome = signal.aborted ? "aborted" : "completed"
              resolveTerminal()
              break
            }
            if (res.status === 404) {
              if (!terminalOutcome) terminalOutcome = "failed"
              resolveTerminal()
              break
            }
          } catch {
            if (signal.aborted) {
              if (!terminalOutcome) terminalOutcome = "aborted"
              resolveTerminal()
              break
            }
          } finally {
            waitLoopAbort.signal.removeEventListener("abort", onLoopAbort)
          }
          if (signal.aborted || waitLoopAbort.signal.aborted || budgetTrip || terminalOutcome) break
          if (this.waitRetryDelayMs > 0) {
            await sleepAbortable(this.waitRetryDelayMs, waitLoopAbort.signal)
          } else {
            await new Promise<void>((r) => setTimeout(r, 0))
          }
        }
      })()
      void waitLoopPromise

      await terminalPromise
      runningEntry.abortWait()
      // §3.6 Zombie-session guard: on abort, budget trip, or any exit without
      // confirmed terminal SSE / 2xx /wait, interrupt explicitly before
      // returning so no zombie OpenCode session can ever outlive its claim.
      if (signal.aborted || budgetTrip || !serverTerminalConfirmed) {
        await Promise.race([runningEntry.interrupt().catch(() => undefined), sleepAbortable(5_000)])
        if (signal.aborted && !budgetTrip && (!terminalOutcome || terminalOutcome === "completed")) {
          terminalOutcome = "aborted"
        }
      }
    } finally {
      clearTimeout(budgetTimer)
      if (pendingSubmitTimer) clearTimeout(pendingSubmitTimer)
      sseAbort.abort()
      signal.removeEventListener("abort", onSseAbort)
      signal.removeEventListener("abort", onAbort)
      try {
        runningEntry.abortWait()
      } catch {
        /* ignore */
      }
      try {
        await (reader as unknown as ReadableStreamDefaultReader<Uint8Array> | null)?.cancel()
      } catch {
        /* ignore */
      }
      this.running.delete(sessionId)
    }

    await draftCapture

    // Best-effort single final GET (with 5s timeout) for result text,
    // structured errors, quips, and official usage reconciliation.
    let text = ""
    try {
      const msg = await this.requestJson(
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/message?type=assistant&limit=1`,
        undefined,
        AbortSignal.timeout(5_000),
      )
      const data = asRecord(msg.json).data
      const first = Array.isArray(data) ? asRecord(data[0]) : asRecord(data)
      text = String(first.text ?? "")
      if (!text && Array.isArray(first.content)) {
        text = (first.content as AnyRecord[])
          .filter((p) => p.type === "text" || typeof p.text === "string")
          .map((p) => String(p.text ?? ""))
          .join("\n")
      }
      if (!text && Array.isArray(first.parts)) {
        text = (first.parts as AnyRecord[]).map((p) => String(p.text ?? "")).join("\n")
      }
      // Bug #2: the final assistant message may carry the error instead of
      // text (`first.error` or `first.info.error`). Never treat `first.type === "assistant"` as an error.
      captureError(first, false)
      if (structuredError && (!terminalOutcome || terminalOutcome === "completed")) {
        terminalOutcome = "failed"
      }
      // Reconcile official usage ONLY when messageId is present (never into
      // shared "anon" ledger which could double-count against assistantMessageID).
      const finalUsage = extractTokenUsage({ data: { info: first } })
      if (
        finalUsage.messageId &&
        (finalUsage.input !== undefined ||
          finalUsage.output !== undefined ||
          finalUsage.reasoning !== undefined)
      ) {
        tokenMeter.applyUsage(finalUsage, Date.now())
        emitTokens(false, Date.now())
      }
    } catch {
      /* ignore */
    }
    if (text) considerQuips(text, Date.now())
    if (structuredError && (!terminalOutcome || terminalOutcome === "completed")) terminalOutcome = "failed"
    if (structuredError && terminalOutcome === "crashed") terminalOutcome = "failed"
    const finalTokens = tokenMeter.snapshot()
    const finalOutcome = terminalOutcome ?? "completed"
    return {
      sessionId,
      session_id: sessionId,
      outcome: finalOutcome,
      status: finalOutcome,
      matched: mcpSubmitted || matchVerdict !== undefined,
      submitted: mcpSubmitted,
      ...(matchVerdict ? { verdict: matchVerdict } : {}),
      attempts: checkRuns > 0 ? checkRuns : toolCalls,
      check_runs: checkRuns,
      turns: currentTurns(),
      ...(bestDraft ? { best_draft: { source: bestDraft.source, pct: bestDraft.pct } } : {}),
      text: text || undefined,
      tokens_input: finalTokens.tokens_input,
      tokens_output: finalTokens.tokens_output,
      tokens_reasoning: finalTokens.tokens_reasoning,
      total_tokens: finalTokens.total_tokens,
      tokens_per_sec: finalTokens.tokens_per_sec,
      ...(budgetTrip ? { reason: budgetTrip } : {}),
      ...(structuredError ? { error: structuredError } : {}),
    }
  }

  runUnit(req: SessionRunRequest): Promise<SessionRunResult> {
    return this.run(req)
  }
}

// ---------------------------------------------------------------------------
// Pool options
// ---------------------------------------------------------------------------

export interface HybridPoolConfigLike {
  providerId?: string
  provider_id?: string
  model?: string
  modelId?: string
  model_id?: string
  workerCount?: number
  workers?: number
  maxApiCalls?: number
  max_api_calls_session?: number
  maxMatches?: number
  max_matches_session?: number
  gameDir?: string
  game_dir?: string
  aesirApiKey?: string
  apiKey?: string
  directory?: string
  [key: string]: unknown
}

export interface AesirHybridPoolOptions {
  coordClient?: CoordClientLike
  client?: CoordClientLike
  coord?: CoordClientLike
  config?: HybridPoolConfigLike
  workspace?: string
  workspaceDir?: string
  workspaceRoot?: string
  directory?: string
  providerId?: string
  provider_id?: string
  model?: string
  modelId?: string
  model_id?: string
  modelID?: string
  hostname?: string
  hostName?: string
  /** Per-instance discriminator for agent_id salting (defaults to AESIR_INSTANCE_ID). */
  instanceId?: string | null
  instance_id?: string | null
  machineId?: string | null
  machine_id?: string | null
  agentIdPrefix?: string | null
  agent_id_prefix?: string | null
  /** Optional list of OpenCode provider IDs for in-process multi-key round-robin & failover. */
  opencodeProviderIds?: string[]
  /** 24/7 continuous headless resilience mode (defaults to AESIR_CONTINUOUS=1). */
  continuous?: boolean
  /** Optional band selection strategy: "drain" (desktop default) or "spread" (weighted across all unlocked binaries & size bands; default in continuous/Colab mode). */
  bandStrategy?: "drain" | "spread"
  /** Optional priority override for binary picking (defaults to AESIR_PREFERRED_BINARIES). */
  preferredBinaries?: string[]
  /** Optional priority override for size bands (defaults to AESIR_PREFERRED_BANDS). */
  preferredBands?: string[]
  customBaseUrl?: string
  workerCount?: number
  workers?: number
  tierMaxClaims?: number
  cpuCount?: number
  hardCap?: number
  maxMatches?: number
  max_matches_session?: number
  maxApiCalls?: number
  max_api_calls_session?: number
  maxAttemptsPerUnit?: number
  gameDir?: string
  game_dir?: string
  aesirApiKey?: string
  apiKey?: string
  sessionDriver?: SessionDriver
  driver?: SessionDriver
  opencodeDriver?: SessionDriver
  /** `(workspace, python, opts) => caps` — defaults to kit_setup.runReportCaps. */
  runReportCaps?: (
    workspace: string,
    python: unknown,
    opts: AnyRecord,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>
  reportCaps?: (...args: unknown[]) => Promise<Record<string, unknown>> | Record<string, unknown>
  capsForWorker?: (identity: AgentIdentity) => Promise<Record<string, unknown>> | Record<string, unknown>
  /** Static caps bypassing report-caps (tests / externally-attested hosts). */
  caps?: Record<string, unknown>
  sessionCaps?: Record<string, unknown>
  pythonCommand?: unknown
  python?: unknown
  py?: unknown
  buildUnitSolvePrompt?: BuildUnitSolvePromptFn
  promptBuilder?: BuildUnitSolvePromptFn
  buildPrompt?: BuildUnitSolvePromptFn
  buildAesirSessionPermissions?: BuildAesirSessionPermissionsFn
  permissionsBuilder?: BuildAesirSessionPermissionsFn
  buildPermissions?: BuildAesirSessionPermissionsFn
  onEvent?: HybridPoolListener
  listener?: HybridPoolListener
  unitTimeoutMs?: number
  sessionTimeoutMs?: number
  timeoutMs?: number
  shutdownTimeoutMs?: number
  stopTimeoutMs?: number
  giveupTimeoutMs?: number
  pollDelayMs?: number
  /** Delay before re-checking bands when none matched (default 10s, anti-spin). */
  noOpenBandBackoffMs?: number
  /** Base delay before retrying after a provider 429 / rate-limit failure (default 15s, exponential up to 120s). */
  rateLimitBackoffMs?: number
  /** Maximum delay cap for provider rate-limit exponential backoff (default 120s). */
  rateLimitBackoffMaxMs?: number
  /** Consecutive instant provider/session failures before stopping the pool (default 3). */
  maxConsecutiveInstantFailures?: number
  /** Base backoff (ms) between consecutive instant failures before fatal stop (default 500 ms). */
  instantFailureBackoffMs?: number
  /** TTL for a locally exhausted slot cooldown (default 2 min). */
  slotCooldownMs?: number
  idlePollMs?: number
  startStaggerMs?: number
  /** Periodic heartbeat `progress` tick while inside a session (default 5s). */
  heartbeatMs?: number
  mcpUrl?: string
  mcpServerName?: string
  serverName?: string
  opencodeBaseUrl?: string
  serverBaseUrl?: string
  baseUrl?: string
  opencodePassword?: string
  password?: string
  fetchImpl?: typeof fetch
  cleanupPacks?: boolean
  kitVersion?: string
  [key: string]: unknown
}

/** Default check-back delay when no open band matches (anti-spin). */
export const NO_OPEN_BAND_BACKOFF_MS = 10_000

/** Default base backoff when the LLM provider returns 429 / quota / rate-limit. */
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 15_000

/** Default upper cap for exponential provider rate-limit backoff (2 minutes). */
export const DEFAULT_RATE_LIMIT_BACKOFF_MAX_MS = 120_000

/** Consecutive instant provider/session failures before triggering fatal pool stop. */
export const DEFAULT_MAX_CONSECUTIVE_INSTANT_FAILURES = 3

/** Default base cooldown (ms) after an instant failure before retrying (lets config hot-reload settle). */
export const DEFAULT_INSTANT_FAILURE_BACKOFF_MS = 500

/** Session duration threshold (ms) below which a failure is classified as instant. */
export const INSTANT_FAILURE_WINDOW_MS = 10_000

/** Default TTL for a locally exhausted slot cooldown (2 minutes). */
export const SLOT_COOLDOWN_MS = 120_000

interface ActiveClaim {
  workerIndex: number
  binary: string
  unit: string
  agentId: string
  released: boolean
}

interface PromptsCache {
  mod: AesirPromptsModule | null
  loaded: boolean
}

// ---------------------------------------------------------------------------
// AesirHybridPool
// ---------------------------------------------------------------------------

export class AesirHybridPool {
  readonly workspace: string
  readonly providerId: string
  readonly opencodeProviderId: string
  readonly model: string
  readonly normalizedModel: string

  private readonly opts: AesirHybridPoolOptions
  private readonly config: HybridPoolConfigLike
  private readonly coordClient: CoordClientLike
  private readonly sessionDriver: SessionDriver
  private readonly hostName: string | undefined
  private readonly instanceId: string | null | undefined
  private readonly opencodeProviderIds: string[]
  private readonly continuous: boolean
  private readonly bandStrategy: "drain" | "spread"
  private readonly preferredBinariesOverride: string[] | undefined
  private readonly preferredBandsOverride: string[] | undefined
  private readonly maxMatches: number
  private readonly maxApiCallsCap: number
  private readonly maxAttemptsPerUnit: number
  private readonly unitTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly giveupTimeoutMs: number
  private readonly pollDelayMs: number
  private readonly noOpenBandBackoffMs: number
  private readonly rateLimitBackoffMs: number
  private readonly rateLimitBackoffMaxMs: number
  private readonly maxConsecutiveInstantFailures: number
  private readonly instantFailureBackoffMs: number
  private readonly slotCooldownMs: number
  private readonly heartbeatMs: number
  private readonly startStaggerMs: number
  private readonly mcpUrl: string
  private readonly mcpServerName: string
  private readonly aesirApiKey: string
  private readonly gameDir: string
  private readonly listeners = new Set<HybridPoolListener>()

  private abortController: AbortController | null = null
  private workerPromises: Promise<void>[] = []
  private stopPromise: Promise<void> | null = null
  private started = false
  private phase: PoolPhase = "paused"
  private slots: WorkerSlot[] = []
  private identitiesCache = new Map<number, AgentIdentity>()
  private matches = 0
  private bytes = 0
  private assists = 0
  private apiCalls = 0
  private attempts = 0
  private series: GraphSeriesPoint[] = []
  private triedUnits = new Set<string>()
  /** `${binary}|${sizeBand}` -> cooldown expiry (epoch ms); bounded TTL, never permanent. */
  private exhaustedSlots = new Map<string, number>()
  private activeClaims = new Map<number, ActiveClaim>()
  private activeSessions = new Map<
    number,
    { controller: AbortController; handle: SessionHandle }
  >()
  private lastAccountStatus: CoordStatus | null = null
  private fatalReported = false
  private fatalError: string | null = null
  private stopReason: string | null = null
  private promptsCache: PromptsCache = { mod: null, loaded: false }
  private eventSeq = 0
  // -- Live token meter + latest quip (aggregated across workers) --
  private tokenAggregator = new SessionTokenAggregator()
  private latestQuip: AesirQuip | null = null
  // -- Server-driven client_policy + single-flight kit refresh + local unit lock --
  private globalPolicy: ParsedPolicy | null = null
  private localActiveUnits = new Set<string>()
  private kitRefreshPromise: Promise<void> | null = null
  private kitRefreshTried = new Set<string>()
  private kitGeneration = 0
  // -- Provider failure & rate-limit guards (anti-churn + 24/7 continuous + multi-key) --
  private rateLimitStreak = 0
  private rateLimitUntil = 0
  private transientStreak = 0
  private transientUntil = 0
  private consecutiveInstantFailures = 0
  private instantFailureUntil = 0
  private workerKeySlot = new Map<number, number>()
  private keyRateLimitUntil = new Map<number, number>()
  private keyRateLimitStreak = new Map<number, number>()
  private deadKeySlots = new Set<number>()

  constructor(options: AesirHybridPoolOptions = {}) {
    this.opts = options
    const cfg: HybridPoolConfigLike =
      options.config && typeof options.config === "object" ? options.config : {}
    this.config = cfg
    const flat = options as AnyRecord

    // Neutral-default policy: there is no implicit provider. Hosts must pass
    // the user's validated selection (routes 400s before constructing).
    const rawProviderId =
      pickString(flat, "providerId", "provider_id") ?? pickString(cfg as AnyRecord, "providerId", "provider_id")
    if (!rawProviderId?.trim()) {
      throw new Error("AesirHybridPool requires providerId: select a provider explicitly (there is no default provider)")
    }
    const rawModel =
      pickString(flat, "model", "modelId", "model_id", "modelID") ??
      pickString(cfg as AnyRecord, "model", "modelId", "model_id") ??
      undefined

    let resolvedProviderId = rawProviderId.trim().toLowerCase()
    let resolvedModel = rawModel ?? ""
    let opencodeProviderId = rawProviderId.trim().toLowerCase()
    const customBaseUrl =
      pickString(flat, "customBaseUrl", "customBaseURL", "custom_base_url") ??
      pickString(cfg as AnyRecord, "customBaseUrl", "customBaseURL")
    try {
      const resolved = resolveProviderSelection({
        providerId: rawProviderId,
        ...(rawModel ? { model: rawModel } : {}),
        ...(customBaseUrl ? { customBaseUrl } : {}),
      })
      resolvedProviderId = resolved.providerId
      resolvedModel = resolved.model
      opencodeProviderId = resolved.opencodeProviderId
    } catch {
      // Unknown/custom provider: fall back to the raw id (identity derivation
      // still yields a distinct tag, so no agent_model collision is possible).
      if (!resolvedModel) resolvedModel = "unspecified"
    }
    this.providerId = resolvedProviderId
    this.opencodeProviderId = opencodeProviderId
    this.model = resolvedModel
    const rawInstanceId =
      flat.instanceId !== undefined
        ? (flat.instanceId as string | null)
        : flat.instance_id !== undefined
          ? (flat.instance_id as string | null)
          : flat.machineId !== undefined
            ? (flat.machineId as string | null)
            : flat.machine_id !== undefined
              ? (flat.machine_id as string | null)
              : flat.agentIdPrefix !== undefined
                ? (flat.agentIdPrefix as string | null)
                : flat.agent_id_prefix !== undefined
                  ? (flat.agent_id_prefix as string | null)
                  : pickString(cfg as AnyRecord, "instanceId", "instance_id", "machineId", "machine_id", "agentIdPrefix")
    this.instanceId = rawInstanceId
    const explicitProviderIds = Array.isArray(options.opencodeProviderIds)
      ? options.opencodeProviderIds.map((s) => String(s ?? "").trim()).filter(Boolean)
      : []
    this.opencodeProviderIds =
      explicitProviderIds.length > 0 ? Array.from(new Set(explicitProviderIds)) : [opencodeProviderId]
    const envContinuous = process.env.AESIR_CONTINUOUS?.trim().toLowerCase()
    this.continuous =
      typeof options.continuous === "boolean"
        ? options.continuous
        : envContinuous === "1" || envContinuous === "true"
    const parseCsv = (raw: string | string[] | undefined): string[] | undefined => {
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
    const rawStrategy = (options.bandStrategy ?? process.env.AESIR_BAND_STRATEGY ?? "").trim().toLowerCase()
    this.bandStrategy =
      rawStrategy === "spread"
        ? "spread"
        : rawStrategy === "drain"
          ? "drain"
          : this.continuous
            ? "spread"
            : "drain"
    this.preferredBinariesOverride = parseCsv(options.preferredBinaries ?? process.env.AESIR_PREFERRED_BINARIES)
    this.preferredBandsOverride = parseCsv(options.preferredBands ?? process.env.AESIR_PREFERRED_BANDS)
    // Normalised via worker-1 identity (cheap, deterministic).
    this.normalizedModel = deriveWorkerAgentId({
      providerId: this.providerId,
      modelId: this.model,
      workerIndex: 1,
      hostName: pickString(flat, "hostName", "hostname"),
      instanceId: this.instanceId,
    }).normalizedModel

    this.hostName = pickString(flat, "hostName", "hostname")
    this.workspace = resolve(
      pickString(flat, "workspace", "workspaceDir", "workspaceRoot", "directory") ??
        pickString(cfg as AnyRecord, "directory") ??
        join(process.cwd(), ".aesir-workspace"),
    )
    const client = options.coordClient ?? options.client ?? options.coord
    if (!client) throw new Error("AesirHybridPool requires a CoordClient (`coordClient` option)")
    this.coordClient = client

    this.aesirApiKey =
      pickString(flat, "aesirApiKey", "apiKey") ??
      pickString(cfg as AnyRecord, "aesirApiKey", "apiKey") ??
      process.env.AESIR_API_KEY ??
      ""
    this.gameDir =
      pickString(flat, "gameDir", "game_dir") ??
      pickString(cfg as AnyRecord, "gameDir", "game_dir") ??
      join(this.workspace, "game_data", "bin")

    this.maxMatches =
      pickNumber(flat, "maxMatches", "max_matches_session") ??
      pickNumber(cfg as AnyRecord, "maxMatches", "max_matches_session") ??
      50
    this.maxApiCallsCap =
      pickNumber(flat, "maxApiCalls", "max_api_calls_session") ??
      pickNumber(cfg as AnyRecord, "maxApiCalls", "max_api_calls_session") ??
      2000
    this.maxAttemptsPerUnit =
      pickNumber(flat, "maxAttemptsPerUnit", "max_attempts_per_unit") ??
      pickNumber(cfg as AnyRecord, "max_attempts_per_unit") ??
      10
    this.unitTimeoutMs =
      pickNumber(flat, "unitTimeoutMs", "sessionTimeoutMs", "timeoutMs") ?? DEFAULT_UNIT_TIMEOUT_MS
    this.shutdownTimeoutMs =
      pickNumber(flat, "shutdownTimeoutMs", "stopTimeoutMs") ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.giveupTimeoutMs = pickNumber(flat, "giveupTimeoutMs") ?? DEFAULT_GIVEUP_TIMEOUT_MS
    this.pollDelayMs = pickNumber(flat, "pollDelayMs", "idlePollMs") ?? 1000
    this.noOpenBandBackoffMs = pickNumber(flat, "noOpenBandBackoffMs") ?? NO_OPEN_BAND_BACKOFF_MS
    this.rateLimitBackoffMs =
      pickNumber(flat, "rateLimitBackoffMs", "rate_limit_backoff_ms") ?? DEFAULT_RATE_LIMIT_BACKOFF_MS
    this.rateLimitBackoffMaxMs =
      pickNumber(flat, "rateLimitBackoffMaxMs", "rate_limit_backoff_max_ms") ??
      Math.max(this.rateLimitBackoffMs * 8, this.rateLimitBackoffMs)
    const rawMaxInstant = pickNumber(
      flat,
      "maxConsecutiveInstantFailures",
      "max_consecutive_instant_failures",
    )
    this.maxConsecutiveInstantFailures =
      rawMaxInstant !== undefined
        ? Math.max(0, Math.trunc(rawMaxInstant))
        : DEFAULT_MAX_CONSECUTIVE_INSTANT_FAILURES
    this.instantFailureBackoffMs = Math.max(
      0,
      pickNumber(flat, "instantFailureBackoffMs", "instant_failure_backoff_ms") ??
        DEFAULT_INSTANT_FAILURE_BACKOFF_MS,
    )
    this.slotCooldownMs =
      pickNumber(flat, "slotCooldownMs", "slot_cooldown_ms") ??
      pickNumber(cfg as AnyRecord, "slotCooldownMs", "slot_cooldown_ms") ??
      SLOT_COOLDOWN_MS
    this.heartbeatMs = pickNumber(flat, "heartbeatMs") ?? 5000
    this.startStaggerMs = pickNumber(flat, "startStaggerMs") ?? 250
    this.mcpUrl = pickString(flat, "mcpUrl") ?? AESIR_MCP_URL
    this.mcpServerName =
      pickString(flat, "mcpServerName", "serverName") ?? DEFAULT_MCP_SERVER_NAME

    const driverOpts = (flat.sessionDriverOptions ?? {}) as AnyRecord
    this.sessionDriver =
      options.sessionDriver ??
      options.driver ??
      options.opencodeDriver ??
      new OpenCodeSessionDriver({
        ...driverOpts,
        baseUrl:
          pickString(driverOpts, "baseUrl", "url", "serverUrl") ??
          pickString(flat, "opencodeBaseUrl", "serverBaseUrl", "baseUrl") ??
          process.env.AESIR_OPENCODE_BASE_URL,
        password: pickString(driverOpts, "password") ?? pickString(flat, "opencodePassword", "password"),
        aesirApiKey: this.aesirApiKey || (driverOpts.aesirApiKey as string | undefined) || undefined,
        mcpUrl: this.mcpUrl,
        mcpServerName: this.mcpServerName,
        fetchImpl: (driverOpts.fetchImpl as typeof fetch | undefined) ?? options.fetchImpl,
      })

    const onEvent = options.onEvent ?? options.listener
    if (typeof onEvent === "function") this.listeners.add(onEvent)
  }

  // -- identity -------------------------------------------------------------

  /** Deterministic model-scoped identity for a 0-based worker slot index. */
  identityForWorker(workerIndex0: number): AgentIdentity {
    const cached = this.identitiesCache.get(workerIndex0)
    if (cached) return cached
    const identity = deriveWorkerAgentId({
      providerId: this.providerId,
      modelId: this.model,
      workerIndex: Math.max(0, Math.trunc(workerIndex0) || 0) + 1,
      hostName: this.hostName,
      instanceId: this.instanceId,
    })
    this.identitiesCache.set(workerIndex0, identity)
    return identity
  }

  getIdentities(count = this.slots.length): AgentIdentity[] {
    return Array.from({ length: count }, (_, i) => this.identityForWorker(i))
  }

  get agentIds(): string[] {
    return this.getIdentities(Math.max(1, this.slots.length)).map((i) => i.agentId)
  }

  get identities(): AgentIdentity[] {
    return this.getIdentities(Math.max(1, this.slots.length))
  }

  get running(): boolean {
    return this.phase === "running"
  }

  get isRunning(): boolean {
    return this.running
  }

  get fatal(): string | null {
    return this.fatalError
  }

  get poolSize(): number {
    return this.slots.length
  }

  // -- events -----------------------------------------------------------------

  on(listener: HybridPoolListener): () => void {
    this.listeners.add(listener)
    return () => this.unsubscribe(listener)
  }

  addListener(listener: HybridPoolListener): () => void {
    return this.on(listener)
  }

  subscribe(listener: HybridPoolListener): () => void {
    return this.on(listener)
  }

  onEvent(listener: HybridPoolListener): () => void {
    return this.on(listener)
  }

  unsubscribe(listener: HybridPoolListener): void {
    this.listeners.delete(listener)
  }

  private emit(event: Record<string, unknown>): void {
    const kind = String(event.kind ?? event.type ?? "info")
    const full = {
      id: `evt_${Date.now().toString(36)}${(this.eventSeq++).toString(36)}`,
      ts: Date.now(),
      ...event,
      kind,
      type: kind,
    } as HybridPoolEvent
    for (const listener of this.listeners) {
      try {
        listener(full)
      } catch {
        /* listeners must never break the pool */
      }
    }
  }

  private emitInfo(message: string, worker?: number): void {
    this.emit({ kind: "info", message, ...(worker !== undefined ? { worker } : {}) })
  }
  private emitTech(message: string, worker?: number): void {
    this.emit({ kind: "tech", message: scrubSecrets(message), ...(worker !== undefined ? { worker } : {}) })
  }
  private emitError(message: string, worker?: number): void {
    this.emit({ kind: "error", message: scrubSecrets(message), ...(worker !== undefined ? { worker } : {}) })
  }

  private pushSeriesPoint(): void {
    const point: GraphSeriesPoint = {
      ts: Date.now(),
      matches: this.matches,
      bytes: this.bytes,
      assists: this.assists,
      api_calls: this.apiCalls,
      apiCalls: this.apiCalls,
      attempts: this.attempts,
    }
    this.series.push(point)
    if (this.series.length > 1000) this.series.splice(0, this.series.length - 1000)
  }

  /** Initialise the live telemetry fields on a slot (called at pool start). */
  private initSlotTelemetry(slot: WorkerSlot): void {
    slot.phase = "idle"
    slot.binary = null
    slot.unit = null
    slot.unit_size = null
    slot.current_action = null
    slot.started_at = null
    slot.steps = 0
    slot.checks = 0
    slot.best_pct = 0
    slot.last_quip = null
    slot.tokens_input = 0
    slot.tokens_output = 0
    slot.tokens_reasoning = 0
    slot.total_tokens = 0
    slot.tokens_per_sec = 0
  }

  /** Aggregated live token meter across all workers (never goes backward). */
  tokenMeterSnapshot(now: number = Date.now()): TokenUsageSnapshot {
    return this.tokenAggregator.snapshot(now)
  }

  /** Most recent `[QUIP]` from any worker (null until the first). */
  getLatestQuip(): AesirQuip | null {
    return this.latestQuip ? { ...this.latestQuip } : null
  }

  /**
   * Update a worker slot's live fields and emit a rich `progress` + `snapshot`
   * pair (plus a series point) so the UI always sees unmistakable progress.
   */
  private updateSlotActivity(
    workerIndex: number,
    patch: {
      phase?: WorkerPhase
      binary?: string | null
      unit?: string | null
      unit_size?: number | null
      current_action?: string | null
      steps?: number
      checks?: number
      best_pct?: number
      session_id?: string | null
    },
  ): WorkerSlot | undefined {
    const slot = this.slots[workerIndex]
    if (!slot) return undefined
    if (slot.steps === undefined) slot.steps = 0
    if (slot.checks === undefined) slot.checks = 0
    if (slot.best_pct === undefined) slot.best_pct = 0
    if (patch.phase !== undefined) slot.phase = patch.phase
    if (patch.binary !== undefined) slot.binary = patch.binary
    if (patch.unit !== undefined) slot.unit = patch.unit
    if (patch.unit_size !== undefined) slot.unit_size = patch.unit_size
    if (patch.current_action !== undefined) slot.current_action = patch.current_action
    if (patch.steps !== undefined) slot.steps = patch.steps
    if (patch.checks !== undefined) slot.checks = patch.checks
    if (patch.best_pct !== undefined && patch.best_pct > (slot.best_pct ?? 0)) {
      slot.best_pct = patch.best_pct
    }
    if (patch.session_id !== undefined) slot.session_id = patch.session_id
    if ((patch.phase === "claiming" || patch.phase === "thinking" || patch.phase === "compiling" || patch.phase === "submitting" && patch.unit) && slot.started_at == null && slot.unit) {
      slot.started_at = Date.now()
    }
    if (patch.unit && slot.started_at == null) slot.started_at = Date.now()
    if (slot.current) {
      if (slot.binary) slot.current.binary = slot.binary
      if (slot.unit) slot.current.unit = slot.unit
      if (slot.unit_size != null) slot.current.size = slot.unit_size
      slot.current.best_pct = slot.best_pct ?? slot.current.best_pct ?? 0
      slot.current.attempt = Math.max(slot.current.attempt ?? 0, slot.checks ?? 0)
    }
    this.pushSeriesPoint()
    const message =
      patch.current_action ??
      slot.current_action ??
      `worker ${workerIndex} ${slot.phase ?? slot.state}`
    const meter = this.tokenAggregator.snapshot()
    this.emit({
      kind: "progress",
      message,
      worker: workerIndex,
      attempt: slot.checks ?? 0,
      api_calls: this.apiCalls,
      attempts: this.attempts,
      phase: slot.phase,
      ...(slot.binary ? { binary: slot.binary } : {}),
      ...(slot.unit ? { unit: slot.unit } : {}),
      ...(slot.unit_size != null ? { unit_size: slot.unit_size } : {}),
      ...(slot.current_action ? { current_action: slot.current_action } : {}),
      steps: slot.steps ?? 0,
      checks: slot.checks ?? 0,
      best_pct: slot.best_pct ?? 0,
      matches: this.matches,
      bytes_matched: this.bytes,
      assists: this.assists,
      tokens_input: meter.tokens_input,
      tokens_output: meter.tokens_output,
      tokens_reasoning: meter.tokens_reasoning,
      total_tokens: meter.total_tokens,
      tokens_per_sec: meter.tokens_per_sec,
      latest_quip: this.latestQuip ? { ...this.latestQuip } : null,
      ...(this.stopReason ? { stop_reason: this.stopReason } : {}),
    } as unknown as Record<string, unknown>)
    this.emit({ kind: "snapshot", status: this.snapshotStatus() })
    return slot
  }

  // -- state ------------------------------------------------------------------

  getState(): ExtendedPoolState {
    const agentIds = this.agentIds
    const meter = this.tokenAggregator.snapshot()
    const base: WorkerPoolState = {
      running: this.phase === "running",
      phase: this.phase,
      workers: this.slots.map((s) => ({ ...s, current: s.current ? { ...s.current } : null })),
      matches: this.matches,
      bytes: this.bytes,
      assists: this.assists,
      api_calls: this.apiCalls,
      attempts: this.attempts,
      caps: { max_api_calls_session: this.maxApiCallsCap, max_matches_session: this.maxMatches },
      tokens_input: meter.tokens_input,
      tokens_output: meter.tokens_output,
      tokens_reasoning: meter.tokens_reasoning,
      total_tokens: meter.total_tokens,
      tokens_per_sec: meter.tokens_per_sec,
      latest_quip: this.latestQuip ? { ...this.latestQuip } : null,
      ...(this.stopReason ? { stop_reason: this.stopReason } : {}),
    }
    return {
      ...base,
      apiCalls: this.apiCalls,
      series: [...this.series],
      graphSeries: [...this.series],
      agent_ids: agentIds,
      agentIds,
      fatal: this.fatalError,
    }
  }

  snapshot(): ExtendedPoolState {
    return this.getState()
  }

  getSnapshot(): ExtendedPoolState {
    return this.getState()
  }

  /** Stats-shaped alias (matches/bytes/assists/apiCalls/attempts/series). */
  getStats(): ExtendedPoolState {
    return this.getState()
  }

  get state(): ExtendedPoolState {
    return this.getState()
  }

  // -- lifecycle ----------------------------------------------------------------

  /**
   * Start the pool. Resolves once worker loops are spawned (each runs its own
   * caps/`start_here` then claiming loop asynchronously).
   */
  async start(): Promise<{ pool_size: number; poolSize: number; agent_ids: string[]; agentIds: string[]; workers: WorkerSlot[] }> {
    if (this.started && this.phase === "running") {
      return this.startResult()
    }
    this.started = true
    this.stopPromise = null
    this.fatalReported = false
    this.fatalError = null
    this.rateLimitStreak = 0
    this.rateLimitUntil = 0
    this.transientStreak = 0
    this.transientUntil = 0
    this.consecutiveInstantFailures = 0
    this.instantFailureUntil = 0
    this.workerKeySlot.clear()
    this.keyRateLimitUntil.clear()
    this.keyRateLimitStreak.clear()
    this.deadKeySlots.clear()
    this.abortController = new AbortController()
    const signal = this.abortController.signal

    const configured =
      pickNumber(this.opts as AnyRecord, "workerCount", "workers") ??
      pickNumber(this.config as AnyRecord, "workerCount", "workers")
    let count: number
    if (configured !== undefined && configured >= 1) {
      count = Math.trunc(configured)
    } else {
      let tierMaxClaims = pickNumber(this.opts as AnyRecord, "tierMaxClaims")
      if (tierMaxClaims === undefined) {
        try {
          const st = await this.coordClient.status()
          this.lastAccountStatus = st
          const stRec = st as unknown as Record<string, unknown>
          const quotas = asRecord(stRec.quotas)
          const limits = asRecord(asRecord(stRec.limits).open_claims)
          tierMaxClaims =
            pickNumber(quotas, "max_claims") ??
            pickNumber(limits, "limit") ??
            st.tier_limits?.open_claims
        } catch {
          /* sizing falls back to the hard cap */
        }
      }
      count = autoWorkerCount(
        tierMaxClaims,
        pickNumber(this.opts as AnyRecord, "cpuCount"),
        pickNumber(this.opts as AnyRecord, "hardCap") ?? resolveAesirMaxWorkers(),
      )
    }
    count = Math.max(1, count)

    this.slots = Array.from({ length: count }, (_, i) => {
      const slot: WorkerSlot = {
        index: i,
        agent_id: this.identityForWorker(i).agentId,
        state: "idle" as WorkerSlotState,
        current: null,
        session_id: null,
      }
      this.initSlotTelemetry(slot)
      return slot
    })
    this.phase = "running"
    this.emit({ kind: "status", state: "running", message: `pool running with ${count} worker(s)` })
    this.emit({ kind: "snapshot", status: this.snapshotStatus() })

    this.workerPromises = this.slots.map((slot) => {
      const p = this.runWorker(slot.index, signal)
      // Stagger starts to avoid thundering-herd on start_here (configurable).
      return p
    })
    // Monitor: when every worker exits, settle the phase to paused.
    void Promise.allSettled(this.workerPromises).then(() => {
      if (this.phase === "running") {
        this.phase = "paused"
        const reason = this.capsHitReason()
        if (reason) {
          this.stopReason = reason
          this.emitInfo(reason)
        }
        this.emit({ kind: "status", state: "paused", message: reason ?? "pool paused" })
        this.emit({ kind: "snapshot", status: this.snapshotStatus() })
      }
    })
    return this.startResult()
  }

  private startResult() {
    const agentIds = this.agentIds
    return {
      pool_size: this.slots.length,
      poolSize: this.slots.length,
      agent_ids: agentIds,
      agentIds,
      workers: this.getState().workers,
    }
  }

  private snapshotStatus(): unknown {
    const state = this.getState()
    return {
      pool: state,
      account: this.lastAccountStatus,
      identity: {
        provider_id: this.providerId,
        model_id: this.model,
        agent_ids: state.agent_ids,
      },
      fatal: this.fatalError,
    }
  }

  /**
   * Clean stop: set the abort flag, abort every in-flight session immediately,
   * release every active claim, and finish within the shutdown budget (5s).
   * Idempotent; safe to call from a session driver (bounded by the same race).
   */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = this.stopInternal()
    return this.stopPromise
  }

  private async stopInternal(): Promise<void> {
    if (this.phase !== "running" && !this.abortController) return
    this.phase = "pausing"
    this.emit({ kind: "status", state: "pausing", message: "pool pausing…" })

    // PROC-01: ONE total budget (default 4 s, inside the launcher's 6 s POST
    // budget) shared by every phase. Session aborts run in PARALLEL with a
    // shared 250 ms deadline slice — never serial 250 ms × N workers — then
    // claim giveups race the remaining budget, and worker join whatever is
    // left. The worst case is the budget, not budget × phases.
    const deadline = Date.now() + this.shutdownTimeoutMs
    const remaining = () => Math.max(0, deadline - Date.now())

    // 1) Abort-flag + in-flight sessions immediately (parallel).
    try {
      this.abortController?.abort()
    } catch {
      /* ignore */
    }
    const abortFn = [
      this.sessionDriver.abort,
      this.sessionDriver.stop,
      this.sessionDriver.cancel,
      this.sessionDriver.interrupt,
    ].find((fn) => typeof fn === "function")
    const actives = [...this.activeSessions.values()]
    for (const active of actives) {
      try {
        active.controller.abort()
      } catch {
        /* ignore */
      }
    }
    if (abortFn && actives.length > 0) {
      await Promise.race([
        Promise.allSettled(
          actives.map((active) =>
            Promise.resolve().then(() => abortFn.call(this.sessionDriver, active.handle)),
          ),
        ),
        sleepAbortable(250),
      ]).catch(() => undefined)
    }

    // 2) Release all active claims in parallel, bounded by what budget remains.
    const claims = [...this.activeClaims.values()].filter((c) => !c.released)
    if (claims.length > 0 && remaining() > 0) {
      await Promise.race([
        Promise.allSettled(claims.map((c) => this.releaseClaim(c, "user_paused"))),
        sleepAbortable(remaining()),
      ])
    }

    // 3) Join workers within whatever budget remains.
    if (this.workerPromises.length > 0 && remaining() > 0) {
      await Promise.race([
        Promise.allSettled(this.workerPromises),
        sleepAbortable(remaining()),
      ])
    }
    this.phase = "paused"
    this.started = false
    this.emit({ kind: "status", state: "paused", message: "pool paused" })
    this.emit({ kind: "snapshot", status: this.snapshotStatus() })
  }

  /** Pool-wide fatal (e.g. agent_model): report once, abort all workers. */
  private reportFatal(message: string): void {
    this.fatalError = scrubSecrets(message)
    if (!this.fatalReported) {
      this.fatalReported = true
      this.emit({ kind: "error", message: scrubSecrets(message), fatal: true } as unknown as Record<string, unknown>)
    }
    try {
      this.abortController?.abort()
    } catch {
      /* ignore */
    }
  }

  /**
   * Bug #2: fatal provider-auth stop. A rejected API key will never succeed
   * for ANY unit, so the pool stops on the VERY FIRST auth failure (never
   * the 59-unit giveup loop) with one clear red UI error.
   */
  private triggerPoolFatal(message: string): void {
    this.reportFatal(message)
  }

  // -- claim release (exactly once per claim) -----------------------------------

  private async releaseClaim(
    claim: ActiveClaim,
    reason: string,
    draft?: { source: string; pct: number },
  ): Promise<boolean> {
    if (claim.released) return false
    claim.released = true
    const slot = this.slots[claim.workerIndex]
    if (slot) slot.state = "releasing"
    const unitKey = `${claim.binary}|${canonicalUnitPathSegment(claim.unit)}`
    try {
      const giveupBody: Record<string, unknown> = {
        binary: claim.binary,
        unit: claim.unit,
        agentId: claim.agentId,
        agent_id: claim.agentId,
        reason: reason.slice(0, 280),
        timeoutMs: this.giveupTimeoutMs,
      }
      if (draft && draft.source && draft.pct > 0) {
        giveupBody.closestSourceCode = draft.source
        giveupBody.closest_source_code = draft.source
        giveupBody.closestMatchPct = Math.round(draft.pct * 100) / 100
        giveupBody.closest_match_pct = Math.round(draft.pct * 100) / 100
      }
      await this.coordClient.giveup(giveupBody as unknown as Parameters<CoordClientLike["giveup"]>[0])
      return true
    } catch (e) {
      // 409 no_claim means the AI already released/submitted this claim — treat as clean.
      if (errorStatusOf(e) === 409) return true
      this.emitTech(
        `giveup failed for ${claim.binary} ${claim.unit} (${claim.agentId}): ${errorMessageOf(e)}`,
        claim.workerIndex,
      )
      return false
    } finally {
      this.localActiveUnits.delete(unitKey)
      if (this.activeClaims.get(claim.workerIndex) === claim) {
        this.activeClaims.delete(claim.workerIndex)
      }
      if (slot && slot.state === "releasing") {
        slot.state = "idle"
        slot.current = null
      }
    }
  }

  // -- prompts module resolution -------------------------------------------------

  private async loadPromptsModule(): Promise<AesirPromptsModule | null> {
    if (this.promptsCache.loaded) return this.promptsCache.mod
    this.promptsCache.loaded = true
    try {
      const mod = (await import("./prompts")) as unknown as AesirPromptsModule
      this.promptsCache.mod = mod && typeof mod === "object" ? mod : null
    } catch {
      this.promptsCache.mod = null
    }
    return this.promptsCache.mod
  }

  private async resolvePrompt(input: UnitSolvePromptInput): Promise<{ system?: string; prompt: string }> {
    const injected =
      this.opts.buildUnitSolvePrompt ?? this.opts.promptBuilder ?? this.opts.buildPrompt
    const tryCall = async (
      fn: (...args: unknown[]) => unknown,
    ): Promise<{ system?: string; prompt: string } | null> => {
      try {
        const r1 = await fn(input)
        const n1 = normalizePromptResult(r1 as UnitSolvePromptResult)
        if (n1) return n1
      } catch {
        /* fall through to positional form */
      }
      try {
        const r2 = await fn(input.binary, input.unit, input.pack, input)
        return normalizePromptResult(r2 as UnitSolvePromptResult)
      } catch {
        return null
      }
    }
    if (injected) {
      const out = await tryCall(injected as (...a: unknown[]) => unknown)
      if (out) return out
      this.emitTech("injected buildUnitSolvePrompt failed; using fallback prompt")
    } else {
      const mod = await this.loadPromptsModule()
      if (mod?.buildUnitSolvePrompt) {
        const out = await tryCall(mod.buildUnitSolvePrompt as (...a: unknown[]) => unknown)
        if (out) return out
        this.emitTech("prompts.buildUnitSolvePrompt failed; using fallback prompt")
      }
    }
    return normalizePromptResult(defaultBuildUnitSolvePrompt(input)) as { prompt: string }
  }

  private async resolvePermissions(
    input: AesirSessionPermissionsInput,
  ): Promise<PermissionRule[]> {
    const injected =
      this.opts.buildAesirSessionPermissions ?? this.opts.permissionsBuilder ?? this.opts.buildPermissions
    // PERM-02: any resolved ruleset (prompts module OR host-injected) must
    // pass lockdown validation — mandatory denies present, edit confined,
    // and NO wildcard-prefixed shell allow (P0-1 smuggling). Fail closed to
    // the local fallback builder, never to an unvalidated ruleset.
    const validate = (rules: PermissionRule[] | null): PermissionRule[] | null => {
      if (!rules?.length) return null
      const mandatory: Array<[string, string]> = [
        ["webfetch", "*"],
        ["external_directory", "*"],
        ["task", "*"],
        ["execute", "*"],
      ]
      for (const [action, resource] of mandatory) {
        if (!rules.some((r) => r.action === action && r.resource === resource && r.effect === "deny")) return null
      }
      for (const rule of rules) {
        if ((rule.action === "bash" || rule.action === "shell") && rule.effect === "allow" && rule.resource.startsWith("*")) {
          return null
        }
      }
      return rules
    }
    const unwrap = (r: unknown): PermissionRule[] | null => {
      if (Array.isArray(r) && r.length > 0) return validate(r as PermissionRule[])
      const rec = asRecord(r)
      if (Array.isArray(rec.permissions) && rec.permissions.length > 0) return validate(rec.permissions as PermissionRule[])
      if (Array.isArray(rec.rules) && rec.rules.length > 0) return validate(rec.rules as PermissionRule[])
      return null
    }
    const tryCall = async (fn: (...args: unknown[]) => unknown): Promise<PermissionRule[] | null> => {
      try {
        const out = unwrap(await fn(input))
        if (out) return out
      } catch {
        /* fall through */
      }
      try {
        return unwrap(await fn(input.sourcePath, input.packDir, input.cwd))
      } catch {
        return null
      }
    }
    if (injected) {
      const out = await tryCall(injected as (...a: unknown[]) => unknown)
      if (out) return out
      this.emitTech("injected buildAesirSessionPermissions failed validation; using fallback permissions")
    } else {
      const mod = await this.loadPromptsModule()
      if (mod?.buildAesirSessionPermissions) {
        const out = await tryCall(mod.buildAesirSessionPermissions as (...a: unknown[]) => unknown)
        if (out) return out
        this.emitTech("prompts.buildAesirSessionPermissions failed validation; using fallback permissions")
      }
    }
    return defaultBuildAesirSessionPermissions(input)
  }

  // -- caps / start_here -----------------------------------------------------------

  private async obtainCaps(
    identity: AgentIdentity,
    signal: AbortSignal,
  ): Promise<SessionCaps> {
    const capsForWorker =
      this.opts.capsForWorker ??
      ((this.opts.caps ?? this.opts.sessionCaps) as
        | ((identity: AgentIdentity) => Promise<Record<string, unknown>> | Record<string, unknown>)
        | undefined)
    if (typeof capsForWorker === "function") {
      const got = (await capsForWorker(identity)) as Record<string, unknown>
      return this.stampCaps(got, identity)
    }
    if (this.opts.caps || this.opts.sessionCaps) {
      return this.stampCaps({ ...((this.opts.caps ?? this.opts.sessionCaps) as Record<string, unknown>) }, identity)
    }
    const hook =
      this.opts.runReportCaps ??
      (this.opts.reportCaps as AesirHybridPoolOptions["runReportCaps"])
    const pythonCmd =
      this.opts.pythonCommand ?? this.opts.python ?? this.opts.py ?? undefined
    const kitVersion =
      pickString(this.opts as AnyRecord, "kitVersion") ??
      pickString(this.config as AnyRecord, "kitVersion")
    const callHook = async (
      fn: NonNullable<typeof hook>,
      python: unknown,
    ): Promise<Record<string, unknown>> =>
      (await fn(this.workspace, python, {
        agentId: identity.agentId,
        agent_id: identity.agentId,
        identity,
        gameDir: this.gameDir,
        game_dir: this.gameDir,
        ...(kitVersion ? { kitVersion } : {}),
        signal,
      })) as Record<string, unknown>

    if (hook) {
      return this.stampCaps(await callHook(hook, pythonCmd), identity)
    }

    // Real path: `nwn2check.py --report-caps` is the only source of the
    // `kit_version` + `detected_*` attestation start_here requires, so a
    // missing kit/python fails loudly instead of posting doomed `{}` caps.
    const exeDir = dirname(process.execPath)
    const py =
      (pythonCmd as PythonCommand | undefined) ??
      resolvePythonCommand({
        appDir: process.env.AESIR_APP_DIR ?? exeDir,
        exeDir,
        cwd: this.workspace,
      })
    let hasScript = false
    if (py) {
      try {
        hasScript = (await stat(join(this.workspace, "scripts", "nwn2check.py"))).isFile()
      } catch {
        hasScript = false
      }
    }
    if (!py || !hasScript) {
      throw new KitAttestationError(
        `cannot attest this machine: ${!py ? "no usable Python was found" : `scripts/nwn2check.py is missing from ${this.workspace}`}. Run kit setup (install/update the contributor kit) and try again.`,
      )
    }
    const got = await realRunReportCaps(this.workspace, py, {
      agentId: identity.agentId,
      gameDir: this.gameDir,
      ...(kitVersion ? { kitVersion } : {}),
      signal,
    }).catch((e: unknown) => {
      throw new KitAttestationError(
        `nwn2check.py --report-caps failed: ${scrubSecrets(errorMessageOf(e))}. Run kit setup (install/update the contributor kit) and check the game directory.`,
      )
    })
    const caps = this.stampCaps(got as Record<string, unknown>, identity)
    const missing = [
      ...(typeof caps.kit_version === "string" && caps.kit_version.trim() ? [] : ["kit_version"]),
      ...(Array.isArray(caps.detected_toolchains) ? [] : ["detected_toolchains"]),
      ...(Array.isArray(caps.detected_binaries) ? [] : ["detected_binaries"]),
    ]
    if (missing.length > 0) {
      throw new KitAttestationError(
        `nwn2check.py --report-caps returned no ${missing.join(", ")}; the coordinator's start_here requires them. Update the contributor kit and try again.`,
      )
    }
    return caps
  }

  private stampCaps(raw: Record<string, unknown>, identity: AgentIdentity): SessionCaps {
    // Injected hooks/hosts are trusted to supply the start_here contract;
    // the real report-caps path is checked in obtainCaps.
    const caps = { ...raw } as SessionCaps
    if (!caps.agent_id && !caps.agentId) caps.agent_id = identity.agentId
    caps.harness = "aesir-opencode"
    caps.model_family = identity.claimModel
    if (!caps.host_os) {
      caps.host_os =
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "macos_wine"
            : "linux_wine"
    }
    return caps
  }

  /** Single-flight automatic kit refresh when start_here/claim signals an update. */
  private async ensureKitFresh(targetVersion: string, required: boolean, workerIndex: number, signal: AbortSignal): Promise<void> {
    if (!targetVersion || this.kitRefreshTried.has(targetVersion)) return
    if (this.kitRefreshPromise) {
      await this.kitRefreshPromise
      return
    }
    this.kitRefreshTried.add(targetVersion)
    this.kitRefreshPromise = (async () => {
      try {
        this.emitInfo(`Updating local contributor kit to ${targetVersion}…`, workerIndex)
        const res = await ensureKit(this.workspace, {
          client: this.coordClient as unknown as Parameters<typeof ensureKit>[1] extends { client?: infer C } ? C : never,
          signal,
        })
        if (res.kitVersion) {
          this.kitGeneration++
          this.emit({
            kind: "kit_updated",
            kit_version: res.kitVersion,
            message: `Contributor kit updated to ${res.kitVersion}.`,
          } as unknown as Record<string, unknown>)
        }
      } catch (e) {
        const msg = `Automatic kit update to ${targetVersion} failed: ${scrubSecrets(errorMessageOf(e))}`
        if (required) {
          this.reportFatal(`${msg} — press Set Up Automatically to refresh your kit.`)
        } else {
          this.emitTech(msg, workerIndex)
        }
      } finally {
        this.kitRefreshPromise = null
      }
    })()
    await this.kitRefreshPromise
  }

  // -- stale recovery -------------------------------------------------------------

  private async recoverStaleForWorker(
    workerIndex: number,
    identity: AgentIdentity,
    includeSiblings: boolean,
  ): Promise<number> {
    let status: CoordStatus
    try {
      status = await this.coordClient.status()
    } catch (e) {
      this.emitTech(`stale-recovery status failed: ${errorMessageOf(e)}`, workerIndex)
      return 0
    }
    this.lastAccountStatus = status
    // Skip any agent_id currently holding an in-process claim so worker 0
    // never releases a sibling worker's freshly acquired claim (M7).
    const activeAgentIds = new Set(Array.from(this.activeClaims.values()).map((c) => c.agentId))
    const filteredStatus: CoordStatus = {
      ...status,
      claims: (status.claims ?? []).filter((cl) => !cl.agent_id || !activeAgentIds.has(cl.agent_id)),
    }
    const released = await releaseStaleClaims({
      client: this.coordClient,
      status: filteredStatus,
      baseId: identity.baseId,
      ownAgentId: identity.agentId,
      includeSiblings,
      log: (m) => this.emitTech(m, workerIndex),
    })
    if (released > 0) {
      this.emitInfo(`recovered ${released} stale claim(s)`, workerIndex)
    }
    try {
      const fresh = await this.coordClient.status()
      this.lastAccountStatus = fresh
      this.emit({ kind: "account", message: "account status", status_data: fresh })
    } catch {
      this.emit({ kind: "account", message: "account status", status_data: status })
    }
    return released
  }

  private async recoverOwnStale(identity: AgentIdentity, workerIndex: number): Promise<number> {
    let status: CoordStatus
    try {
      status = await this.coordClient.status()
    } catch {
      return 0
    }
    return releaseStaleClaims({
      client: this.coordClient,
      status,
      baseId: identity.baseId,
      ownAgentId: identity.agentId,
      includeSiblings: false,
      log: (m) => this.emitTech(m, workerIndex),
    })
  }

  // -- band / candidate picking ------------------------------------------------------

  private bandKey(band: CoordBand): string {
    return String(band.size_band ?? band.band ?? "")
  }

  private bandBinary(b: CoordBand): string {
    const rec = b as unknown as Record<string, unknown>
    const v = rec.binary ?? rec.binary_id
    return typeof v === "string" ? v : ""
  }

  private markSlotCooldown(slotKey: string, ttlMs: number = this.slotCooldownMs): void {
    const ttl = Number.isFinite(ttlMs) ? Math.max(0, ttlMs) : this.slotCooldownMs
    this.exhaustedSlots.set(slotKey, Date.now() + ttl)
  }

  private pruneSlotCooldowns(now: number = Date.now()): void {
    for (const [slotKey, expiresAt] of this.exhaustedSlots) {
      if (expiresAt <= now) this.exhaustedSlots.delete(slotKey)
    }
  }

  private isSlotCooling(slotKey: string, now: number = Date.now()): boolean {
    const expiresAt = this.exhaustedSlots.get(slotKey)
    if (expiresAt === undefined) return false
    if (expiresAt <= now) {
      this.exhaustedSlots.delete(slotKey)
      return false
    }
    return true
  }

  private resetCooldownsOnBackoff(): void {
    this.exhaustedSlots.clear()
  }

  /** Bands that would be pickable if local cooldowns were ignored. */
  private eligibleBands(bands: CoordBand[]): CoordBand[] {
    return bands.filter((b) => {
      if (!this.bandBinary(b)) return false
      if (b.unlocked === false) return false
      if (typeof b.open_funcs === "number" && b.open_funcs <= 0) return false
      return true
    })
  }

  /** True when every otherwise-eligible band is excluded ONLY by local cooldown. */
  private everyEligibleBandCooling(bands: CoordBand[]): boolean {
    const eligible = this.eligibleBands(bands)
    if (eligible.length === 0) return false
    const now = Date.now()
    this.pruneSlotCooldowns(now)
    return eligible.every((b) => this.isSlotCooling(`${this.bandBinary(b)}|${this.bandKey(b)}`, now))
  }

  private describeNoOpenBands(bands: CoordBand[]): string {
    const waitMs = this.noOpenBandBackoffMs
    const waitLabel = waitMs >= 1000 ? `${Math.round(waitMs / 1000)}s` : `${waitMs}ms`
    if (bands.length === 0) {
      return `No open functions matched your current tier/bands (coordinator returned 0 bands for your attested toolchain/binaries) — waiting ${waitLabel} before checking again…`
    }
    const now = Date.now()
    this.pruneSlotCooldowns(now)
    const locked = bands.filter((b) => b.unlocked === false).length
    const closed = bands.filter((b) => typeof b.open_funcs === "number" && b.open_funcs <= 0).length
    const cooling = this.eligibleBands(bands).filter((b) =>
      this.isSlotCooling(`${this.bandBinary(b)}|${this.bandKey(b)}`, now),
    ).length
    return `No open functions matched your current tier/bands (${bands.length} band(s) returned; ${locked} locked at your current tier, ${closed} with 0 open functions, ${cooling} skipped on local cooldown) — waiting ${waitLabel} before checking again…`
  }

  private pickOpenBand(bands: CoordBand[]): CoordBand | null {
    const now = Date.now()
    this.pruneSlotCooldowns(now)
    const open = bands.filter((b) => {
      // Real coordinator sends `binary_id`, not `binary` — accept both.
      const binary = this.bandBinary(b)
      if (!binary) return false
      if (b.unlocked === false) return false
      if (typeof b.open_funcs === "number" && b.open_funcs <= 0) return false
      if (this.isSlotCooling(`${binary}|${this.bandKey(b)}`, now)) return false
      return true
    })
    if (open.length === 0) return null
    const stripBinExt = (name: string) => name.toLowerCase().replace(/\.(exe|dll|flt|m3d|asi)$/i, "")
    if (this.bandStrategy === "spread") {
      // Spread helpers across ALL unlocked binaries (core + middleware) and ALL
      // unlocked size bands proportionally to open function count (with a mild
      // 1.5x boost on nwn2main for cross-binary fanout), avoiding single-band
      // dogpiling. If AESIR_PREFERRED_BINARIES / AESIR_PREFERRED_BANDS are set
      // as narrow subsets, treat them as a 3x preference weight rather than a
      // single-slot lock.
      const prefBinSet = this.preferredBinariesOverride
        ? new Set(this.preferredBinariesOverride.map((x) => stripBinExt(x)))
        : null
      const prefBandSet = this.preferredBandsOverride ? new Set(this.preferredBandsOverride) : null
      const weights = open.map((b) => {
        const stem = stripBinExt(this.bandBinary(b))
        const bkey = this.bandKey(b)
        const base = Math.max(1, Math.sqrt(Math.max(1, Number(b.open_funcs ?? 1))))
        let mult = 1.0
        if (stem === "nwn2main") mult *= 1.5
        if (prefBinSet && prefBinSet.size < 10 && prefBinSet.has(stem)) mult *= 3.0
        if (prefBandSet && prefBandSet.size < 5 && prefBandSet.has(bkey)) mult *= 2.5
        return base * mult
      })
      const total = weights.reduce((acc, w) => acc + w, 0)
      let r = Math.random() * total
      let picked = open[open.length - 1]!
      for (let i = 0; i < open.length; i++) {
        r -= weights[i]!
        if (r <= 0) {
          picked = open[i]!
          break
        }
      }
      if (picked && !picked.binary) {
        return { ...picked, binary: this.bandBinary(picked) }
      }
      return picked
    }
    const bandOrder: readonly string[] = this.preferredBandsOverride ?? PREFERRED_BANDS
    const binaryOrder: readonly string[] = this.preferredBinariesOverride ?? PREFERRED_BINARIES
    const bandRank = (b: CoordBand): number => {
      const idx = bandOrder.indexOf(this.bandKey(b))
      return idx >= 0 ? idx : bandOrder.length
    }
    const binRank = (b: CoordBand): number => {
      const lower = this.bandBinary(b).toLowerCase()
      const stem = stripBinExt(lower)
      const idx = binaryOrder.findIndex((p) => {
        const pl = p.toLowerCase()
        return pl === lower || (this.preferredBinariesOverride !== undefined && stripBinExt(pl) === stem)
      })
      return idx >= 0 ? idx : binaryOrder.length
    }
    // When AESIR_PREFERRED_BINARIES / preferredBinaries is explicitly set (e.g.
    // a Colab instance prioritizing middleware binaries), rank preferred
    // binaries FIRST before size bands; otherwise keep desktop band-first order.
    const binaryFirst = this.preferredBinariesOverride !== undefined
    open.sort((a, b) =>
      binaryFirst
        ? binRank(a) - binRank(b) || bandRank(a) - bandRank(b) || (b.open_funcs ?? 0) - (a.open_funcs ?? 0)
        : bandRank(a) - bandRank(b) || binRank(a) - binRank(b) || (b.open_funcs ?? 0) - (a.open_funcs ?? 0),
    )
    const picked = open[0] ?? null
    if (picked && !picked.binary) {
      picked.binary = this.bandBinary(picked)
    }
    return picked
  }

  /**
   * Select an active OpenCode provider ID (key slot) for `workerIndex`.
   * Single-key pools always return slot 0; multi-key pools assign round-robin
   * and automatically fail over past cooling (429) or dead (401/402/403) keys.
   */
  private selectKeySlot(
    workerIndex: number,
    now: number = Date.now(),
  ): { slotIdx: number; opencodeProviderId: string; waitMs: number; allDead: boolean } {
    const count = this.opencodeProviderIds.length
    if (count <= 1) {
      return {
        slotIdx: 0,
        opencodeProviderId: this.opencodeProviderIds[0] ?? this.opencodeProviderId,
        waitMs: Math.max(0, this.rateLimitUntil - now),
        allDead: this.deadKeySlots.has(0),
      }
    }
    const preferred = this.workerKeySlot.get(workerIndex) ?? workerIndex % count
    let soonestSlot = -1
    let soonestUntil = Number.POSITIVE_INFINITY
    for (let offset = 0; offset < count; offset++) {
      const idx = (preferred + offset) % count
      if (this.deadKeySlots.has(idx)) continue
      const until = this.keyRateLimitUntil.get(idx) ?? 0
      if (until <= now) {
        this.workerKeySlot.set(workerIndex, idx)
        return { slotIdx: idx, opencodeProviderId: this.opencodeProviderIds[idx]!, waitMs: 0, allDead: false }
      }
      if (until < soonestUntil) {
        soonestUntil = until
        soonestSlot = idx
      }
    }
    if (soonestSlot < 0) {
      return {
        slotIdx: preferred,
        opencodeProviderId: this.opencodeProviderIds[preferred] ?? this.opencodeProviderId,
        waitMs: 0,
        allDead: true,
      }
    }
    this.workerKeySlot.set(workerIndex, soonestSlot)
    return {
      slotIdx: soonestSlot,
      opencodeProviderId: this.opencodeProviderIds[soonestSlot]!,
      waitMs: Math.max(0, soonestUntil - now),
      allDead: false,
    }
  }

  private markTried(binary: string, unit: string): void {
    const key = `${binary}|${unit}`
    this.triedUnits.delete(key)
    this.triedUnits.add(key)
    while (this.triedUnits.size > MAX_TRIED_UNITS) {
      const oldest = this.triedUnits.values().next().value
      if (oldest === undefined) break
      this.triedUnits.delete(oldest)
    }
  }

  private triedForBinary(binary: string): string[] {
    const out: string[] = []
    for (const key of this.triedUnits) {
      const sepIdx = key.indexOf("|")
      if (sepIdx > 0 && key.slice(0, sepIdx) === binary) out.push(key.slice(sepIdx + 1))
    }
    return out
  }

  /** Unit address from a list_units entry or claim candidate (unit/addr/va). */
  private unitAddrOf(u: CoordUnit | undefined): string {
    if (!u) return ""
    const rec = u as unknown as Record<string, unknown>
    const v = rec.unit ?? rec.addr ?? rec.va ?? rec.id
    return typeof v === "string" ? v : ""
  }

  // (unitBinaryOf folded into bandBinary/unitAddrOf call sites.)

  private capsHit(): boolean {
    if (this.maxMatches > 0 && this.matches >= this.maxMatches) return true
    if (this.maxApiCallsCap > 0 && this.apiCalls >= this.maxApiCallsCap) return true
    return false
  }

  private capsHitReason(): string | null {
    if (this.maxMatches > 0 && this.matches >= this.maxMatches) {
      return `Session match limit reached (${this.matches}/${this.maxMatches}) — raise "Max matches / session" under Helpers & session limits (or set 0 for unlimited) and press Start Helping to continue.`
    }
    if (this.maxApiCallsCap > 0 && this.apiCalls >= this.maxApiCallsCap) {
      return `Session AI call limit reached (${this.apiCalls}/${this.maxApiCallsCap}) — raise "Max AI calls / session" under Helpers & session limits (or set 0 for unlimited) and press Start Helping to continue.`
    }
    return null
  }

  // -- worker loop ---------------------------------------------------------------------

  private async runWorker(workerIndex: number, signal: AbortSignal): Promise<void> {
    const slot = this.slots[workerIndex]
    const identity = this.identityForWorker(workerIndex)
    const agentId = identity.agentId
    try {
      // Stagger (slot 0 starts immediately; others wait startStaggerMs each).
      if (workerIndex > 0 && this.startStaggerMs > 0) {
        await sleepAbortable(this.startStaggerMs * workerIndex, signal)
      }
      if (signal.aborted) return

      // Caps gate + start_here (per worker; no Meta Ember cutoff checks, ever).
      let myKitGen = this.kitGeneration
      let attested: CoordStartHereResponse | undefined
      const attest = async (): Promise<boolean> => {
        try {
          const caps = await this.obtainCaps(identity, signal)
          attested = await this.coordClient.startHere(caps, { signal })
          myKitGen = this.kitGeneration
          const parsedPolicy = parseClientPolicy(attested?.client_policy, {
            onWarning: (w) => this.emitTech(w, workerIndex),
          })
          if (parsedPolicy) this.globalPolicy = parsedPolicy
          const km = attested?.kit_manifest
          const latestVer =
            typeof km?.latest_kit_version === "string"
              ? km.latest_kit_version
              : typeof km?.kit_version === "string"
                ? km.kit_version
                : ""
          const localVer = typeof caps.kit_version === "string" ? caps.kit_version : ""
          const reqUpdate = km?.update_required === true
          const availUpdate =
            Boolean(latestVer && localVer && compareKitVersions(latestVer, localVer) > 0) &&
            typeof (this.coordClient as unknown as Record<string, unknown>).fetchKitLatest === "function"
          if ((reqUpdate || availUpdate) && latestVer && !this.kitRefreshTried.has(latestVer)) {
            await this.ensureKitFresh(latestVer, reqUpdate, workerIndex, signal)
            if (signal.aborted) return false
            if (this.kitGeneration !== myKitGen) {
              const refreshedCaps = await this.obtainCaps(identity, signal)
              attested = await this.coordClient.startHere(refreshedCaps, { signal })
              myKitGen = this.kitGeneration
            }
          }
          return true
        } catch (e) {
          if (isAgentModelError(e)) {
            this.reportFatal(`agent_model: ${errorMessageOf(e)}`)
            return false
          }
          if (errorStatusOf(e) === 401) {
            this.reportFatal(`coordinator auth failed (401): ${errorMessageOf(e)}`)
            return false
          }
          if (e instanceof KitAttestationError) {
            this.reportFatal(e.message)
            return false
          }
          if (this.continuous && isTransientCoordError(e) && !signal.aborted) {
            this.emitTech(
              `worker ${workerIndex} transient start_here error (retrying in continuous mode): ${errorMessageOf(e)}`,
              workerIndex,
            )
            return false
          }
          if (slot) {
            slot.state = "error"
            slot.phase = "error"
            slot.current_action = "Setup/attestation failed"
          }
          this.emitError(`worker ${workerIndex} caps/start_here failed: ${errorMessageOf(e)}`, workerIndex)
          return false
        }
      }
      if (this.continuous) {
        let attestAttempts = 0
        while (!signal.aborted) {
          if (await attest()) break
          if (signal.aborted || this.fatalReported) return
          attestAttempts++
          const waitMs = Math.min(60_000, Math.max(1_000, this.pollDelayMs * Math.pow(2, Math.min(attestAttempts, 6))))
          await sleepAbortable(waitMs, signal)
        }
        if (signal.aborted || this.fatalReported) return
      } else {
        if (!(await attest())) return
      }
      // What the coordinator verified lives on the RESPONSE (`session_caps`);
      // the request only carries `detected_*`.
      const rawTc = attested?.session_caps?.verified_toolchains ?? attested?.verified_toolchains
      const rawBin = attested?.session_caps?.verified_binaries ?? attested?.verified_binaries
      const explicitZeroTc = Array.isArray(rawTc) && rawTc.length === 0
      const explicitZeroBin = Array.isArray(rawBin) && rawBin.length === 0
      if (explicitZeroTc || explicitZeroBin) {
        const rejected = attested?.session_caps?.rejected_hashes ?? []
        const problems: string[] = []
        if (explicitZeroTc) {
          problems.push(
            "no verified toolchain (missing VC8 toolchain `.tools/msvc8/vc80sp1` + `dxsdk_apr2006`)",
          )
        }
        if (explicitZeroBin) {
          problems.push("no verified game binaries (missing/unverified GoG 1.23 binaries)")
        }
        this.reportFatal(
          `Attestation failed: the coordinator explicitly verified 0 toolchain(s)/binary(ies) — ${problems.join("; ")}. ` +
            `Re-run Step 2 Setup (Set Up Automatically) to install/verify the kit toolchain, or re-verify your GoG folder, then restart the pool. No work can be claimed until this attests.` +
            (rejected.length > 0
              ? ` Rejected hashes: ${rejected.slice(0, 6).join(", ")}`
              : ""),
        )
        return
      }
      const verifiedToolchains = Array.isArray(rawTc) ? rawTc : []
      const verifiedBinaries = Array.isArray(rawBin) ? rawBin : []
      if (verifiedToolchains.length === 0 || verifiedBinaries.length === 0) {
        const rejected = attested?.session_caps?.rejected_hashes ?? []
        this.emitInfo(
          `Attestation warning: verified ${verifiedToolchains.length} toolchain(s) and ${verifiedBinaries.length} game binary(ies). Re-run Set Up Automatically if helpers cannot claim work.`,
          workerIndex,
        )
        this.emitTech(
          `worker ${workerIndex} start_here verified ${verifiedToolchains.length} toolchain(s) and ${verifiedBinaries.length} binary(ies)${rejected.length > 0 ? ` (rejected: ${rejected.slice(0, 6).join(", ")})` : ""}; the coordinator will refuse claims until the kit toolchain and game binaries attest`,
          workerIndex,
        )
      }
      this.emitInfo(`worker ${workerIndex} ready (${agentId}, ${identity.claimModel})`, workerIndex)

      // Stale recovery: worker 0 releases stale claims from prior runs while
      // skipping any agent_id currently holding an in-process claim (M7).
      if (workerIndex === 0) {
        await this.recoverStaleForWorker(workerIndex, identity, true)
      }

      const backoffMsForError = (e: unknown, fallbackMs: number): number => {
        const st = errorStatusOf(e)
        if (st === 429) {
          const body = e instanceof CoordError ? asRecord(e.payload) : {}
          const sec = pickNumber(body, "retry_after_seconds", "retryAfterSeconds")
          if (sec !== undefined && sec > 0) return Math.min(60_000, Math.max(1_000, Math.trunc(sec * 1_000)))
          return Math.max(fallbackMs, 5_000)
        }
        return fallbackMs
      }

      let consecutiveBusy = 0
      while (!signal.aborted && !this.capsHit()) {
        if (this.kitRefreshPromise) await this.kitRefreshPromise
        if (signal.aborted) break
        const keyChoice = this.selectKeySlot(workerIndex)
        if (keyChoice.allDead) break
        const rateLimitWaitMs = keyChoice.waitMs
        if (rateLimitWaitMs > 0) {
          slot.state = "idle"
          slot.phase = "idle"
          const waitSec = Math.max(1, Math.ceil(rateLimitWaitMs / 1000))
          slot.current_action = `Provider rate-limited — waiting ${waitSec}s before resuming…`
          await sleepAbortable(rateLimitWaitMs, signal)
          if (signal.aborted) break
        }
        const transientWaitMs = this.transientUntil - Date.now()
        if (transientWaitMs > 0) {
          slot.state = "idle"
          slot.phase = "idle"
          const waitSec = Math.max(1, Math.ceil(transientWaitMs / 1000))
          slot.current_action = `Transient provider outage — waiting ${waitSec}s before resuming…`
          await sleepAbortable(transientWaitMs, signal)
          if (signal.aborted) break
        }
        const instantWaitMs = this.instantFailureUntil - Date.now()
        if (instantWaitMs > 0) {
          slot.state = "idle"
          slot.phase = "idle"
          await sleepAbortable(instantWaitMs, signal)
          if (signal.aborted) break
        }
        if (myKitGen !== this.kitGeneration) {
          if (!(await attest())) break
        }
        slot.state = "picking"
        let claimed: {
          binary: string
          unit: string
          candidate?: CoordUnit
          response: CoordClaimResponse
        } | null = null
        let restartLoop = false

        // Pick band.
        let bandsRaw: CoordBand[] | { bands?: CoordBand[] }
        try {
          bandsRaw = await this.coordClient.listBands(agentId, { signal })
        } catch (e) {
          if (signal.aborted) break
          if (errorStatusOf(e) === 401) {
            this.reportFatal(`coordinator auth failed (401): ${errorMessageOf(e)}`)
            return
          }
          this.emitTech(`listBands failed (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
          await sleepAbortable(backoffMsForError(e, this.pollDelayMs), signal)
          continue
        }
        const bands = (Array.isArray(bandsRaw) ? bandsRaw : (bandsRaw.bands ?? [])) as CoordBand[]
        const band = this.pickOpenBand(bands)
        if (!band) {
          const onlyCooling = this.everyEligibleBandCooling(bands)
          this.emitInfo(this.describeNoOpenBands(bands), workerIndex)
          slot.phase = "idle"
          slot.current_action = "Waiting for open functions…"
          slot.binary = null
          slot.unit = null
          slot.unit_size = null
          await sleepAbortable(this.noOpenBandBackoffMs, signal)
          // Cooldowns are bounded: when every eligible band was excluded only
          // by local cooldown, clear them after the backoff wait so the next
          // cycle can re-try instead of staying permanently blacklisted.
          if (onlyCooling) this.resetCooldownsOnBackoff()
          continue
        }
        const binary = this.bandBinary(band)
        const sizeBand = this.bandKey(band)
        const bandToolchain = (typeof band.toolchain_id === "string" && band.toolchain_id.trim()) || "vc8_sp1"
        this.updateSlotActivity(workerIndex, {
          phase: "claiming",
          binary,
          current_action: `Looking for a ${sizeBand || ""} ${binary} function…`.trim(),
        })

        // Candidates.
        let unitsRaw: CoordUnit[] | { units?: CoordUnit[] }
        try {
          unitsRaw = await this.coordClient.listUnits({
            binary,
            sizeBand,
            size_band: sizeBand,
            toolchainId: bandToolchain,
            toolchain_id: bandToolchain,
            state: "open",
            format: "full",
            limit: 80,
            signal,
          })
        } catch (e) {
          if (signal.aborted) break
          if (errorStatusOf(e) === 401) {
            this.reportFatal(`coordinator auth failed (401): ${errorMessageOf(e)}`)
            return
          }
          this.emitTech(`listUnits failed (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
          await sleepAbortable(backoffMsForError(e, this.pollDelayMs), signal)
          continue
        }
        const units = (Array.isArray(unitsRaw) ? unitsRaw : (unitsRaw.units ?? [])) as CoordUnit[]
        const candidates = units.filter((u) => {
          const uid = this.unitAddrOf(u)
          if (!uid) return false
          const uRec = u as unknown as Record<string, unknown>
          if (u.state === "paused" || uRec.paused === true) return false
          if (u.toolchain_id && u.toolchain_id !== bandToolchain) return false
          if (typeof u.failed_attempts === "number" && u.failed_attempts >= 3) return false
          if (this.triedUnits.has(`${binary}|${uid}`)) return false
          if (this.localActiveUnits.has(`${binary}|${canonicalUnitPathSegment(uid)}`)) return false
          return true
        })

        // Claim: candidate-by-candidate, then v2 size_band claim (NEVER legacy `band`).
        const claimAttempts: Array<{ candidate?: CoordUnit; run: () => Promise<CoordClaimResponse> }> = []
        for (const cand of candidates.slice(0, 3)) {
          const uid = this.unitAddrOf(cand)
          claimAttempts.push({
            candidate: cand,
            run: () =>
              this.coordClient.claim({
                binary,
                unit: uid,
                agentId,
                agent_id: agentId,
                model: identity.claimModel,
                client_features: [...CLIENT_FEATURES],
                idempotencyKey: randomUUID(),
              }),
          })
        }
        claimAttempts.push({
          candidate: undefined,
          run: () =>
            this.coordClient.claim({
              binary,
              sizeBand,
              size_band: sizeBand,
              agentId,
              agent_id: agentId,
              model: identity.claimModel,
              client_features: [...CLIENT_FEATURES],
              excludeUnits: this.triedForBinary(binary),
              exclude_units: this.triedForBinary(binary),
              idempotencyKey: randomUUID(),
            }),
        })

        for (let attemptIdx = 0; attemptIdx < claimAttempts.length && !claimed; attemptIdx++) {
          if (signal.aborted || this.capsHit()) break
          const currentAttempt = claimAttempts[attemptIdx]!
          // agent_busy: recover own stale claim and retry the same candidate.
          let busyRetries = 0
          for (;;) {
            if (signal.aborted) break
            try {
              const resp = await currentAttempt.run()
              const respRec = resp as unknown as Record<string, unknown>
              const claimRec = (resp.claim ?? {}) as unknown as Record<string, unknown>
              const respBinary = String(
                resp.binary ?? respRec.binary_id ?? resp.claim?.binary ?? claimRec.binary_id ?? binary,
              )
              const respUnit = String(
                resp.unit ?? respRec.addr ?? respRec.va ?? resp.claim?.unit ?? claimRec.addr ?? claimRec.va ?? "",
              )
              if (!respUnit) {
                this.markSlotCooldown(`${binary}|${sizeBand}`)
                restartLoop = true
                break
              }
              claimed = {
                binary: respBinary,
                unit: respUnit,
                candidate: currentAttempt.candidate,
                response: resp,
              }
              consecutiveBusy = 0
              break
            } catch (e) {
              if (signal.aborted) {
                restartLoop = true
                break
              }
              if (isAgentModelError(e)) {
                // Fail fast: never spin on agent_model as if it were a race.
                this.reportFatal(
                  `agent_model claim rejected for ${agentId} (${identity.claimModel}): ${errorMessageOf(e)}`,
                )
                return
              }
              const status = errorStatusOf(e)
              const code = errorCodeOf(e)
              if (status === 426 || code === "kit_update_required") {
                const body = e instanceof CoordError ? asRecord(e.payload) : {}
                const latest = typeof body.latest === "string" ? body.latest : ""
                if (latest) await this.ensureKitFresh(latest, true, workerIndex, signal)
                restartLoop = true
                break
              }
              if (isAgentBusyError(e)) {
                consecutiveBusy++
                if (busyRetries < 3 && consecutiveBusy <= 3) {
                  busyRetries++
                  await this.recoverOwnStale(identity, workerIndex)
                  continue
                }
                this.emitError(
                  `agent_busy persisted for worker ${workerIndex} after stale recovery`,
                  workerIndex,
                )
                restartLoop = true
                break
              }
              if (code === "account_paused" || (status === 403 && code === "account_paused")) {
                this.reportFatal(`account_paused: ${errorMessageOf(e)}`)
                return
              }
              if (status === 401) {
                this.reportFatal(`coordinator auth failed (401): ${errorMessageOf(e)}`)
                return
              }
              if (status === 403) {
                if (code === "unverified_binary" || code === "unverified_toolchain") {
                  this.emitInfo(`Attestation mismatch (${code}) — skipping ${binary} ${sizeBand}.`, workerIndex)
                  this.markSlotCooldown(`${binary}|${sizeBand}`)
                } else {
                  // e.g. open_claims tier limit: back off without poisoning shared triedUnits!
                  this.emitTech(`claim deferred (403 ${code || "limit"}): ${errorMessageOf(e)}`, workerIndex)
                  await sleepAbortable(Math.max(this.pollDelayMs, 5_000), signal)
                }
                restartLoop = true
                break
              }
              if (isNothingOpenError(e)) {
                this.markSlotCooldown(`${binary}|${sizeBand}`)
                restartLoop = true
                break
              }
              if (status === 429 || (isTransientCoordError(e) && status !== 409)) {
                this.emitTech(`claim transient failure (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
                await sleepAbortable(backoffMsForError(e, this.pollDelayMs), signal)
                restartLoop = true
                break
              }
              // Only 409 claim races mark the specific candidate as tried.
              if (status === 409 && currentAttempt.candidate) {
                const candUid = this.unitAddrOf(currentAttempt.candidate)
                if (candUid) this.markTried(binary, candUid)
                this.emitTech(`claim race lost for ${binary} ${candUid} (worker ${workerIndex})`, workerIndex)
              } else {
                this.emitTech(`claim rejected (${status ?? "err"} ${code || ""}) for ${binary} ${sizeBand} (worker ${workerIndex})`, workerIndex)
              }
              break
            }
          }
          if (restartLoop) break
        }
        if (!claimed) {
          if (signal.aborted) break
          await sleepAbortable(this.pollDelayMs, signal)
          continue
        }

        const { binary: claimBinary, unit: claimUnit } = claimed
        const localUnitKey = `${claimBinary}|${canonicalUnitPathSegment(claimUnit)}`
        const invalidIdentifiers =
          !/^[A-Za-z0-9_.+-]{1,64}$/.test(claimBinary) || !/^0x[0-9a-fA-F]{1,16}$/i.test(claimUnit)
        if (invalidIdentifiers || this.triedUnits.has(`${claimBinary}|${claimUnit}`) || this.localActiveUnits.has(localUnitKey)) {
          const skipReason = invalidIdentifiers
            ? "invalid_unit_identifier"
            : this.localActiveUnits.has(localUnitKey)
              ? "already_claimed_locally"
              : "already_tried_in_session"
          try {
            await this.coordClient.giveup({
              binary: claimBinary,
              unit: claimUnit,
              agentId,
              agent_id: agentId,
              reason: skipReason,
              timeoutMs: this.giveupTimeoutMs,
            })
          } catch {
            /* best effort */
          }
          await sleepAbortable(this.pollDelayMs, signal)
          continue
        }
        this.markTried(claimBinary, claimUnit)
        this.localActiveUnits.add(localUnitKey)
        const activeClaim: ActiveClaim = {
          workerIndex,
          binary: claimBinary,
          unit: claimUnit,
          agentId,
          released: false,
        }
        this.activeClaims.set(workerIndex, activeClaim)
        slot.state = "claimed"
        const factsSizeEarly = Number(
          (claimed.response as unknown as { unit_facts?: { size?: unknown } }).unit_facts?.size,
        )
        const claimedSize =
          Number(claimed.candidate?.size ?? claimed.response.size ?? 0) ||
          (Number.isFinite(factsSizeEarly) && factsSizeEarly > 0 ? factsSizeEarly : 0)
        slot.current = {
          binary: claimBinary,
          unit: claimUnit,
          fn_name: String(claimed.candidate?.fn_name ?? claimed.response.fn_name ?? ""),
          size: claimedSize,
          attempt: 0,
          best_pct: 0,
        }
        slot.started_at = Date.now()
        slot.steps = 0
        slot.checks = 0
        slot.best_pct = 0
        this.updateSlotActivity(workerIndex, {
          phase: "claiming",
          binary: claimBinary,
          unit: claimUnit,
          unit_size: claimedSize || null,
          current_action: `Claimed ${claimBinary} ${claimUnit}${claimedSize ? ` (${claimedSize} B)` : ""}`,
          steps: 0,
          checks: 0,
          best_pct: 0,
        })

        try {
          await this.runClaimedUnit({
            workerIndex,
            slot,
            identity,
            activeClaim,
            claimed,
            signal,
          })
        } catch (e) {
          // runClaimedUnit handles its own errors; this is a last-resort net.
          this.emitError(`unit ${claimBinary} ${claimUnit} failed: ${errorMessageOf(e)}`, workerIndex)
          await this.releaseClaim(activeClaim, "session_crashed")
        } finally {
          if (this.activeClaims.get(workerIndex) === activeClaim) this.activeClaims.delete(workerIndex)
          slot.current = null
          slot.session_id = null
          slot.phase = "idle"
          slot.binary = null
          slot.unit = null
          slot.unit_size = null
          slot.current_action = null
          slot.started_at = null
          if ((slot.state as WorkerSlotState) !== "releasing") slot.state = "idle"
        }
      }
    } catch (e) {
      if (!signal.aborted) this.emitError(`worker ${workerIndex} crashed: ${errorMessageOf(e)}`, workerIndex)
    } finally {
      if (slot.state !== "releasing") slot.state = "idle"
      slot.current = null
      slot.phase = this.phase === "paused" ? "paused" : "idle"
    }
  }

  // -- one unit = one fresh session ------------------------------------------------

  private async runClaimedUnit(args: {
    workerIndex: number
    slot: WorkerSlot
    identity: AgentIdentity
    activeClaim: ActiveClaim
    claimed: { binary: string; unit: string; candidate?: CoordUnit; response: CoordClaimResponse }
    signal: AbortSignal
  }): Promise<void> {
    const { workerIndex, slot, identity, activeClaim, claimed, signal } = args
    const { binary, unit } = claimed
    const agentId = identity.agentId
    const pack = claimed.response.pack

    // Stage pack + prepare canonical decomp/ layout + isolated scratch dir.
    // `scripts/match_check.py` requires BOTH:
    //   1. `--src` inside `<workspace>/decomp/`
    //   2. quoted `#include "../packs/<binary>/<hex(unit)>/{pack.h,types.h}"`
    //      resolving to `<workspace>/decomp/packs/<binary>/<hex(unit)>/`.
    // Using sanitized `<binary>` and canonical Python-`hex(unit)` keeps each
    // unit disjoint across parallel helpers while satisfying PACK-01 (no
    // untrusted coordinator path can ever escape into `scripts/` or another
    // unit, and `decomp/packs/` stays read-only under session permissions).
    const safeBin = sanitizePathSegment(binary)
    const safeUnit = canonicalUnitPathSegment(unit)
    const decompRoot = join(this.workspace, "decomp")
    const packDir = join(decompRoot, "packs", safeBin, safeUnit)
    const workDir = join(this.workspace, "work", safeBin, safeUnit)
    let packFiles: PackFile[] = []
    let sourceContent: string | undefined
    try {
      await mkdir(packDir, { recursive: true })
      await mkdir(workDir, { recursive: true })
      packFiles = normalizePackFiles(pack?.files)
      // (normalizePackFiles is the shared staging parser below.)
      for (const file of packFiles) {
        const target = safeJoinUnder(packDir, file.path)
        if (!target) {
          this.emitTech(`rejecting pack path escaping pack dir: ${file.path}`, workerIndex)
          continue
        }
        if (!(await assertNoSymlinkParents(packDir, target))) {
          this.emitTech(`rejecting pack path through symlinked parent: ${file.path}`, workerIndex)
          continue
        }
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, file.content, "utf8")
        if (file.path.endsWith("target.cpp")) {
          sourceContent = file.content
        } else if (!sourceContent && file.path.endsWith(".cpp")) {
          sourceContent = file.content
        }
      }
    } catch (e) {
      this.emitTech(`pack staging failed (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
    }

    // Seed from coordinator starting_draft (shared near-miss assist) if present and valid.
    const rawDraft = asRecord((claimed.response as unknown as Record<string, unknown>).starting_draft)
    const draftSrc = typeof rawDraft.source_code === "string" && rawDraft.source_code.length > 0 && rawDraft.source_code.length <= 128 * 1024
      ? rawDraft.source_code
      : typeof rawDraft.source === "string" && rawDraft.source.length > 0 && rawDraft.source.length <= 128 * 1024
        ? rawDraft.source
        : undefined
    if (draftSrc) {
      // Rewrite any twin-seed `#include "../packs/<otherBin>/<otherUnit>/"` to this unit's pack.
      sourceContent = draftSrc.replace(
        /#include\s+"\.\.\/packs\/[^/"\r\n]+\/[^/"\r\n]+\/(pack\.h|types\.h)"/g,
        `#include "../packs/${safeBin}/${safeUnit}/$1"`,
      )
    }

    const sourcePath =
      safeJoinUnder(decompRoot, join(safeBin, `${safeUnit}.cpp`)) ??
      join(decompRoot, safeBin, `${safeUnit}.cpp`)
    try {
      await mkdir(dirname(sourcePath), { recursive: true })
      await mkdir(workDir, { recursive: true })
      if (await assertNoSymlinkParents(decompRoot, sourcePath)) {
        if (sourceContent !== undefined) await writeFile(sourcePath, sourceContent, "utf8")
        else await writeFile(sourcePath, "", "utf8").catch(() => undefined)
      } else {
        this.emitTech(`rejecting source path through symlinked parent: ${sourcePath}`, workerIndex)
      }
    } catch {
      /* driver may still create it via edit */
    }

    const fnName = String(
      claimed.candidate?.fn_name ?? claimed.response.fn_name ?? (claimed.response as AnyRecord).fnName ?? "",
    )
    const factsSize = Number(
      (claimed.response as unknown as { unit_facts?: { size?: unknown } }).unit_facts?.size,
    )
    const unitSize =
      Number(claimed.candidate?.size ?? claimed.response.size ?? 0) ||
      (Number.isFinite(factsSize) && factsSize > 0 ? factsSize : 0)

    // Bug #3: bundled-Python resolution. The prompt + bash allowlist must
    // use the ACTUAL resolved interpreter (display quoted when it has
    // spaces), never a bare hardcoded `python3` that does not exist on the
    // Windows rig. Caller/host-injected python wins when supplied.
    const injectedPython = (this.opts.pythonCommand ?? this.opts.python ?? this.opts.py) as
      | { display?: string; argvPrefix?: string[] }
      | string
      | string[]
      | undefined
    const resolvedPython = resolvePythonCommand({
      appDir: process.env.AESIR_APP_DIR ?? dirname(process.execPath),
      exeDir: dirname(process.execPath),
      cwd: this.workspace,
    })
    const pythonDisplay = ((): string => {
      if (typeof injectedPython === "string" && injectedPython.trim()) return injectedPython.trim()
      if (Array.isArray(injectedPython)) {
        return injectedPython.map((p) => (/\s/.test(p) ? `"${p.replaceAll('"', "")}"` : p)).join(" ")
      }
      if (injectedPython && typeof injectedPython === "object") {
        if (injectedPython.display) return injectedPython.display
        if (Array.isArray(injectedPython.argvPrefix)) {
          return injectedPython.argvPrefix
            .map((p) => (/\s/.test(p) ? `"${p.replaceAll('"', "")}"` : p))
            .join(" ")
        }
      }
      return resolvedPython?.display ?? ""
    })()
    const unitPolicy = resolveUnitPolicy({
      global: this.globalPolicy,
      unit: parseClientPolicy(claimed.response.client_policy, {
        onWarning: (w) => this.emitTech(w, workerIndex),
      }),
      claimModel: identity.claimModel,
      host: {
        maxChecksPerUnit: this.maxAttemptsPerUnit,
        unitTimeoutMs: this.unitTimeoutMs,
      },
      leaseUntil: typeof claimed.response.claim?.lease_until === "string" ? claimed.response.claim.lease_until : undefined,
      now: Date.now(),
    })

    const activeKeySlot = this.selectKeySlot(workerIndex)
    const sessionOpencodeProviderId = activeKeySlot.opencodeProviderId

    const promptInput: UnitSolvePromptInput = {
      binary,
      unit,
      canonicalBinary: safeBin,
      canonicalUnit: safeUnit,
      fn_name: fnName || undefined,
      fnName: fnName || undefined,
      size: unitSize || undefined,
      agentId,
      agent_id: agentId,
      providerId: this.providerId,
      providerID: sessionOpencodeProviderId,
      opencodeProviderId: sessionOpencodeProviderId,
      model: this.model,
      modelId: this.model,
      modelID: this.model,
      normalizedModel: identity.normalizedModel,
      claimModel: identity.claimModel,
      workspace: this.workspace,
      packDir,
      localPackDir: packDir,
      workDir,
      outputDir: workDir,
      sourcePath,
      sourceOutputPath: sourcePath,
      pack,
      packFiles,
      claim: claimed.response,
      candidate: claimed.candidate,
      maxAttemptsPerUnit: unitPolicy.maxChecksPerUnit,
      maxTurnsPerUnit: unitPolicy.maxTurnsPerUnit,
      unitTimeoutMs: unitPolicy.unitTimeoutMs,
      coordinatorNotes: unitPolicy.notes,
      mcpServer: this.mcpServerName,
      mcpServerName: this.mcpServerName,
      python: pythonDisplay,
      pythonCmd: pythonDisplay,
      pythonDisplay,
    }
    const promptOut = await this.resolvePrompt(promptInput)
    const permissions = await this.resolvePermissions({
      binary,
      unit,
      agentId,
      workspace: this.workspace,
      workspaceDir: this.workspace,
      cwd: this.workspace,
      packDir,
      workDir,
      unitDir: workDir,
      scratchDir: workDir,
      outputDir: workDir,
      sourcePath,
      mcpServerName: this.mcpServerName,
      mcpServer: this.mcpServerName,
      python: pythonDisplay,
      pythonCmd: pythonDisplay,
      pythonDisplay,
    })

    const mcpHeaders: Record<string, string> = this.aesirApiKey
      ? { Authorization: `Bearer ${this.aesirApiKey}` }
      : {}
    const mcpConfig: SessionMcpConfig = {
      serverName: this.mcpServerName,
      name: this.mcpServerName,
      type: "remote",
      url: this.mcpUrl,
      headers: mcpHeaders,
      oauth: false,
      protocol: "auto",
    }

    // Fresh session per unit, with its own abort controller + backstop timer
    // (+30s after the driver's own budget timer so draft capture finishes cleanly).
    const unitController = new AbortController()
    const onPoolAbort = () => unitController.abort()
    if (signal.aborted) unitController.abort()
    else signal.addEventListener("abort", onPoolAbort, { once: true })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      unitController.abort()
    }, unitPolicy.unitTimeoutMs + 30_000)
    const handle: SessionHandle = { workerIndex, agentId, binary, unit }
    this.activeSessions.set(workerIndex, { controller: unitController, handle })

    let observedAttempts = 0
    let observedToolCalls = 0
    let observedAssists = 0
    let observedSubmitted = false
    // -- Rich live telemetry: every SSE/tool/check event updates the slot,
    //    appends a series point, and emits progress + snapshot. --
    // -- Live token meter + quips for this unit's session --
    const workerTokenBase = this.tokenAggregator.workerTotals(workerIndex)
    let sessionTokens = { input: 0, output: 0, reasoning: 0 }
    const recordTokens = (ev: SessionProgressEvent) => {
      if (
        typeof ev.tokens_input !== "number" ||
        typeof ev.tokens_output !== "number" ||
        typeof ev.tokens_reasoning !== "number"
      ) {
        return
      }
      const next = {
        input: Math.max(sessionTokens.input, Math.max(0, Math.trunc(ev.tokens_input))),
        output: Math.max(sessionTokens.output, Math.max(0, Math.trunc(ev.tokens_output))),
        reasoning: Math.max(
          sessionTokens.reasoning,
          Math.max(0, Math.trunc(ev.tokens_reasoning)),
        ),
      }
      sessionTokens = next
      this.tokenAggregator.report(workerIndex, {
        input: workerTokenBase.input + next.input,
        output: workerTokenBase.output + next.output,
        reasoning: workerTokenBase.reasoning + next.reasoning,
      })
      // Per-slot meter fields (so one slow worker never hides another's work).
      slot.tokens_input = next.input
      slot.tokens_output = next.output
      slot.tokens_reasoning = next.reasoning
      slot.total_tokens = next.input + next.output + next.reasoning
      const agg = this.tokenAggregator.snapshot()
      slot.tokens_per_sec = agg.tokens_per_sec
    }
    const onQuip = (quip: { text: string; model: string }) => {
      const clean = scrubSecrets(String(quip.text ?? ""))
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_QUIP_LENGTH)
        .trim()
      if (!clean) return
      const record: AesirQuip = {
        worker: workerIndex,
        model: scrubSecrets(String(quip.model ?? this.model ?? "")),
        text: clean,
        ts: Date.now(),
      }
      slot.last_quip = record
      this.latestQuip = record
      const meter = this.tokenAggregator.snapshot()
      this.emit({
        kind: "quip",
        message: clean,
        text: clean,
        worker: workerIndex,
        model: record.model,
        tokens_input: meter.tokens_input,
        tokens_output: meter.tokens_output,
        tokens_reasoning: meter.tokens_reasoning,
        total_tokens: meter.total_tokens,
        tokens_per_sec: meter.tokens_per_sec,
        latest_quip: { ...record },
      } as unknown as Record<string, unknown>)
      this.emit({ kind: "snapshot", status: this.snapshotStatus() })
    }

    let lastTokenProgressAt = 0
    const recordActivity = (ev: SessionProgressEvent) => {
      const kind = String(ev.kind ?? ev.type ?? "").toLowerCase()
      const name = String(ev.name ?? ev.tool ?? "")
      const text = String(ev.message ?? "")
      // Token + quip events update the meter/quips without flooding snapshots
      // or graph series points on every single streaming delta (S8).
      if (kind === "tokens") {
        recordTokens(ev)
        const now = Date.now()
        const isOfficial = (ev as AnyRecord).estimated === false
        if (isOfficial || now - lastTokenProgressAt >= 250) {
          lastTokenProgressAt = now
          const meter = this.tokenAggregator.snapshot(now)
          this.emit({
            kind: "progress",
            message: slot.current_action ?? "AI reading assembly & writing C++…",
            worker: workerIndex,
            phase: (slot.phase as WorkerPhase | undefined) ?? "thinking",
            binary,
            unit,
            unit_size: unitSize || null,
            current_action: slot.current_action ?? "AI reading assembly & writing C++…",
            steps: slot.steps ?? 0,
            checks: slot.checks ?? 0,
            best_pct: slot.best_pct ?? 0,
            tokens_input: meter.tokens_input,
            tokens_output: meter.tokens_output,
            tokens_reasoning: meter.tokens_reasoning,
            total_tokens: meter.total_tokens,
            tokens_per_sec: meter.tokens_per_sec,
            latest_quip: this.latestQuip ? { ...this.latestQuip } : null,
          } as unknown as Record<string, unknown>)
        }
        return
      }
      if (kind === "quip") {
        const quipText = String(ev.quip ?? ev.message ?? "")
        if (quipText) onQuip({ text: quipText, model: String(ev.model ?? this.model) })
        return
      }
      recordTokens(ev)
      const authoritativeChecks = typeof (ev as AnyRecord).check_runs === "number"
        ? ((ev as AnyRecord).check_runs as number)
        : undefined
      if (authoritativeChecks !== undefined) {
        if (authoritativeChecks > observedAttempts) {
          this.attempts += authoritativeChecks - observedAttempts
          observedAttempts = authoritativeChecks
        }
        slot.checks = Math.max(slot.checks ?? 0, observedAttempts)
        if (slot.current) slot.current.attempt = observedAttempts
      }
      const isToolLike =
        /tool|thinking|assistant|bash|shell/.test(kind) || ev.steps !== undefined || ev.current_action !== undefined
      const isCheck =
        /compiling|nwn2check|nwn2lint|attempt|checker/.test(kind) ||
        /nwn2check|nwn2lint/i.test(name) ||
        /Compiling with VC/i.test(text)
      // P0-2: only a *successful* MCP submit counts as submitted.
      const isSubmit = ev.submitted === true
      const isAssist = /assist|draft|save_draft/.test(kind) || /save_draft|assist/i.test(name)
      const isToolCallEvent = isCheck || isSubmit || isAssist || /tool|bash|shell/.test(kind)
      if (isToolCallEvent) observedToolCalls++
      const pct =
        typeof ev.bestPct === "number"
          ? ev.bestPct
          : typeof ev.matchPct === "number"
            ? ev.matchPct
            : typeof (ev as AnyRecord).pct === "number"
              ? ((ev as AnyRecord).pct as number)
              : undefined

      if (authoritativeChecks === undefined) {
        if (isCheck) {
          observedAttempts++
          this.attempts++
          slot.checks = Math.max(slot.checks ?? 0, observedAttempts)
          if (slot.current) slot.current.attempt = observedAttempts
        } else if (isToolLike) {
          if (slot.steps !== undefined) slot.steps = (slot.steps ?? 0) + 1
          else slot.steps = 1
          if (/nwn2check|nwn2lint|attempt/i.test(name)) {
            observedAttempts++
            this.attempts++
            slot.checks = Math.max(slot.checks ?? 0, observedAttempts)
            if (slot.current) slot.current.attempt = observedAttempts
          }
        }
      } else if (isToolLike) {
        if (slot.steps !== undefined) slot.steps = (slot.steps ?? 0) + 1
        else slot.steps = 1
      }
      if (isSubmit) observedSubmitted = true
      if (isAssist) observedAssists++
      if (typeof ev.steps === "number") slot.steps = Math.max(slot.steps ?? 0, ev.steps)
      if (typeof ev.checks === "number" && ev.checks > 0 && !isCheck) {
        slot.checks = Math.max(slot.checks ?? 0, observedAttempts)
      }

      const phase: WorkerPhase =
        (ev.phase as WorkerPhase | undefined) ??
        (isSubmit ? "submitting" : isCheck ? "compiling" : isToolLike ? "thinking" : (slot.phase ?? "thinking"))
      const actionText =
        ev.current_action ??
        ev.action ??
        (isCheck
          ? "Compiling with VC++ 2005 (nwn2check.py)…"
          : isSubmit
            ? `Submitting ${binary} ${unit}…`
            : ev.message && ev.message.trim()
              ? ev.message
              : "AI reading assembly & writing C++…")
      slot.phase = phase
      slot.binary = binary
      slot.unit = unit
      slot.unit_size = unitSize || slot.unit_size || null
      slot.current_action = actionText
      if (slot.session_id == null && ev.sessionId) slot.session_id = ev.sessionId
      if (typeof pct === "number" && Number.isFinite(pct)) {
        slot.best_pct = Math.max(slot.best_pct ?? 0, pct)
        if (slot.current) slot.current.best_pct = slot.best_pct
      }
      if (slot.current && isCheck) slot.current.attempt = Math.max(slot.current.attempt ?? 0, slot.checks ?? 0)

      // One `this.attempts` increment per observed checker/tool event above;
      // generic thinking events advance steps without inflating attempts.
      this.updateSlotActivity(workerIndex, {
        phase,
        binary,
        unit,
        unit_size: unitSize || null,
        current_action: actionText,
        steps: slot.steps ?? 0,
        checks: slot.checks ?? 0,
        best_pct: slot.best_pct ?? 0,
        session_id: slot.session_id ?? undefined,
      })
      const evKind = String(ev.kind ?? ev.type ?? "")
      if (evKind === "error") this.emitError(String(ev.message ?? "session error"), workerIndex)
    }
    const onProgress = recordActivity
    const onActivity = recordActivity

    const req: SessionRunRequest = {
      workerIndex,
      workerNumber: workerIndex + 1,
      worker: workerIndex,
      agentId,
      agent_id: agentId,
      title: `aesir:${binary}:${unit}`,
      providerId: this.providerId,
      providerID: sessionOpencodeProviderId,
      opencodeProviderId: sessionOpencodeProviderId,
      model: this.model,
      modelId: this.model,
      modelID: this.model,
      normalizedModel: identity.normalizedModel,
      claimModel: identity.claimModel,
      binary,
      unit,
      fn_name: fnName || undefined,
      size: unitSize || undefined,
      workspace: this.workspace,
      // Bug #3: the session cwd is the WORKSPACE so relative
      // `scripts/nwn2check.py` / `scripts/nwn2lint.py` resolve.
      cwd: this.workspace,
      packDir,
      pack_dir: packDir,
      workDir,
      outputDir: workDir,
      work_dir: workDir,
      sourcePath,
      source_path: sourcePath,
      prompt: promptOut.prompt,
      text: promptOut.prompt,
      system: promptOut.system,
      systemPrompt: promptOut.system,
      permissions,
      permission: permissions,
      mcp: mcpConfig,
      mcpServer: mcpConfig,
      mcpServers: [this.mcpServerName],
      ...(this.aesirApiKey ? { aesirApiKey: this.aesirApiKey } : {}),
      claim: claimed.response,
      pack,
      packFiles,
      signal: unitController.signal,
      timeoutMs: unitPolicy.unitTimeoutMs,
      budget: {
        maxChecks: unitPolicy.maxChecksPerUnit,
        maxTurns: unitPolicy.maxTurnsPerUnit,
        timeoutMs: unitPolicy.unitTimeoutMs,
      },
      onEvent: onProgress,
      onProgress,
      onActivity,
      onQuip,
      onSessionCreated: (sessionId) => {
        slot.session_id = sessionId
        handle.sessionId = sessionId
        handle.session_id = sessionId
        this.updateSlotActivity(workerIndex, {
          phase: "thinking",
          binary,
          unit,
          unit_size: unitSize || null,
          current_action: "AI reading assembly & writing C++…",
          session_id: sessionId,
        })
      },
    }

    slot.state = "solving"
    this.updateSlotActivity(workerIndex, {
      phase: "thinking",
      binary,
      unit,
      unit_size: unitSize || null,
      current_action: `Claimed ${binary} ${unit}${unitSize ? ` (${unitSize} B)` : ""} — AI reading assembly & writing C++…`,
      steps: slot.steps ?? 0,
      checks: slot.checks ?? 0,
      best_pct: slot.best_pct ?? 0,
    })
    // Periodic heartbeat while inside the session so the UI never flatlines.
    const heartbeatTimer =
      this.heartbeatMs > 0
        ? setInterval(() => {
            if (unitController.signal.aborted) return
            this.updateSlotActivity(workerIndex, {
              phase: (slot.phase as WorkerPhase | undefined) ?? "thinking",
              binary,
              unit,
              unit_size: unitSize || slot.unit_size || null,
              current_action:
                slot.current_action ?? "AI reading assembly & writing C++…",
              steps: slot.steps ?? 0,
              checks: slot.checks ?? 0,
              best_pct: slot.best_pct ?? 0,
            })
          }, this.heartbeatMs)
        : null
    const stopHeartbeat = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
    }

    const runFn =
      this.sessionDriver.run ??
      this.sessionDriver.runUnit ??
      this.sessionDriver.solve ??
      this.sessionDriver.runSession ??
      this.sessionDriver.execute
    let rawResult: SessionRunResult | string | void
    let driverError: unknown
    let crashed = false
    const sessionStartedAt = Date.now()
    try {
      if (typeof runFn !== "function") throw new Error("SessionDriver has no run() method")
      rawResult = await runFn.call(this.sessionDriver, req)
    } catch (e) {
      driverError = e
      crashed = !(e instanceof Error && e.name === "AbortError") && !unitController.signal.aborted
      rawResult = undefined
    } finally {
      stopHeartbeat()
      clearTimeout(timer)
      signal.removeEventListener?.("abort", onPoolAbort)
      this.activeSessions.delete(workerIndex)
    }
    const sessionDurationMs = Date.now() - sessionStartedAt

    const isTimeout = timedOut || (unitController.signal.aborted && !signal.aborted)
    const fallbackResult = crashed
      ? { outcome: "crashed", error: driverError instanceof Error ? driverError.message : String(driverError ?? "") }
      : undefined
    const result = normalizeSessionResult(
      (rawResult ?? fallbackResult) as SessionRunResult | string | void,
      unitSize,
    )
    if (result.sessionId) slot.session_id = result.sessionId

    // Final token reconciliation from the driver result (monotonic: never
    // lower a worker's meter, and only adds if the result beats live totals).
    if (result.totalTokens > 0 || result.tokensInput > 0 || result.tokensOutput > 0 || result.tokensReasoning > 0) {
      recordTokens({
        kind: "tokens",
        tokens_input: result.tokensInput,
        tokens_output: result.tokensOutput,
        tokens_reasoning: result.tokensReasoning,
        total_tokens: result.totalTokens,
        tokens_per_sec: 0,
      })
    }

    // Stats deltas (result beats observed counts when it reports them).
    const attemptsDelta = result.attempts > 0 ? result.attempts : observedAttempts
    // observedAttempts already incremented this.attempts live; only add the rest.
    if (result.attempts > observedAttempts) this.attempts += result.attempts - observedAttempts
    const assistsDelta = result.assists > 0 ? result.assists : observedAssists
    this.assists += assistsDelta
    this.apiCalls += result.apiCalls > 0 ? result.apiCalls : 1

    const matched = result.matched || observedSubmitted
    const submitted = result.submitted || observedSubmitted
    slot.state = matched ? "submitting" : "releasing"

    if (matched) {
      this.rateLimitStreak = 0
      this.rateLimitUntil = 0
      this.keyRateLimitStreak.delete(activeKeySlot.slotIdx)
      this.keyRateLimitUntil.delete(activeKeySlot.slotIdx)
      this.transientStreak = 0
      this.transientUntil = 0
      this.consecutiveInstantFailures = 0
      this.instantFailureUntil = 0
      this.matches++
      this.bytes += result.bytes > 0 ? result.bytes : unitSize
      if (result.matchPct !== undefined && slot.current) slot.current.best_pct = result.matchPct
      slot.phase = "submitting"
      slot.current_action = `Matched ${binary} ${unit} — submitting…`
      this.pushSeriesPoint()
      this.emit({
        kind: "match",
        message: `matched ${fnName || unit} (${binary}, ${this.bytes} bytes total)`,
        worker: workerIndex,
        fn_name: fnName || unit,
        unit_size: unitSize || result.bytes,
        matches: this.matches,
        bytes_matched: this.bytes,
      })
      if (assistsDelta > 0) {
        this.emit({
          kind: "assist",
          message: `worker ${workerIndex} assist on ${unit}`,
          worker: workerIndex,
          fn_name: fnName || unit,
          assists: this.assists,
          ...(result.matchPct !== undefined ? { match_pct: result.matchPct } : {}),
        })
      }
      // Safety-net REST submit only when the session matched but did not
      // itself submit via MCP. P0-2: the live coordinator rejects submit
      // without the checker's `verdict` and requires
      // `sha256(source) == verdict.src_sha256`, so the source sent must be
      // the exact bytes on disk that the MATCH-BYTES run verified — read
      // back from `sourcePath` (a driver-returned copy is only a fallback,
      // and only when its hash matches the verdict). If no trustworthy
      // source+verdict pair exists, submit nothing and clean-giveup the
      // claim instead of marking it released and stranding it to lease
      // expiry.
      let acceptedByCoordinator = submitted
      if (!submitted && typeof this.coordClient.submit === "function") {
        const verdict = result.verdict
        let sourceText: string | undefined
        if (verdict?.verdict === "MATCH-BYTES" && typeof verdict.src_sha256 === "string" && verdict.src_sha256) {
          const expectedHash = verdict.src_sha256.toLowerCase()
          try {
            const onDisk = await readFile(sourcePath, "utf8")
            if (sha256Text(onDisk) === expectedHash) sourceText = onDisk
          } catch {
            /* fall through to the driver-returned copy below */
          }
          if (
            sourceText === undefined &&
            result.source &&
            sha256Text(result.source) === expectedHash
          ) {
            sourceText = result.source
          }
        }
        if (sourceText !== undefined && verdict) {
          // Strip huge `--listing` arrays before submitting so we stay well
          // under the coordinator's 512 KiB request limit, and retry transient
          // 429/5xx/network failures instead of throwing away a real match.
          const { listing: _dropListing, ...slimVerdict } = verdict as unknown as Record<string, unknown>
          for (let tryNum = 0; tryNum < 3 && !acceptedByCoordinator; tryNum++) {
            try {
              await this.coordClient.submit({
                binary,
                unit,
                agentId,
                agent_id: agentId,
                source: sourceText,
                sourceCode: sourceText,
                verdict: slimVerdict as unknown as CheckerVerdict,
                modelName: identity.claimModel,
                model_name: identity.claimModel,
                harnessName: "aesir-opencode",
                harness_name: "aesir-opencode",
              })
              acceptedByCoordinator = true
            } catch (e) {
              const st = errorStatusOf(e)
              const retryable = st === 429 || (st !== undefined && st >= 500) || isTransientCoordError(e)
              if (retryable && tryNum < 2 && !signal.aborted) {
                const body = e instanceof CoordError ? asRecord(e.payload) : {}
                const waitSec = pickNumber(body, "retry_after_seconds", "retryAfterSeconds") ?? (tryNum + 1) * 2
                await sleepAbortable(Math.min(15_000, Math.max(1_000, waitSec * 1_000)), signal)
                continue
              }
              this.emitTech(`safety-net submit failed for ${unit}: ${errorMessageOf(e)}`, workerIndex)
              break
            }
          }
        } else {
          this.emitTech(
            `safety-net submit unavailable for ${unit}: no MATCH-BYTES verdict matching the source on disk`,
            workerIndex,
          )
        }
      }
      // Refresh account snapshot after a match.
      try {
        const st = await this.coordClient.status()
        this.lastAccountStatus = st
        this.emit({ kind: "account", message: "account status", status_data: st })
      } catch {
        /* ignore */
      }
      this.emit({ kind: "snapshot", status: this.snapshotStatus() })
      if (acceptedByCoordinator) {
        // Matched units are submitted — never giveup.
        this.localActiveUnits.delete(`${binary}|${safeUnit}`)
        if (this.activeClaims.get(workerIndex) === activeClaim && !activeClaim.released) {
          activeClaim.released = true
          this.activeClaims.delete(workerIndex)
        }
      } else if (this.activeClaims.get(workerIndex) === activeClaim && !activeClaim.released) {
        // The coordinator never accepted this match (safety-net submit
        // impossible or rejected): release with 100% closest_source_code so
        // the recovered work is never lost.
        const fallbackDraft =
          result.bestDraft ??
          (result.source ? { source: result.source, pct: 100 } : undefined)
        await this.releaseClaim(activeClaim, "unit_not_submitted", fallbackDraft)
      }
    } else {
      // Not submitted as a match: clean zero-penalty giveup (exactly once).
      const BUDGET_REASONS = new Set(["check_budget_exceeded", "turn_budget_exceeded", "session_timeout"])
      const reason = isTimeout
        ? "session_timeout"
        : crashed
          ? "session_crashed"
          : result.reason && BUDGET_REASONS.has(result.reason)
            ? result.reason
            : signal.aborted || unitController.signal.aborted
              ? "user_paused"
              : result.reason && /^[a-z0-9_]+$/i.test(result.reason)
                ? result.reason
                : "unit_not_submitted"
      // Bug #2 + anti-churn guards: classify provider/session failures so the
      // pool never spins through hundreds of 0-1s claims on auth, model/config,
      // rate-limit, or repeated instant outages.
      const providerError = result.error
      const providerStatus = providerError?.status
      const providerType = providerError?.type ?? ""
      const providerMessage = providerError?.message ?? ""
      const providerBody = typeof providerError?.response?.body === "string" ? providerError.response.body : ""
      const driverErrorMessage =
        driverError instanceof Error ? driverError.message : driverError !== undefined ? String(driverError) : ""
      const errorBlob = `${providerType} ${providerMessage} ${providerBody} ${driverErrorMessage}`
      const hasExplicitFailure = result.outcome === "failed" || Boolean(providerError) || crashed
      const madeToolProgress =
        observedToolCalls > 0 || observedAttempts > 0 || (result.checkRuns ?? 0) > 0 || result.attempts > 0

      const isAuthFailure =
        result.outcome === "failed" &&
        (providerType === "provider.auth" ||
          providerStatus === 401 ||
          providerStatus === 402 ||
          providerStatus === 403 ||
          /invalid_api_key|Unauthorized|authentication_error/i.test(`${providerMessage} ${providerBody}`))

      const isRateLimitFailure =
        !isAuthFailure &&
        !signal.aborted &&
        (hasExplicitFailure || !madeToolProgress) &&
        (providerStatus === 429 ||
          providerStatus === 502 ||
          providerStatus === 503 ||
          providerStatus === 504 ||
          providerStatus === 529 ||
          /rate.?limit|resource_exhausted|quota|too many requests|throttl|overloaded|capacity|temporarily unavailable|bad gateway|service unavailable|gateway timeout/i.test(
            errorBlob,
          ))

      const isConfigOrModelFailure =
        !isAuthFailure &&
        !isRateLimitFailure &&
        result.outcome === "failed" &&
        (providerStatus === 400 ||
          providerStatus === 404 ||
          /model_not_found|not_found|does not exist|invalid.?model/i.test(
            `${providerType} ${providerMessage} ${providerBody}`,
          ))

      const isTransientProviderFailure =
        (this.continuous || this.maxConsecutiveInstantFailures === 0) &&
        !isAuthFailure &&
        !isRateLimitFailure &&
        !isConfigOrModelFailure &&
        !signal.aborted &&
        !isTimeout &&
        hasExplicitFailure &&
        ((providerStatus !== undefined &&
          (providerStatus === 408 || (providerStatus >= 500 && providerStatus <= 599))) ||
          /50[0234]|52[0-9]|bad gateway|service unavailable|gateway timeout|overloaded|internal server error|temporarily unavailable|econnreset|etimedout|econnrefused|epipe|socket hang up|stream.*(stall|closed|reset|aborted)|network error|fetch failed/i.test(
            errorBlob,
          ))

      const isInstantFailure =
        !isAuthFailure &&
        !isRateLimitFailure &&
        !isConfigOrModelFailure &&
        !isTransientProviderFailure &&
        !signal.aborted &&
        !isTimeout &&
        hasExplicitFailure &&
        (!madeToolProgress || sessionDurationMs < INSTANT_FAILURE_WINDOW_MS)

      if (isAuthFailure && !matched) {
        const fatalMsg =
          providerStatus === 402
            ? "Provider reported insufficient credits / billing required (HTTP 402) — check your provider account balance."
            : providerStatus === 403
              ? "Provider denied access (HTTP 403 Forbidden) — check your key permissions and model access."
              : "Provider rejected your API key (401 Unauthorized) — check your key and provider selection."
        this.deadKeySlots.add(activeKeySlot.slotIdx)
        if (this.opencodeProviderIds.length > 1 && this.deadKeySlots.size < this.opencodeProviderIds.length) {
          this.emitError(
            `Key slot #${activeKeySlot.slotIdx + 1} (${sessionOpencodeProviderId}) failed auth — failing over to remaining ${this.opencodeProviderIds.length - this.deadKeySlots.size} key(s): ${fatalMsg}`,
            workerIndex,
          )
          // Advance this worker to the next live key immediately.
          this.workerKeySlot.set(workerIndex, (activeKeySlot.slotIdx + 1) % this.opencodeProviderIds.length)
        } else {
          this.triggerPoolFatal(fatalMsg)
        }
      } else if (isRateLimitFailure && !matched) {
        const multiKey = this.opencodeProviderIds.length > 1
        const streakIndex = multiKey
          ? (this.keyRateLimitStreak.get(activeKeySlot.slotIdx) ?? 0)
          : this.rateLimitStreak
        if (multiKey) this.keyRateLimitStreak.set(activeKeySlot.slotIdx, streakIndex + 1)
        else this.rateLimitStreak++
        const expDelay = Math.min(
          this.rateLimitBackoffMaxMs,
          Math.max(0, this.rateLimitBackoffMs) * Math.pow(2, Math.min(streakIndex, 10)),
        )
        const retryAfterMs =
          typeof providerError?.retryAfterMs === "number" &&
          Number.isFinite(providerError.retryAfterMs) &&
          providerError.retryAfterMs > 0
            ? providerError.retryAfterMs
            : 0
        const backoffMs =
          retryAfterMs > 0
            ? Math.min(this.rateLimitBackoffMaxMs, Math.max(expDelay, retryAfterMs))
            : expDelay
        const until = Date.now() + backoffMs
        if (multiKey) {
          const prevUntil = this.keyRateLimitUntil.get(activeKeySlot.slotIdx) ?? 0
          if (until > prevUntil) this.keyRateLimitUntil.set(activeKeySlot.slotIdx, until)
          // Rotate worker to the next key slot immediately if another key is free.
          this.workerKeySlot.set(workerIndex, (activeKeySlot.slotIdx + 1) % this.opencodeProviderIds.length)
        } else if (until > this.rateLimitUntil) {
          this.rateLimitUntil = until
        }
        const waitLabel = backoffMs >= 1000 ? `${Math.round(backoffMs / 1000)}s` : `${Math.round(backoffMs)}ms`
        const detail = scrubSecrets(providerMessage || providerBody || driverErrorMessage || "HTTP 429").slice(0, 180)
        this.emitInfo(
          multiKey
            ? `Key slot #${activeKeySlot.slotIdx + 1} (${sessionOpencodeProviderId}) rate-limited (${detail}) — cooling ${waitLabel} and rotating to another key.`
            : `Provider rate-limited / quota reached (${detail}) — pausing ${waitLabel} before claiming another function.`,
          workerIndex,
        )
      } else if (isConfigOrModelFailure && !matched) {
        const statusTag = providerStatus === 400 || providerStatus === 404 ? `HTTP ${providerStatus}` : "HTTP 400/404"
        const detail = scrubSecrets(providerMessage || providerBody || providerType || "request rejected").slice(0, 200)
        this.triggerPoolFatal(
          `Provider rejected model "${this.model}" / request (${statusTag}: ${detail}) — pick another model or re-test your provider key.`,
        )
      } else if (isTransientProviderFailure && !matched) {
        const streakIndex = this.transientStreak
        this.transientStreak++
        const baseDelay = Math.max(250, Math.min(this.rateLimitBackoffMs, 5_000))
        const backoffMs = Math.min(
          this.rateLimitBackoffMaxMs,
          baseDelay * Math.pow(2, Math.min(streakIndex, 8)),
        )
        const until = Date.now() + backoffMs
        if (until > this.transientUntil) this.transientUntil = until
        const waitLabel = backoffMs >= 1000 ? `${Math.round(backoffMs / 1000)}s` : `${Math.round(backoffMs)}ms`
        const statusTag = providerStatus !== undefined ? `HTTP ${providerStatus}` : "network/stream"
        const detail = scrubSecrets(providerMessage || providerBody || driverErrorMessage || statusTag).slice(0, 180)
        this.emitInfo(
          `Transient provider error (${statusTag}: ${detail}) — backing off ${waitLabel} before retrying (continuous mode).`,
          workerIndex,
        )
      } else if (isInstantFailure && !matched) {
        this.consecutiveInstantFailures++
        // Scale threshold by active worker count so one simultaneous gateway blip
        // across N parallel helpers doesn't kill the whole session before backoff runs.
        const effectiveInstantLimit =
          this.maxConsecutiveInstantFailures > 0
            ? this.maxConsecutiveInstantFailures + Math.max(0, this.slots.length - 1)
            : 0
        if (
          effectiveInstantLimit > 0 &&
          this.consecutiveInstantFailures >= effectiveInstantLimit
        ) {
          const statusTag = providerStatus !== undefined ? ` (HTTP ${providerStatus})` : ""
          const detail = scrubSecrets(
            providerMessage || providerBody || driverErrorMessage || providerType || `session ${result.outcome}`,
          ).slice(0, 200)
          this.triggerPoolFatal(
            `Stopped after ${this.consecutiveInstantFailures} consecutive instant provider/session failures${statusTag}: ${detail}`,
          )
        } else {
          const pauseMs =
            this.instantFailureBackoffMs > 0
              ? Math.min(30_000, this.instantFailureBackoffMs * this.consecutiveInstantFailures)
              : 0
          if (pauseMs > 0) {
            const until = Date.now() + pauseMs
            if (until > this.instantFailureUntil) this.instantFailureUntil = until
          }
        }
      } else {
        if (madeToolProgress) {
          this.rateLimitStreak = 0
          this.rateLimitUntil = 0
          this.keyRateLimitStreak.delete(activeKeySlot.slotIdx)
          this.keyRateLimitUntil.delete(activeKeySlot.slotIdx)
          this.transientStreak = 0
          this.transientUntil = 0
        }
        if (!signal.aborted && !isTimeout) {
          this.consecutiveInstantFailures = 0
          this.instantFailureUntil = 0
        }
      }
      if (assistsDelta > 0) {
        this.emit({
          kind: "assist",
          message: `worker ${workerIndex} near-miss assist on ${unit}`,
          worker: workerIndex,
          fn_name: fnName || unit,
          assists: this.assists,
          ...(result.matchPct !== undefined ? { match_pct: result.matchPct } : {}),
        })
      }
      await this.releaseClaim(activeClaim, reason, result.bestDraft)
    }

    // If the claim packet signalled a mandatory kit update, trigger refresh now
    // that this unit has finished cleanly.
    const kitUpdateRec = asRecord((claimed.response as unknown as Record<string, unknown>).kit_update)
    if (kitUpdateRec.update_required === true && typeof kitUpdateRec.latest === "string" && kitUpdateRec.latest) {
      await this.ensureKitFresh(kitUpdateRec.latest, true, workerIndex, signal)
    }

    if (this.opts.cleanupPacks) {
      const { rm } = await import("node:fs/promises")
      await rm(packDir, { recursive: true, force: true }).catch(() => undefined)
    }

    // Live graph point for every finished unit (match already pushed its own;
    // avoid double-pushing identical counters for matches).
    if (!matched) this.pushSeriesPoint()
    void attemptsDelta
    if (driverError && !signal.aborted && !isTimeout) {
      this.emitTech(
        `session error on ${unit}: ${driverError instanceof Error ? driverError.message : String(driverError)}`,
        workerIndex,
      )
    }
    // Safety-net submits read the matched source back from disk and verify
    // it against the captured verdict's src_sha256 before sending — the
    // pool never trusts prose or a bare MATCH-BYTES claim alone (§5.5.2).
  }
}

/** Alias matching the §6 naming used by routes/UI integrators. */
export const HybridPool = AesirHybridPool
export default AesirHybridPool
