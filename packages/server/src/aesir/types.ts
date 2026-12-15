/**
 * Shared types for the Aesir hybrid-loop server modules.
 *
 * Sources: docs/aesir/03_hybrid_loop_spec.md (sections 0, 1, 4) and
 * docs/aesir/02_providers_spec.md (section 4). Coordinator-facing shapes use
 * the coordinator's snake_case spelling; Aesir-internal/config shapes follow
 * the `/aesir/*` contract from section 6 of the hybrid-loop spec. Pure types:
 * this module has no runtime behaviour.
 */

// ---------------------------------------------------------------------------
// Model references (02_providers_spec.md section 4)
// ---------------------------------------------------------------------------

/** OpenCode durable model reference (slash/JSON form, section 4.1). */
export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

/** Coordinator canonical model reference (colon form, section 4.3). */
export interface CoordinatorModelRef {
  provider_id: string
  model_id: string
  variant?: string
}

/** Selection carried in Aesir config/provider payloads. */
export interface SelectedModel {
  provider_id: string
  model_id: string
  variant?: string | null
}

// ---------------------------------------------------------------------------
// Provider presets (02_providers_spec.md sections 2.6, 3.3, Appendix A/B)
// ---------------------------------------------------------------------------

export interface ProviderAuth {
  type: string
  header?: string
}

export interface ProviderCustomOptions {
  base_url_editable: boolean
  model_input: boolean
}

export interface ProviderModelInfo {
  id: string
  name?: string
  providerID?: string
  [key: string]: unknown
}

/**
 * One curated provider row as returned by `GET /aesir/providers` (section 2.6).
 * For `meta_ember`: `promotion` is always null, `restrictions` is always
 * empty, and there is no local spend cap (section 2.4 of the providers spec).
 */
export interface ProviderPreset {
  id: string
  name: string
  company?: string
  provider_id: string
  canonical_provider_id?: string
  protocol?: string
  package?: string
  base_url?: string
  env_vars?: string[]
  auth?: ProviderAuth
  default_model?: string | null
  models?: ProviderModelInfo[]
  connected?: boolean
  promotion?: unknown
  restrictions?: string[]
  spend_cap?: string
  custom?: ProviderCustomOptions
  persisted?: boolean
  [key: string]: unknown
}

/** A provider definition block as persisted in global config (redacted view). */
export interface ProviderConfigEntry {
  id?: string
  name?: string
  canonical?: string
  package?: string
  base_url?: string
  env?: string[]
  env_vars?: string[]
  settings?: {
    baseURL?: string
    provider?: string
    [key: string]: unknown
  }
  models?: Record<string, { name?: string; model_id?: string; modelID?: string; [key: string]: unknown }>
  has_api_key?: boolean
  configured?: boolean
  [key: string]: unknown
}

/**
 * Effective Aesir configuration (section 3.4 of the providers spec /
 * section 6.1 of the hybrid-loop spec). Secrets are never part of this shape:
 * connection state surfaces only as `has_api_key`.
 */
export interface AesirConfig {
  directory?: string
  default_model?: SelectedModel | null
  provider_id?: string
  model_id?: string
  variant?: string | null
  providers?: Record<string, ProviderConfigEntry>
  workers?: number
  max_attempts_per_unit?: number
  max_api_calls_session?: number
  max_matches_session?: number
  game_dir?: string | null
  [key: string]: unknown
}

/** Write payload for `POST /aesir/config`; `api_key` is write-only, never echoed. */
export interface AesirConfigRequest extends AesirConfig {
  provider?: ProviderConfigEntry & { id: string }
  api_key?: string
}

// ---------------------------------------------------------------------------
// GoG verification (03_hybrid_loop_spec.md section 2.3)
// ---------------------------------------------------------------------------

export interface GogVerificationResult {
  ok: boolean
  folder: string
  /** relPath -> absolute source path, for every SHA-256-verified file. */
  verified_files: Record<string, string>
  /** Present but SHA-256 mismatched. */
  mismatched_files: string[]
  /** Count of verified core `vc8_sp1` binaries, 0..8. */
  core_count: number
  is_wrong_version: boolean
  message: string
  /** Present but unreadable (game running / antivirus lock). */
  locked_files?: string[]
  [key: string]: unknown
}

