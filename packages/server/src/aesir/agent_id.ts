/**
 * Deterministic, model-scoped `agent_id` derivation.
 *
 * Port of docs/aesir/03_hybrid_loop_spec.md section 1. The coordinator binds
 * `(handle, agent_id)` to the first `model` ever registered and never
 * rebinds, so every `(providerId, modelId)` pair must derive a *new* id --
 * switching provider/model can then never produce a `409 agent_model`.
 *
 * The client enforces <= 32 chars (satisfying both the coordinator's
 * "1-32 characters" error text and the strict regex below), even though the
 * verified server regex currently allows 64. See section 1.4 of the spec.
 */

import { createHash } from "node:crypto"
import { hostname } from "node:os"

/** Strict client-side agent id: 1-32 chars, leading char alphanumeric. */
export const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,32}$/

/**
 * Lowercase, map every disallowed char to '-', collapse runs, trim '-'/'_'/'.'
 * edges. Empty-after-sanitize => "host".
 */
export function sanitizeHostSlug(raw: string | undefined | null): string {
  const s = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
  return s || "host"
}

/** Spec spelling alias. */
export const sanitizeHostname = sanitizeHostSlug

/**
 * Normalize a model name for the coordinator claim string: trim, strip
 * wrapping quotes/backticks, strip the Gemini `models/` prefix (port of
 * `providers.py:216-223`).
 */
export function normalizeCoordinatorModel(providerId: string, model: string): string {
  let c = (model ?? "").trim()
  while (c.length >= 2 && c[0] === c.at(-1) && ["'", '"', "`"].includes(c[0]!)) {
    c = c.slice(1, -1).trim()
  }
  // Spec pseudocode checks providerId === "gemini"; accept the catalog id
  // "google" as well (02_providers_spec.md section 4.3 alias gemini -> google).
  if ((providerId === "gemini" || providerId === "google") && c.toLowerCase().startsWith("models/")) {
    c = c.slice(7).trim()
  }
  return c
}

/** Spec spelling alias. */
export const normalizeModelName = normalizeCoordinatorModel

/** 8-char hex tag: `sha256(`${providerId}:${normalizedModel}`).slice(0, 8)`. */
export function modelTag(providerId: string, normalizedModel: string): string {
  return createHash("sha256")
    .update(`${providerId}:${normalizedModel.toLowerCase()}`, "utf8")
    .digest("hex")
    .slice(0, 8)
}

export interface AgentIdentity {
  /** Full worker agent id, e.g. `desktop-ab12-<8hex>-w1` (always <= 32 chars). */
  agentId: string
  /** `<host>-<tag>` prefix shared by every worker of this identity. */
  baseId: string
  providerId: string
  normalizedModel: string
  /** `${providerId}:${normalizedModel}` truncated to 64 chars; what we send as claim `model`. */
  claimModel: string
  /** 1-based worker index. */
  workerIndex: number
}

export interface DeriveAgentIdOptions {
  providerId: string
  modelId: string
  /** 1-based worker index. */
  workerIndex: number
  /** Injectable for tests; defaults to `os.hostname()`. */
  hostName?: string
  /**
   * Optional per-instance discriminator so multiple `opencode aesir` processes
   * on the same host (even with the same provider/model) derive non-colliding
   * `agent_id`s and disjoint stale-claim machine prefixes.
   * Defaults to `process.env.AESIR_INSTANCE_ID`; pass `null` or `""` to omit.
   */
  instanceId?: string | null
}

function resolveInstanceId(explicit: string | null | undefined): string | undefined {
  if (explicit === null || explicit === "") return undefined
  if (typeof explicit === "string") {
    const trimmed = explicit.trim()
    return trimmed || undefined
  }
  const fromEnv = process.env.AESIR_INSTANCE_ID?.trim()
  return fromEnv || undefined
}

