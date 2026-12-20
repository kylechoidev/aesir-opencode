/**
 * Zero-dependency `fetch`-based Project Aesir coordinator REST client.
 *
 * Port of `coord_client.py:29-216` per docs/aesir/03_hybrid_loop_spec.md
 * section 4.4. Single choke-point `_request` enforces: 4 MiB response cap,
 * HTML-login-page detection, timeouts (AbortSignal + timer), secret
 * redaction on every surfaced string, and `CoordError{status, code, payload}`
 * with the coordinator's code parsed out of its error envelope.
 */

import { createHash, randomUUID } from "node:crypto"
import { redactSecret } from "./providers"
import type {
  AttemptRequest,
  ClaimRequest,
  CoordAttemptResponse,
  CoordBand,
  CoordClaimResponse,
  CoordErrorPayload,
  CoordGiveupResponse,
  CoordListBandsResponse,
  CoordListUnitsResponse,
  CoordProgress,
  CoordSaveDraftResponse,
  CoordStartHereResponse,
  CoordStatus,
  CoordSubmitResponse,
  CoordUnit,
  DeviceStart,
  DeviceTokenResponse,
  GiveupRequest,
  KitManifest,
  ListUnitsRequest,
  SaveDraftRequest,
  SessionCaps,
  SubmitRequest,
} from "./types"

export const DEFAULT_BASE_URL = "https://nwn2.dnd35tools.top"

/** Mirrors `MAX_COORD_RESPONSE_BYTES` in the kit spec. */
export const MAX_COORD_RESPONSE_BYTES = 4 * 1024 * 1024

const DEFAULT_TIMEOUT_MS = 30_000
const GIVEUP_TIMEOUT_MS = 6_000

/** Redact coordinator keys and provider keys from any surfaced string. */
export function scrubSecrets(input: string, secrets: string[] = []): string {
  let out = input
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("***")
  }
  // Shared pattern set with providers.ts / routes.ts / app.js (SECRET-01):
  // LLM_, oc_sk_, sk-ant-, sk-or-v1-, sk-, AIza, ak_, Bearer ..., token=, ...
  // redactSecret emits "[REDACTED]"; keep "Bearer ***" for Bearer so existing
  // callers/tests that match that spelling keep working.
  out = redactSecret(out).replace(/\bBearer \[REDACTED\]/g, "Bearer ***")
  return out
}

/** Port of the Python `_scrub`: known secrets + `ak_…` + provider-key regexes. */
export const scrub = scrubSecrets

/**
 * `scrubSecrets` applied to every string inside a JSON-shaped value (keys are
 * kept). Used for coordinator payloads that end up on errors, logs, or the UI,
 * so an echoed key never rides along in `CoordError.payload` or `status()`.
 * Values are walked rather than re-parsed from scrubbed JSON text because the
 * `token=`-style patterns could otherwise eat JSON punctuation.
 */
export function scrubDeep<T>(value: T, secrets: string[] = []): T {
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return scrubSecrets(v, secrets)
    if (!v || typeof v !== "object" || depth > 32) return v
    if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1))
    return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, walk(item, depth + 1)]))
  }
  return walk(value, 0) as T
}

function extractErrorCode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined
  const p = payload as CoordErrorPayload
  if (typeof p.error === "string" && p.error) return p.error
  if (p.error && typeof p.error === "object" && typeof p.error.code === "string" && p.error.code) {
    return p.error.code
  }
  return p.error_code ?? p.code ?? undefined
}

function extractErrorMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined
  const p = payload as CoordErrorPayload
  if (p.error && typeof p.error === "object" && typeof p.error.message === "string" && p.error.message) {
    return p.error.message
  }
  return p.message ?? p.detail ?? undefined
}

export class CoordError extends Error {
  readonly status: number | null
  readonly code: string | undefined
  readonly payload: unknown

  constructor(init: { status: number | null; code?: string; payload?: unknown; message?: string }) {
    // Pattern-scrub the payload-derived fallback too; `request()` always
    // passes an already-scrubbed message, but external callers may not.
    const message = init.message ?? scrubSecrets(extractErrorMessage(init.payload) ?? extractErrorCode(init.payload) ?? "")
    super(message ? `coordinator ${init.status ?? "network"}: ${message}` : `coordinator ${init.status ?? "network"}`)
    this.name = "CoordError"
    this.status = init.status
    this.code = init.code ?? extractErrorCode(init.payload)
    this.payload = init.payload
  }
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex")
}