/** Spec name for the same shape. */
export type VerifyResult = GogVerificationResult

// ---------------------------------------------------------------------------
// Kit + toolchain setup (03_hybrid_loop_spec.md sections 3.1-3.3)
// ---------------------------------------------------------------------------

export interface KitArtifact {
  name: string
  url: string
  sha256?: string | null
  [key: string]: unknown
}

export interface KitManifest {
  kit_version: string
  kit_sha256?: string | null
  artifacts: KitArtifact[]
  standards_version?: string | null
  grace_until?: string | null
  grace_active?: boolean
  install_steps?: string[]
  [key: string]: unknown
}

export interface DoctorReport {
  ok: boolean
  verified_toolchains: string[]
  verified_binaries?: string[]
  message?: string
  [key: string]: unknown
}

export type SetupStage =
  | "idle"
  | "resolving-python"
  | "downloading-kit"
  | "installing-toolchain"
  | "staging-binaries"
  | "doctor"
  | "done"
  | "failed"

/** Detailed kit/toolchain setup status (section 3 pipeline stages). */
export interface SetupStatus {
  stage: SetupStage
  pct: number
  message: string
  ok?: boolean
  python?: string | null
  kit_version?: string | null
  toolchain_ok?: boolean
  doctor?: DoctorReport | null
  game?: GogVerificationResult | null
  [key: string]: unknown
}

export type KitToolchainSetupStatus = SetupStatus
export type ToolchainSetupStatus = SetupStatus

export interface PythonCommand {
  argvPrefix: string[]
  display: string
  kind: "bundled" | "system" | "frozen-exec"
}

// ---------------------------------------------------------------------------
// GitHub device-code pairing (03_hybrid_loop_spec.md section 4)
// ---------------------------------------------------------------------------

export interface DeviceStart {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete?: string
  expires_in: number
  interval: number
  [key: string]: unknown
}

export interface DeviceTokenResponse {
  access_token?: string
  token_type?: string
  [key: string]: unknown
}

export type PairingStateKind = "idle" | "awaiting-approval" | "paired" | "failed" | "expired"

/** Snapshot returned by `PairingManager.getState()`. Never contains secrets. */
export interface PairingStateInfo {
  /** UI-facing state (`awaiting` = the manager's raw `awaiting-approval`). */
  state: "idle" | "awaiting" | "paired" | "failed"
  gen: number
  user_code?: string
  verification_url?: string
  verification_uri_complete?: string
  opened?: boolean
  interval?: number
  expires_at?: number
  /** Redacted hint such as `ak_…x7f2`; never the full key. */
  key_hint?: string
  message?: string
}

export type PairingEvent =
  | { kind: "pair_code"; gen: number; code: string; url: string; opened: boolean }
  | { kind: "pair_done"; gen: number; ok: boolean; message?: string; status_data?: unknown }

// ---------------------------------------------------------------------------
// Worker pool state (03_hybrid_loop_spec.md sections 5.2, 6.2)
// ---------------------------------------------------------------------------

export type WorkerSlotState = "idle" | "picking" | "claimed" | "solving" | "submitting" | "releasing" | "error"

export interface WorkerCurrentClaim {
  binary: string
  unit: string
  fn_name: string
  size: number
  attempt: number
  best_pct: number
}

/** Live activity phase surfaced to the UI (never a flat line). */
export type WorkerPhase =
  | "starting"
  | "claiming"
  | "thinking"
  | "compiling"
  | "submitting"
  | "idle"
  | "paused"
  | "error"

/** One funny model quip surfaced on the dashboard (chat text only, never code). */
export interface AesirQuip {
  worker: number
  model: string
  text: string
  ts: number
}

