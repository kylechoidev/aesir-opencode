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

import { randomUUID } from "node:crypto"
import { lstat, mkdir, stat, writeFile } from "node:fs/promises"
import { cpus } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  deriveWorkerAgentId,
  matchesMachinePrefix,
  type AgentIdentity,
} from "./agent_id"
import { CoordError, scrubSecrets } from "./coord_client"
import {
  resolvePythonCommand,
  runReportCaps as realRunReportCaps,
  type PythonCommand,
} from "./kit_setup"
import { resolveProviderSelection } from "./providers"
import type {
  AesirEvent,
  ClaimPack,
  CoordBand,
  CoordClaimResponse,
  CoordStatus,
  CoordUnit,
  SessionCaps,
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

/** Sanitise one path segment (binary/unit) for use under packs/ and work/. */
export function sanitizePathSegment(raw: string): string {
  const cleaned = String(raw ?? "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\.\.+/g, "_")
    .trim()
  return cleaned && cleaned !== "." ? cleaned : "_"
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
  hardCap = 12,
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
  const coreCount =
    cores && Number.isFinite(cores) && cores > 0 ? Math.trunc(cores) : Math.max(1, cpus().length || 1)
  const tierCap =
    tier !== null && tier !== undefined && Number.isFinite(tier) && (tier as number) >= 0
      ? Math.trunc(tier as number)
      : cap
  const hard = Number.isFinite(cap) && cap > 0 ? Math.trunc(cap) : 12
  return Math.max(1, Math.min(coreCount, tierCap, hard))
}

// ---------------------------------------------------------------------------
// Coordinator client surface used by the pool (real CoordClient satisfies it)
// ---------------------------------------------------------------------------

export interface CoordClientLike {
  startHere(
    caps: SessionCaps,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>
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
  const system = [
    "You are a C++ decompilation engineer matching NWN2 Complete (GoG 1.23) x86 machine code byte-for-byte.",
    "Target VC++ 2005 SP1 with /O2 /MD /EHsc /Gy. Write the file with `edit`, then verify with the allowlisted `bash` checker (`nwn2check` / `nwn2lint`); iterate on the first differing byte.",
    "Declare — never define — other FUN_/DAT_ symbols. No __asm, no <windows.h>, no <stdint.h>. No Ghidra leftovers (param_N, uVar*, local_*, CONCAT*, in_EAX) and no sequential v1/r1/n1/argN names.",
    "When the checker says MATCH-BYTES and nwn2lint is clean, call the MCP submit tool (or finish reporting the match).",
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
  return { system, prompt: `${header}\n${packText}\n\nWrite ${input.sourcePath} so it compiles byte-exact, run the checker, and iterate.` }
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
    { action: "edit", resource: "*", effect: "deny" },
    { action: "edit", resource: resolve(input.sourcePath), effect: "allow" },
  ]
  if (relSource) rules.push({ action: "edit", resource: relSource, effect: "allow" })
  // PERM-02: the fallback mirrors prompts.ts — BOTH `bash` and `shell`
  // spellings, anchored allows only (no `*nwn2check.py *` suffix smuggling,
  // P0-1), and the full mandatory denies (task/execute/skill/doom_loop).
  for (const action of ["bash", "shell"] as const) {
    rules.push(
      { action, resource: "*", effect: "deny" },
      { action, resource: "python3 -I scripts/nwn2check.py *", effect: "allow" },
      { action, resource: "python3 -I scripts/nwn2lint.py *", effect: "allow" },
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
  rules.push({ action: `${mcpServer}_*`, resource: "*", effect: "allow" })
  rules.push(
    { action: "aesir_*", resource: "*", effect: "allow" },
    { action: "nwn2_*", resource: "*", effect: "allow" },
  )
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
  sessionId?: string
  session_id?: string
  data?: unknown
  [key: string]: unknown
}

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
  | "crashed"
  | "timed_out"
  | "timeout"
  | "error"
  | "finished"

export interface SessionRunResult {
  sessionId?: string
  session_id?: string
  outcome?: SessionOutcome | string
  status?: SessionOutcome | string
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
  error?: string | Error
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
  reason?: string
  message?: string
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
    }
  }
  const rec = asRecord(raw ?? {})
  const outcomeRaw = String(rec.outcome ?? rec.status ?? "").toLowerCase()
  const matchedFlag =
    rec.matched === true || rec.isMatch === true || rec.match === true || rec.submitted === true
  const matchOutcome = ["matched", "match", "submitted", "match-bytes"].includes(outcomeRaw)
  const matched = matchedFlag || matchOutcome
  const submitted = rec.submitted === true || outcomeRaw === "submitted" || (matched && rec.submitted !== false && (matchedFlag || matchOutcome))
  const bytes =
    pickNumber(rec, "bytes", "bytesMatched", "bytes_matched") ?? (matched ? fallbackBytes : 0)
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
    reason: pickString(rec, "reason"),
    message: pickString(rec, "message", "text"),
  }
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
    const isOwn = !!deps.ownAgentId && cid === deps.ownAgentId
    const isSibling =
      deps.includeSiblings && !!cid && matchesMachinePrefix(cid, deps.baseId)
    if (!(isOwn || isSibling) || !cl.binary || !cl.unit) continue
    try {
      await client.giveup({
        binary: cl.binary,
        unit: cl.unit,
        agentId: cid,
        agent_id: cid,
        reason: "recovered_stale_client_claim",
      })
      released++
    } catch (e) {
      deps.log?.(`stale-claim release failed for ${cid} ${cl.binary} ${cl.unit}: ${scrubSecrets(errorMessageOf(e))}`)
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
  pollIntervalMs?: number
  [key: string]: unknown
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
  private readonly pollIntervalMs: number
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
    this.pollIntervalMs = options.pollIntervalMs ?? 250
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

    // §3.1 Best-effort model validation (never hard-fail on a stale snapshot).
    try {
      const models = await this.requestJson("GET", `/api/model${locationParam}`, undefined, signal)
      const data = asRecord(models.json).data
      const list = Array.isArray(data) ? (data as AnyRecord[]) : isRecordLike(data) ? [data as AnyRecord] : []
      if (list.length > 0) {
        const found = list.some(
          (m) => (m.providerID ?? m.provider_id ?? m.providerId) === req.providerID && (m.id ?? m.modelID ?? m.modelId) === req.modelId,
        )
        if (!found) req.onEvent?.({ kind: "tech", message: `model ${req.providerID}/${req.modelId} not in /api/model snapshot yet` })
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

    let waitController: AbortController | null = null
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    const runningEntry: RunningOpenCodeSession = {
      sessionId,
      abortWait: () => waitController?.abort(),
      interrupt: async () => {
        await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}, undefined).catch(
          () => undefined,
        )
      },
    }
    this.running.set(sessionId, runningEntry)

    let submitted = false
    let toolCalls = 0
    let terminalOutcome: string | null = null
    let resolveTerminal: () => void = () => undefined
    const terminalPromise = new Promise<void>((r) => {
      resolveTerminal = r
    })

    const onAbort = () => {
      void runningEntry.interrupt().catch(() => undefined)
      runningEntry.abortWait()
      resolveTerminal()
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })

    // SSE observation (fetch + reader — EventSource cannot set auth headers).
    const ssePromise = (async () => {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/api/event`, {
          headers: this.headers({ Accept: "text/event-stream" }),
          signal,
        })
        const body = (res as Response).body as ReadableStream<Uint8Array> | null
        if (!body || typeof body.getReader !== "function") return
        reader = body.getReader()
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
            if (type.startsWith("session.tool") || type.includes("tool.called") || type.includes("tool.input")) {
              toolCalls++
              const toolName = String(data.name ?? data.tool ?? "")
              if (/submit/i.test(toolName)) submitted = true
              req.onEvent?.({ kind: "tool", type, name: toolName, sessionId })
            } else if (/submit/i.test(type)) {
              submitted = true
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
            if (type === "session.execution.succeeded") {
              terminalOutcome = "completed"
              resolveTerminal()
            } else if (type === "session.execution.failed") {
              terminalOutcome = "crashed"
              resolveTerminal()
            } else if (type === "session.execution.interrupted") {
              terminalOutcome = signal.aborted ? "aborted" : "interrupted"
              resolveTerminal()
            }
          }
        }
      } catch {
        /* SSE is best-effort; the wait endpoint below is authoritative */
      }
    })()
    void ssePromise

    try {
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

      waitController = new AbortController()
      const waitPromise = this.requestJson(
        "POST",
        `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`,
        {},
        waitController.signal,
      )
        .then(() => {
          if (!terminalOutcome) terminalOutcome = signal.aborted ? "aborted" : "completed"
          resolveTerminal()
        })
        .catch(() => {
          if (signal.aborted) {
            terminalOutcome = "aborted"
            resolveTerminal()
          }
        })

      await Promise.race([terminalPromise, waitPromise])
      // §3.6 On abort, interrupt explicitly (omit resume for Stop).
      if (signal.aborted) {
        await runningEntry.interrupt().catch(() => undefined)
        if (!terminalOutcome || terminalOutcome === "completed") terminalOutcome = "aborted"
      }
    } finally {
      signal?.removeEventListener?.("abort", onAbort)
      try {
        waitController?.abort()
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

    // Best-effort result text (MATCH-BYTES / submitted detection).
    let text = ""
    try {
      const msg = await this.requestJson(
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/message?type=assistant&limit=1`,
        undefined,
        undefined,
      )
      const data = asRecord(msg.json).data
      const first = Array.isArray(data) ? asRecord(data[0]) : asRecord(data)
      text = String(first.text ?? first.content ?? "")
      if (!text && Array.isArray(first.parts)) {
        text = (first.parts as AnyRecord[]).map((p) => String(p.text ?? "")).join("\n")
      }
    } catch {
      /* ignore */
    }
    if (/MATCH-BYTES/i.test(text)) submitted = true
    const timedOut = req.timeoutMs !== undefined && terminalOutcome === "aborted" && !signal.aborted
    return {
      sessionId,
      session_id: sessionId,
      outcome: terminalOutcome ?? "completed",
      status: terminalOutcome ?? "completed",
      matched: submitted,
      submitted,
      attempts: toolCalls,
      text: text || undefined,
      ...(timedOut ? { reason: "session_timeout" } : {}),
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
  idlePollMs?: number
  startStaggerMs?: number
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
  private readonly maxMatches: number
  private readonly maxApiCallsCap: number
  private readonly maxAttemptsPerUnit: number
  private readonly unitTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly giveupTimeoutMs: number
  private readonly pollDelayMs: number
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
  private exhaustedSlots = new Set<string>()
  private activeClaims = new Map<number, ActiveClaim>()
  private activeSessions = new Map<
    number,
    { controller: AbortController; handle: SessionHandle }
  >()
  private lastAccountStatus: CoordStatus | null = null
  private fatalReported = false
  private fatalError: string | null = null
  private promptsCache: PromptsCache = { mod: null, loaded: false }
  private eventSeq = 0

  constructor(options: AesirHybridPoolOptions = {}) {
    this.opts = options
    const cfg: HybridPoolConfigLike =
      options.config && typeof options.config === "object" ? options.config : {}
    this.config = cfg
    const flat = options as AnyRecord

    const rawProviderId =
      pickString(flat, "providerId", "provider_id") ??
      pickString(cfg as AnyRecord, "providerId", "provider_id") ??
      "meta_ember"
    const rawModel =
      pickString(flat, "model", "modelId", "model_id", "modelID") ??
      pickString(cfg as AnyRecord, "model", "modelId", "model_id") ??
      undefined

    let resolvedProviderId = rawProviderId.trim().toLowerCase()
    let resolvedModel = rawModel ?? ""
    let opencodeProviderId = rawProviderId.trim().toLowerCase()
    try {
      const resolved = resolveProviderSelection({
        providerId: rawProviderId,
        ...(rawModel ? { model: rawModel } : {}),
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
    // Normalised via worker-1 identity (cheap, deterministic).
    this.normalizedModel = deriveWorkerAgentId({
      providerId: this.providerId,
      modelId: this.model,
      workerIndex: 1,
      hostName: pickString(flat, "hostName", "hostname"),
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
      200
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
    this.startStaggerMs = pickNumber(flat, "startStaggerMs") ?? 250
    this.mcpUrl = pickString(flat, "mcpUrl") ?? AESIR_MCP_URL
    this.mcpServerName =
      pickString(flat, "mcpServerName", "serverName") ?? DEFAULT_MCP_SERVER_NAME

    this.sessionDriver =
      options.sessionDriver ??
      options.driver ??
      options.opencodeDriver ??
      new OpenCodeSessionDriver({
        baseUrl:
          pickString(flat, "opencodeBaseUrl", "serverBaseUrl", "baseUrl") ??
          process.env.AESIR_OPENCODE_BASE_URL,
        password: pickString(flat, "opencodePassword", "password"),
        aesirApiKey: this.aesirApiKey || undefined,
        mcpUrl: this.mcpUrl,
        mcpServerName: this.mcpServerName,
        fetchImpl: options.fetchImpl,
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

  // -- state ------------------------------------------------------------------

  getState(): ExtendedPoolState {
    const agentIds = this.agentIds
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
    }
    return {
      ...base,
      apiCalls: this.apiCalls,
      series: [...this.series],
      graphSeries: [...this.series],
      agent_ids: agentIds,
      agentIds,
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
          tierMaxClaims = st.tier_limits?.open_claims
        } catch {
          /* sizing falls back to the hard cap */
        }
      }
      count = autoWorkerCount(
        tierMaxClaims,
        pickNumber(this.opts as AnyRecord, "cpuCount"),
        pickNumber(this.opts as AnyRecord, "hardCap") ?? 12,
      )
    }
    count = Math.max(1, count)

    this.slots = Array.from({ length: count }, (_, i) => ({
      index: i,
      agent_id: this.identityForWorker(i).agentId,
      state: "idle" as WorkerSlotState,
      current: null,
      session_id: null,
    }))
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
        this.emit({ kind: "status", state: "paused", message: "pool paused" })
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
      this.emitError(message)
    }
    try {
      this.abortController?.abort()
    } catch {
      /* ignore */
    }
  }

  // -- claim release (exactly once per claim) -----------------------------------

  private async releaseClaim(claim: ActiveClaim, reason: string): Promise<boolean> {
    if (claim.released) return false
    claim.released = true
    const slot = this.slots[claim.workerIndex]
    if (slot) slot.state = "releasing"
    try {
      await this.coordClient.giveup({
        binary: claim.binary,
        unit: claim.unit,
        agentId: claim.agentId,
        agent_id: claim.agentId,
        reason: reason.slice(0, 280),
        timeoutMs: this.giveupTimeoutMs,
      })
      return true
    } catch (e) {
      this.emitTech(
        `giveup failed for ${claim.binary} ${claim.unit} (${claim.agentId}): ${errorMessageOf(e)}`,
        claim.workerIndex,
      )
      return false
    } finally {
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

    // Real path: run report-caps only when a usable kit/python is present;
    // otherwise synthesise minimal caps so an externally-attested host (and
    // tests) can still start_here. Production kit hosts take the real path.
    const py =
      (pythonCmd as PythonCommand | undefined) ??
      resolvePythonCommand({ appDir: this.workspace, cwd: this.workspace })
    let hasScript = false
    if (py) {
      try {
        hasScript = (await stat(join(this.workspace, "scripts", "nwn2check.py"))).isFile()
      } catch {
        hasScript = false
      }
    }
    if (py && hasScript) {
      const got = await realRunReportCaps(this.workspace, py, {
        agentId: identity.agentId,
        gameDir: this.gameDir,
        ...(kitVersion ? { kitVersion } : {}),
        signal,
      })
      return this.stampCaps(got as Record<string, unknown>, identity)
    }
    this.emitTech(
      "runReportCaps unavailable (no python/kit scripts in workspace); using minimal caps",
    )
    return this.stampCaps({}, identity)
  }

  private stampCaps(raw: Record<string, unknown>, identity: AgentIdentity): SessionCaps {
    const caps: SessionCaps = { ...(raw as SessionCaps) }
    if (!caps.agent_id && !caps.agentId) caps.agent_id = identity.agentId
    caps.harness = "aesir-opencode"
    caps.model_family = identity.claimModel
    return caps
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
    const released = await releaseStaleClaims({
      client: this.coordClient,
      status,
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

  private pickOpenBand(bands: CoordBand[]): CoordBand | null {
    const open = bands.filter((b) => {
      if (!b.binary) return false
      if (b.unlocked === false) return false
      if (typeof b.open_funcs === "number" && b.open_funcs <= 0) return false
      if (this.exhaustedSlots.has(`${b.binary}|${this.bandKey(b)}`)) return false
      return true
    })
    if (open.length === 0) return null
    const bandRank = (b: CoordBand): number => {
      const idx = (PREFERRED_BANDS as readonly string[]).indexOf(this.bandKey(b))
      return idx >= 0 ? idx : PREFERRED_BANDS.length
    }
    const binRank = (b: CoordBand): number => {
      const lower = b.binary.toLowerCase()
      const idx = (PREFERRED_BINARIES as readonly string[]).findIndex(
        (p) => p.toLowerCase() === lower,
      )
      return idx >= 0 ? idx : PREFERRED_BINARIES.length
    }
    open.sort(
      (a, b) =>
        bandRank(a) - bandRank(b) ||
        binRank(a) - binRank(b) ||
        (b.open_funcs ?? 0) - (a.open_funcs ?? 0),
    )
    return open[0] ?? null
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

  private capsHit(): boolean {
    if (this.maxMatches > 0 && this.matches >= this.maxMatches) return true
    if (this.maxApiCallsCap > 0 && this.apiCalls >= this.maxApiCallsCap) return true
    return false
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
      let caps: SessionCaps
      try {
        caps = await this.obtainCaps(identity, signal)
        await this.coordClient.startHere(caps, { signal })
      } catch (e) {
        if (isAgentModelError(e)) {
          this.reportFatal(`agent_model: ${errorMessageOf(e)}`)
          return
        }
        this.emitError(`worker ${workerIndex} caps/start_here failed: ${errorMessageOf(e)}`, workerIndex)
        return
      }
      const verifiedToolchains = caps.verified_toolchains ?? []
      const verifiedBinaries = caps.verified_binaries ?? []
      if (verifiedToolchains.length === 0 || verifiedBinaries.length === 0) {
        this.emitTech(
          `worker ${workerIndex} start_here returned empty verified caps; coordinator will gate claims`,
          workerIndex,
        )
      }
      this.emitInfo(`worker ${workerIndex} ready (${agentId}, ${identity.claimModel})`, workerIndex)

      // Stale recovery: worker 0 releases siblings with each claim's own id.
      if (workerIndex === 0) {
        await this.recoverStaleForWorker(workerIndex, identity, true)
      }

      let consecutiveBusy = 0
      while (!signal.aborted && !this.capsHit()) {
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
          this.emitTech(`listBands failed (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
          await sleepAbortable(this.pollDelayMs, signal)
          continue
        }
        const bands = (Array.isArray(bandsRaw) ? bandsRaw : (bandsRaw.bands ?? [])) as CoordBand[]
        const band = this.pickOpenBand(bands)
        if (!band) {
          await sleepAbortable(this.pollDelayMs, signal)
          continue
        }
        const binary = band.binary
        const sizeBand = this.bandKey(band)

        // Candidates.
        let unitsRaw: CoordUnit[] | { units?: CoordUnit[] }
        try {
          unitsRaw = await this.coordClient.listUnits({
            binary,
            band: sizeBand,
            sizeBand,
            size_band: sizeBand,
            toolchainId: "vc8_sp1",
            toolchain_id: "vc8_sp1",
            state: "open",
            format: "full",
            limit: 80,
            signal,
          })
        } catch (e) {
          if (signal.aborted) break
          this.emitTech(`listUnits failed (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
          await sleepAbortable(this.pollDelayMs, signal)
          continue
        }
        const units = (Array.isArray(unitsRaw) ? unitsRaw : (unitsRaw.units ?? [])) as CoordUnit[]
        const candidates = units.filter((u) => {
          const uid = String(u.unit ?? u.id ?? "")
          if (!uid) return false
          if (u.state === "paused") return false
          if (u.toolchain_id && u.toolchain_id !== "vc8_sp1") return false
          if (typeof u.failed_attempts === "number" && u.failed_attempts >= 3) return false
          if (this.triedUnits.has(`${binary}|${uid}`)) return false
          return true
        })

        // Claim: candidate-by-candidate, then band claim.
        const claimAttempts: Array<() => Promise<CoordClaimResponse>> = []
        for (const cand of candidates.slice(0, 3)) {
          const uid = String(cand.unit ?? cand.id)
          claimAttempts.push(() =>
            this.coordClient.claim({
              binary,
              unit: uid,
              agentId,
              agent_id: agentId,
              model: identity.claimModel,
              idempotencyKey: randomUUID(),
            }),
          )
        }
        claimAttempts.push(() =>
          this.coordClient.claim({
            binary,
            band: sizeBand,
            sizeBand,
            size_band: sizeBand,
            agentId,
            agent_id: agentId,
            model: identity.claimModel,
            excludeUnits: this.triedForBinary(binary),
            exclude_units: this.triedForBinary(binary),
            idempotencyKey: randomUUID(),
          }),
        )

        for (let attemptIdx = 0; attemptIdx < claimAttempts.length && !claimed; attemptIdx++) {
          if (signal.aborted || this.capsHit()) break
          // agent_busy: recover own stale claim and retry the same candidate.
          let busyRetries = 0
          for (;;) {
            if (signal.aborted) break
            try {
              const resp = await claimAttempts[attemptIdx]!()
              const respBinary = String(resp.binary ?? resp.claim?.binary ?? binary)
              const respUnit = String(resp.unit ?? resp.claim?.unit ?? "")
              if (!respUnit) {
                this.exhaustedSlots.add(`${binary}|${sizeBand}`)
                restartLoop = true
                break
              }
              claimed = {
                binary: respBinary,
                unit: respUnit,
                candidate: candidates[attemptIdx],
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
              const status = errorStatusOf(e)
              const code = errorCodeOf(e)
              if (code === "account_paused" || status === 403 && code === "account_paused") {
                this.reportFatal(`account_paused: ${errorMessageOf(e)}`)
                return
              }
              if (status === 401) {
                this.reportFatal(`coordinator auth failed (401): ${errorMessageOf(e)}`)
                return
              }
              if (isNothingOpenError(e)) {
                this.exhaustedSlots.add(`${binary}|${sizeBand}`)
                restartLoop = true
                break
              }
              if (isTransientCoordError(e) && status !== 409) {
                this.emitTech(`claim transient failure (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
                restartLoop = true
                break
              }
              // 409 claim race (any other 409): mark candidate tried, next.
              const candUid = candidates[attemptIdx] ? String(candidates[attemptIdx]!.unit ?? candidates[attemptIdx]!.id ?? "") : ""
              if (candUid) this.markTried(binary, candUid)
              this.emitTech(`claim race lost for ${binary} ${candUid || sizeBand} (worker ${workerIndex})`, workerIndex)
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
        if (this.triedUnits.has(`${claimBinary}|${claimUnit}`)) {
          try {
            await this.coordClient.giveup({
              binary: claimBinary,
              unit: claimUnit,
              agentId,
              agent_id: agentId,
              reason: "already_tried_in_session",
              timeoutMs: this.giveupTimeoutMs,
            })
          } catch {
            /* best effort */
          }
          await sleepAbortable(this.pollDelayMs, signal)
          continue
        }
        this.markTried(claimBinary, claimUnit)
        const activeClaim: ActiveClaim = {
          workerIndex,
          binary: claimBinary,
          unit: claimUnit,
          agentId,
          released: false,
        }
        this.activeClaims.set(workerIndex, activeClaim)
        slot.state = "claimed"
        slot.current = {
          binary: claimBinary,
          unit: claimUnit,
          fn_name: String(claimed.candidate?.fn_name ?? claimed.response.fn_name ?? ""),
          size: Number(claimed.candidate?.size ?? claimed.response.size ?? 0) || 0,
          attempt: 0,
          best_pct: 0,
        }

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
          if ((slot.state as WorkerSlotState) !== "releasing") slot.state = "idle"
        }
      }
    } catch (e) {
      if (!signal.aborted) this.emitError(`worker ${workerIndex} crashed: ${errorMessageOf(e)}`, workerIndex)
    } finally {
      if (slot.state !== "releasing") slot.state = "idle"
      slot.current = null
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

    // Stage pack + prepare output dir.
    const packDir = join(this.workspace, "packs", sanitizePathSegment(binary), sanitizePathSegment(unit))
    const workDir = join(this.workspace, "work", sanitizePathSegment(binary), sanitizePathSegment(unit))
    let packFiles: PackFile[] = []
    let sourceContent: string | undefined
    try {
      await mkdir(packDir, { recursive: true })
      await mkdir(workDir, { recursive: true })
      const rawFiles = pack?.files
      if (Array.isArray(rawFiles)) {
        packFiles = rawFiles
          .filter((f) => f && typeof f.path === "string")
          .map((f) => ({ path: f.path, content: String(f.content ?? "") }))
      } else if (rawFiles && typeof rawFiles === "object") {
        packFiles = Object.entries(rawFiles as Record<string, string>).map(([path, content]) => ({
          path,
          content: String(content ?? ""),
        }))
      }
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
        if (!sourceContent && (file.path.endsWith("target.cpp") || file.path.endsWith(".cpp"))) {
          sourceContent = file.content
        }
      }
    } catch (e) {
      this.emitTech(`pack staging failed (worker ${workerIndex}): ${errorMessageOf(e)}`, workerIndex)
    }

    const sourcePath = (() => {
      // PACK-01: the coordinator-supplied source_path must stay inside the
      // unit workDir. It gets an exact edit allow, so accepting e.g.
      // `scripts/nwn2check.py` would hand the session a legitimate edit
      // target that IS the checker. Absolute/escaping paths clamp to the
      // workDir basename (never honoured as-is).
      const raw = pack?.source_path
      if (raw) {
        const joined = safeJoinUnder(workDir, isAbsolute(raw) ? relative(workDir, raw) : raw)
        if (joined) return joined
        const base = basename(raw)
        if (base && base !== "." && base !== "..") return join(workDir, base)
      }
      return join(workDir, `${sanitizePathSegment(unit)}.cpp`)
    })()
    try {
      await mkdir(dirname(sourcePath), { recursive: true })
      await mkdir(workDir, { recursive: true })
      if (sourceContent !== undefined) await writeFile(sourcePath, sourceContent, "utf8")
      else await writeFile(sourcePath, "", "utf8").catch(() => undefined)
    } catch {
      /* driver may still create it via edit */
    }

    const fnName = String(
      claimed.candidate?.fn_name ?? claimed.response.fn_name ?? (claimed.response as AnyRecord).fnName ?? "",
    )
    const unitSize = Number(claimed.candidate?.size ?? claimed.response.size ?? 0) || 0

    const promptInput: UnitSolvePromptInput = {
      binary,
      unit,
      fn_name: fnName || undefined,
      fnName: fnName || undefined,
      size: unitSize || undefined,
      agentId,
      agent_id: agentId,
      providerId: this.providerId,
      providerID: this.opencodeProviderId,
      opencodeProviderId: this.opencodeProviderId,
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
      maxAttemptsPerUnit: this.maxAttemptsPerUnit,
    }
    const promptOut = await this.resolvePrompt(promptInput)
    const permissions = await this.resolvePermissions({
      binary,
      unit,
      agentId,
      workspace: this.workspace,
      workspaceDir: this.workspace,
      cwd: workDir,
      packDir,
      workDir,
      unitDir: workDir,
      scratchDir: workDir,
      outputDir: workDir,
      sourcePath,
      mcpServerName: this.mcpServerName,
      mcpServer: this.mcpServerName,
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

    // Fresh session per unit, with its own abort controller + timeout.
    const unitController = new AbortController()
    const onPoolAbort = () => unitController.abort()
    if (signal.aborted) unitController.abort()
    else signal.addEventListener("abort", onPoolAbort, { once: true })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      unitController.abort()
    }, this.unitTimeoutMs)
    const handle: SessionHandle = { workerIndex, agentId, binary, unit }
    this.activeSessions.set(workerIndex, { controller: unitController, handle })

    let observedAttempts = 0
    let observedAssists = 0
    let observedSubmitted = false
    const onProgress = (ev: SessionProgressEvent) => {
      const kind = String(ev.kind ?? ev.type ?? "").toLowerCase()
      const name = String(ev.name ?? ev.tool ?? "")
      if (/tool|bash|shell|checker|nwn2check|attempt/.test(kind) || /nwn2check|nwn2lint/i.test(name)) {
        observedAttempts++
        this.attempts++
        if (slot.current) slot.current.attempt = observedAttempts
        this.emit({
          kind: "progress",
          message: `worker ${workerIndex} attempt ${observedAttempts} on ${unit}`,
          worker: workerIndex,
          attempt: observedAttempts,
          api_calls: this.apiCalls,
          attempts: this.attempts,
        })
      } else if (/match|submit/.test(kind) || /submit/i.test(name)) {
        observedSubmitted = true
      } else if (/assist|draft|save_draft/.test(kind) || /save_draft|assist/i.test(name)) {
        observedAssists++
      }
      if (typeof ev.matchPct === "number" && slot.current) slot.current.best_pct = ev.matchPct
      if (typeof ev.bestPct === "number" && slot.current) slot.current.best_pct = ev.bestPct
      const evKind = String(ev.kind ?? ev.type ?? "")
      if (evKind === "error") {
        this.emitError(String(ev.message ?? "session error"), workerIndex)
      }
    }

    const req: SessionRunRequest = {
      workerIndex,
      workerNumber: workerIndex + 1,
      worker: workerIndex,
      agentId,
      agent_id: agentId,
      title: `aesir:${binary}:${unit}`,
      providerId: this.providerId,
      providerID: this.opencodeProviderId,
      opencodeProviderId: this.opencodeProviderId,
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
      cwd: workDir,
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
      timeoutMs: this.unitTimeoutMs,
      onEvent: onProgress,
      onProgress,
      onSessionCreated: (sessionId) => {
        slot.session_id = sessionId
        handle.sessionId = sessionId
        handle.session_id = sessionId
      },
    }

    slot.state = "solving"
    this.emit({
      kind: "progress",
      message: `worker ${workerIndex} solving ${unit} (${binary})`,
      worker: workerIndex,
      attempt: 0,
    })

    const runFn =
      this.sessionDriver.run ??
      this.sessionDriver.runUnit ??
      this.sessionDriver.solve ??
      this.sessionDriver.runSession ??
      this.sessionDriver.execute
    let rawResult: SessionRunResult | string | void
    let driverError: unknown
    let crashed = false
    try {
      if (typeof runFn !== "function") throw new Error("SessionDriver has no run() method")
      rawResult = await runFn.call(this.sessionDriver, req)
    } catch (e) {
      driverError = e
      crashed = !(e instanceof Error && e.name === "AbortError") && !unitController.signal.aborted
      rawResult = undefined
    } finally {
      clearTimeout(timer)
      signal.removeEventListener?.("abort", onPoolAbort)
      this.activeSessions.delete(workerIndex)
    }

    const isTimeout = timedOut || (unitController.signal.aborted && !signal.aborted)
    const fallbackResult = crashed
      ? { outcome: "crashed", error: driverError instanceof Error ? driverError.message : String(driverError ?? "") }
      : undefined
    const result = normalizeSessionResult(
      (rawResult ?? fallbackResult) as SessionRunResult | string | void,
      unitSize,
    )
    if (result.sessionId) slot.session_id = result.sessionId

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
      this.matches++
      this.bytes += result.bytes > 0 ? result.bytes : unitSize
      if (result.matchPct !== undefined && slot.current) slot.current.best_pct = result.matchPct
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
      // itself submit via MCP and handed us source text.
      if (!submitted && result.source && typeof this.coordClient.submit === "function") {
        try {
          await this.coordClient.submit({
            binary,
            unit,
            agentId,
            agent_id: agentId,
            source: result.source,
            sourceCode: result.source,
            modelName: identity.claimModel,
            model_name: identity.claimModel,
            harnessName: "aesir-opencode",
            harness_name: "aesir-opencode",
          })
        } catch (e) {
          this.emitTech(`safety-net submit failed for ${unit}: ${errorMessageOf(e)}`, workerIndex)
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
      // Matched units are submitted — never giveup.
      if (this.activeClaims.get(workerIndex) === activeClaim && !activeClaim.released) {
        activeClaim.released = true
        this.activeClaims.delete(workerIndex)
      }
    } else {
      // Not submitted as a match: clean zero-penalty giveup (exactly once).
      const reason = isTimeout
        ? "session_timeout"
        : crashed
          ? "session_crashed"
          : signal.aborted || unitController.signal.aborted
            ? "user_paused"
            : result.reason && /^[a-z0-9_]+$/i.test(result.reason)
              ? result.reason
              : "unit_not_submitted"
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
      await this.releaseClaim(activeClaim, reason)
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
    // Best-effort source read-back for safety-net submits is left to the
    // driver result; the pool never trusts prose alone (spec §5.5.2).
  }
}

/** Alias matching the §6 naming used by routes/UI integrators. */
export const HybridPool = AesirHybridPool
export default AesirHybridPool