function idempotencyKeyFor(prefix: string, parts: string[]): string {
  return sha256Hex([prefix, ...parts].join("|"))
}

function strField(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = rec[key]
    if (typeof v === "string" && v.trim() !== "") return v
  }
  return undefined
}

/**
 * Normalise a real-coordinator `_packet` claim payload (api.py `_packet`):
 * top-level `{binary, binary_id, unit, va, toolchain_id, claim:{claim_id,...},
 * unit_facts:{size,...}, pack:{version, dir, files:{"asm.txt":"...",...}},
 * source_path}`. Wire `pack.files` is an object map — preserved verbatim
 * here (staging handles both shapes); `binary`/`unit` are backfilled from
 * `binary_id`/`addr`-style spellings and the request when absent.
 */
export function normalizeClaimResponse(
  payload: Record<string, unknown>,
  request?: Record<string, unknown>,
): CoordClaimResponse {
  const rec = payload ?? {}
  const claimRec = (rec.claim && typeof rec.claim === "object" ? rec.claim : {}) as Record<string, unknown>
  const facts = (rec.unit_facts && typeof rec.unit_facts === "object" ? rec.unit_facts : null) as
    | (Record<string, unknown> & { size?: number })
    | null
  const binary =
    strField(rec, "binary", "binary_id") ??
    strField(claimRec, "binary", "binary_id") ??
    strField(facts ?? {}, "binary", "binary_id") ??
    (typeof request?.binary === "string" ? request.binary : undefined) ??
    ""
  const unit =
    strField(rec, "unit", "addr", "va") ??
    strField(claimRec, "unit", "addr", "va") ??
    strField(facts ?? {}, "addr", "unit", "va") ??
    (typeof request?.unit === "string" ? request.unit : undefined) ??
    ""
  const out: CoordClaimResponse = {
    ...(rec as CoordClaimResponse),
    binary,
    binary_id: strField(rec, "binary_id") ?? binary,
    unit,
    addr: strField(rec, "addr") ?? unit,
    claim: {
      ...claimRec,
      binary: strField(claimRec, "binary", "binary_id") ?? binary,
      binary_id: strField(claimRec, "binary_id") ?? binary,
      unit: strField(claimRec, "unit", "addr", "va") ?? unit,
    },
  }
  if (facts && typeof facts.size === "number" && typeof out.size !== "number") {
    out.size = facts.size as number
  }
  if (!out.source_path && typeof rec.source_path === "string") out.source_path = rec.source_path
  const pack = rec.pack as Record<string, unknown> | undefined
  if (pack && typeof pack === "object" && !Array.isArray(pack)) {
    const outPack: Record<string, unknown> = { ...pack }
    if (typeof rec.source_path === "string" && typeof outPack.source_path !== "string") {
      outPack.source_path = rec.source_path
    }
    out.pack = outPack as CoordClaimResponse["pack"]
  }
  return out
}

export interface CoordClientOptions {
  baseUrl?: string
  /** Coordinator `ak_…` bearer key. Omit for unauthenticated endpoints. */
  apiKey?: string
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch
  /** Per-request timeout in ms (default 30_000; giveup defaults to 6_000). */
  timeoutMs?: number
  /** Extra known secrets to redact from errors (the apiKey is always included). */
  secrets?: string[]
  /** Max response body bytes enforced before JSON parsing (default 4 MiB). */
  maxResponseBytes?: number
}

interface RequestSpec {
  auth: boolean
  idempotencyKey?: string
  timeoutMs?: number
  signal?: AbortSignal
}

export class CoordClient {
  readonly baseUrl: string
  private readonly apiKey: string | undefined
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly secrets: string[]
  private readonly maxResponseBytes: number

  constructor(options: CoordClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")
    this.apiKey = options.apiKey
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_COORD_RESPONSE_BYTES
    this.secrets = [
      ...(options.apiKey ? [options.apiKey] : []),
      ...(options.secrets ?? []).filter((s) => typeof s === "string" && s.length > 0),
    ]
  }

  /** Return a sibling client presenting `key` instead of the configured one. */
  withKey(key: string): CoordClient {
    return new CoordClient({
      baseUrl: this.baseUrl,
      apiKey: key,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      secrets: this.secrets,
      maxResponseBytes: this.maxResponseBytes,
    })
  }

  private scrub(text: string): string {
    return scrubSecrets(text, this.secrets)
  }

  private scrubPayload<T>(value: T): T {
    return scrubDeep(value, this.secrets)
  }