export interface WorkerSlot {
  index: number
  agent_id: string
  state: WorkerSlotState
  current: WorkerCurrentClaim | null
  session_id: string | null
  // -- Rich real-time activity telemetry (additive; UI reads these live) --
  phase?: WorkerPhase
  binary?: string | null
  unit?: string | null
  unit_size?: number | null
  current_action?: string | null
  started_at?: number | null
  steps?: number
  checks?: number
  best_pct?: number
  /** Most recent `[QUIP]` from this worker's model (null until the first). */
  last_quip?: AesirQuip | null
  tokens_input?: number
  tokens_output?: number
  tokens_reasoning?: number
  total_tokens?: number
  tokens_per_sec?: number
}

export type PoolPhase = "pausing" | "running" | "paused"

export interface PoolCaps {
  max_api_calls_session: number
  max_matches_session: number
}

export interface WorkerPoolState {
  running: boolean
  phase: PoolPhase
  workers: WorkerSlot[]
  matches: number
  bytes: number
  assists: number
  api_calls: number
  attempts: number
  caps: PoolCaps
  // -- Real-time token meter (additive; aggregated across all workers) --
  tokens_input?: number
  tokens_output?: number
  tokens_reasoning?: number
  total_tokens?: number
  tokens_per_sec?: number
  /** Most recent quip from any worker (null until the first). */
  latest_quip?: AesirQuip | null
  /** Pool-wide fatal error (e.g. rejected API key); null/undefined while healthy. */
  fatal?: string | null
  /** Friendly non-fatal stop reason (e.g. session cap reached); null while running/idle. */
  stop_reason?: string | null
}

// ---------------------------------------------------------------------------
// Coordinator API responses (03_hybrid_loop_spec.md section 4.4)
// ---------------------------------------------------------------------------

/** One `nwn2check.py --report-caps` toolchain entry (`api.py` `tool_start_here`). */
export interface DetectedToolchain {
  toolchain_id: string
  compiler_sha256: string
  backend_sha256?: string
  [key: string]: unknown
}

/** One `nwn2check.py --report-caps` binary entry (`api.py` `tool_start_here`). */
export interface DetectedBinary {
  binary_id: string
  pe_sha256: string
  [key: string]: unknown
}

export type HostOs = "windows" | "linux_wine" | "macos_wine"

/**
 * `POST /api/v1/start_here` REQUEST body. `agent_id`, `kit_version`,
 * `detected_toolchains` and `detected_binaries` are required by the server
 * (`api.py` `tool_start_here`; MCP schema `start_here.required`); the
 * `verified_*` lists live only on the response (`StartHereSessionCaps`).
 */
export interface SessionCaps {
  agent_id: string
  kit_version: string
  host_os?: HostOs
  detected_toolchains: DetectedToolchain[]
  detected_binaries: DetectedBinary[]
  harness?: string
  model_family?: string
  [key: string]: unknown
}

/** `start_here` RESPONSE `session_caps`: what the coordinator actually attested. */
export interface StartHereSessionCaps {
  verified_toolchains?: string[]
  verified_binaries?: string[]
  rejected_hashes?: string[]
  [key: string]: unknown
}

/**
 * The checker's `nwn2check.py --json` verdict object, sent verbatim as
 * `verdict` on submit. The server requires `verdict` (one of its VERDICTS),
 * `binary` and `unit` equal to the claim, and for submit `MATCH-BYTES` plus
 * `src_sha256 == sha256(source)` (`api.py` `_verdict` / `tool_submit`).
 */
export interface CheckerVerdict {
  verdict: string
  binary: string
  unit: string
  src_sha256?: string
  diff_bytes?: number | null
  [key: string]: unknown
}

export interface CoordProgress {
  [key: string]: unknown
}

export interface CoordBand {
  binary: string
  /** Real coordinator wire spelling (`tool_list_bands`); normalised to `binary`. */
  binary_id?: string
  toolchain_id?: string
  size_band?: string
  band?: string
  open_funcs?: number
  open_bytes?: number
  unlocked?: boolean
  [key: string]: unknown
}

export interface CoordUnit {
  unit?: string
  addr?: string
  va?: string
  id?: string
  binary?: string
  binary_id?: string
  size?: number
  fn_name?: string
  failed_attempts?: number
  state?: string
  toolchain_id?: string
  [key: string]: unknown
}