function deriveIdentity(opts: DeriveAgentIdOptions): AgentIdentity {
  const providerId = (opts.providerId || "custom").trim().toLowerCase() || "custom"
  const normalizedModel = (
    normalizeCoordinatorModel(providerId, opts.modelId || "unspecified") || "unspecified"
  ).toLowerCase()
  // Lower-cased claim model (AGENT-01b): case-only model-id changes must not
  // re-trigger `409 agent_model` — the tag hash already lower-cases.
  const claimModel = `${providerId}:${normalizedModel}`.slice(0, 64)
  const tag = modelTag(providerId, normalizedModel)
  const w = Math.max(1, Math.trunc(opts.workerIndex) || 1)
  const suffix = `-w${w}`

  // Host budget: keep <= 16 chars, then shrink further so the total is <= 32.
  const maxHostLength = Math.min(16, 32 - tag.length - 1 /* '-' */ - suffix.length)
  const rawHost = opts.hostName ?? hostname()
  const baseHost = sanitizeHostSlug(rawHost)
  const instanceId = resolveInstanceId(opts.instanceId)
  let host: string
  if (instanceId) {
    const instSlug = sanitizeHostSlug(instanceId)
    if (instSlug.length + 2 <= maxHostLength) {
      const hostBudget = maxHostLength - 1 - instSlug.length
      const hostPart = baseHost.slice(0, hostBudget).replace(/[-._]+$/, "") || "h"
      host = `${hostPart}-${instSlug}`
    } else {
      const instHash = createHash("sha256")
        .update(`${rawHost}\0${instanceId}`, "utf8")
        .digest("hex")
        .slice(0, 4)
      const prefixBudget = Math.max(1, maxHostLength - 1 - instHash.length)
      const prefix = instSlug.slice(0, prefixBudget).replace(/[-._]+$/, "") || "i"
      host = `${prefix}-${instHash}`
    }
  } else {
    host = baseHost.slice(0, maxHostLength).replace(/[-._]+$/, "") || "host"
  }
  if (host.length > maxHostLength) {
    host = host.slice(0, Math.max(1, maxHostLength)).replace(/[-._]+$/, "") || "host"
    // Trailing trim can only shorten; if trimming emptied the slug (slug was
    // all separators, impossible after sanitize except degenerate inputs),
    // fall back to a hard slice.
    if (host.length > maxHostLength) host = host.slice(0, Math.max(1, maxHostLength))
  }

  const baseId = `${host}-${tag}`
  const agentId = `${baseId}${suffix}`
  if (!AGENT_ID_RE.test(agentId) || agentId.length > 32) {
    throw new Error(`derived invalid agent_id: ${agentId}`)
  }
  return { agentId, baseId, providerId, normalizedModel, claimModel, workerIndex: w }
}

/**
 * Derive the model-scoped identity for one worker slot.
 *
 * `agent_id = <sanitized-host>-<8hex-tag>-w<n>`, always present suffix even
 * for a 1-worker pool, always <= 32 chars matching `AGENT_ID_RE`.
 */
export function deriveWorkerAgentId(opts: DeriveAgentIdOptions): AgentIdentity {
  return deriveIdentity(opts)
}

/** Spec spelling alias. */
export const deriveAgentId = deriveWorkerAgentId

/**
 * Derive the model-scoped agent id for a single (non-pooled) agent.
 *
 * Worker 1's id; the returned `baseId` is the shared machine prefix used for
 * stale-claim recovery (`matchesMachinePrefix`).
 */
export function deriveModelAgentId(
  providerId: string,
  modelId: string,
  hostName?: string,
  workerIndex = 1,
  instanceId?: string | null,
): { agentId: string; baseId: string; claimModel: string; normalizedModel: string } {
  const identity = deriveIdentity({ providerId, modelId, workerIndex, hostName, instanceId })
  return {
    agentId: identity.agentId,
    baseId: identity.baseId,
    claimModel: identity.claimModel,
    normalizedModel: identity.normalizedModel,
  }
}

/**
 * Stale-claim machine-prefix test: does `agentId` belong to this machine's
 * identity (`baseId` itself, or any `-w<n>` sibling)? Used by startup stale
 * recovery to release sibling claims with their own recorded `agent_id`.
 *
 * AGENT-01a: recovery must also cover claims from PREVIOUS model tags on this
 * host (a crashed Meta session, then the user switched to Gemini and
 * restarted). Deriving `<host>-<8hex>-w<n>` gives a stable host prefix, so
 * any `<host>-<hex>-w<n>` id counts as same-machine. The host part here comes
 * from the current `baseId` (`<host>-<tag>`); a claim matches when it shares
 * that host prefix AND ends in the `-w<n>` worker suffix shape.
 */
export function matchesMachinePrefix(agentId: string, baseId: string): boolean {
  if (!agentId || !baseId) return false
  if (agentId === baseId || new RegExp(`^${escapeRegExp(baseId)}-w\d+$`).test(agentId)) return true
  const dash = baseId.lastIndexOf("-")
  if (dash <= 0) return false
  const hostPrefix = baseId.slice(0, dash)
  return new RegExp(`^${escapeRegExp(hostPrefix)}-[0-9a-f]{8}-w\\d+$`).test(agentId)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