  /** Stream the body with the byte cap enforced as bytes arrive (KIT-02). */
  private async readBodyCapped(response: Response): Promise<string> {
    const body = (response as Response).body as ReadableStream<Uint8Array> | null
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.length
        if (total > this.maxResponseBytes) {
          try {
            await reader.cancel()
          } catch {
            /* ignore */
          }
          throw new CoordError({
            status: response.status,
            code: "response_too_large",
            message: this.scrub(`coordinator response exceeds ${this.maxResponseBytes} bytes`),
          })
        }
        chunks.push(value)
      }
      return new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))))
    }
    const buf = await response.arrayBuffer()
    if (buf.byteLength > this.maxResponseBytes) {
      throw new CoordError({
        status: response.status,
        code: "response_too_large",
        message: this.scrub(`coordinator response exceeds ${this.maxResponseBytes} bytes`),
      })
    }
    return new TextDecoder().decode(buf)
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    spec: RequestSpec,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = { Accept: "application/json" }
    if (body !== undefined) headers["Content-Type"] = "application/json"
    if (spec.auth) {
      if (!this.apiKey) throw new CoordError({ status: null, code: "missing_api_key", message: "coordinator API key is not configured" })
      headers.Authorization = `Bearer ${this.apiKey}`
    }
    if (spec.idempotencyKey) headers["Idempotency-Key"] = spec.idempotencyKey

    const timeoutMs = spec.timeoutMs ?? this.timeoutMs
    const controller = new AbortController()
    const callerSignal = spec.signal
    const onCallerAbort = () => controller.abort(callerSignal?.reason)
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason)
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)

    // The timer stays armed through body consumption (KIT-02): a slow-drip
    // coordinator cannot hang the caller past `timeoutMs` waiting for bytes.
    // The body is streamed and the byte cap enforced incrementally, never
    // buffered whole first.
    let response: Response
    let text: string
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
      text = await this.readBodyCapped(response)
    } catch (cause) {
      const abortedByCaller = callerSignal?.aborted === true
      const abortedByTimeout = !abortedByCaller && controller.signal.aborted
      if (abortedByCaller) {
        const reason = callerSignal?.reason
        if (reason instanceof Error) throw reason
        throw new CoordError({ status: null, code: "aborted", message: "request aborted" })
      }
      if (cause instanceof CoordError) throw cause
      const detail = cause instanceof Error ? cause.message : String(cause)
      throw new CoordError({
        status: null,
        code: abortedByTimeout ? "timeout" : "network_error",
        message: this.scrub(`coordinator request failed (${method} ${path}): ${detail}`),
      })
    } finally {
      clearTimeout(timer)
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort)
    }

    const contentType = response.headers.get("content-type") ?? ""
    const looksHtml = /^\s*<!doctype html/i.test(text) || /^\s*<html[\s>]/i.test(text)
    if (looksHtml || (!response.ok && text.trim() === "" && /text\/html/i.test(contentType))) {
      throw new CoordError({
        status: response.status,
        code: "html_response",
        message: this.scrub(
          `coordinator returned an HTML page instead of JSON (${response.status} ${method} ${path}); check the base URL or sign-in state`,
        ),
        payload: this.scrub(text.slice(0, 200)),
      })
    }

    let payload: unknown
    if (text.trim() === "") {
      if (contentType.toLowerCase().includes("text/html")) {
        throw new CoordError({
          status: response.status,
          code: "html_response",
          message: this.scrub(
            `coordinator returned an HTML page instead of JSON (${response.status} ${method} ${path}); check the base URL or sign-in state`,
          ),
          payload: this.scrub(text.slice(0, 200)),
        })
      }
      payload = {}
    } else {
      try {
        payload = JSON.parse(text)
      } catch {
        const isHtmlResponse = looksHtml || contentType.toLowerCase().includes("text/html")
        throw new CoordError({
          status: response.status,
          code: isHtmlResponse ? "html_response" : "invalid_json",
          message: this.scrub(
            isHtmlResponse
              ? `coordinator returned an HTML page instead of JSON (${response.status} ${method} ${path}); check the base URL or sign-in state`
              : `coordinator returned non-JSON (${response.status} ${method} ${path})`,
          ),
          payload: this.scrub(text.slice(0, 200)),
        })
      }
    }

    if (!response.ok) {
      const message = extractErrorMessage(payload)
      const code = extractErrorCode(payload)
      throw new CoordError({
        status: response.status,
        code,
        payload: this.scrubPayload(payload),
        message: this.scrub(message ?? code ?? `coordinator error ${response.status} (${method} ${path})`),
      })
    }

    return payload as T
  }

  // -- Unauthenticated -------------------------------------------------------

  /** `GET /api/v1/progress` -- landing-page stats. */
  fetchProgress(options: { signal?: AbortSignal } = {}): Promise<CoordProgress> {
    return this.request("GET", "/api/v1/progress", undefined, { auth: false, signal: options.signal })
  }

  /** `GET /api/v1/kit/latest` -- kit manifest (section 3.2). */
  fetchKitLatest(options: { signal?: AbortSignal } = {}): Promise<KitManifest> {
    return this.request("GET", "/api/v1/kit/latest", undefined, { auth: false, signal: options.signal })
  }

  /** `POST /api/v1/device/code` {} -- start GitHub device-code pairing. */
  startDevicePairing(options: { signal?: AbortSignal } = {}): Promise<DeviceStart> {
    return this.request("POST", "/api/v1/device/code", {}, { auth: false, signal: options.signal })
  }

  /** `POST /api/v1/device/token` -- poll for the pairing token. */
  pollDeviceToken(
    deviceCode: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<DeviceTokenResponse> {
    return this.request(
      "POST",
      "/api/v1/device/token",
      { device_code: deviceCode },
      { auth: false, signal: options.signal },
    )
  }

  // -- Authenticated ---------------------------------------------------------

  /**
   * `POST /api/v1/start_here` -- capability attestation per agent id. A thin
   * pass-through: the server validates the body, and the pool builds the full
   * `SessionCaps` contract (failing loudly without a kit) before calling, so
   * a partial object here only reaches callers that accept a server 400.
   */
  startHere(caps: Partial<SessionCaps>, options: { signal?: AbortSignal } = {}): Promise<CoordStartHereResponse> {
    return this.request("POST", "/api/v1/start_here", caps, { auth: true, signal: options.signal })
  }

  /**
   * `POST /api/v1/status` -- account snapshot; never rate-limited. The body
   * is returned unscrubbed on purpose: the pattern set's unanchored `sk-…`
   * rule would mangle hostname-derived ids (`mydesk-ab12cd34-w1`) that stale
   * recovery matches on, so display sinks whitelist/scrub it instead.
   */
  status(options: { signal?: AbortSignal } = {}): Promise<CoordStatus> {
    return this.request("POST", "/api/v1/status", {}, { auth: true, signal: options.signal })
  }

  /** `POST /api/v1/list_bands` -- open size bands for this agent. */
  async listBands(agentId: string, options: { signal?: AbortSignal } = {}): Promise<CoordBand[]> {
    const payload = await this.request<CoordListBandsResponse>("POST", "/api/v1/list_bands", { agent_id: agentId }, {
      auth: true,
      signal: options.signal,
    })
    const bands = Array.isArray(payload.bands) ? payload.bands : []
    // Real coordinator (`api.py tool_list_bands`) sends `binary_id`, NOT
    // `binary`. Normalise so every consumer (pickOpenBand, UI) sees `binary`
    // while preserving the wire spelling + band metrics.
    return bands.map((b) => {
      const rec = (b ?? {}) as Record<string, unknown>
      const binary =
        (typeof rec.binary === "string" && rec.binary) ||
        (typeof rec.binary_id === "string" && rec.binary_id) ||
        ""
      return {
        ...b,
        binary,
        binary_id:
          typeof rec.binary_id === "string" && rec.binary_id
            ? rec.binary_id
            : binary || undefined,
        size_band:
          typeof rec.size_band === "string"
            ? rec.size_band
            : typeof rec.band === "string"
              ? rec.band
              : b?.size_band,
        toolchain_id:
          typeof rec.toolchain_id === "string"
            ? rec.toolchain_id
            : typeof rec.toolchain === "string"
              ? rec.toolchain
              : b?.toolchain_id,
        open_funcs: typeof rec.open_funcs === "number" ? rec.open_funcs : b?.open_funcs,
        open_bytes: typeof rec.open_bytes === "number" ? rec.open_bytes : b?.open_bytes,
        unlocked: typeof rec.unlocked === "boolean" ? rec.unlocked : b?.unlocked,
      } as CoordBand
    })
  }

  /** `POST /api/v1/list_units` -- candidate units; never rate-limited. */
  async listUnits(request: ListUnitsRequest): Promise<CoordUnit[]> {
    const { signal, timeoutMs, ...rest } = request
    const body: Record<string, unknown> = { ...rest }
    if (request.sizeBand !== undefined && body.size_band === undefined) body.size_band = request.sizeBand
    if (request.toolchainId !== undefined && body.toolchain_id === undefined) body.toolchain_id = request.toolchainId
    delete body.sizeBand
    delete body.toolchainId
    const payload = await this.request<CoordListUnitsResponse>("POST", "/api/v1/list_units", body, {
      auth: true,
      signal,
      timeoutMs,
    })
    const units = Array.isArray(payload.units) ? payload.units : []
    // Real coordinator (`api.py list_units`): each entry is
    // `{binary, addr, rva, size, state, toolchain_id}` — the address lives in
    // `addr`, not `unit`/`id`. Normalise `unit`/`binary` (+ preserve wire fields).
    return units.map((u) => {
      const rec = (u ?? {}) as Record<string, unknown>
      const binary =
        (typeof rec.binary === "string" && rec.binary) ||
        (typeof rec.binary_id === "string" && rec.binary_id) ||
        body.binary ||
        undefined
      const unit =
        (typeof rec.unit === "string" && rec.unit) ||
        (typeof rec.addr === "string" && rec.addr) ||
        (typeof rec.va === "string" && rec.va) ||
        (typeof rec.id === "string" && rec.id) ||
        undefined
      return {
        ...u,
        binary,
        binary_id:
          typeof rec.binary_id === "string" && rec.binary_id
            ? rec.binary_id
            : typeof rec.binary === "string" && rec.binary
              ? rec.binary
              : binary,
        unit,
        addr: typeof rec.addr === "string" ? rec.addr : unit,
        size: typeof rec.size === "number" ? rec.size : u?.size,
        state: typeof rec.state === "string" ? rec.state : u?.state,
        toolchain_id:
          typeof rec.toolchain_id === "string"
            ? rec.toolchain_id
            : typeof rec.toolchain === "string"
              ? rec.toolchain
              : u?.toolchain_id,
      } as CoordUnit
    })
  }

  /**
   * `POST /api/v1/claim` -- claim a unit (or a band). A fresh UUID
   * idempotency key is generated per attempt when none is supplied, matching
   * the Python worker's retry-safe claim pattern.
   */
  claim(request: ClaimRequest): Promise<CoordClaimResponse> {
    const { signal, timeoutMs, idempotencyKey, agentId, ...rest } = request
    const body: Record<string, unknown> = { agent_id: request.agent_id ?? agentId, ...rest }
    if (request.sizeBand !== undefined && body.size_band === undefined) body.size_band = request.sizeBand
    if (request.excludeUnits !== undefined && body.exclude_units === undefined) body.exclude_units = request.excludeUnits
    delete body.sizeBand
    delete body.excludeUnits
    return this.claimNormalized(body, signal, timeoutMs, idempotencyKey)
  }

  private async claimNormalized(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
    idempotencyKey?: string,
  ): Promise<CoordClaimResponse> {
    const payload = await this.request<Record<string, unknown>>("POST", "/api/v1/claim", body, {
      auth: true,
      signal,
      timeoutMs,
      idempotencyKey: idempotencyKey ?? randomUUID(),
    })
    return normalizeClaimResponse(payload, body)
  }

  /** `POST /api/v1/attempt` -- report checker progress for a claimed unit. */
  attempt(request: AttemptRequest): Promise<CoordAttemptResponse> {
    const { signal, timeoutMs, idempotencyKey, agentId, verdictSha256, sourceHash, matchPct, diffBytes, ...rest } = request
    const agent_id = request.agent_id ?? agentId
    const key =
      idempotencyKey ??
      idempotencyKeyFor("attempt", [
        request.binary,
        request.unit,
        agent_id,
        verdictSha256 ?? request.verdict_sha256 ?? "",
        sourceHash ?? request.source_sha256 ?? "",
      ])
    const body: Record<string, unknown> = { agent_id, ...rest }
    if (verdictSha256 !== undefined && body.verdict_sha256 === undefined) body.verdict_sha256 = verdictSha256
    if (sourceHash !== undefined && body.source_sha256 === undefined) body.source_sha256 = sourceHash
    if (matchPct !== undefined && body.match_pct === undefined) body.match_pct = matchPct
    if (diffBytes !== undefined && body.diff_bytes === undefined) body.diff_bytes = diffBytes
    return this.request("POST", "/api/v1/attempt", body, { auth: true, signal, timeoutMs, idempotencyKey: key })
  }

  /** `POST /api/v1/submit` -- submit a byte-exact reconstruction. */
  submit(request: SubmitRequest): Promise<CoordSubmitResponse> {
    const { signal, timeoutMs, idempotencyKey, agentId, sourceCode, modelName, harnessName, sourceHash, ...rest } = request
    const agent_id = request.agent_id ?? agentId
    const source = request.source ?? sourceCode ?? request.source_code ?? ""
    const key =
      idempotencyKey ??
      idempotencyKeyFor("submit", [request.binary, request.unit, agent_id, sourceHash ?? request.source_sha256 ?? sha256Hex(source)])
    const body: Record<string, unknown> = { agent_id, ...rest }
    if (request.source_code === undefined) body.source_code = source
    if (modelName !== undefined && body.model_name === undefined) body.model_name = modelName
    if (harnessName !== undefined && body.harness_name === undefined) body.harness_name = harnessName
    if (sourceHash !== undefined && body.source_sha256 === undefined) body.source_sha256 = sourceHash
    return this.request("POST", "/api/v1/submit", body, { auth: true, signal, timeoutMs, idempotencyKey: key })
  }

  /**
   * `POST /api/v1/giveup` -- zero-penalty release; never rate-limited.
   *
   * Must be attempted on every abnormal exit path. `reason` is truncated to
   * 280 chars; default request timeout is 6 s so pool shutdown stays snappy.
   */
  giveup(request: GiveupRequest): Promise<CoordGiveupResponse> {
    const {
      signal,
      timeoutMs,
      idempotencyKey,
      agentId,
      closestSource,
      closestSourceCode,
      closestMatchPct,
      sourceHash,
      ...rest
    } = request
    const agent_id = request.agent_id ?? agentId
    const reason = request.reason.slice(0, 280)
    const closestSourceCodeValue =
      closestSourceCode ?? closestSource ?? request.closest_source_code ?? ""
    const key =
      idempotencyKey ??
      idempotencyKeyFor("giveup", [
        request.binary,
        request.unit,
        agent_id,
        reason,
        sourceHash ?? (closestSourceCodeValue ? sha256Hex(closestSourceCodeValue) : ""),
      ])
    const body: Record<string, unknown> = { agent_id, ...rest, reason }
    if (closestSourceCodeValue) body.closest_source_code = closestSourceCodeValue
    if (closestMatchPct !== undefined && body.closest_match_pct === undefined) body.closest_match_pct = closestMatchPct
    return this.request("POST", "/api/v1/giveup", body, {
      auth: true,
      signal,
      timeoutMs: timeoutMs ?? GIVEUP_TIMEOUT_MS,
      idempotencyKey: key,
    })
  }

  /** `POST /api/v1/save_draft` -- share a near-miss draft for co-credit. */
  saveDraft(request: SaveDraftRequest): Promise<CoordSaveDraftResponse> {
    const { signal, timeoutMs, idempotencyKey, agentId, sourceCode, matchPct, sourceHash, ...rest } = request
    const agent_id = request.agent_id ?? agentId
    const source = request.source ?? sourceCode ?? request.source_code ?? ""
    const key =
      idempotencyKey ??
      idempotencyKeyFor("save_draft", [
        request.binary,
        request.unit,
        agent_id,
        sourceHash ?? request.source_sha256 ?? sha256Hex(source),
        String(matchPct ?? request.match_pct ?? ""),
      ])
    const body: Record<string, unknown> = { agent_id, ...rest }
    if (request.source_code === undefined) body.source_code = source
    if (matchPct !== undefined && body.match_pct === undefined) body.match_pct = matchPct
    if (sourceHash !== undefined && body.source_sha256 === undefined) body.source_sha256 = sourceHash
    return this.request("POST", "/api/v1/save_draft", body, { auth: true, signal, timeoutMs, idempotencyKey: key })
  }

  /**
   * `POST /api/v1/flag` -- zero-strike flag (e.g. `wrong_opt_flag`).
   * Flags are best-effort telemetry and are never rate-limited.
   */
  flag(request: { binary?: string; unit?: string; kind?: string; [key: string]: unknown }): Promise<unknown> {
    const { signal: _signal, timeoutMs, ...body } = request as {
      signal?: AbortSignal
      timeoutMs?: number
      [key: string]: unknown
    }
    return this.request("POST", "/api/v1/flag", body, { auth: true, signal: _signal, timeoutMs })
  }
}