export interface CoordClaim {
  claim_id?: string | number
  agent_id?: string
  binary?: string
  binary_id?: string
  unit?: string
  addr?: string
  va?: string
  model?: string
  resumed?: boolean
  [key: string]: unknown
}

export interface CoordTierLimits {
  open_claims?: number
  [key: string]: unknown
}

export interface CoordStatus {
  handle?: string
  tier?: string
  claims?: CoordClaim[]
  verified_7d?: number
  strikes_7d?: number
  paused_until?: string | null
  tier_limits?: CoordTierLimits
  [key: string]: unknown
}

export type AesirCoordStatus = CoordStatus

export interface CoordStartHereResponse {
  session_caps?: StartHereSessionCaps
  verified_binaries?: string[]
  verified_toolchains?: string[]
  kit_manifest?: KitManifest & { update_required?: boolean; update_available?: boolean; latest_kit_version?: string }
  grace_notice?: unknown
  client_policy?: Record<string, unknown>
  [key: string]: unknown
}

export interface ClaimPackFile {
  path: string
  content: string
  [key: string]: unknown
}

export interface ClaimPack {
  dir?: string
  version?: string
  /**
   * Real coordinator `_packet` sends an object map
   * (`{"asm.txt": "...", "pack.h": "...", "types.h": "..."}`); older/other
   * shapes use an array of `{path, content}`. Both must stage.
   */
  files?: ClaimPackFile[] | Record<string, string>
  source_path?: string
  [key: string]: unknown
}

export interface CoordClaimResponse {
  claim?: CoordClaim
  pack?: ClaimPack
  resumed?: boolean
  binary?: string
  binary_id?: string
  unit?: string
  addr?: string
  va?: string
  rva?: string | null
  toolchain_id?: string
  unit_facts?: Record<string, unknown> & { size?: number; addr?: string; binary?: string }
  source_path?: string
  client_policy?: Record<string, unknown>
  kit_update?: Record<string, unknown>
  starting_draft?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface CoordAttemptResponse {
  [key: string]: unknown
}

export interface CoordSubmitResponse {
  [key: string]: unknown
}

export interface CoordGiveupResponse {
  [key: string]: unknown
}

export interface CoordSaveDraftResponse {
  [key: string]: unknown
}

export interface CoordListBandsResponse {
  bands: CoordBand[]
  [key: string]: unknown
}

export interface CoordListUnitsResponse {
  units?: CoordUnit[]
  [key: string]: unknown
}

/** Error envelope shapes returned by the coordinator (either spelling). */
export interface CoordErrorPayload {
  error?: { code?: string; message?: string } | string
  error_code?: string
  code?: string
  message?: string
  detail?: string
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// Coordinator request shapes (03_hybrid_loop_spec.md sections 4.4, 5.2)
// ---------------------------------------------------------------------------

export interface CoordCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface ListUnitsRequest extends CoordCallOptions {
  binary?: string
  band?: string
  sizeBand?: string
  size_band?: string
  toolchainId?: string
  toolchain_id?: string
  state?: string
  format?: string
  limit?: number
  offset?: number
  [key: string]: unknown
}

export interface ClaimRequest extends CoordCallOptions {
  agentId: string
  agent_id?: string
  model: string
  binary?: string
  unit?: string
  band?: string
  sizeBand?: string
  size_band?: string
  excludeUnits?: string[]
  exclude_units?: string[]
  idempotencyKey?: string
  [key: string]: unknown
}

export interface AttemptRequest extends CoordCallOptions {
  binary: string
  unit: string
  agentId: string
  agent_id?: string
  verdictSha256?: string
  verdict_sha256?: string
  sourceHash?: string
  source_sha256?: string
  matchPct?: number
  match_pct?: number
  diffBytes?: number
  diff_bytes?: number
  verdict?: unknown
  source?: string
  message?: string
  idempotencyKey?: string
  [key: string]: unknown
}

export interface SubmitRequest extends CoordCallOptions {
  binary: string
  unit: string
  agentId: string
  agent_id?: string
  source?: string
  sourceCode?: string
  source_code?: string
  /** The exact `nwn2check.py --json` object; the server rejects submit without it. */
  verdict?: CheckerVerdict
  modelName?: string
  model_name?: string
  model?: string
  harnessName?: string
  harness_name?: string
  sourceHash?: string
  source_sha256?: string
  idempotencyKey?: string
  [key: string]: unknown
}

export interface GiveupRequest extends CoordCallOptions {
  binary: string
  unit: string
  agentId: string
  agent_id?: string
  reason: string
  closestSource?: string
  closestSourceCode?: string
  closest_source_code?: string
  closestMatchPct?: number
  closest_match_pct?: number
  sourceHash?: string
  idempotencyKey?: string
  [key: string]: unknown
}

export interface SaveDraftRequest extends CoordCallOptions {
  binary: string
  unit: string
  agentId: string
  agent_id?: string
  source?: string
  sourceCode?: string
  source_code?: string
  matchPct?: number
  match_pct?: number
  sourceHash?: string
  source_sha256?: string
  idempotencyKey?: string
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// AesirStatus snapshot + SSE events (03_hybrid_loop_spec.md sections 6.2, 6.4)
// ---------------------------------------------------------------------------

export interface AesirStatusSetup {
  stage: "idle" | "running" | "done" | "failed"
  pct: number
  message: string
  python: string | null
  kit_version: string | null
  toolchain_ok: boolean
  doctor: DoctorReport | null
  game: GogVerificationResult | null
}

export interface AesirStatusPairing {
  state: "idle" | "awaiting" | "paired" | "failed"
  user_code?: string
  verification_url?: string
  key_hint?: string
}

export interface AesirStatusAccount {
  handle: string
  tier: string
  claims: CoordClaim[]
  verified_7d: number
  strikes_7d: number
  paused_until: string | null
  /** All-time verified bytes on coordinator (when reported by /api/v1/status). */
  verified_bytes?: number
  /** All-time co-credits on coordinator (when reported by /api/v1/status). */
  co_credited?: number
}

export interface AesirStatus {
  setup: AesirStatusSetup
  pairing: AesirStatusPairing
  account: AesirStatusAccount | null
  pool: WorkerPoolState
  identity: { provider_id: string; model_id: string; agent_ids: string[] } | null
}

/** SSE payloads for `GET /aesir/events`; every variant carries `{id, ts}`. */
export type AesirEvent =
  | { id: string; ts: number; kind: "setup_progress"; pct: number; message: string }
  | { id: string; ts: number; kind: "setup_done"; ok: boolean; stage?: string; message: string }
  | { id: string; ts: number; kind: "pair_code"; gen: number; code: string; url: string; opened: boolean }
  | {
      id: string
      ts: number
      kind: "pair_done"
      gen: number
      ok: boolean
      message?: string
      status_data?: unknown
    }
  | { id: string; ts: number; kind: "status"; state: "running" | "pausing" | "paused"; message: string }
  | { id: string; ts: number; kind: "info" | "tech" | "error"; message: string; worker?: number }
  | {
      id: string
      ts: number
      kind: "progress"
      message: string
      worker?: number
      attempt?: number
      api_calls?: number
      attempts?: number
      phase?: WorkerPhase | string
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
      id: string
      ts: number
      kind: "quip"
      worker?: number
      model?: string
      text: string
      message?: string
      tokens_input?: number
      tokens_output?: number
      tokens_reasoning?: number
      total_tokens?: number
      tokens_per_sec?: number
      latest_quip?: AesirQuip | null
    }
  | {
      id: string
      ts: number
      kind: "match"
      message: string
      worker?: number
      fn_name?: string
      unit_size?: number
      matches?: number
      bytes_matched?: number
    }
  | {
      id: string
      ts: number
      kind: "assist"
      message: string
      worker?: number
      fn_name?: string
      assists?: number
      match_pct?: number
    }
  | { id: string; ts: number; kind: "account"; message: string; status_data: unknown }
  | { id: string; ts: number; kind: "snapshot"; status: AesirStatus }

export type AesirEventKind = AesirEvent["kind"]
